import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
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
  state: "queued" | "running" | "ready" | "sending" | "sent" | "failed" | "unknown" | "cancelled" | "missed" | "quiet";
  waiting?: boolean;
  /** Durable boundary before turn/start. The response can be lost. */
  submitting?: boolean;
  thread?: string;
  turn?: string;
  note?: string;
  receipts: string[];
  previous?: string;
  clientReceipt?: string;
  retryOnInbound?: boolean;
  retryAttempted?: boolean;
  diagnostic?: boolean;
  acknowledged?: boolean;
}

export type Change = { job: Job; previous?: Job; action: string };
export type Result = { message: string; ref?: string; version?: number; confirmation?: string; duplicate?: boolean };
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

  constructor(file: string) {
    // Optional until enabled: older Node builds can still run the ordinary bridge.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(file, "a", 0o600));
      fs.chmodSync(file, 0o600);
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=2500;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, due INTEGER, updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_due ON jobs(due);
      CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner, updated);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, job TEXT NOT NULL, revision INTEGER NOT NULL,
        due INTEGER NOT NULL, state TEXT NOT NULL, lease INTEGER, data TEXT NOT NULL, UNIQUE(job,revision,due));
      CREATE INDEX IF NOT EXISTS runs_state ON runs(state,lease);
      CREATE TABLE IF NOT EXISTS receipts (owner TEXT, request TEXT, data TEXT, created INTEGER, PRIMARY KEY(owner,request));
      CREATE TABLE IF NOT EXISTS drafts (owner TEXT, id TEXT PRIMARY KEY, expires INTEGER, data TEXT);
      CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, expires INTEGER, data TEXT);`);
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
    return decode<Job>(this.db.prepare("SELECT data FROM jobs WHERE id=?").get(id));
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

  receipt(owner: string, request: string) {
    return decode<Result>(this.db.prepare("SELECT data FROM receipts WHERE owner=? AND request=?").get(owner, request));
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

  draft(owner: string, id: string, change: Change, expires: number) {
    this.db.prepare("INSERT INTO drafts VALUES(?,?,?,?)").run(owner, id, expires, JSON.stringify(change));
  }

  drafts(owner: string, now: number) {
    return this.db
      .prepare("SELECT id,data FROM drafts WHERE owner=? AND expires>? ORDER BY expires DESC")
      .all(owner, now)
      .map((row) => ({ id: String(row.id), change: decode<Change>(row)! }));
  }

  removeDraft(owner: string, id: string) {
    this.db.prepare("DELETE FROM drafts WHERE owner=? AND id=?").run(owner, id);
  }

  action(id: string, payload: unknown, expires: number) {
    this.db.prepare("INSERT OR REPLACE INTO actions VALUES(?,?,?)").run(id, expires, JSON.stringify(payload));
  }

  lookup<T>(id: string, now: number) {
    return decode<T>(this.db.prepare("SELECT data FROM actions WHERE id=? AND expires>?").get(id, now));
  }

  nextWake(): number | undefined {
    const row = this.db
      .prepare(
        `SELECT min(due) AS due FROM (
      SELECT min(due) AS due FROM jobs UNION ALL
      SELECT min(lease) AS due FROM runs WHERE state IN ('queued','ready','running','sending'))`,
      )
      .get();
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
    return decode<Run>(row)?.pages.join("\n").slice(0, 4000);
  }

  recent(job: string, count = 3): Run[] {
    return this.db
      .prepare("SELECT data FROM runs WHERE job=? ORDER BY due DESC,rowid DESC LIMIT ?")
      .all(job, count)
      .map((r) => decode<Run>(r)!);
  }

  /** Compare-and-set the state even for a delivery page, preventing a second process claiming it. */
  update(run: Run, from: Run["state"], lease: number | null = null): boolean {
    return (
      this.db
        .prepare("UPDATE runs SET state=?,lease=?,data=? WHERE id=? AND state=?")
        .run(run.state, lease, JSON.stringify(run), run.id, from).changes === 1
    );
  }

  valid(run: Run): boolean {
    const job = this.get(run.job.id);
    return job?.revision === run.job.revision && job.status !== "cancelled" && job.status !== "paused";
  }

  cancelOpen(job: string) {
    for (const row of this.db
      .prepare("SELECT data FROM runs WHERE job=? AND state IN ('queued','running','ready','sending')")
      .all(job)) {
      const run = decode<Run>(row)!;
      this.update({ ...run, state: "cancelled" }, run.state);
    }
  }

  /** Only unstarted work can be recovered automatically. An expired in-flight lease is ambiguous. */
  claim(now: number, graceMs = 30 * 60_000, onTerminal?: (run: Run) => void): Run | undefined {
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
      for (const row of this.db.prepare("SELECT data FROM jobs WHERE due<=? ORDER BY due LIMIT 100").all(now)) {
        const job = decode<Job>(row)!;
        const due = dueAt(job)!;
        const prior = this.db
          .prepare("SELECT 1 FROM runs WHERE job=? AND state IN ('queued','running','ready','sending')")
          .get(job.id);
        const missed = !!prior || now - due > graceMs;
        const run: Run = {
          id: reference(),
          job,
          due,
          state: missed ? "missed" : "queued",
          pages: [],
          page: 0,
          receipts: [],
          ...(missed ? { note: prior ? "上次尚未完成" : "已超过补跑时限" } : {}),
        };
        this.db
          .prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?)")
          .run(run.id, job.id, job.revision, due, run.state, missed ? null : now, JSON.stringify(run));
        if (missed) terminal.push(run);
        if (job.next !== null && job.next <= now) job.next = nextTime(job.rule, job.zone, now);
        if (job.extra !== undefined && job.extra <= now) delete job.extra;
        if (dueAt(job) === null) job.status = "done";
        this.save(job);
      }
      const row = this.db
        .prepare("SELECT data FROM runs WHERE state IN ('ready','queued') AND lease<=? ORDER BY state DESC,due LIMIT 1")
        .get(now);
      const run = decode<Run>(row);
      if (!run) return;
      const state = run.state;
      if (!this.valid(run)) {
        run.state = "cancelled";
        if (this.update(run, state)) terminal.push(run);
        return;
      }
      if (state === "queued" && now - run.due > graceMs) {
        run.state = "missed";
        run.note = "已超过补跑时限";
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
      for (const table of ["drafts", "actions"]) this.db.prepare(`DELETE FROM ${table} WHERE expires<=?`).run(now);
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
