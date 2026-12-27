import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { startDiagnostics, logFiles, withTrace } from "../../src/logging/runtime-events.js";
import { RuntimeLogStore, RuntimeTuiLogger, RuntimeTuiTranscriptSink } from "../../src/cli/tui/runtime-log.js";
import { Bridge } from "../../src/bridge/bridge.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexAdapter, CodexEvent, CodexRunOptions, CodexPromptInput } from "../../src/codex/types.js";
import type { ChannelMessage, ChannelTarget, ReminderCardHandler, SendOptions } from "../../src/protocol/channel.js";
import { MemoryStateStore } from "../../src/state/memory-state-store.js";
import { ReminderStore } from "../../src/reminders/store.js";
import { FeishuAdapter } from "../../src/channels/feishu/feishu-adapter.js";
import { FakeFeishuTransportFactory, sampleFeishuTextEvent } from "../helpers/feishu-fakes.js";

const then = Date.parse("2026-12-14T09:00:00+08:00");
const date = new Date(then).toISOString();
const create = { action: "create", kind: "after", seconds: 180, instruction: "喝水" };

class Channel extends MockChannelAdapter {
  override getDeliveryPolicy() {
    return { ...super.getDeliveryPolicy(), defaultProgressMode: "silent" as const };
  }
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
  calls: Array<{ role: string; input: string; sessionId: string }> = [];
  enabled = false;
  native = true;
  step: (role: string, opts: CodexRunOptions, input: string) => string = (role, o) => {
    if (role === "main") {
      assert.ok(o.reminders?.invoke(create).success);
      return "⏰ 已设置，今天 09:03 提醒你喝水。";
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
  override run(id: string, input: CodexPromptInput, opts?: CodexRunOptions) {
    return this.respond(opts?.scheduled ? (opts.scheduled.work ? "work" : "reminder") : "main", id, input, opts);
  }
  async *respond(
    role: string,
    sessionId: string,
    input: CodexPromptInput,
    o: CodexRunOptions = {},
  ): AsyncIterable<CodexEvent> {
    o.scheduled?.beforeStart();
    this.calls.push({ role, input: String(input), sessionId });
    const scope = { sessionId, turnId: "t" + this.calls.length };
    yield { ...scope, type: "turn.started" };
    if (o.scheduled) {
      yield { ...scope, type: "assistant.commentary", text: "测试专用旁白" };
      yield {
        ...scope,
        type: "tool.progress",
        progress: { itemId: "safe", phase: "start", toolName: "private-command" },
      };
      yield {
        ...scope,
        type: "tool.progress",
        progress: { itemId: "safe", phase: "end", toolName: "private-command", status: "completed" },
      };
    }
    const text = this.step(role, o, String(input));
    yield { ...scope, type: "assistant.completed", text };
    yield { ...scope, type: "turn.completed" };
  }
}

async function fixture(t: TestContext, ask = false, logs?: RuntimeLogStore) {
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
    ...(logs ? { logger: new RuntimeTuiLogger(logs), transcript: new RuntimeTuiTranscriptSink(logs) } : {}),
    state,
    cwd: dir,
    progressMode: "silent" as const,
    steerDebounceMs: 2,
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
    advance(ms: number) {
      now += ms;
    },
    overview: () => bridge.reminderOverview()!,
    async idle() {
      await bridge.waitForIdle();
    },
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

test("a simple reminder sends a receipt then a distinct Codex answer, and fires once after restart", async (t) => {
  const f = await fixture(t);
  const response = await f.send("过一小会记得叫我喝水", "request");
  assert.equal(response, "⏰ 已设置，今天 09:03 提醒你喝水。");
  const messages = f.channel.sentMessages.filter((m) => m.text.includes("已设置"));
  assert.equal(messages.length, 2);
  assert.match(messages[0].text, /^【Chat-Codex · 已设置】\n喝水\n.*09:03/);
  assert.doesNotMatch(messages[0].text, /⏰/);
  assert.equal(messages[1].text, response);
  await f.send("重复入站", "request");
  assert.equal(f.model.calls.length, 1);
  assert.equal(f.overview().length, 1);
  await f.restart(180000);
  assert.equal(f.model.calls.length, 2);
  assert.equal(f.model.calls[1].sessionId, f.model.calls[0].sessionId);
  assert.match(f.model.calls[1].input, /^This is a scheduled task\./);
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

test("an unbound chat honors ask and an old thread gets the original message directly", async (t) => {
  const f = await fixture(t, true);
  assert.match(await f.send("替我记个事"), /没有绑定/);
  assert.equal(f.model.calls.length, 0);
  await f.send("/new");
  f.model.native = false;
  f.model.step = (_, o, input) => {
    if (input.includes("顺便")) o.reminders!.invoke({ ...create, instruction: "拿快递", compound: true });
    return "普通答复";
  };
  assert.equal(await f.send("这只是谈论提醒的例子"), "普通答复");
  assert.match(await f.send("顺便帮我记一下拿快递"), /普通答复/);
  assert.deepEqual(
    f.model.calls.map((c) => c.input),
    ["这只是谈论提醒的例子", "顺便帮我记一下拿快递"],
  );
  assert.equal(f.overview().length, 1);
});

test("menu uses owner snapshots, rejects stale numbers, and project work requires confirmation", async (t) => {
  const f = await fixture(t);
  f.model.step = (_, o) => {
    o.reminders!.invoke({ ...create, mode: "work" });
    return "检查项目需要你先确认。";
  };
  assert.equal(await f.send("三分钟后检查项目"), "检查项目需要你先确认。");
  assert.match(f.channel.sentMessages.at(-2)!.text, /尚未生效/);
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
  assert.equal(f.model.calls.length, 1);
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
  assert.deepEqual(
    f.model.calls.map((c) => c.role),
    ["main", "reminder", "reminder"],
  );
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
  assert.equal(f.model.calls.filter((c) => c.role === "reminder").length, 1);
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
  assert.deepEqual(
    f.model.calls.map((c) => c.role),
    ["main", "reminder"],
  );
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
    return "确认后我会检查本次变更。";
  };
  await bridge.start();
  await factory.dispatcher.emitReceive(sampleFeishuTextEvent());
  await bridge.waitForIdle();
  assert.equal(bridge.reminderOverview()?.length, 0);
  const payload = factory.client.createPayloads[0].data;
  assert.equal(payload.msg_type, "interactive");
  const elements = JSON.parse(payload.content).body.elements;
  assert.doesNotMatch(elements[0].text.content, /确认后我会检查本次变更/);
  assert.match(elements[0].text.content, /尚未生效/);
  const replies = factory.client.replyPayloads.filter((p) => p.data.content.includes("确认后我会检查本次变更"));
  assert.equal(replies.length, 1);
  assert.doesNotMatch(replies[0].data.content, /尚未生效/);
  const button = elements[1];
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
  assert.deepEqual(
    model.calls.map((c) => c.role),
    ["main", "work"],
  );
  assert.equal(model.calls[1].sessionId, model.calls[0].sessionId);
});

test("a change after a lookup also retains the answer without the compound flag", async (t) => {
  const f = await fixture(t);
  await f.send("三分钟后提醒我喝水");
  f.model.step = (_, o) => {
    const [task] = JSON.parse(o.reminders!.invoke({ action: "list" }).text);
    assert.ok(o.reminders!.invoke({ action: "pause", id: task.id, revision: task.revision }).success);
    return "好的，这条提醒先暂停。";
  };
  const result = await f.send("暂停一下刚才那个");
  assert.equal(result, "好的，这条提醒先暂停。");
  assert.match(f.channel.sentMessages.at(-2)!.text, /^【Chat-Codex · 已暂停】/);
  assert.equal(f.overview()[0].status, "paused");
});

test("a committed change sends one receipt while Codex is still working, even after a tool retry", async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.model.run = async function* (sessionId, _input, options): AsyncIterable<CodexEvent> {
    const scope = { sessionId, turnId: "delayed" };
    yield { ...scope, type: "turn.started" };
    assert.ok(options?.reminders?.invoke(create).success);
    assert.ok(options?.reminders?.invoke(create).success);
    await hold;
    yield { ...scope, type: "assistant.completed", text: "设置完了，继续处理的事情也做好了。" };
    yield { ...scope, type: "turn.completed" };
  };
  const work = f.send("设置后继续处理");
  try {
    for (let i = 0; i < 100 && !f.channel.sentMessages.some((m) => m.text.includes("已设置")); i++) await wait(5);
    assert.match(f.channel.sentMessages.at(-1)?.text ?? "", /^【Chat-Codex · 已设置】/);
  } finally {
    release();
  }
  assert.equal(await work, "设置完了，继续处理的事情也做好了。");
  assert.equal(f.overview().length, 1);
  assert.equal(f.channel.sentMessages.filter((m) => m.text.includes("已设置")).length, 1);
});

test("timer error and the model's explanation are distinct messages", async (t) => {
  const f = await fixture(t);
  f.model.step = (_, options) => {
    assert.equal(options.reminders!.invoke({ ...create, seconds: -1 }).success, false);
    return "需要你重新确认时间。";
  };
  assert.equal(await f.send("设置提醒"), "需要你重新确认时间。");
  assert.match(f.channel.sentMessages.at(-2)!.text, /^【Chat-Codex · 定时提示】\n请提供有效的时长。/);
  assert.equal(f.overview().length, 0);
});

test("an empty answer or verbatim receipt echo shows exactly one authoritative receipt", async (t) => {
  for (const echo of [true, false]) {
    const f = await fixture(t);
    let receipt = "";
    f.model.step = (_, o) => {
      receipt = JSON.parse(o.reminders!.invoke(create).text).message;
      return echo ? receipt : "   ";
    };
    assert.equal(await f.send("叫我喝水"), receipt);
    assert.match(receipt, /【Chat-Codex · 已设置】/);
    assert.equal(f.channel.sentMessages.filter((m) => m.text === receipt).length, 1);
    assert.equal(f.overview().length, 1);
  }
});

test("a committed receipt survives a failed turn without presenting an unfinished answer", async (t) => {
  const f = await fixture(t);
  f.model.run = async function* (sessionId, _prompt, options): AsyncIterable<CodexEvent> {
    const ids = { sessionId, turnId: "failed-after-save" };
    yield { ...ids, type: "turn.started" };
    assert.ok(options?.reminders?.invoke(create).success);
    yield { ...ids, type: "assistant.delta", text: "未完成的回复" };
    yield { ...ids, type: "turn.failed", error: "fixture" };
  };
  await f.send("设置提醒");
  assert.equal(f.channel.sentMessages.filter((m) => m.text.startsWith("【Chat-Codex · 已设置】")).length, 1);
  assert.ok(!f.channel.sentMessages.some((m) => m.text.includes("未完成的回复")));
  assert.equal(f.overview().length, 1);
});

test("compound input keeps the unrelated answer, and model failure produces only a labeled diagnostic", async (t) => {
  const f = await fixture(t);
  f.model.step = (role, o) => {
    if (role !== "main") throw Error("error with sensitive detail");
    o.reminders!.invoke({ ...create, compound: true });
    return "普通问题的答案";
  };
  const text = await f.send("请帮我设置，还要回答问题");
  assert.match(f.channel.sentMessages.at(-2)!.text, /已设置/);
  assert.equal(text, "普通问题的答案");
  await f.restart(180000);
  const last = f.channel.sentMessages.at(-1)!;
  assert.match(last.text, /定时任务未完成/);
  assert.doesNotMatch(last.text, /喝水|sensitive/);
  assert.equal(last.options?.scheduled?.card, undefined);
  assert.match(f.overview()[0].last, /失败/);
});

test("a busy conversation never calls a second model for classification", async (t) => {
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
    assert.equal(f.overview().length, 0);
    assert.equal(f.model.calls.length, 0);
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
  assert.equal(f.model.calls.filter((c) => c.role === "reminder").length, 1);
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
    return answer;
  };
  assert.equal(await f.send("我目前有哪些定时任务？"), answer);
  f.model.native = false;
  assert.equal(await f.send("刚才设置了什么？"), answer);
  assert.deepEqual(
    f.model.calls.map((c) => c.role),
    ["main", "main", "main"],
  );
  assert.match(await f.send("/timer pause 1"), /序号过期/);
  assert.match(await f.send("/timer"), /我的定时任务/);
  assert.equal(f.model.calls.length, 3);
  assert.equal(f.overview()[0].status, "active");
});

test("switching the binding before firing always uses the current owned session", async (t) => {
  const f = await fixture(t);
  await f.send("三分钟后叫我");
  const original = f.state.getBinding(f.routeKey)!.sessionId;
  await f.send("/new");
  const current = f.state.getBinding(f.routeKey)!.sessionId;
  assert.notEqual(original, current);
  await f.restart(180000);
  assert.equal(f.model.calls.at(-1)!.sessionId, current);
  assert.equal(f.model.calls.at(-1)!.input, "This is a scheduled task.\n\n喝水");
  f.model.step = () => "看到了";
  assert.equal(await f.send("刚才提醒我什么"), "看到了");
  assert.equal(f.model.calls.at(-1)!.sessionId, current);
});

test("scheduled questions and approvals use the ordinary bound session controls", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  let resolveApproval!: () => void, resolveInput!: () => void;
  const approved = new Promise<void>((r) => {
    resolveApproval = r;
  });
  const answered = new Promise<void>((r) => {
    resolveInput = r;
  });
  let approval = "",
    answer = "";
  const emit = async (text: string) => f.channel.emitText(text, { senderId: "peer", conversationId: "peer" });
  f.model.resolveApproval = async (key, decision) => {
    approval = key + "-" + decision;
    resolveApproval();
  };
  Object.assign(f.model, {
    async resolveUserInput(id: string, value: unknown) {
      answer = id + JSON.stringify(value);
      resolveInput();
    },
  });
  f.model.run = async function* (sessionId, input, options): AsyncIterable<CodexEvent> {
    assert.ok(options?.scheduled);
    assert.equal(options.reminders, undefined);
    const scope = { sessionId, turnId: "scheduled-interactive" };
    yield { ...scope, type: "turn.started" };
    yield {
      ...scope,
      type: "approval.requested",
      approval: {
        ...scope,
        itemId: "a",
        adapterApprovalId: "approval",
        kind: "command",
        command: "echo demo",
        availableDecisions: ["approve", "deny"],
      },
    };
    await approved;
    yield { ...scope, type: "approval.resolved", adapterApprovalId: "approval" };
    yield {
      ...scope,
      type: "input.requested",
      request: {
        ...scope,
        adapterRequestId: "question",
        questions: [
          {
            id: "size",
            question: "选哪种格式？",
            isOther: false,
            isSecret: false,
            options: [{ label: "短" }, { label: "长" }],
          },
        ],
      },
    };
    await answered;
    yield { ...scope, type: "input.resolved", adapterRequestId: "question" };
    yield { ...scope, type: "assistant.completed", text: "已按选择完成" };
    yield { ...scope, type: "turn.completed" };
  };
  try {
    const chat = f.restart(180000);
    for (let j = 0; j < 120 && !f.channel.sentMessages.some((m) => m.text.includes("echo demo")); j++) await wait(5);
    await emit("/ok");
    assert.equal(approval, "approval-approve");
    for (let j = 0; j < 120 && !f.channel.sentMessages.some((m) => m.text.includes("选哪种格式")); j++) await wait(5);
    await emit("2");
    assert.match(answer, /question.*长/);
    await chat;
    await f.idle();
    assert.equal(f.channel.sentMessages.filter((m) => m.text === "已按选择完成").length, 1);
  } finally {
    resolveApproval();
    resolveInput();
  }
});

test("unbound triggers wait for a binding, without a hidden session or delivery", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  f.state.unbindSession(f.routeKey);
  await f.restart(180000);
  assert.equal(f.model.calls.length, 1);
  assert.match(f.overview()[0].last, /等待执行/);
  assert.ok(!f.channel.sentMessages.some((m) => m.options?.scheduled));
});

test("a legacy read-only project never inherits new write permissions silently", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  const store = new ReminderStore(f.file);
  try {
    const [job] = store.list();
    const session = f.state.getSession(f.state.getBinding(f.routeKey)!.sessionId)!.session;
    store.save({ ...job, cwd: session.cwd, boundWork: undefined });
  } finally {
    store.close();
  }
  await f.restart(180000);
  assert.equal(f.model.calls.length, 1);
  assert.equal(f.overview()[0].status, "paused");
  assert.match(f.overview()[0].last, /只读范围/);
});

test("TUI and timer logs show actual messages while ordinary diagnostics stay redacted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-diag-"));
  const old = process.env.CHAT_CODEX_LOG_DIR;
  process.env.CHAT_CODEX_LOG_DIR = dir;
  const finish = startDiagnostics();
  t.after(() => {
    finish();
    if (old === undefined) delete process.env.CHAT_CODEX_LOG_DIR;
    else process.env.CHAT_CODEX_LOG_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ui = new RuntimeLogStore();
  const f = await fixture(t, false, ui);
  await withTrace(() => f.send("私有入站", "first"), "aa11223344");
  await withTrace(() => f.send("私有入站", "first"), "aa11223344");
  await withTrace(() => f.restart(180000), "bb11223344");
  const log = ui
    .snapshot()
    .map((item) => item.source + " " + item.message)
    .join("\n");
  assert.equal(ui.snapshot().filter((x) => x.kind === "timer" && x.message.includes("已设置")).length, 1);
  assert.match(log, /已设置.*喝水.*09:03/);
  assert.match(log, /已到点.*排查号/);
  assert.match(log, /当前会话 .*准备提交/);
  const submitted = ui.snapshot().filter((x) => x.kind === "timer" && x.source.includes("已提交给 Codex"));
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].message, /This is a scheduled task\.\n    │ \n    │ 喝水/);
  assert.match(log, /Codex 开始执行/);
  assert.match(log, /测试专用旁白/);
  assert.match(log, /工具执行开始/);
  assert.match(log, /执行完成.*用时/);
  assert.match(log, /结果已保存/);
  assert.match(log, /到喝水时间啦/);
  assert.match(log, /1\/1 页已受理/);
  assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 1);
  assert.ok(!f.channel.sentMessages.some((m) => m.text.includes("测试专用旁白")));
  const disk = logFiles(dir)
    .map((f) => fs.readFileSync(f.file, "utf8"))
    .join("");
  assert.doesNotMatch(disk, /私有入站|喝水|测试专用|private-command|mock-codex|peer|bot|server-mock/);
  const rows = disk
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const saved = rows.filter((x) => x.event === "reminder.saved");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].traceId, "aa11223344");
  const due = rows.find((x) => x.event === "reminder.due");
  assert.equal(due.timerRef, saved[0].timerRef);
  assert.match(due.traceId, /^[0-9a-f]{10}$/);
  assert.notEqual(due.traceId, "aa11223344");
  assert.notEqual(due.traceId, "bb11223344");
  const chain = rows.filter((x) => x.traceId === due.traceId).map((x) => x.event);
  for (const event of [
    "reminder.bound",
    "turn.started",
    "reminder.progress",
    "turn.completed",
    "reminder.result_saved",
    "delivery.attempt",
    "delivery.accepted",
    "reminder.finished",
  ])
    assert.ok(chain.includes(event), event);
  assert.equal(chain.filter((e) => e === "delivery.accepted").length, 1);
  assert.ok(chain.indexOf("reminder.result_saved") < chain.indexOf("delivery.attempt"));
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["dist/src/cli.js", "logs", ...args], { encoding: "utf8" }).stdout;
  const byTimer = cli("--timer", "T-" + due.timerRef);
  assert.match(byTimer, /reminder.saved/);
  assert.match(byTimer, /reminder.finished/);
  assert.match(byTimer, /已提交给 Codex[\s\S]*This is a scheduled task\.[\s\S]*喝水/);
  assert.match(byTimer, /尝试发送到[\s\S]*到喝水时间啦[\s\S]*delivery.accepted/);
  assert.doesNotMatch(byTimer, /私有入站|测试专用|private-command|mock-codex|peer|server-mock/);
  assert.doesNotMatch(cli("--timer", "--no-text"), /喝水|This is a scheduled task/);
  assert.doesNotMatch(cli("--last"), /喝水/);
  assert.doesNotMatch(cli("--trace", due.traceId), /喝水/);
  assert.match(cli("--trace", due.traceId, "--text"), /到喝水时间啦/);
  const privateDir = path.join(dir, "timer-messages");
  const entries = fs.readdirSync(privateDir).flatMap((name) =>
    fs
      .readFileSync(path.join(privateDir, name), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  );
  assert.deepEqual(
    entries.map((r) => [r.event, r.text]),
    [
      ["reminder.input", f.model.calls.find((c) => c.role === "reminder")!.input],
      ["delivery.attempt", f.channel.sentMessages.find((m) => m.options?.scheduled)!.text],
    ],
  );
  assert.ok(entries.every((r) => r.timerRef === due.timerRef && r.traceId === due.traceId));
  assert.doesNotMatch(cli("--trace", due.traceId), /reminder.saved/);
});

test("a due trigger waits for the busy foreground, then submits once without steering", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  const regular = f.model.run.bind(f.model);
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let steers = 0;
  Object.assign(f.model, {
    async steer() {
      steers++;
    },
  });
  f.model.run = async function* (sessionId, prompt, options): AsyncIterable<CodexEvent> {
    if (options?.scheduled) {
      yield* regular(sessionId, prompt, options);
      return;
    }
    const scope = { sessionId, turnId: "foreground" };
    yield { ...scope, type: "turn.started" };
    started();
    await hold;
    yield { ...scope, type: "assistant.completed", text: "工作完成" };
    yield { ...scope, type: "turn.completed" };
  };
  const foreground = f.send("进行一个长任务");
  const wake = () => f.channel.emitText("/timer", { senderId: "peer", conversationId: "peer" });
  await ready;
  try {
    f.advance(180000);
    await wake();
    for (let i = 0; i < 50 && !f.overview()[0].last.includes("等待执行"); i++) await wait(5);
    assert.match(f.overview()[0].last, /等待执行/);
    assert.equal(f.model.calls.length, 1);
    assert.equal(steers, 0);
  } finally {
    release();
    await foreground;
  }
  f.advance(2000);
  await wake();
  for (let i = 0; i < 50 && !f.overview()[0].last.includes("已受理"); i++) await wait(5);
  assert.deepEqual(
    f.model.calls.map((c) => c.role),
    ["main", "reminder"],
  );
  assert.equal(f.model.calls[0].sessionId, f.model.calls[1].sessionId);
  assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 1);
  assert.equal(steers, 0);
});

test("scheduled stream ignores foreign turns and never promotes partial output after failure", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  f.model.run = async function* (sessionId, input, options): AsyncIterable<CodexEvent> {
    options!.scheduled!.beforeStart();
    const scope = { sessionId, turnId: "correct" };
    yield { ...scope, type: "turn.started" };
    yield { ...scope, type: "assistant.completed", text: "partial-result" };
    yield { ...scope, turnId: "other", type: "assistant.completed", text: "foreign-message" };
    yield { ...scope, turnId: "other", type: "turn.completed" };
    yield { ...scope, type: "turn.failed", error: "private failure detail" };
  };
  await f.restart(180000);
  const sent = f.channel.sentMessages.map((m) => m.text).join("");
  assert.doesNotMatch(sent, /partial-result|foreign-message|private failure detail/);
  assert.match(sent, /定时任务未完成/);
  assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 1);
});

test("an ambiguous scheduled turn/start or an explicit interruption never sends a false result or reruns", async (t) => {
  for (const timeout of [true, false]) {
    const f = await fixture(t);
    await f.send("设置");
    let attempts = 0;
    f.model.run = async function* (sessionId, prompt, options): AsyncIterable<CodexEvent> {
      attempts++;
      options!.scheduled!.beforeStart();
      if (timeout) throw new Error("timeout after submit");
      const ids = { sessionId, turnId: "interrupted" };
      yield { ...ids, type: "turn.started" };
      yield { ...ids, type: "turn.interrupted" };
    };
    await f.restart(180000);
    await f.restart();
    assert.equal(attempts, 1);
    assert.match(f.overview()[0].last, timeout ? /提交结果待核实/ : /已中止/);
    assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 0);
  }
});

async function eventually(done: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await wait(5);
  }
  assert.fail("expected bridge event did not arrive");
}

for (const native of [true, false]) {
  test(`accepted supplement keeps the same user's ${native ? "native" : "CLI"} authorization and its own clock`, async (t) => {
    const f = await fixture(t);
    f.model.native = native;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let handle: CodexRunOptions["reminders"];
    let turns = 0;
    let accepted: string | undefined;
    const turnId = "supplement";
    Object.assign(f.model, {
      async getStatus() {
        return { type: "running", turnId };
      },
      async steer(_id: string, _prompt: CodexPromptInput, id: string) {
        accepted = id;
      },
    });
    f.model.run = async function* (sessionId, _prompt, options): AsyncIterable<CodexEvent> {
      turns++;
      yield { type: "turn.started", sessionId, turnId };
      handle = options?.reminders;
      await hold;
      yield { type: "assistant.completed", sessionId, turnId, text: "两件事已处理。" };
      yield { type: "turn.completed", sessionId, turnId };
    };
    const foreground = f.send("第一件事", "msg-a");
    try {
      await eventually(() => !!handle);
      const first = handle!.invoke;
      f.advance(6000);
      await f.channel.emitMessage({ senderId: "peer", conversationId: "peer", text: "15分钟后提醒我取件" });
      await eventually(() => f.channel.sentMessages.some((m) => m.text.includes("已投递")));
      assert.equal(accepted, turnId);
      assert.match(first({ action: "context" }).text, /09:00:00/);
      assert.match(handle!.invoke({ action: "context" }).text, /09:00:06/);
      const change = { ...create, instruction: "取件", seconds: 900 };
      for (const action of [change, { action: "context" }, { action: "list" }, change])
        assert.equal(handle!.invoke(action).success, true);
      await eventually(() => f.channel.sentMessages.some((m) => m.text.includes("已设置")));
      assert.equal(f.channel.sentMessages.filter((m) => m.text.includes("已设置")).length, 1);
      assert.equal(f.overview().length, 1);
      assert.match(f.overview()[0].next, /09:15:06/);
      assert.equal(turns, 1);
    } finally {
      release();
      await foreground;
    }
    assert.equal(f.channel.sentMessages.at(-1)?.text, "两件事已处理。");
  });
}

test("repeated tool failures alert immediately even in silent mode, without blocking a later success or the answer", async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  f.model.run = async function* (sessionId, _prompt, options): AsyncIterable<CodexEvent> {
    const ids = { sessionId, turnId: "long-running" };
    yield { ...ids, type: "turn.started" };
    for (let i = 0; i < 4; i++) assert.equal(options!.reminders!.invoke({ ...create, seconds: -1 }).success, false);
    await hold;
    assert.ok(options!.reminders!.invoke(create).success);
    yield { ...ids, type: "assistant.completed", text: "已纠正时间。" };
    yield { ...ids, type: "turn.completed" };
  };
  const pending = f.send("设置一个提醒");
  try {
    await eventually(() => f.channel.sentMessages.some((m) => m.text.includes("定时提示")));
    assert.equal(f.overview().length, 0);
  } finally {
    release();
    await pending;
  }
  const texts = f.channel.sentMessages.map((m) => m.text);
  assert.equal(texts.filter((m) => m.includes("定时提示")).length, 1);
  assert.match(texts.at(-2)!, /已设置/);
  assert.equal(texts.at(-1), "已纠正时间。");
});
