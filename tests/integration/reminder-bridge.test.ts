import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Bridge } from "../../src/bridge/bridge.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type {
  CodexAdapter,
  CodexEvent,
  CodexRunOptions,
  CodexPromptInput,
  ReminderClientRole,
} from "../../src/codex/types.js";
import type { ChannelMessage, ChannelTarget, ReminderCardHandler, SendOptions } from "../../src/protocol/channel.js";
import { MemoryStateStore } from "../../src/state/memory-state-store.js";
import { ReminderStore } from "../../src/reminders/store.js";
import { FeishuAdapter } from "../../src/channels/feishu/feishu-adapter.js";
import { FakeFeishuTransportFactory, sampleFeishuTextEvent } from "../helpers/feishu-fakes.js";

const then = Date.parse("2026-12-14T09:00:00+08:00");
const date = new Date(then).toISOString();
const create = { action: "create", kind: "after", seconds: 180, instruction: "喝水" };
const reply = (disposition: string, text = "", remaining = "") => JSON.stringify({ disposition, text, remaining });

class Channel extends MockChannelAdapter {
  generation = "first";
  card?: ReminderCardHandler;
  reject = false;
  reminderIdentity() {
    return this.generation;
  }
  onReminderAction(handler: ReminderCardHandler) {
    this.card = handler;
  }
  override async sendText(target: ChannelTarget, text: string, options?: SendOptions) {
    options?.beforeSend?.();
    if (this.reject && options?.scheduled) throw Error("ret=-2");
    const result = await super.sendText(target, text, options);
    return { ...result, serverMessageId: "server-" + result.messageId };
  }
}

class Model extends MockCodexAdapter {
  roles: string[] = [];
  calls: Array<{ role: string; input: string }> = [];
  enabled = false;
  native = true;
  step: (role: string, opts: CodexRunOptions, input: string) => string = (role, o) => {
    if (role === "main" || role === "route") {
      assert.ok(o.reminders?.invoke(create).success);
      return role === "main" ? "model duplicate" : reply("handled");
    }
    assert.equal(o.reminders, undefined);
    return "到喝水时间啦";
  };
  enableReminderTool() {
    this.enabled = true;
  }
  hasReminderTool() {
    return this.enabled && this.native;
  }
  reminderClient(role: ReminderClientRole): CodexAdapter {
    this.roles.push(role);
    const client = new MockCodexAdapter();
    client.run = (id, input, opts) => this.respond(role, id, input, opts);
    return client;
  }
  override run(id: string, input: CodexPromptInput, opts?: CodexRunOptions) {
    return this.respond("main", id, input, opts);
  }
  async *respond(
    role: string,
    sessionId: string,
    input: CodexPromptInput,
    o: CodexRunOptions = {},
  ): AsyncIterable<CodexEvent> {
    this.calls.push({ role, input: String(input) });
    const scope = { sessionId, turnId: "t" + this.calls.length };
    yield { ...scope, type: "turn.started" };
    const text = this.step(role, o, String(input));
    yield { ...scope, type: "assistant.completed", text };
    yield { ...scope, type: "turn.completed" };
  }
}

async function fixture(t: TestContext, ask = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-timer-test-"));
  const file = path.join(dir, "reminders.sqlite");
  const routeKey = "wx:bot:direct:peer";
  const state = new MemoryStateStore();
  state.trustRoute({
    routeKey,
    accountId: "bot",
    channelId: "wx",
    conversationKind: "direct",
    conversationId: "peer",
    trustedBySenderId: "peer",
    trustedAt: date,
    trustMethod: "pairing_code",
    createdAt: date,
    updatedAt: date,
  });
  const channel = new Channel({ id: "wx", accountId: "bot" });
  const model = new Model();
  let now = then;
  let seq = 0;
  const options = {
    channel,
    codex: model,
    state,
    cwd: dir,
    progressMode: "silent" as const,
    reminders: { file, now: () => now, zone: "Asia/Shanghai" },
    ...(ask ? { unboundRoutePolicy: "ask" as const } : {}),
  };
  let bridge = new Bridge(options);
  await bridge.start();
  t.after(async () => {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const send = async (text: string, id = String(++seq)) => {
    const m: ChannelMessage = {
      channelId: "wx",
      accountId: "bot",
      routeKey,
      id,
      text,
      sender: { id: "peer" },
      timestamp: new Date(now).toISOString(),
      conversation: { kind: "direct", id: "peer" },
    };
    await bridge.handleMessage(m);
    await bridge.waitForIdle();
    return channel.sentMessages.at(-1)?.text ?? "";
  };
  return {
    channel,
    model,
    send,
    state,
    file,
    routeKey,
    overview: () => bridge.reminderOverview()!,
    panel: () => bridge.reminderPanel()!,
    async restart(delta = 0) {
      await bridge.stop();
      now += delta;
      bridge = new Bridge(options);
      await bridge.start();
      for (let i = 0; i < 60 && bridge.reminderOverview()?.some((j) => /正在执行|待发送|发送中/.test(j.last)); i++)
        await wait(5);
    },
  };
}

test("trusted ordinary chat uses host receipts, then executes without route memory after restart", async (t) => {
  const f = await fixture(t);
  const response = await f.send("过一小会记得叫我喝水", "request");
  assert.match(response, /已设置.*\n喝水\n.*09:03/);
  assert.doesNotMatch(response, /duplicate/);
  await f.send("重复入站", "request");
  assert.equal(f.model.calls.length, 1);
  assert.equal(f.overview().length, 1);
  await f.restart(180000);
  assert.deepEqual(f.model.roles, ["reminder"]);
  const page = f.channel.sentMessages.at(-1)!;
  assert.equal(page.text, "到喝水时间啦");
  assert.equal(page.target.context, undefined);
  assert.equal(page.target.routeKey, f.routeKey);
  assert.ok(page.options?.scheduled?.uuid);
  assert.doesNotMatch(f.model.calls[1].input, /peer|bot|routeKey/);
  await f.restart();
  assert.equal(f.model.calls.length, 2);
  assert.match(await f.send("/timer"), /平台已受理/);
});

test("unbound clarification persists in scope, old ordinary chat passes exactly once, compound forwards only the rest", async (t) => {
  const f = await fixture(t, true);
  f.model.step = () => reply("clarify", "几点？");
  assert.equal(await f.send("替我记个事"), "几点？");
  await f.restart();
  f.model.step = (_, o, input) => {
    assert.match(input, /替我记个事/);
    assert.ok(o.reminders?.invoke(create).success);
    return reply("handled");
  };
  assert.match(await f.send("三分钟以后"), /已设置/);
  assert.equal(f.state.getBinding(f.routeKey), undefined);
  await f.send("/new");
  f.model.native = false;
  f.model.step = (role, o, input) => {
    if (role === "route" && input.includes("顺便")) {
      o.reminders!.invoke({ ...create, instruction: "拿快递" });
      return reply("handled", "", "解释代码");
    }
    return role === "route" ? reply("pass") : "普通答复";
  };
  assert.equal(await f.send("这只是谈论提醒的例子"), "普通答复");
  await f.send("顺便帮我记一下拿快递");
  assert.deepEqual(
    f.model.calls.filter((c) => c.role === "main").map((c) => c.input),
    ["这只是谈论提醒的例子", "解释代码"],
  );
  assert.equal(f.overview().length, 2);
});

test("menu uses owner snapshots, rejects stale numbers, and project work requires confirmation", async (t) => {
  const f = await fixture(t);
  f.model.step = (_, o) => {
    o.reminders!.invoke({ ...create, mode: "work" });
    return "model duplicate";
  };
  assert.match(await f.send("三分钟后检查项目"), /尚未生效/);
  assert.equal(f.overview().length, 0);
  assert.match(await f.send("/timer confirm"), /已设置/);
  assert.match(await f.send("/timer"), /1\. 喝水/);
  assert.match(await f.send("/timer pause 1"), /已暂停/);
  assert.match(await f.send("/timer cancel 1"), /已变化/);
  await f.send("/timer");
  const cancelled = await f.send("/timer cancel 1");
  assert.match(cancelled, /已取消/);
  assert.equal(f.overview().length, 0);
  await f.restart(180000);
  assert.deepEqual(f.model.roles, []);
});

test("changed login or revoked trust stops the scheduled model even when the channel still exists", async (t) => {
  for (const revoke of [true, false]) {
    const f = await fixture(t);
    await f.send("请提醒");
    if (revoke) f.state.revokeRouteTrust(f.routeKey);
    else f.channel.generation = "changed";
    await f.restart(180000);
    assert.equal(f.model.calls.length, 1);
    assert.match(f.overview()[0].last, /已停止/);
    assert.ok(!f.channel.sentMessages.some((m) => m.options?.scheduled));
  }
});

test("a persisted card matches only its creator, message and chat and cannot be replayed", async (t) => {
  const f = await fixture(t);
  await f.send("喝水");
  await f.restart(180000);
  const m = f.channel.sentMessages.at(-1)!;
  const click = {
    ref: m.options!.scheduled!.card!.ref,
    index: 1,
    messageId: "server-" + m.result.messageId,
    chat: "peer",
    actor: "peer",
  };
  await f.restart();
  for (const key of ["actor", "chat", "messageId", "ref"])
    assert.equal(f.channel.card!({ ...click, [key]: "other" }), undefined);
  assert.equal(f.channel.card!(click)?.label, "已延后 10 分钟");
  assert.equal(f.channel.card!(click), undefined);
  await f.restart(600000);
  assert.deepEqual(f.model.roles, ["reminder", "reminder"]);
});

test("only a known refusal retries on the next trusted inbound, using the original saved result", async (t) => {
  const f = await fixture(t);
  await f.send("喝水");
  f.channel.reject = true;
  await f.restart(180000);
  assert.match(f.overview()[0].last, /拒绝/);
  f.channel.reject = false;
  await f.send("/timer");
  await wait(15);
  const db = new ReminderStore(f.file);
  try {
    assert.equal(db.recent(db.list()[0].id)[0].state, "sent");
  } finally {
    db.close();
  }
  assert.equal(f.model.roles.length, 1);
});

test("local operator can pause/resume with the same revision checks as chat", async (t) => {
  const f = await fixture(t);
  await f.send("喝水");
  const panel = f.panel();
  const first = panel.list()[0];
  assert.equal(panel.apply(first, "pause"), "已暂停");
  assert.match(panel.apply(first, "cancel"), /已变化/);
  const paused = panel.list()[0];
  assert.equal(panel.apply(paused, "resume"), "已恢复");
  await f.restart(180000);
  assert.deepEqual(f.model.roles, ["reminder"]);
});

test("Feishu project confirmation is an owner-bound card, followed by a new scheduled card to the original chat", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-timer-"));
  const factory = new FakeFeishuTransportFactory();
  const channel = new FeishuAdapter({
    accountId: "work",
    appId: "cli_1234567890abcdef",
    appSecret: "fixture",
    transportFactory: factory,
  });
  const state = new MemoryStateStore();
  const routeKey = "feishu:work:direct:oc_direct";
  state.trustRoute({
    routeKey,
    accountId: "work",
    channelId: "feishu",
    conversationKind: "direct",
    conversationId: "oc_direct",
    trustedBySenderId: "ou_user",
    trustedAt: date,
    trustMethod: "pairing_code",
    createdAt: date,
    updatedAt: date,
  });
  const model = new Model();
  const clock = { time: then };
  const options = {
    channel,
    state,
    codex: model,
    cwd: dir,
    reminders: { file: path.join(dir, "timers.sqlite"), now: () => clock.time },
  };
  let bridge = new Bridge(options);
  t.after(async () => {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  model.step = (role, o) => {
    if (role === "work") return "已检查本次变更";
    o.reminders!.invoke({ ...create, mode: "work", instruction: "检查变更" });
    return "done";
  };
  await bridge.start();
  await factory.dispatcher.emitReceive(sampleFeishuTextEvent());
  await bridge.waitForIdle();
  assert.equal(bridge.reminderOverview()?.length, 0);
  const payload = factory.client.createPayloads[0].data;
  assert.equal(payload.msg_type, "interactive");
  const button = JSON.parse(payload.content).body.elements[1];
  assert.equal(button.text.content, "确认");
  const action = {
    open_chat_id: "oc_direct",
    open_message_id: "om_create",
    operator: { open_id: "ou_user" },
    action: { value: button.behaviors[0].value },
  };
  await factory.dispatcher.emitCardAction({ ...action, operator: { open_id: "other" } });
  assert.equal(bridge.reminderOverview()?.length, 0);
  await factory.dispatcher.emitCardAction(action);
  assert.equal(bridge.reminderOverview()?.length, 1);
  await bridge.stop();
  clock.time += 180000;
  bridge = new Bridge(options);
  await bridge.start();
  for (let i = 0; i < 80 && !bridge.reminderOverview()?.[0].last.includes("已受理"); i++) await wait(5);
  const last = factory.client.createPayloads.at(-1)!.data;
  assert.equal(last.receive_id, "oc_direct");
  assert.equal(last.msg_type, "interactive");
  assert.match(last.content, /已检查本次变更/);
  assert.match(last.content, /延后 10 分钟/);
  assert.deepEqual(model.roles, ["work"]);
});

test("compound input keeps the unrelated answer, and model failure produces only a labeled diagnostic", async (t) => {
  const f = await fixture(t);
  f.model.step = (role, o) => {
    if (role !== "main") throw Error("error with sensitive detail");
    o.reminders!.invoke({ ...create, compound: true });
    return "普通问题的答案";
  };
  const text = await f.send("请帮我设置，还要回答问题");
  assert.match(text, /已设置/);
  assert.match(text, /普通问题的答案/);
  await f.restart(180000);
  const last = f.channel.sentMessages.at(-1)!;
  assert.match(last.text, /定时任务未完成/);
  assert.doesNotMatch(last.text, /喝水|sensitive/);
  assert.equal(last.options?.scheduled?.card, undefined);
  assert.match(f.overview()[0].last, /失败/);
});

test("a busy chat can schedule via the isolated client without steering or replaying the foreground task", async (t) => {
  const f = await fixture(t);
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.model.run = async function* (sessionId: string): AsyncIterable<CodexEvent> {
    yield { type: "turn.started", sessionId, turnId: "busy" };
    started();
    await hold;
    yield { type: "assistant.completed", sessionId, turnId: "busy", text: "原任务完成" };
    yield { type: "turn.completed", sessionId, turnId: "busy" };
  };
  const first = f.send("长任务");
  await ready;
  try {
    await f.channel.emitMessage({ senderId: "peer", conversationId: "peer", text: "过一阵提醒我" });
    assert.equal(f.overview().length, 1);
    assert.deepEqual(f.model.roles, ["route"]);
  } finally {
    release();
    await first;
  }
});

test("repeated Weixin refusal is shown for manual recovery without re-running or endless sends", async (t) => {
  const f = await fixture(t);
  await f.send("喝水");
  f.channel.reject = true;
  await f.restart(180000);
  await f.send("/timer");
  await wait(12);
  assert.match(f.overview()[0].last, /手动补发/);
  f.channel.reject = false;
  const list = await f.send("/timer");
  assert.ok(!f.channel.sentMessages.some((m) => m.options?.scheduled));
  const retry = list.match(/\/timer retry (\w+)/)![0];
  await f.send(retry);
  await wait(12);
  assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 1);
  assert.equal(f.model.roles.length, 1);
});

test("a natural query uses the list tool and Codex's own answer, only /timer opens a numbered menu", async (t) => {
  const f = await fixture(t);
  await f.send("三分钟后叫我喝水");
  const answer = "还有一条，早上九点零三分叫你喝水。";
  f.model.step = (role, o) => {
    const result = o.reminders!.invoke({ action: "list" });
    assert.equal(result.success, true);
    assert.deepEqual(
      JSON.parse(result.text).map((j: { instruction: string }) => j.instruction),
      ["喝水"],
    );
    return role === "main" ? answer : reply("handled", answer);
  };
  assert.equal(await f.send("我目前有哪些定时任务？"), answer);
  f.model.native = false;
  assert.equal(await f.send("刚才设置了什么？"), answer);
  assert.deepEqual(
    f.model.calls.map((c) => c.role),
    ["main", "main", "route"],
  );
  assert.match(await f.send("/timer pause 1"), /序号过期/);
  assert.match(await f.send("/timer"), /我的定时任务/);
  assert.equal(f.model.calls.length, 3);
  assert.equal(f.overview()[0].status, "active");
});

test("isolated queries require a real lookup, with a short hint if Codex returns empty text", async (t) => {
  const f = await fixture(t, true);
  f.model.step = () => reply("handled", "伪造的列表");
  assert.doesNotMatch(await f.send("我的提醒"), /伪造的列表/);
  f.model.step = (_, o) => {
    assert.equal(o.reminders!.invoke({ action: "list" }).text, "[]");
    return reply("handled", "   ");
  };
  const answer = await f.send("我的提醒");
  assert.match(answer, /没有返回查询说明/);
  assert.doesNotMatch(answer, /我的定时任务|三分钟后/);
  f.model.step = (_, o) => {
    o.reminders!.invoke({ action: "list" });
    o.reminders!.invoke(create);
    return reply("handled", "已改动");
  };
  assert.match(await f.send("查一下，没建过就加一个"), /【Chat-Codex · 已设置】/);
});
