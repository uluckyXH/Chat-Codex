import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { nextTime, readRule, localTime } from "../../src/reminders/calendar.js";
import { ownerKey, ReminderStore, type Job } from "../../src/reminders/store.js";
import { ReminderCommands } from "../../src/reminders/commands.js";
import { ReminderManager, type Actor } from "../../src/reminders/manager.js";
import { ReminderEngine, resend, type EngineOptions } from "../../src/reminders/engine.js";
import { scheduledPrompt } from "../../src/reminders/execute.js";
import { createdNotice } from "../../src/reminders/presentation.js";
import { controlCard, reminderCard } from "../../src/channels/feishu/feishu-action-card.js";
import { TimerGuide } from "../../src/reminders/legacy.js";
import { ChannelDeliveryUnknownError } from "../../src/protocol/channel.js";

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
  assert.equal(when({ kind: "interval", seconds: 1 }), "2026-12-14T14:20:01");
  assert.equal(when({ kind: "interval", seconds: 30 }), "2026-12-14T14:20:30");
  assert.throws(() => when({ kind: "interval", seconds: 0 }));
  assert.throws(() => when({ kind: "monthly", day: 31, time: "09:00" }));
});

test("timer layouts use the job's local day and keep task text out of Feishu Markdown", () => {
  const instruction = "**检查**\n<at id=all></at>";
  const condition = "[通知条件](https://example.invalid)";
  const job = { ...task(), cwd: "/workspace", zone: "America/Los_Angeles", instruction, condition };
  const setup = createdNotice(job);
  assert.match(setup.text, /2026-12-13 周日 22:20:00/);
  assert.match(setup.text, /▸ 通知条件/);
  const card = controlCard({ ...setup, body: setup.text, labels: [], invoke: () => undefined }, "test");
  const body = JSON.stringify(card.body);
  assert.ok(body.includes(JSON.stringify({ tag: "plain_text", content: instruction })));
  assert.ok(body.includes(JSON.stringify({ tag: "plain_text", content: condition })));
  assert.ok(!body.includes("/workspace"));
  const notice = reminderCard(instruction, { ref: "test", recurring: false });
  assert.ok(!("header" in notice));
  assert.ok(JSON.stringify(notice.body).includes(JSON.stringify({ tag: "plain_text", content: instruction })));
  assert.doesNotMatch(JSON.stringify(notice), /example.invalid|\/workspace|Chat-Codex|计划时间/);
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
  assert.equal(b.nextWake(), anchor);
  assert.equal(a.claim(anchor - 1), undefined);
  const run = a.claim(anchor)!;
  assert.equal(run.state, "running");
  assert.equal(b.nextWake(), anchor + 120000);
  assert.equal(b.claim(anchor), undefined);
  assert.equal(b.claim(anchor + 120001), undefined);
  assert.equal(b.run(run.id)?.state, "unknown");
  assert.equal(a.nextWake(), undefined);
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

test("offline recurrence collapses missed slots but live occurrences can overlap", () => {
  const db = new ReminderStore(":memory:");
  try {
    db.save({ ...task(), rule: { kind: "interval", first: anchor, period: 3600000 } });
    const now = anchor + 3 * 3600000 + 200;
    db.skipOffline(now, "resume");
    const missed = db.claim(now)!;
    assert.equal(missed.state, "sending");
    assert.equal(missed.missed?.count, 4);
    assert.equal(db.get("job")!.next, anchor + 4 * 3600000);
    db.update({ ...missed, state: "missed" }, "sending");
    const first = db.claim(anchor + 4 * 3600000)!;
    db.renew(first, anchor + 5 * 3600000);
    const second = db.claim(anchor + 5 * 3600000)!;
    assert.equal(first.state, "running");
    assert.equal(second.state, "running");
    assert.notEqual(first.id, second.id);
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
    assert.match(first.message, /2026-12-15 周二 17:45/);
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

test("one input can commit many jobs and revisions, and each call replays its own result", (t) => {
  const db = new ReminderStore(":memory:");
  t.after(() => db.close());
  const saved: string[] = [];
  const manager = new ReminderManager(
    db,
    () => anchor,
    (_, action) => saved.push(action),
  );
  const user = { ...actor("one-message"), inputToken: "original-exchange" };
  const first = manager.manage(user, create, "call-A");
  const second = manager.manage(user, { ...create, instruction: "提醒开会" }, "call-B");
  assert.notEqual(first.ref, second.ref);
  assert.match(manager.manage(user, { action: "list" }).message, /提醒开会/);
  const edit = { action: "replace", id: first.ref, revision: 1, instruction: "调整标题" };
  const edited = manager.manage(user, edit, "call-C");
  assert.equal(edited.version, 2);
  assert.throws(() => manager.manage(user, edit, "stale"), /已更新/);
  assert.throws(() => manager.manage(user, { ...edit, instruction: "different" }, "call-C"), /同一调用的参数已变化/);
  assert.equal(manager.manage(user, { action: "pause", id: first.ref, revision: 2 }, "call-D").version, 3);
  assert.equal(manager.manage(user, { action: "cancel", id: second.ref, revision: 1 }, "call-E").version, 2);
  assert.deepEqual(manager.manage(user, edit, "call-C"), { ...edited, duplicate: true });
  assert.deepEqual(manager.manage(user, create, "call-A"), { ...first, duplicate: true });
  assert.throws(
    () =>
      manager.manage({ ...user, inputToken: "another-delivery" }, { ...create, instruction: "不能执行" }, "other-call"),
    /已经处理/,
  );
  assert.deepEqual(saved, ["create", "create", "replace", "pause", "cancel"]);
  assert.equal(db.get(first.ref!)!.status, "paused");
  assert.equal(db.get(second.ref!)!.status, "cancelled");
  const replay = db.receipt(ownerKey(user.destination), user.requestId)!;
  assert.match(replay.message, /5 次定时操作/);
  assert.doesNotMatch(JSON.stringify(replay), /original-exchange|call-A/);
});

test("adapters without a call ID deduplicate matching payloads, not sibling changes", (t) => {
  const db = new ReminderStore(":memory:");
  t.after(() => db.close());
  const manager = new ReminderManager(db, () => anchor);
  const user = actor("same");
  const one = manager.manage(user, create);
  const two = manager.manage(user, { ...create, instruction: "第二项" });
  const repeat = manager.manage(user, {
    days: [2],
    time: "17:45",
    kind: "weekly",
    instruction: "填工时",
    action: "create",
  });
  assert.ok(repeat.duplicate);
  assert.equal(repeat.ref, one.ref);
  assert.notEqual(two.ref, one.ref);
  assert.equal(db.list().length, 2);
});

test("content-only changes keep the interval, next occurrence, exception and paused state", (t) => {
  const db = new ReminderStore(":memory:");
  t.after(() => db.close());
  let now = anchor;
  const manager = new ReminderManager(db, () => now);
  const user = actor("one");
  const { ref: id } = manager.manage(user, {
    action: "create",
    mode: "work",
    instruction: "例行检查",
    kind: "interval",
    seconds: 300,
  });
  manager.manage(user, { action: "snooze", id, revision: 1, seconds: 90 });
  manager.manage(user, { action: "pause", id, revision: 2 });
  const before = db.get(id!)!;
  now += 4000;
  const change = { action: "replace", id, revision: 3, instruction: "内容变了", condition: "有变化才通知" };
  assert.throws(() => manager.manage(user, { ...change, seconds: 30 }), /时间规则/);
  assert.throws(() => manager.manage(user, { action: "replace", id, revision: 3 }), /修改的内容/);
  const result = manager.manage(user, change);
  assert.equal(result.version, 4);
  assert.deepEqual(db.get(id!), {
    ...before,
    revision: 4,
    instruction: change.instruction,
    condition: change.condition,
    updated: now,
  });
});

test("direct work is active on the first request and repeated deliveries cannot create a second job", () => {
  const db = new ReminderStore(":memory:");
  const m = new ReminderManager(db, () => anchor);
  try {
    const user = actor("message");
    const work = { ...create, mode: "work", instruction: "联网检查服务公告", condition: "有更新才通知" };
    assert.throws(() => m.manage({ ...user, canManage: false }, work));
    assert.throws(() => m.manage(user, { ...work, cwd: "/other" }));
    const receipt = m.manage(user, work);
    assert.ok(!("confirmation" in receipt));
    assert.match(receipt.message, /^【Chat-Codex · 已设置】/);
    const job = db.get(receipt.ref!)!;
    assert.equal(job.status, "active");
    assert.equal(job.cwd, user.cwd);
    assert.equal(job.boundWork, true);
    assert.equal(job.condition, work.condition);
    assert.equal(m.manage(user, work).ref, receipt.ref);
    const repeated = m.manage(actor("another-message"), work);
    assert.equal(repeated.ref, receipt.ref);
    assert.match(repeated.message, /已有相同任务/);
    assert.deepEqual(db.list(), [job]);
  } finally {
    db.close();
  }
});

function groupActor(requestId: string): Actor {
  const user = actor(requestId);
  user.destination = {
    ...user.destination,
    platform: "feishu",
    channelId: "feishu",
    kind: "group",
    routeKey: "feishu:bot:group:oc_team",
    conversationId: "oc_team",
    actor: "ou_admin",
  };
  return user;
}

for (const mode of ["reminder", "work"]) {
  test(`an authorized group ${mode} activates once and stays scoped to its owner and original chat`, () => {
    const db = new ReminderStore(":memory:");
    const m = new ReminderManager(db, () => anchor);
    try {
      const admin = groupActor("group-create");
      const request = { ...create, mode, instruction: "提醒本群提交周报" };
      assert.throws(() => m.manage({ ...admin, canManage: false }, request));
      assert.throws(() => m.manage(admin, { ...request, conversationId: "oc_elsewhere" }));
      const receipt = m.manage(admin, request);
      assert.ok(!("confirmation" in receipt));
      assert.match(receipt.message, /已设置[\s\S]*本群/);
      assert.doesNotMatch(receipt.message, /\/timer confirm|尚未生效/);
      const job = db.get(receipt.ref!)!;
      assert.equal(job.status, "active");
      assert.equal(job.boundWork, mode === "work" ? true : undefined);
      assert.equal(job.cwd, mode === "work" ? admin.cwd : undefined);
      assert.deepEqual(job.destination, admin.destination);
      assert.equal(m.manage(admin, request).ref, job.id);
      const other = groupActor("other");
      other.destination.actor = "ou_other";
      assert.deepEqual(m.list(other), []);
      assert.throws(() => m.manage(other, { action: "cancel", id: job.id, revision: 1 }));
      const duplicate = m.manage(groupActor("second-message"), request);
      assert.equal(duplicate.ref, job.id);
      assert.match(duplicate.message, /已有相同任务/);
      assert.deepEqual(db.list(), [job]);
    } finally {
      db.close();
    }
  });
}

for (const owner of [actor, groupActor])
  for (const mode of ["reminder", "work"]) {
    test(`${owner("scope").destination.kind} ${mode} changes take effect with one authorized request each`, () => {
      const db = new ReminderStore(":memory:");
      const changes: string[] = [];
      const manager = new ReminderManager(
        db,
        () => anchor,
        (_, op) => changes.push(op),
      );
      try {
        const first = manager.manage(owner("create"), { ...create, mode });
        const id = first.ref!;
        const update = (action: string, args: Record<string, unknown> = {}) => {
          const revision = db.get(id)!.revision;
          const payload = { ...args, action, id, revision };
          const user = owner("request-" + revision);
          const result = manager.manage(user, payload);
          assert.equal(result.version, revision + 1);
          assert.equal(result.ref, id);
          assert.doesNotMatch(result.message, /尚未生效|\/timer confirm|\/timer discard/);
          assert.ok(manager.manage(user, payload).duplicate);
          assert.throws(() => manager.manage(owner("stale-" + revision), payload), /已更新/);
          return db.get(id)!;
        };
        const replacement = update("replace", { ...create, mode, time: "18:00", instruction: "写总结" });
        assert.equal(replacement.instruction, "写总结");
        assert.equal(localTime(replacement.next!, zone), "2026-12-15T18:00:00");
        assert.equal(update("move_once", { kind: "after", seconds: 30 }).extra, anchor + 30000);
        assert.equal(update("skip").extra, undefined);
        assert.equal(update("snooze", { seconds: 10 }).extra, anchor + 10000);
        assert.equal(update("pause").status, "paused");
        assert.equal(update("resume").status, "active");
        assert.equal(update("cancel").status, "cancelled");
        const restored = update("undo");
        assert.equal(restored.status, "active");
        assert.equal(restored.cwd, mode === "work" ? "/project" : undefined);
        assert.equal(restored.boundWork, mode === "work" ? true : undefined);
        assert.deepEqual(changes, [
          "create",
          "replace",
          "move_once",
          "skip",
          "snooze",
          "pause",
          "resume",
          "cancel",
          "undo",
        ]);
        assert.doesNotMatch(new ReminderCommands(manager).list(owner("list")), /待确认|\/timer confirm/);
      } finally {
        db.close();
      }
    });
  }

test("similar requests with different deadlines are not merged", () => {
  const db = new ReminderStore(":memory:");
  try {
    const manager = new ReminderManager(db, () => anchor);
    const args = { action: "create", kind: "after", instruction: "检查项目", seconds: 30 };
    const first = manager.manage(actor("first"), args);
    const second = manager.manage(actor("second"), { ...args, seconds: 31 });
    assert.notEqual(first.ref, second.ref);
    assert.equal(db.list().length, 2);
  } finally {
    db.close();
  }
});

test("an obsolete draft receipt never authorizes a change, even when the original inbound is replayed", () => {
  const db = new ReminderStore(":memory:");
  try {
    const user = actor("legacy");
    const manager = new ReminderManager(db, () => anchor);
    const menu = new ReminderCommands(manager);
    db.writeOnce(ownerKey(user.destination), user.requestId, anchor, () => ({
      message: "/timer confirm old",
      confirmation: "old",
    }));
    const replay = manager.manage(user, create);
    assert.ok(replay.duplicate);
    assert.match(replay.message, /旧版.*已停用/);
    assert.doesNotMatch(replay.message, /\/timer confirm/);
    assert.match(menu.run(actor("old-command"), ["confirm", "old"])!.message, /已停用/);
    assert.equal(db.list().length, 0);
    assert.ok(manager.manage(actor("fresh"), create).ref);
  } finally {
    db.close();
  }
});

test("editing a legacy schedule does not move projects or upgrade read-only authority", () => {
  const db = new ReminderStore(":memory:");
  try {
    const user = actor("edit");
    const manager = new ReminderManager(db, () => anchor);
    db.save({ ...task(), cwd: "/original" });
    const r = manager.manage(user, { ...create, action: "replace", mode: "work", id: "job", revision: 1 });
    const job = db.get(r.ref!)!;
    assert.equal(job.cwd, "/original");
    assert.equal(job.boundWork, undefined);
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
    authorize: () => true,
    async inChat(run, signal, checkpoint) {
      signal.throwIfAborted();
      calls.push(scheduledPrompt(run));
      run.thread = "thread";
      run.turn = "turn-" + calls.length;
      checkpoint();
      return run.job.condition
        ? JSON.stringify({ status: calls.length === 1 ? "notify" : "unchanged", summary: "checked" })
        : "answer " + calls.length;
    },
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

test("empty and future-only polls stay read-only and wake exactly on the next due time", async (t) => {
  const f = clockTest(t);
  await f.tick();
  const transaction = t.mock.method(f.store, "atomic");
  await f.tick(5000);
  const at = anchor + 60500;
  f.store.save({ ...task(), next: at, rule: { kind: "once", at } });
  for (let n = 0; n < 11; n++) await f.tick(5000);
  await f.tick(499);
  assert.equal(transaction.mock.callCount(), 0);
  assert.equal(f.calls.length, 0);
  await f.tick(1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.pages, ["answer", "1"]);
  assert.equal(f.store.nextWake(), undefined);
});

test("one wake handles simultaneous completions without dropping or merging due inputs", async (t) => {
  const f = clockTest(t, { pages: (_, text) => [text] });
  const names = Array.from({ length: 150 }, (_, i) => "task-" + i);
  for (const name of names) f.store.save({ ...task(), id: name, instruction: name });
  const polls = t.mock.method(f.engine, "wake");
  await f.tick();
  assert.deepEqual(
    f.calls.map((text) => text.split("\n").at(-1)),
    names,
  );
  assert.deepEqual(
    f.pages,
    names.map((_, i) => "answer " + (i + 1)),
  );
  assert.ok(polls.mock.callCount() < names.length, "completion checks should be shared");
  assert.ok(names.every((id) => f.store.recent(id)[0].state === "sent"));
  assert.equal(f.store.nextWake(), undefined);
});

test("idle checks still recover an expired lease without resubmitting or rereading a saved result", async (t) => {
  const f = clockTest(t);
  f.store.save(task());
  const started = f.store.claim(anchor)!;
  await f.tick();
  await f.tick(119999);
  assert.equal(f.store.run(started.id)?.state, "running");
  await f.tick(1);
  assert.equal(f.store.run(started.id)?.state, "unknown");
  assert.equal(f.calls.length, 0);
  assert.equal(f.pages.length, 0);
});

test("every due time starts a separate Codex turn and delivers only its final result", async (t) => {
  const { store, tick, calls, pages } = clockTest(t);
  const job = task();
  job.rule = { kind: "interval", first: anchor, period: 900000 };
  store.save(job);
  await tick();
  await tick(900000);
  assert.deepEqual(pages, ["answer", "1", "answer", "2"]);
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0],
    [
      "This is a scheduled task.",
      "",
      "Scheduled for: 2026-12-14 14:20:00 Monday",
      "Dispatched at: 2026-12-14 14:20:00 Monday",
      "Timezone: Asia/Shanghai",
      "",
      job.instruction,
    ].join("\n"),
  );
  assert.doesNotMatch(calls.join(""), /peer|bot|wx/);
  assert.deepEqual(
    store.recent("job").map((r) => [r.state, r.turn, r.receipts.length]),
    [
      ["sent", "turn-2", 2],
      ["sent", "turn-1", 2],
    ],
  );
});

test("unknown delivery never retries on its own and a single manual action retries only the missing page", async (t) => {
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
  fail = false;
  const menu = new ReminderCommands(new ReminderManager(store, () => anchor));
  assert.match(menu.list(actor("list")), /补发可能重复/);
  const retry = ["retry", run.id];
  const foreign = actor("other");
  foreign.destination.actor = "other";
  assert.throws(() => menu.run(foreign, retry));
  assert.match(menu.run(actor("retry"), retry)!.message, /已安排补发/);
  assert.match(menu.run(actor("retry"), retry)!.message, /已安排补发/);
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
    async inChat() {
      throw Error("secret");
    },
  });
  b.store.save(task());
  await b.tick();
  assert.deepEqual(b.pages, []);
  assert.equal(b.store.recent("job")[0].state, "failed");
  assert.doesNotMatch(b.store.recent("job")[0].note!, /secret/);
});

test("recheck pairing inside a delayed send", async (t) => {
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
  assert.match(calls[1], /Previous result:\nchecked/);
  assert.deepEqual(pages, ["checked"]);
  assert.equal(store.recent("job")[0].state, "quiet");
});

test("guide is reserved exactly once per thread and Codex home, even across new handles", (t) => {
  const store = new ReminderStore(":memory:");
  t.after(() => store.close());
  const guide = new TimerGuide(store, "home");
  const another = new TimerGuide(store, "home");
  assert.ok(guide.reserve("thread", "first"));
  assert.equal(another.reserve("thread", "second"), false);
  guide.resolve("thread", "first", false);
  assert.ok(another.reserve("thread", "second"));
  another.resolve("thread", "second", true);
  assert.equal(guide.reserve("thread", "again"), false);
  assert.ok(new TimerGuide(store, "different").reserve("thread", "first"));
  guide.register("new");
  guide.reset("new");
  assert.equal(guide.reserve("new", "first"), false);
});

test("a clarified duration is committed immediately and retains the original trusted clock", () => {
  const store = new ReminderStore(":memory:");
  try {
    const manager = new ReminderManager(store, () => anchor + 30000);
    const request = { ...actor("clarified"), acceptedAt: anchor + 30000, priorAt: anchor };
    const saved = manager.manage(request, {
      action: "create",
      kind: "after",
      seconds: 180,
      anchor: "prior",
      instruction: "喝水",
    });
    assert.equal(store.list().length, 1);
    assert.ok(saved.ref);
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
  const engine = new ReminderEngine({
    store,
    now: Date.now,
    authorize: () => true,
    inChat: async () => "reminder from model",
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

test("suspend skips even a short overdue occurrence, summarizes a long outage and stays anchored", async (t) => {
  let mono = 0;
  const f = clockTest(t, { monotonicNow: () => mono, pages: (_, text) => [text] });
  const first = anchor + 30000;
  f.store.save({ ...task(), next: first, rule: { kind: "interval", first, period: 30000 } });
  await f.tick();
  await f.tick(3_600_005);
  assert.equal(f.calls.length, 0);
  assert.equal(f.pages.length, 1);
  assert.match(f.pages[0], /错过 120 次/);
  assert.match(f.pages[0], /下次执行  2026-12-14 15:20:30/);
  assert.equal(f.store.recent("job")[0].state, "missed");
  assert.equal(f.store.get("job")!.next, anchor + 3_630_000);
  await f.tick();
  assert.equal(f.pages.length, 1);
  mono += 29995;
  await f.tick(29995);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /Scheduled for: 2026-12-14 15:20:30 Monday/);
});

test("clock rollback never duplicates an occurrence, small live drift still submits with the actual time", async (t) => {
  const f = clockTest(t);
  f.store.save({ ...task(), next: anchor + 5000, rule: { kind: "once", at: anchor + 5000 } });
  await f.tick();
  await f.tick(8000);
  await f.tick(-8000);
  await f.tick(8000);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /Scheduled for: .*14:20:05 Monday\nDispatched at: .*14:20:08 Monday/);
});

test("the same task can fire again while an earlier 20-minute operation remains active", async (t) => {
  let now = anchor;
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const paused = new Promise<void>((r) => {
    release = r;
  });
  const f = clockTest(t, {
    now: () => now,
    async inChat(run, signal, checkpoint) {
      signals.push(signal);
      run.thread = "one";
      run.turn = "busy";
      checkpoint();
      if (run.due !== anchor) return null;
      await paused;
      return "done";
    },
  });
  f.store.save({ ...task(), rule: { kind: "interval", first: anchor, period: 600000 } });
  try {
    f.engine.start();
    now += 20 * 60000;
    f.engine.wake();
    assert.equal(signals.length, 3);
    assert.ok(signals.every((signal) => !signal.aborted));
  } finally {
    release();
    await f.engine.drain();
  }
  assert.deepEqual(
    f.store.recent("job").map((r) => r.state),
    ["submitted", "submitted", "sent"],
  );
  assert.deepEqual(f.pages, ["done"]);
});

test("a cold start never replaces a saved result with a missed notice", async (t) => {
  const f = clockTest(t);
  f.store.save(task());
  const run = f.store.claim(anchor)!;
  f.store.update({ ...run, state: "ready", pages: ["saved answer"] }, "running", anchor);
  await f.tick(18000000);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.pages, ["saved answer"]);
  assert.equal(f.store.run(run.id)?.state, "sent");
});

test("calendar recovery keeps weekday and timezone, including daylight saving", () => {
  const db = new ReminderStore(":memory:");
  try {
    const zone = "America/New_York";
    const due = Date.parse("2027-03-07T14:00:00Z");
    db.save({ ...task(), zone, next: due, rule: { kind: "calendar", time: "09:00", days: [7] } });
    db.skipOffline(due + 60000, "resume");
    const next = db.get("job")!.next!;
    assert.equal(new Date(next).toISOString(), "2027-03-14T13:00:00.000Z");
    const r = db.claim(due + 60000)!;
    assert.equal(r.missed?.next, next);
    assert.match(
      scheduledPrompt({ ...r, due: next }, next + 2000),
      /Scheduled for: 2027-03-14 09:00:00 Sunday\nDispatched at: 2027-03-14 09:00:02 Sunday/,
    );
  } finally {
    db.close();
  }
});

for (const includesPause of [true, false]) {
  test(`automatic wake detects a pause when monotonic time ${includesPause ? "includes" : "excludes"} it`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: anchor });
    const f = clockTest(t, {
      now: Date.now,
      monotonicNow: includesPause ? Date.now : () => 0,
      pages: (_, text) => [text],
    });
    const first = anchor + 30_000;
    f.store.save({ ...task(), next: first, rule: { kind: "interval", first, period: 30_000 } });
    f.engine.start();
    // Only this isolated test's clock moves. No inbound message or explicit wake.
    t.mock.timers.tick(95_000);
    await f.engine.drain();
    assert.deepEqual(f.calls, []);
    assert.equal(f.pages.length, 1);
    assert.match(f.pages[0], /错过 3 次/);
    assert.equal(f.store.get("job")!.next, anchor + 120_000);
  });
}

test("on waking exactly on a boundary only earlier slots are skipped", async (t) => {
  const f = clockTest(t, { monotonicNow: () => 0, pages: (_, text) => [text] });
  const first = anchor + 1000;
  f.store.save({ ...task(), next: first, rule: { kind: "interval", first, period: 1000 } });
  await f.tick();
  await f.tick(4000);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /Scheduled for: .*14:20:04 Monday/);
  assert.equal(f.pages.length, 2);
  assert.match(f.pages[0], /错过 3 次/);
  assert.equal(f.store.get("job")!.next, anchor + 5000);
});

test("previously queued slots and a later outage produce one missed notice per task", async (t) => {
  const f = clockTest(t, { pages: (_, text) => [text] });
  f.store.save({ ...task(), rule: { kind: "interval", first: anchor, period: 1000 } });
  for (let i = 0; i < 2; i++) {
    const run = f.store.claim(anchor + i * 1000)!;
    assert.equal(run.due, anchor + i * 1000);
    assert.ok(f.store.update({ ...run, state: "queued" }, "running", anchor + 9000));
  }
  await f.tick(4500);
  await f.tick();
  assert.deepEqual(f.calls, []);
  assert.equal(f.pages.length, 1);
  assert.match(f.pages[0], /错过 5 次/);
  assert.equal(f.store.get("job")!.next, anchor + 5000);
  assert.ok(f.store.recent("job").every((r) => r.state === "missed"));
});

test("an unconfirmed missed alert retries on a single explicit action and never starts Codex", async (t) => {
  const attempts: string[] = [];
  const f = clockTest(t, {
    pages: (_, text) => [text],
    async send(run, check) {
      check();
      attempts.push(run.pages[run.page]);
      if (attempts.length === 1) throw new ChannelDeliveryUnknownError("timeout");
      return { channelId: "wx", messageId: "client", serverMessageId: "server", deliveredAt: "" };
    },
  });
  f.store.save(task());
  await f.tick(500);
  await f.tick(500);
  const run = f.store.recent("job")[0];
  assert.equal(run.state, "unknown");
  assert.equal(attempts.length, 1);
  resend(f.store, run, anchor + 1000);
  await f.tick();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.match(attempts[1], /错过执行/);
  assert.equal(f.store.run(run.id)?.state, "missed");
  assert.deepEqual(f.calls, []);
});

test("a pause during a live request keeps its lease and warns only for later missed slots", async (t) => {
  let now = anchor;
  let liveSignal: AbortSignal | undefined;
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = clockTest(t, {
    now: () => now,
    monotonicNow: () => 0,
    pages: (_, text) => [text],
    async inChat(run, signal, checkpoint) {
      assert.equal(run.due, anchor);
      liveSignal = signal;
      run.thread = "main";
      run.turn = "busy";
      checkpoint();
      await held;
      return "原任务的结果";
    },
  });
  f.store.save({ ...task(), rule: { kind: "interval", first: anchor, period: 60_000 } });
  try {
    f.engine.start();
    now += 185_000;
    f.engine.wake();
    assert.equal(liveSignal?.aborted, false);
    assert.equal(f.store.recent("job")[1].state, "running");
    assert.equal(f.pages.length, 1);
    assert.match(f.pages[0], /错过 3 次/);
  } finally {
    finish();
    await f.engine.drain();
  }
  assert.equal(f.pages.length, 2);
  assert.equal(f.pages[1], "原任务的结果");
  assert.deepEqual(
    f.store.recent("job").map((run) => run.state),
    ["missed", "sent"],
  );
});
