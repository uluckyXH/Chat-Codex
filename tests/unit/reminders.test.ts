import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { nextTime, readRule, localTime } from "../../src/reminders/calendar.js";
import { ReminderStore, type Job } from "../../src/reminders/store.js";
import { ReminderManager, type Actor } from "../../src/reminders/manager.js";
import { ReminderEngine, resend, type EngineOptions } from "../../src/reminders/engine.js";
import { LimitedTurnScheduler } from "../../src/bridge/turn-scheduler.js";
import type { CodexAdapter, CodexEvent } from "../../src/codex/types.js";
import { ChannelDeliveryUnknownError } from "../../src/protocol/channel.js";
import { ScheduledInteractions } from "../../src/reminders/interactions.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexUserInputResponse } from "../../src/codex/types.js";

const anchor = Date.parse("2026-12-14T14:20:00+08:00");
const zone = "Asia/Shanghai";
const task = (): Job => ({
  id: "job",
  revision: 1,
  status: "active",
  instruction: "填工时",
  zone,
  updated: anchor,
  rule: { kind: "once", at: anchor },
  next: anchor,
  destination: {
    channelId: "wx",
    accountId: "bot",
    conversationId: "peer",
    routeKey: "wx:bot:direct:peer",
    kind: "direct",
    actor: "peer",
    pairing: "a",
    login: "b",
  },
});

test("timer math uses elapsed time and calendar days in the creator's time zone", () => {
  const when = (a: Record<string, unknown>) => localTime(nextTime(readRule(a, anchor, zone), zone, anchor)!, zone);
  assert.equal(when({ kind: "after", seconds: 180 }), "2026-12-14T14:23:00");
  assert.equal(when({ kind: "after", seconds: 9000 }), "2026-12-14T16:50:00");
  assert.equal(when({ kind: "weekly", days: [2], time: "17:45" }), "2026-12-15T17:45:00");
  assert.equal(when({ kind: "once", date: "2026-12-15", time: "08:50" }), "2026-12-15T08:50:00");
  assert.equal(when({ kind: "daily", time: "12:15" }), "2026-12-15T12:15:00");
  assert.equal(when({ kind: "yearly", month: 2, day: 29, time: "12:00", missing: "skip" }), "2028-02-29T12:00:00");
  const last = readRule({ kind: "monthly", day: 31, missing: "last", time: "09:00" }, anchor, zone);
  assert.equal(localTime(nextTime(last, zone, Date.parse("2027-02-01T00:00Z"))!, zone), "2027-02-28T09:00:00");
  assert.throws(() => when({ kind: "weekly", days: [0], time: "10:00" }));
  assert.throws(() => when({ kind: "once", date: "2027-02-29", time: "10:00" }));
  assert.throws(() => when({ kind: "interval", seconds: 10 }));
  assert.throws(() => when({ kind: "monthly", day: 31, time: "09:00" }));
});

test("DST gap advances to first valid minute and a fold does not fire twice", () => {
  const ny = "America/New_York";
  assert.equal(
    new Date(nextTime({ kind: "calendar", time: "02:30" }, ny, Date.parse("2027-03-14T05:00Z"))!).toISOString(),
    "2027-03-14T07:00:00.000Z",
  );
  const r = { kind: "calendar" as const, time: "01:30" };
  const a = nextTime(r, ny, Date.parse("2027-11-07T04:00Z"))!;
  assert.equal(new Date(a).toISOString(), "2027-11-07T05:30:00.000Z");
  assert.equal(new Date(nextTime(r, ny, a)!).toISOString(), "2027-11-08T06:30:00.000Z");
});

test("a job survives reopen, has one owner per run and interrupted execution isn't repeated", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-store-"));
  const file = path.join(dir, "reminders.sqlite");
  const create = new ReminderStore(file);
  create.save(task());
  create.close();
  const a = new ReminderStore(file),
    b = new ReminderStore(file);
  t.after(() => {
    a.close();
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(a.claim(anchor - 1), undefined);
  const run = a.claim(anchor)!;
  assert.equal(run.state, "running");
  assert.equal(b.claim(anchor), undefined);
  assert.equal(b.claim(anchor + 120001), undefined);
  assert.equal(b.run(run.id)?.state, "unknown");
  assert.equal(a.update({ ...run, state: "ready" }, "running", anchor), false);
  assert.equal(a.recent("job").length, 1);
});

test("cancellation, confirmed pages and restart are independent of execution", () => {
  const db = new ReminderStore(":memory:");
  try {
    db.save(task());
    const r = db.claim(anchor)!;
    db.update({ ...r, state: "ready", pages: ["one", "two"], page: 1, receipts: ["ok"] }, "running", anchor);
    const send = db.claim(anchor)!;
    assert.equal(send.state, "sending");
    assert.equal(send.page, 1);
    assert.equal(db.claim(anchor + 1), undefined);
    db.cancelOpen("job");
    assert.equal(db.renew(send, anchor + 2), false);
    assert.equal(db.update({ ...send, state: "sent" }, "sending"), false);
    assert.equal(db.run(r.id)?.state, "cancelled");
  } finally {
    db.close();
  }
});

test("recurrence skips missed slots, stays anchored and records a non-overlap", () => {
  const db = new ReminderStore(":memory:");
  try {
    db.save({ ...task(), rule: { kind: "interval", first: anchor, period: 3600000 } });
    const when = anchor + 3 * 3600000;
    assert.equal(db.claim(when), undefined);
    assert.equal(db.recent("job")[0]?.state, "missed");
    assert.equal(db.get("job")?.next, when + 3600000);
    const r = db.claim(when + 3600000)!;
    db.renew(r, when + 2 * 3600000 - 1);
    assert.equal(db.claim(when + 2 * 3600000), undefined);
    assert.match(db.recent("job")[0]!.note!, /上次/);
    assert.equal(db.get("job")?.next, when + 3 * 3600000);
  } finally {
    db.close();
  }
});

const actor = (requestId: string): Actor => ({
  requestId,
  destination: task().destination,
  acceptedAt: anchor,
  zone,
  cwd: "/project",
  canManage: true,
});
const create = { action: "create", instruction: "填工时", kind: "weekly", time: "17:45", days: [2] };

test("the tool changes only the calling user's task and replays an inbound event just once", () => {
  const db = new ReminderStore(":memory:");
  const m = new ReminderManager(db, () => anchor);
  try {
    const first = m.manage(actor("a"), create);
    assert.match(first.message, /2026-12-15 17:45/);
    assert.ok(m.manage(actor("a"), create).duplicate);
    assert.equal(db.list().length, 1);
    assert.throws(() => m.manage(actor("b"), { ...create, to: "other" }));
    const change = { ...create, action: "replace", id: first.ref, revision: 1, time: "13:40" };
    const foreign = actor("c");
    foreign.destination.actor = "other";
    assert.throws(() => m.manage(foreign, change));
    assert.equal(m.describe(foreign).length, 0);
    const updated = m.manage(actor("d"), change);
    assert.equal(updated.version, 2);
    assert.match(updated.message, /13:40/);
    assert.throws(() => m.manage(actor("e"), change));
    assert.equal(db.list().length, 1);
    m.manage(actor("f"), { action: "cancel", id: first.ref, revision: 2 });
    assert.equal(m.list(actor("g")).length, 0);
    m.manage(actor("h"), { action: "undo", id: first.ref, revision: 3 });
    assert.equal(db.list()[0]?.status, "active");
  } finally {
    db.close();
  }
});

test("group or project activation requires a scoped unexpired confirmation", () => {
  const db = new ReminderStore(":memory:");
  let now = anchor;
  const m = new ReminderManager(db, () => now);
  try {
    const proposal = m.manage(actor("a"), { ...create, mode: "work", condition: "仅失败时" });
    assert.ok(proposal.confirmation);
    assert.equal(db.list().length, 0);
    assert.throws(() => m.confirm({ ...actor("b"), cwd: "/other" }, proposal.confirmation!));
    m.confirm(actor("b"), proposal.confirmation!);
    assert.equal(db.list()[0]?.cwd, "/project");
    const group = actor("g");
    group.destination.kind = "group";
    assert.throws(() => m.manage({ ...group, canManage: false }, create));
    const draft = m.manage(group, create);
    assert.ok(draft.confirmation);
    now += 601_000;
    assert.throws(() => m.confirm({ ...group, requestId: "h" }, draft.confirmation!));
    assert.equal(db.list().length, 1);
  } finally {
    db.close();
  }
});

test("moving one occurrence earlier and snoozing do not move the weekly schedule", () => {
  const db = new ReminderStore(":memory:");
  const m = new ReminderManager(db, () => anchor);
  try {
    const { ref } = m.manage(actor("a"), create);
    m.manage(actor("b"), { action: "move_once", id: ref, revision: 1, kind: "after", seconds: 60 });
    const first = db.claim(anchor + 60000)!;
    assert.ok(first);
    assert.equal(localTime(db.get(ref!)!.next!, zone), "2026-12-22T17:45:00");
    db.update({ ...first, state: "sent" }, "running");
    m.manage({ ...actor("c"), acceptedAt: anchor + 60000 }, { action: "snooze", id: ref, revision: 2, seconds: 600 });
    assert.ok(db.claim(anchor + 660000));
    assert.equal(localTime(db.get(ref!)!.next!, zone), "2026-12-22T17:45:00");
  } finally {
    db.close();
  }
});

function clockTest(t: test.TestContext, patch: Partial<EngineOptions> = {}) {
  let now = anchor;
  const store = new ReminderStore(":memory:");
  const calls: string[] = [];
  const pages: string[] = [];
  const engine = new ReminderEngine({
    store,
    now: () => now,
    emptyDir: "/tmp",
    scheduler: new LimitedTurnScheduler(1),
    authorize: () => true,
    client: (role) =>
      ({
        async startSession({ cwd }) {
          return { id: "thread", cwd, createdAt: "" };
        },
        async *run(sessionId, input, options): AsyncIterable<CodexEvent> {
          assert.equal(options?.reminders, undefined);
          calls.push(String(input));
          const scope = { sessionId, turnId: "turn-" + calls.length };
          yield { ...scope, type: "turn.started" };
          yield { ...scope, type: "assistant.commentary", text: "private progress" };
          yield {
            ...scope,
            type: "assistant.completed",
            text:
              role === "work"
                ? JSON.stringify({ status: calls.length === 1 ? "notify" : "unchanged", summary: "checked" })
                : "answer " + calls.length,
          };
          yield { ...scope, turnId: "wrong", type: "assistant.completed", text: "wrong" };
          yield { ...scope, type: "turn.completed" };
        },
      }) as CodexAdapter,
    report: () => {},
    pages: (_, s) => s.split(" "),
    async send(run, check) {
      check();
      pages.push(run.pages[run.page]);
      return { channelId: "wx", messageId: "client", serverMessageId: "server", deliveredAt: "" };
    },
    ...patch,
  });
  t.after(async () => {
    await engine.stop();
    store.close();
  });
  return {
    engine,
    store,
    calls,
    pages,
    async tick(ms = 0) {
      now += ms;
      engine.start();
      await engine.drain();
    },
  };
}

test("every due time starts a separate Codex turn and delivers only its final result", async (t) => {
  const { store, tick, calls, pages } = clockTest(t);
  const job = task();
  job.rule = { kind: "interval", first: anchor, period: 900000 };
  store.save(job);
  await tick();
  await tick(900000);
  assert.deepEqual(pages, ["answer", "1", "answer", "2"]);
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[0]).instruction, job.instruction);
  assert.doesNotMatch(calls.join(""), /peer|bot|wx/);
  assert.deepEqual(
    store.recent("job").map((r) => [r.state, r.turn, r.receipts.length]),
    [
      ["sent", "turn-2", 2],
      ["sent", "turn-1", 2],
    ],
  );
});

test("unknown delivery never retries on its own, confirmation retries only the missing page", async (t) => {
  let fail = true;
  const sent: number[] = [];
  const { store, tick, calls } = clockTest(t, {
    async send(run) {
      sent.push(run.page);
      if (fail && run.page === 1) throw new ChannelDeliveryUnknownError("timeout");
      return { messageId: "client", serverMessageId: "server", channelId: "wx", deliveredAt: "" };
    },
  });
  store.save(task());
  await tick();
  await tick(50);
  const run = store.recent("job")[0];
  assert.equal(run.state, "unknown");
  assert.throws(() => resend(store, run, anchor));
  fail = false;
  resend(store, run, anchor, true);
  await tick();
  assert.deepEqual(sent, [0, 1, 1]);
  assert.equal(calls.length, 1);
  assert.equal(store.run(run.id)?.state, "sent");
});

test("a missing server ID does not confirm delivery, failed execution never echoes stored instructions", async (t) => {
  const a = clockTest(t, {
    async send() {
      return { messageId: "client", channelId: "wx", deliveredAt: "" };
    },
  });
  a.store.save(task());
  await a.tick();
  assert.equal(a.store.recent("job")[0].state, "unknown");
  const b = clockTest(t, {
    client() {
      throw Error("secret");
    },
  });
  b.store.save(task());
  await b.tick();
  assert.deepEqual(b.pages, []);
  assert.equal(b.store.recent("job")[0].state, "failed");
  assert.doesNotMatch(b.store.recent("job")[0].note!, /secret/);
});

test("recheck pairing inside a delayed send and abort a queued task on stop", async (t) => {
  let trusted = true;
  let posted = false;
  const a = clockTest(t, {
    authorize: () => trusted,
    async send(_, check) {
      trusted = false;
      check();
      posted = true;
      throw Error();
    },
  });
  a.store.save(task());
  await a.tick();
  assert.equal(posted, false);
  const scheduler = new LimitedTurnScheduler(1);
  const b = clockTest(t, { scheduler });
  let release!: () => void;
  const blocker = scheduler.run(
    { routeKey: "chat", enqueuedAt: "" },
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  b.store.save(task());
  b.engine.start();
  await b.engine.stop();
  assert.equal(b.calls.length, 0);
  assert.equal(scheduler.getStatus().queued, 0);
  release();
  await blocker;
});

test("conditional work carries a successful baseline and only verified no-change stays quiet", async (t) => {
  const { store, tick, calls, pages } = clockTest(t);
  store.save({
    ...task(),
    cwd: "/project",
    condition: "only changes",
    rule: { kind: "interval", first: anchor, period: 900000 },
  });
  await tick();
  await tick(900000);
  assert.equal(JSON.parse(calls[1]).previousResult, "checked");
  assert.deepEqual(pages, ["checked"]);
  assert.equal(store.recent("job")[0].state, "quiet");
});

test("timed approval and multi-question answers cannot resolve another owner's interaction", async (t) => {
  const store = new ReminderStore(":memory:");
  t.after(() => store.close());
  const job = task();
  store.save({ ...job, cwd: "/project" });
  const run = store.claim(anchor)!;
  const ids = { sessionId: "job-thread", turnId: "job-turn" };
  run.thread = ids.sessionId;
  run.turn = ids.turnId;
  let valid = true;
  const ui = new ScheduledInteractions(() => valid);
  const adapter = new MockChannelAdapter({ id: "wx" });
  let response: CodexUserInputResponse | undefined;
  const client = Object.assign(new MockCodexAdapter(), {
    async resolveUserInput(_id: string, reply: CodexUserInputResponse) {
      response = reply;
    },
  });
  const signal = new AbortController().signal;
  await ui.offer(
    adapter,
    run,
    client,
    {
      type: "approval.requested",
      ...ids,
      approval: {
        ...ids,
        kind: "network",
        itemId: "item",
        adapterApprovalId: "id",
        accessDetails: ["host.test:443"],
        availableDecisions: ["approve", "deny"],
      },
    },
    signal,
  );
  const approval = adapter.sentMessages[0].text;
  assert.match(approval, /host\.test:443/);
  const key = approval.match(/\/timer ok (\w+)/)![1];
  assert.throws(() => ui.resolve({ ...job.destination, actor: "fake" }, "ok", key, ""));
  await ui.resolve(job.destination, "ok", key, "");
  assert.throws(() => ui.resolve(job.destination, "ok", key, ""));
  assert.deepEqual(client.resolvedApprovals, [{ approvalKey: "id", decision: "approve" }]);
  await ui.offer(
    adapter,
    run,
    client,
    {
      type: "input.requested",
      ...ids,
      request: {
        ...ids,
        adapterRequestId: "questions",
        itemId: "item",
        questions: ["format", "style"].map((id) => ({
          id,
          question: id,
          isOther: false,
          isSecret: false,
          options: [{ label: "short" }, { label: "detailed" }],
        })),
      },
    },
    signal,
  );
  const ref = adapter.sentMessages[1].text.match(/\/timer answer (\w+)/)![1];
  assert.throws(() => ui.resolve(job.destination, "answer", ref, "1"));
  valid = false;
  assert.throws(() => ui.resolve(job.destination, "answer", ref, "1 2"));
  valid = true;
  await ui.resolve(job.destination, "answer", ref, "1，2");
  assert.deepEqual(JSON.parse(JSON.stringify(response)), {
    answers: { format: { answers: ["short"] }, style: { answers: ["detailed"] } },
  });
});

test("quoted changes require confirmation and clarification retains the original trusted clock", () => {
  const store = new ReminderStore(":memory:");
  try {
    const manager = new ReminderManager(store, () => anchor + 30000);
    const request = { ...actor("quoted"), quoted: true, acceptedAt: anchor + 30000, priorAt: anchor };
    const draft = manager.manage(request, {
      action: "create",
      kind: "after",
      seconds: 180,
      anchor: "prior",
      instruction: "喝水",
    });
    assert.equal(store.list().length, 0);
    manager.confirm(actor("ok"), draft.confirmation!);
    assert.equal(store.list()[0].next, anchor + 180000);
  } finally {
    store.close();
  }
});

test("the live timer wakes for a newly added task with no new inbound event", async (t) => {
  const store = new ReminderStore(":memory:");
  const job = task();
  let delivered!: (s: string) => void;
  const done = new Promise<string>((r) => {
    delivered = r;
  });
  const client = new MockCodexAdapter();
  client.run = async function* (sessionId) {
    const turnId = "live";
    yield { type: "turn.started", sessionId, turnId };
    yield { type: "assistant.completed", text: "reminder from model", sessionId, turnId };
    yield { type: "turn.completed", sessionId, turnId };
  };
  const engine = new ReminderEngine({
    store,
    scheduler: new LimitedTurnScheduler(1),
    emptyDir: process.cwd(),
    now: Date.now,
    authorize: () => true,
    client: () => client,
    pages: (_, text) => [text],
    report: () => {},
    async send(run, check) {
      check();
      delivered(run.pages[run.page]);
      return { messageId: "id", serverMessageId: "ack", channelId: "wx", deliveredAt: new Date().toISOString() };
    },
  });
  const failure = setTimeout(() => delivered("timeout"), 2500);
  t.after(async () => {
    clearTimeout(failure);
    await engine.stop();
    store.close();
  });
  engine.start();
  const at = Date.now() + 60;
  store.save({ ...job, updated: Date.now(), rule: { kind: "once", at }, next: at });
  engine.wake();
  assert.equal(await done, "reminder from model");
  await engine.drain();
  assert.ok(Date.now() >= at);
  assert.equal(store.recent(job.id).length, 1);
  assert.equal(store.recent(job.id)[0].state, "sent");
});
