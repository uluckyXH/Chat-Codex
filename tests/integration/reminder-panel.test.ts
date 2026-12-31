import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ChannelActions } from "../../src/cli/actions/channel-actions.js";
import { LauncherActions } from "../../src/cli/actions/launcher-actions.js";
import { reminderFile } from "../../src/cli/actions/reminder-actions.js";
import { GroupAccessService } from "../../src/group-access/service.js";
import { buildRouteKey } from "../../src/protocol/channel.js";
import { ReminderStore, type Job } from "../../src/reminders/store.js";
import { FileStateStore } from "../../src/state/file-state-store.js";
import { ChannelConfigStore } from "../../src/state/channel-config-store.js";

function fixture(t: TestContext, group = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-reminder-panel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bridgeDir = path.join(root, "state", "bridge");
  const channels = new ChannelActions({ configStore: new ChannelConfigStore({ bridgeDir }), env: {} });
  const launcher = new LauncherActions({
    adapterMode: "app-server", cwd: root, policy: { permissionMode: "approval" },
  }, { unboundRoutePolicy: "auto_new" }, channels);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const accountId = "test";
  const wx = { accountId, savedAt: at, token: "fixture-secret", baseUrl: "https://example.invalid" };
  const record = group ? channels.registerFeishuBot({ accountId, appId: "cli_demo", appSecret: "fixture-secret" }, "state-local")
    : channels.registerWeixinAccount(wx);
  if (group) channels.setChannelGroupEnabled(record.id, true);
  const conversationKind = group ? "group" : "direct";
  const actor = group ? "ou_admin" : "peer";
  const conversationId = group ? "oc_demo" : actor;
  const route = { channelId: record.id, accountId, conversationId, conversationKind } as const;
  const routeKey = buildRouteKey(route);
  const state = new FileStateStore({ rootDir: bridgeDir });
  state.recordRouteMessage({
    id: "fixture-message", routeKey, channelId: record.id, accountId, timestamp: at,
    sender: { id: actor }, conversation: { id: conversationId, kind: conversationKind },
  });
  const trusted = state.trustRoute({
    ...route, routeKey, trustedAt: at, trustedBySenderId: actor, trustMethod: "pairing_code",
    createdAt: at, updatedAt: at, displayName: group ? "开发组" : "小黄",
  });
  if (group) {
    const release = state.acquireGroupAccessWriter();
    try { new GroupAccessService({ state }).ensureForTrustedRoute(trusted); } finally { release(); }
  }
  const login = channels.createRuntimeAdapter(record).reminderIdentity!(accountId)!;
  assert.ok(login);
  const first = now + 3600_000;
  const job: Job = {
    id: "fixture-1", revision: 1, instruction: "每周核对报告", updated: now, zone: "Asia/Shanghai",
    rule: { kind: "interval", first, period: 60_000 }, status: "active", next: first,
    destination: { channelId: record.id, conversationId, accountId, actor, kind: conversationKind, routeKey,
      login, pairing: at, platform: group ? "feishu" : "weixin" },
  };
  const file = reminderFile(bridgeDir);
  const db = (action: (store: ReminderStore) => void) => {
    const store = new ReminderStore(file);
    try { action(store); } finally { store.close(); }
  };
  return { file, launcher, panel: launcher.reminderPanel(), job, channels, db, state, wx, first };
}

test("launcher reads without creating a database, executing overdue jobs, or exposing login data", t => {
  const f = fixture(t);
  assert.deepEqual(f.panel.list(), []);
  assert.equal(fs.existsSync(f.file), false);
  f.db(store => store.save({ ...f.job, next: Date.now() - 5000 }));
  const before = fs.readFileSync(f.file);
  const rows = f.panel.list();
  assert.equal(rows[0].chat, "小黄");
  assert.equal(rows[0].rule, "每 1 分钟");
  assert.equal(rows[0].status, "active");
  assert.doesNotMatch(JSON.stringify(rows), new RegExp("fixture-secret|" + f.job.destination.login));
  assert.deepEqual(f.panel.history(f.job.id, 0), { rows: [], more: false });
  assert.deepEqual(fs.readFileSync(f.file), before);
});

test("offline skip, pause, resume, cancel and undo persist across launches without a scheduler", t => {
  const f = fixture(t);
  f.db(store => store.save(f.job));
  const current = () => f.launcher.reminderPanel().list()[0];
  const first = current();
  assert.equal(f.panel.apply(first, "skip"), "已跳过一次");
  assert.equal(current().skipDue, f.first + 60_000);
  assert.match(f.panel.apply(first, "pause"), /已变化/);
  assert.equal(f.panel.apply(current(), "pause"), "已暂停");
  assert.equal(current().status, "paused");
  assert.equal(current().skipDue, undefined);
  assert.equal(f.panel.apply(current(), "resume"), "已恢复");
  assert.equal(f.panel.apply(current(), "cancel"), "已取消");
  assert.equal(f.panel.list().length, 0);
  const cancelled = f.panel.list(true)[0];
  assert.equal(cancelled.undo, true);
  assert.equal(f.panel.apply(cancelled, "undo"), "已撤销取消");
  assert.equal(current().status, "active");
  assert.equal(current().revision, 6);
});

test("stale skip cannot accidentally skip a later occurrence after another process has claimed the displayed one", t => {
  const f = fixture(t);
  f.db(store => store.save(f.job));
  const first = f.panel.list()[0];
  f.db(store => assert.equal(store.claim(f.first)?.due, f.first));
  assert.match(f.panel.apply(first, "skip"), /执行时间已变化/);
  assert.equal(f.panel.list()[0].skipDue, f.first + 60_000);
});

test("a launcher queues only unacknowledged pages, never re-runs the model and paginates history", t => {
  const f = fixture(t);
  const now = Date.now();
  const first = now - 10 * 60_000;
  f.db(store => {
    store.save({ ...f.job, next: first, rule: { kind: "interval", first, period: 60_000 } });
    for (let n = 0; n <= 10; n++) {
      const run = store.claim(first + n * 60_000)!;
      run.pages = ["saved-private-body", "remaining"];
      run.page = 1;
      run.state = n === 10 ? "unknown" : "sent";
      run.dispatchedAt = run.due + 500;
      store.update(run, "running");
    }
  });
  const current = f.panel.list()[0];
  const history = f.panel.history(current.id, 0);
  assert.ok(current.retry);
  assert.equal(history.rows.length, 10);
  assert.equal(history.more, true);
  assert.match(history.rows[0].result, /待核实/);
  assert.ok(history.rows[0].dispatched);
  assert.doesNotMatch(JSON.stringify(history), /saved-private-body/);
  assert.equal(f.panel.history(current.id, 1).rows.length, 1);
  assert.match(f.panel.apply(current, "retry"), /排队/);
  assert.equal(f.panel.list()[0].retry, undefined);
  assert.match(f.panel.apply(current, "retry"), /没有可补发/);
  f.db(store => {
    const run = store.claim(Date.now() + 1000)!;
    assert.equal(run.state, "sending");
    assert.equal(run.id, current.retry);
    assert.equal(run.page, 1);
    assert.equal(run.pages[run.page], "remaining");
  });
});

test("offline activation rechecks pairing and credentials, but a local user can always stop delivery", t => {
  for (const change of ["account", "pairing", "channel"]) {
    const f = fixture(t);
    f.db(store => store.save(f.job));
    assert.equal(f.panel.apply(f.panel.list()[0], "pause"), "已暂停");
    if (change === "account") f.channels.registerWeixinAccount({ ...f.wx, token: "changed" });
    if (change === "pairing") f.state.revokeRouteTrust(f.job.destination.routeKey);
    if (change === "channel") f.channels.setChannelEnabled(f.job.destination.channelId, false);
    const item = f.panel.list()[0];
    assert.match(f.panel.apply(item, "resume"), /权限已变化/);
    assert.equal(f.panel.apply(item, "cancel"), "已取消");
    assert.match(f.panel.apply(f.panel.list(true)[0], "undo"), /权限已变化/);
  }
});

test("launcher validates the original Feishu group manager and group switch when resuming", t => {
  const f = fixture(t, true);
  f.db(store => store.save({ ...f.job, status: "paused" }));
  assert.equal(f.panel.list()[0].chat, "开发组");
  assert.equal(f.panel.apply(f.panel.list()[0], "resume"), "已恢复");
  assert.equal(f.panel.apply(f.panel.list()[0], "pause"), "已暂停");
  f.channels.setChannelGroupEnabled(f.job.destination.channelId, false);
  assert.match(f.panel.apply(f.panel.list()[0], "resume"), /权限已变化/);
  f.channels.setChannelGroupEnabled(f.job.destination.channelId, true);
  f.launcher.updateGroupManagement(f.job.destination.routeKey, { action: "transfer", target: "ou_new_owner" });
  assert.match(f.panel.apply(f.panel.list()[0], "resume"), /权限已变化/);
});
