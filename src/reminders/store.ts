import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { nextTime, requireInput, type Rule } from "./calendar.js";

export interface Destination {
  channelId: string;
  accountId: string;
  kind: "direct" | "group";
  conversationId: string;
  routeKey: string;
  actor: string;
  pairing: string;
  login: string;
  platform?: "weixin" | "feishu";
}

export function ownerKey(d: Destination): string {
  return JSON.stringify([d.channelId, d.accountId, d.routeKey, d.kind, d.conversationId, d.actor, d.pairing, d.login]);
}

export interface Job {
  id: string;
  revision: number;
  destination: Destination;
  instruction: string;
  zone: string;
  rule: Rule;
  cwd?: string;
  boundWork?: boolean;
  condition?: string;
  status: "active" | "paused" | "cancelled" | "done";
  next: number | null;
  extra?: number;
  updated: number;
}

export interface Run {
  id: string;
  job: Job;
  due: number;
  pages: string[];
  page: number;
  state:
    | "queued"
    | "running"
    | "ready"
    | "sending"
    | "sent"
    | "failed"
    | "unknown"
    | "cancelled"
    | "missed"
    | "quiet"
    | "submitted";
  dispatchedAt?: number;
  missed?: { reason: "restart" | "resume"; next: number | null; count?: number };
  /** Durable boundary before turn/start or turn/steer. The response can be lost. */
  submitting?: boolean;
  thread?: string;
  turn?: string;
  note?: string;
  receipts: string[];
  previous?: string;
  /** Plain comparison text for conditional checks, independent of channel layout. */
  baseline?: string;
  clientReceipt?: string;
  retryOnInbound?: boolean;
  retryAttempted?: boolean;
  diagnostic?: boolean;
  unconfirmed?: boolean;
  pauseNotice?: boolean;
  acknowledged?: boolean;
}

export type RunSummary = Pick<Run, "id" | "due" | "state"> & {
  zone: string;
  note: string | null;
  dispatchedAt: number | null;
  revision: number;
  remaining: number;
  pauseNotice: number | null;
};

// The terminal only needs status and timing. Do not materialize saved replies,
// credentials or the historical job snapshot when browsing runs.
const runSummary = `id, due, state, revision, json_extract(data, '$.job.zone') AS zone,
  json_extract(data, '$.note') AS note, json_extract(data, '$.dispatchedAt') AS dispatchedAt,
  json_extract(data, '$.pauseNotice') AS pauseNotice,
  json_array_length(data, '$.pages') - json_extract(data, '$.page') AS remaining`;

export type Result = { message: string; ref?: string; version?: number; duplicate?: boolean };
type MutationKey = { request: string; inputToken: string; key: string; digest: string };
type StoredReceipt = Result & { inputToken?: string; operations?: number; confirmation?: string; digest?: string };

function publicReceipt(saved: StoredReceipt): Result {
  // Keep old input IDs consumed without replaying an obsolete confirmation prompt.
  const { inputToken, operations, confirmation, digest, ...result } = saved;
  return confirmation ? { message: legacyDraftMessage } : result;
}
export const legacyDraftMessage = "旧版定时确认入口已停用。本次没有更改任务，发 /timer 查看现状，需要调整时直接说。";
export const reference = () => randomBytes(6).toString("hex");
type Row = { data: string };
function decode<T>(row: unknown): T | undefined {
  return row ? (JSON.parse((row as Row).data) as T) : undefined;
}
function dueAt(j: Job): number | null {
  if (j.status !== "active") return null;
  return j.extra === undefined ? j.next : Math.min(j.extra, j.next ?? Infinity);
}

/** Each synchronous transaction is short. Never hold the database across a model or network await. */
export class ReminderStore {
  private readonly db: DatabaseSync;
  private readonly wakeDeadline: StatementSync;
  private readonly jobById: StatementSync;
  private readonly runInState: StatementSync;

  constructor(file: string, options: { readOnly?: boolean } = {}) {
    // Optional until enabled: older Node builds can still run the ordinary bridge.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    if (file !== ":memory:" && !options.readOnly) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(file, "a", 0o600));
      fs.chmodSync(file, 0o600);
    }
    this.db = new DatabaseSync(file, { readOnly: options.readOnly ?? false });
    try {
      this.db.exec("PRAGMA busy_timeout=2500");
      if (!options.readOnly) this.db.exec(`
        PRAGMA synchronous=FULL;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, due INTEGER, updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS jobs_due ON jobs(due);
        CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner, updated);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, job TEXT NOT NULL, revision INTEGER NOT NULL,
          due INTEGER NOT NULL, state TEXT NOT NULL, lease INTEGER, data TEXT NOT NULL, UNIQUE(job,revision,due));
        CREATE INDEX IF NOT EXISTS runs_state ON runs(state,lease);
        CREATE INDEX IF NOT EXISTS runs_history ON runs(job,due DESC);
        CREATE TABLE IF NOT EXISTS receipts (owner TEXT, request TEXT, data TEXT, created INTEGER, PRIMARY KEY(owner,request));
        CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, expires INTEGER, data TEXT);`);
      // Reuse the queries, never their results: another process may change a job or lease.
      this.wakeDeadline = this.db.prepare(`SELECT min(due) AS due FROM (
        SELECT min(due) AS due FROM jobs UNION ALL
        SELECT min(lease) AS due FROM runs WHERE state IN ('queued','ready','running','sending'))`);
      this.jobById = this.db.prepare("SELECT data FROM jobs WHERE id=?");
      this.runInState = this.db.prepare("SELECT 1 FROM runs WHERE id=? AND state=?");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  get(id: string) {
    return decode<Job>(this.jobById.get(id));
  }

  list(owner?: string): Job[] {
    const rows =
      owner === undefined
        ? this.db.prepare("SELECT data FROM jobs ORDER BY due IS NULL,due,updated DESC").all()
        : this.db.prepare("SELECT data FROM jobs WHERE owner=? ORDER BY due IS NULL,due,updated DESC").all(owner);
    return rows.map((r) => decode<Job>(r)!);
  }

  save(job: Job) {
    this.db
      .prepare(
        `INSERT INTO jobs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      due=excluded.due,updated=excluded.updated,data=excluded.data`,
      )
      .run(job.id, ownerKey(job.destination), dueAt(job), job.updated, JSON.stringify(job));
  }

  private storedReceipt(owner: string, request: string) {
    return decode<StoredReceipt>(
      this.db.prepare("SELECT data FROM receipts WHERE owner=? AND request=?").get(owner, request),
    );
  }

  receipt(owner: string, request: string): Result | undefined {
    const saved = this.storedReceipt(owner, request);
    return saved && publicReceipt(saved);
  }

  /** A call retry needs that call's own result. A channel redelivery needs
   * one replay receipt for the whole inbound, never another model turn. */
  writeMutation(owner: string, operation: MutationKey, now: number, change: () => Result): Result {
    return this.atomic(() => {
      const { request, inputToken, key, digest } = operation;
      const call = "call:" + key;
      const prior = this.storedReceipt(owner, call);
      if (prior) {
        requireInput(prior.digest === digest, "同一调用的参数已变化，请重新发起工具调用。");
        return { ...publicReceipt(prior), duplicate: true };
      }
      const inbound = this.storedReceipt(owner, request);
      if (inbound && !inbound.inputToken) {
        // Single-operation receipts from older builds are already final.
        return { ...publicReceipt(inbound), duplicate: true };
      }
      requireInput(!inbound || inbound.inputToken === inputToken, "这条消息已经处理过，请发 /timer 查看结果。");
      const result = change();
      const operations = (inbound?.operations ?? 0) + 1;
      const replay =
        operations === 1
          ? result
          : {
              message: `【Chat-Codex · 已处理】\n这条消息已处理 ${operations} 次定时操作，没有重复执行。发 /timer 查看当前任务。`,
            };
      this.db
        .prepare("INSERT INTO receipts VALUES(?,?,?,?)")
        .run(owner, call, JSON.stringify({ ...result, digest }), now);
      this.db
        .prepare("INSERT OR REPLACE INTO receipts VALUES(?,?,?,?)")
        .run(owner, request, JSON.stringify({ ...replay, inputToken, operations }), now);
      return result;
    });
  }

  writeOnce(owner: string, request: string, now: number, change: () => Result): Result {
    return this.atomic(() => {
      const seen = this.receipt(owner, request);
      if (seen) return { ...seen, duplicate: true };
      const result = change();
      this.db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(owner, request, JSON.stringify(result), now);
      return result;
    });
  }

  action(id: string, payload: unknown, expires: number) {
    this.db.prepare("INSERT OR REPLACE INTO actions VALUES(?,?,?)").run(id, expires, JSON.stringify(payload));
  }

  lookup<T>(id: string, now: number) {
    return decode<T>(this.db.prepare("SELECT data FROM actions WHERE id=? AND expires>?").get(id, now));
  }

  nextWake(): number | undefined {
    const row = this.wakeDeadline.get();
    return typeof row?.due === "number" ? row.due : undefined;
  }

  run(id: string) {
    return decode<Run>(this.db.prepare("SELECT data FROM runs WHERE id=?").get(id));
  }

  rejected(owner: string, now: number) {
    const row = this.db
      .prepare(
        `SELECT runs.data FROM runs JOIN jobs ON jobs.id = runs.job
      WHERE jobs.owner=? AND runs.state='failed' AND runs.due>=?
      AND runs.revision=json_extract(jobs.data,'$.revision')
      AND json_extract(runs.data,'$.retryOnInbound')=1 ORDER BY runs.due DESC LIMIT 1`,
      )
      .get(owner, now - 86400_000);
    return decode<Run>(row);
  }

  baseline(job: Job) {
    const row = this.db
      .prepare("SELECT data FROM runs WHERE job=? AND revision=? AND state='sent' ORDER BY due DESC LIMIT 1")
      .get(job.id, job.revision);
    const run = decode<Run>(row);
    return run?.baseline ?? run?.pages.join("\n").slice(0, 4000);
  }

  recent(job: string, count = 3): Run[] {
    return this.db
      .prepare("SELECT data FROM runs WHERE job=? ORDER BY due DESC,rowid DESC LIMIT ?")
      .all(job, count)
      .map((r) => decode<Run>(r)!);
  }

  history(job: string, count: number, offset = 0): RunSummary[] {
    return this.db
      .prepare(`SELECT ${runSummary} FROM runs WHERE job=? ORDER BY due DESC,rowid DESC LIMIT ? OFFSET ?`)
      .all(job, count, offset) as unknown as RunSummary[];
  }

  overview(includeCancelled: boolean) {
    const rows = this.db.prepare(`
      SELECT j.data AS jobData, latest.* FROM jobs j
      LEFT JOIN (SELECT rowid AS rid, ${runSummary} FROM runs) latest ON latest.rid = (
        SELECT rowid FROM runs WHERE job = j.id ORDER BY due DESC, rowid DESC LIMIT 1
      )
      WHERE ? OR json_extract(j.data, '$.status') != 'cancelled'
      ORDER BY j.due IS NULL, j.due, j.updated DESC, j.id
    `).all(Number(includeCancelled)) as unknown as (RunSummary & { jobData: string })[];
    return rows.map(({ jobData, ...row }) => ({
      job: JSON.parse(jobData) as Job,
      last: row.id ? row : undefined,
    }));
  }

  /** Compare-and-set the state even for a delivery page, preventing a second process claiming it. */
  update(run: Run, from: Run["state"], lease: number | null = null): boolean {
    return (
      this.db
        .prepare("UPDATE runs SET state=?,lease=?,data=? WHERE id=? AND state=?")
        .run(run.state, lease, JSON.stringify(run), run.id, from).changes === 1
    );
  }

  valid(run: Run, expectedState?: Run["state"]): boolean {
    const job = this.get(run.job.id);
    return (
      job?.revision === run.job.revision &&
      job.status !== "cancelled" &&
      (job.status !== "paused" || !!run.pauseNotice) &&
      (!expectedState || !!this.runInState.get(run.id, expectedState))
    );
  }

  cancelOpen(job: string) {
    for (const row of this.db
      .prepare("SELECT data FROM runs WHERE job=? AND state IN ('queued','running','ready','sending')")
      .all(job)) {
      const run = decode<Run>(row)!;
      this.update({ ...run, state: "cancelled" }, run.state);
    }
  }

  /** For each affected job, persist one notification and advance the original rule atomically.
   * Results already generated or in flight are never reclassified as missed. */
  skipOffline(before: number, reason: "restart" | "resume") {
    this.atomic(() => {
      // Older versions could leave one or more unsubmitted occurrences in the
      // queue. Include those in the same notice as any later missed slots.
      const pending = new Map<string, Run[]>();
      for (const row of this.db
        .prepare("SELECT data FROM runs WHERE state='queued' AND due<? ORDER BY due,rowid")
        .all(before)) {
        const run = decode<Run>(row)!;
        if (!this.valid(run)) {
          this.update({ ...run, state: "cancelled" }, "queued");
          continue;
        }
        const entries = pending.get(run.job.id) ?? [];
        entries.push(run);
        pending.set(run.job.id, entries);
      }
      const jobs = new Map<string, Job>();
      for (const row of this.db.prepare("SELECT data FROM jobs WHERE due<? ORDER BY due,rowid").all(before)) {
        const job = decode<Job>(row)!;
        jobs.set(job.id, job);
      }
      for (const id of pending.keys()) if (!jobs.has(id)) jobs.set(id, this.get(id)!);

      for (const job of jobs.values()) {
        const queued = pending.get(job.id) ?? [];
        const run: Run = queued[0] ?? {
          id: reference(),
          job: structuredClone(job),
          due: dueAt(job)!,
          state: "queued",
          pages: [],
          page: 0,
          receipts: [],
        };
        let count: number | undefined = queued.length;
        if (job.next !== null && job.next < before) {
          if (job.rule.kind === "interval") {
            count += 1 + Math.floor((before - 1 - job.next) / job.rule.period);
          } else if (job.rule.kind === "once") count++;
          else count = undefined;
          if (job.extra === job.next) delete job.extra;
          job.next = nextTime(job.rule, job.zone, before - 1);
        }
        if (job.extra !== undefined && job.extra < before) {
          if (count !== undefined) count++;
          delete job.extra;
        }
        const next = dueAt(job);
        if (next === null) job.status = "done";
        this.save(job);
        run.missed = { reason, next, count };
        run.note = "服务中断或休眠，未执行";
        run.state = "ready";
        run.diagnostic = true;
        if (queued.length) {
          this.update(run, "queued", before);
          for (const other of queued.slice(1)) {
            this.update({ ...other, state: "missed", note: "已汇总错过提示" }, "queued");
          }
        } else {
          this.db
            .prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?)")
            .run(run.id, job.id, job.revision, run.due, run.state, before, JSON.stringify(run));
        }
      }
    });
  }

  /** An expired in-flight lease is ambiguous. Never infer a missed slot just from lateness. */
  claim(now: number, onTerminal?: (run: Run) => void): Run | undefined {
    const terminal: Run[] = [];
    const claimed = this.atomic(() => {
      for (const row of this.db
        .prepare("SELECT data FROM runs WHERE state IN ('running','sending') AND lease<=?")
        .all(now)) {
        const run = decode<Run>(row)!;
        const stopped: Run = {
          ...run,
          state: "unknown",
          note: run.state === "sending" ? "发送中断，送达待核实" : "执行中断，结果待核实",
        };
        if (this.update(stopped, run.state)) terminal.push(stopped);
      }
      for (const row of this.db.prepare("SELECT data FROM jobs WHERE due<=? ORDER BY due,rowid LIMIT 1").all(now)) {
        const job = decode<Job>(row)!;
        const due = dueAt(job)!;
        const run: Run = { id: reference(), job, due, state: "queued", pages: [], page: 0, receipts: [] };
        this.db
          .prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?)")
          .run(run.id, job.id, job.revision, due, run.state, now, JSON.stringify(run));
        if (job.next !== null && job.next <= due) job.next = nextTime(job.rule, job.zone, due);
        if (job.extra !== undefined && job.extra <= due) delete job.extra;
        if (dueAt(job) === null) job.status = "done";
        this.save(job);
      }
      const row = this.db
        .prepare(
          "SELECT data FROM runs WHERE state IN ('ready','queued') AND lease<=? ORDER BY state DESC,due,rowid LIMIT 1",
        )
        .get(now);
      const run = decode<Run>(row);
      if (!run) return;
      const state = run.state;
      if (!this.valid(run)) {
        run.state = "cancelled";
        if (this.update(run, state)) terminal.push(run);
        return;
      }
      run.state = state === "queued" ? "running" : "sending";
      requireInput(this.update(run, state, now + 120_000), "任务已被其他实例领取。");
      return run;
    });
    for (const run of terminal) onTerminal?.(run);
    return claimed;
  }

  /** Refresh a live lease. A cancelled or recovered run can never be resurrected. */
  renew(run: Run, now: number) {
    return (
      this.db.prepare("UPDATE runs SET lease=? WHERE id=? AND state=?").run(now + 120_000, run.id, run.state)
        .changes === 1
    );
  }

  prune(now: number) {
    const cutoff = now - 30 * 86400_000;
    this.atomic(() => {
      this.db.prepare("DELETE FROM actions WHERE expires<=?").run(now);
      // Never activate an uncommitted draft from an earlier release.
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='drafts'").get())
        this.db.prepare("DELETE FROM drafts WHERE expires<=?").run(now);
      this.db.prepare("DELETE FROM receipts WHERE created<?").run(cutoff);
      this.db
        .prepare("DELETE FROM runs WHERE due<? AND state NOT IN ('queued','running','ready','sending')")
        .run(cutoff);
      this.db
        .prepare(
          "DELETE FROM jobs WHERE due IS NULL AND json_extract(data, '$.status') != 'paused' AND updated<? AND NOT EXISTS(SELECT 1 FROM runs WHERE runs.job=jobs.id)",
        )
        .run(cutoff);
    });
  }
}
