import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { startDiagnostics, logFiles, withTrace } from "../../src/logging/runtime-events.js";
import { RuntimeLogStore, RuntimeTuiLogger, RuntimeTuiTranscriptSink } from "../../src/cli/tui/runtime-log.js";
import { AppServerRequestError } from "../../src/codex/app-server/rpc-client.js";
import { Bridge } from "../../src/bridge/bridge.js";
import { ApprovalManager } from "../../src/approvals/approval-manager.js";
import { GroupAccessService } from "../../src/group-access/service.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexAdapter, CodexEvent, CodexRunOptions, CodexPromptInput } from "../../src/codex/types.js";
import type { ChannelMessage, ChannelTarget, ReminderCardHandler, SendOptions } from "../../src/protocol/channel.js";
import { MemoryStateStore } from "../../src/state/memory-state-store.js";
import { ReminderStore } from "../../src/reminders/store.js";
import { reminderTool } from "../../src/reminders/manager.js";
import { timerHelp } from "../../src/reminders/timer-cli.js";
import { FeishuAdapter } from "../../src/channels/feishu/feishu-adapter.js";
import { WeixinAdapter } from "../../src/channels/weixin/weixin-adapter.js";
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
  let awake = 0;
  let seq = 0;
  const options = {
    channel,
    codex: model,
    ...(logs ? { logger: new RuntimeTuiLogger(logs), transcript: new RuntimeTuiTranscriptSink(logs) } : {}),
    state,
    cwd: dir,
    progressMode: "silent" as const,
    steerDebounceMs: 2,
    reminders: { file, now: () => now, monotonicNow: () => awake, zone: "Asia/Shanghai" },
    ...(ask ? { unboundRoutePolicy: "ask" as const } : {}),
  };
  let bridge = new Bridge(options);
  await bridge.start();
  t.after(async () => {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const send = async (text: string, id = String(++seq), quotedMessage?: ChannelMessage["quotedMessage"]) => {
    const m: ChannelMessage = {
      channelId: "wx",
      accountId: "bot",
      routeKey,
      id,
      text,
      quotedMessage,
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
      awake += ms;
    },
    suspend(ms: number) {
      now += ms;
    },
    async pulse() {
      await channel.emitText("/timer", { senderId: "peer", conversationId: "peer" });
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
  assert.equal(
    messages[0].text,
    "【Chat-Codex · 已设置】\n喝水\n\n╭─ 提醒时间\n│ 2026-12-14 周一 09:03:00\n╰─ 单次 · Asia/Shanghai\n\n发 /timer 查看或管理。",
  );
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
  assert.doesNotMatch(f.model.calls[1].input, /peer|bot|routeKey|当前会话|排查号|Chat-Codex/);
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

test("a paired Weixin DM schedules a recurring web check immediately and preserves its condition", async (t) => {
  const f = await fixture(t);
  const instruction = "联网查看示例服务的额度重置公告";
  const condition = "有新的重置消息时才通知";
  f.model.step = (role, o) => {
    if (role === "main") {
      const result = o.reminders!.invoke({
        action: "create",
        kind: "interval",
        seconds: 300,
        mode: "work",
        instruction,
        condition,
      });
      assert.ok(result.success);
      assert.ok(JSON.parse(result.text).ref);
      return "我会每五分钟检查一次。";
    }
    assert.equal(role, "work");
    assert.ok(o.outputSchema);
    return JSON.stringify({ status: "notify", summary: "示例服务已发布新公告。" });
  };
  await f.send("每五分钟帮我联网查一下额度重置公告，有新消息才通知我。", "web-check");
  assert.match(f.channel.sentMessages.at(-2)!.text, /^【Chat-Codex · 已设置】[\s\S]*09:05:00/);
  assert.match(
    f.channel.sentMessages.at(-2)!.text,
    /下次执行[\s\S]*每 5 分钟 · Asia\/Shanghai[\s\S]*通知条件\n有新的重置消息时才通知/,
  );
  assert.equal(f.channel.sentMessages.at(-1)?.text, "我会每五分钟检查一次。");
  assert.ok(!f.channel.sentMessages.some((m) => m.text.includes("/timer confirm")));
  await f.send("重复入站", "web-check");
  assert.equal(f.model.calls.length, 1);
  assert.equal(f.overview().length, 1);
  assert.equal(f.overview()[0].status, "active");
  assert.doesNotMatch(await f.send("/timer"), /待确认|\/timer confirm/);
  await f.restart(300000);
  assert.equal(f.model.calls.length, 2);
  assert.equal(f.model.calls[1].sessionId, f.model.calls[0].sessionId);
  assert.ok(f.model.calls[1].input.endsWith(instruction + "\n\n" + condition));
  assert.equal(f.channel.sentMessages.at(-1)?.text, "示例服务已发布新公告。");
  assert.match(f.overview()[0].next, /09:10:00/);
  f.model.step = () => JSON.stringify({ status: "unchanged", summary: "同一份公告" });
  await f.restart(300000);
  assert.ok(f.model.calls[2].input.endsWith("Previous result:\n示例服务已发布新公告。"));
  assert.doesNotMatch(f.model.calls[2].input, /Chat-Codex|定时任务结果|╭─/);
  assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 1);
});

test("Weixin splits long Codex results verbatim and retries only the saved continuation", async (t) => {
  const ui = new RuntimeLogStore();
  const f = await fixture(t, false, ui);
  const wx = new WeixinAdapter({ pollOnStart: false });
  Object.assign(f.channel, { textPages: wx.textPages.bind(wx) });
  const body = "本周项目进展🙂".repeat(230);
  const send = f.channel.sendText.bind(f.channel);
  const pages: string[] = [];
  f.channel.sendText = async (target, text, options) => {
    if (options?.scheduled) {
      pages.push(text);
      if (pages.length === 2) throw Error("ret=-2");
    }
    return send(target, text, options);
  };
  await f.send("三分钟后提醒我");
  ui.clear();
  f.model.step = () => body;
  await f.restart(180000);
  assert.equal(pages.length, 2);
  assert.match(f.overview()[0].last, /拒绝/);
  await f.pulse();
  await eventually(() => f.overview()[0].last.includes("已受理"));
  assert.equal(pages.length, 3);
  assert.equal(pages[1], pages[2]);
  assert.ok(pages.every((page) => Buffer.byteLength(page) <= 4000));
  assert.equal(pages.slice(0, 2).join(""), body);
  assert.equal(f.model.calls.length, 2);
  assert.equal(ui.snapshot().filter((e) => e.kind === "timer").length, 1);
});

test("Weixin quoted work activates immediately and menu edits reject stale numbers", async (t) => {
  const f = await fixture(t);
  f.model.step = (_, o) => {
    const created = o.reminders!.invoke({ ...create, mode: "work", instruction: "检查项目" });
    assert.ok(created.success);
    return "我会按时检查。";
  };
  const reply = await f.send("三分钟后检查项目", "quoted", { messageId: "past", text: "项目" });
  assert.equal(reply, "我会按时检查。");
  assert.match(f.channel.sentMessages.at(-2)!.text, /已设置/);
  assert.equal(f.overview().length, 1);
  assert.match(await f.send("/timer"), /1\. 检查项目/);
  assert.match(await f.send("/timer pause 1"), /已暂停/);
  assert.match(await f.send("/timer cancel 1"), /已变化/);
  await f.send("/timer");
  assert.match(await f.send("/timer resume 1"), /已恢复/);
  await f.send("/timer");
  assert.match(await f.send("/timer snooze 1 1"), /已延后/);
  assert.ok(!f.channel.sentMessages.some((m) => /尚未生效|待确认|\/timer confirm/.test(m.text)));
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

test("Feishu direct work gets an active receipt card and runs in the original chat", (t) => feishuProject(t, false));
test("Feishu quoted work gets the same active receipt with only an owner-bound view button", (t) =>
  feishuProject(t, true));

async function feishuProject(t: TestContext, quoted: boolean) {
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
    reminders: { file: path.join(dir, "timers.sqlite"), now: () => clock.time, zone: "Asia/Shanghai" },
  };
  let bridge = new Bridge(options);
  t.after(async () => {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const answer = "我会按时检查变更。";
  model.step = (role, o) => {
    if (role === "work") return "已检查本次变更";
    o.reminders!.invoke({ ...create, mode: "work", instruction: "检查变更" });
    return answer;
  };
  await bridge.start();
  await factory.dispatcher.emitReceive(
    sampleFeishuTextEvent({
      message: { content: JSON.stringify({ text: "三分钟后检查项目变更" }), parent_id: quoted ? "om_old" : undefined },
    }),
  );
  await bridge.waitForIdle();
  assert.equal(bridge.reminderOverview()?.[0].status, "active");
  const payload = factory.client.createPayloads[0].data;
  assert.equal(payload.msg_type, "interactive");
  const elements = JSON.parse(payload.content).body.elements;
  assert.ok(!elements[0].text.content.includes(answer));
  const replies = factory.client.replyPayloads.filter((p) => p.data.content.includes(answer));
  assert.equal(replies.length, 1);
  assert.doesNotMatch(replies[0].data.content, /尚未生效/);
  const button = elements.find((e: { tag: string }) => e.tag === "button");
  assert.equal(button.text.content, "查看我的提醒");
  assert.doesNotMatch(payload.content, /尚未生效|\/timer confirm|请确认/);
  assert.equal(elements.filter((e: { tag: string }) => e.tag === "button").length, 1);
  const wrongActor = await factory.dispatcher.emitCardAction({
    open_chat_id: "oc_direct",
    open_message_id: "om_create",
    operator: { open_id: "other" },
    action: { value: button.behaviors[0].value },
  });
  assert.match(JSON.stringify(wrongActor), /失效|不属于/);
  assert.equal(bridge.reminderOverview()?.length, 1);
  const active = JSON.parse(factory.client.createPayloads.at(-1)!.data.content);
  assert.equal(active.header.template, "green");
  assert.match(active.header.title.content, /定时任务已设置/);
  assert.deepEqual(active.body.elements[0].text, { tag: "plain_text", content: "检查变更" });
  assert.match(JSON.stringify(active.body.elements), /执行时间/);
  assert.doesNotMatch(JSON.stringify(active), /╭─|\/timer|尚未生效/);
  await bridge.stop();
  clock.time += 180000;
  bridge = new Bridge(options);
  await bridge.start();
  for (let i = 0; i < 80 && !bridge.reminderOverview()?.[0].last.includes("已受理"); i++) await wait(5);
  const last = factory.client.createPayloads.at(-1)!.data;
  assert.equal(last.receive_id, "oc_direct");
  assert.equal(last.msg_type, "interactive");
  const delivered = JSON.parse(last.content);
  assert.equal(delivered.header, undefined);
  assert.equal(delivered.body.elements[0].text.content, "已检查本次变更");
  assert.doesNotMatch(last.content, /计划时间|Chat-Codex|Asia\/Shanghai/);
  assert.doesNotMatch(last.content, /╭─|\/timer|检查变更"/);
  assert.match(last.content, /已检查本次变更/);
  assert.match(last.content, /延后 10 分钟/);
  const buttons = delivered.body.elements.filter((e: { tag: string }) => e.tag === "button");
  assert.deepEqual(
    buttons.map((item: { text: { content: string } }) => item.text.content),
    ["知道了", "延后 10 分钟"],
  );
  const click = {
    open_chat_id: "oc_direct",
    open_message_id: "om_create",
    operator: { open_id: "ou_user" },
    action: { value: buttons[0].behaviors[0].value },
  };
  const updated = JSON.stringify(await factory.dispatcher.emitCardAction(click));
  assert.match(updated, /已知晓/);
  assert.match(updated, /已检查本次变更/);
  assert.doesNotMatch(updated, /计划时间|Chat-Codex|Asia\/Shanghai/);
  assert.doesNotMatch(updated, /╭─|延后 10 分钟/);
  assert.match(JSON.stringify(await factory.dispatcher.emitCardAction(click)), /失效/);
  assert.deepEqual(
    model.calls.map((c) => c.role),
    ["main", "work"],
  );
  assert.equal(model.calls[1].sessionId, model.calls[0].sessionId);
}

async function feishuGroup(t: TestContext, cardsEnabled = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-group-reminders-"));
  const factory = new FakeFeishuTransportFactory();
  const channel = new FeishuAdapter({
    appId: "cli_group",
    appSecret: "fixture",
    accountId: "work",
    questionCards: cardsEnabled,
    groupEnabled: true,
    transportFactory: factory,
  });
  const state = new MemoryStateStore();
  const chat = "oc_team";
  const routeKey = "feishu:work:group:" + chat;
  const route = {
    routeKey,
    channelId: channel.id,
    accountId: "work",
    conversationKind: "group" as const,
    conversationId: chat,
    trustedBySenderId: "ou_super",
    trustMethod: "pairing_code" as const,
    trustedAt: date,
    createdAt: date,
    updatedAt: date,
  };
  state.trustRoute(route);
  const access = new GroupAccessService({ state });
  access.ensureForTrustedRoute(route);
  access.mutate(routeKey, { kind: "local" }, { action: "admin_add", target: "ou_admin" });
  const model = new Model();
  const approvals = new ApprovalManager();
  let now = then,
    n = 0;
  const bridge = new Bridge({
    state,
    channel,
    approvals,
    codex: model,
    cwd: root,
    feishuGroupMemberStateRootDir: root,
    reminders: { file: ":memory:", now: () => now, zone: "Asia/Shanghai" },
  });
  t.after(async () => {
    await bridge.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await bridge.start();
  const emit = async (text: string, sender = "ou_admin") => {
    const id = ++n;
    factory.client.createResponse = { code: 0, data: { message_id: "om_card_" + id, chat_id: chat } };
    await factory.dispatcher.emitReceive(
      sampleFeishuTextEvent({
        app_id: "cli_group",
        event_id: "ev_group_" + id,
        sender: { sender_id: { open_id: sender }, sender_type: "user" },
        message: {
          message_id: "om_group_" + id,
          chat_id: chat,
          chat_type: "group",
          content: JSON.stringify({ text: "@_bot " + text }),
          mentions: [{ key: "@_bot", id: { open_id: "ou_bot" }, name: "Bot" }],
        },
      }),
    );
  };
  await emit("/name 超管", "ou_super");
  await emit("/name 管理员");
  await emit("/name 成员", "ou_member");
  const cards = () => factory.client.createPayloads.filter((p) => p.data.msg_type === "interactive");
  return {
    model,
    access,
    bridge,
    emit,
    routeKey,
    chat,
    cards,
    approvals,
    client: factory.client,
    async due() {
      now += 180_000;
      await emit("/timer", "ou_super");
    },
  };
}

for (const mode of ["reminder", "work"]) {
  test(`Feishu group ${mode} goes live without a draft and delivers to the original chat and thread`, async (t) => {
    const f = await feishuGroup(t);
    const sender = mode === "work" ? "ou_admin" : "ou_super";
    const instruction = mode === "work" ? "检查本周变更并在本群汇报" : "提醒全群开会";
    const answer = mode === "work" ? "本周变更已检查" : "开会时间到了";
    f.model.step = (role, o) => {
      if (role === "main") {
        const context = JSON.parse(o.reminders!.invoke({ action: "context" }).text);
        assert.equal(context.chat, "group");
        const result = o.reminders!.invoke({ ...create, mode, instruction });
        assert.ok(result.success);
        return "我会按时通知本群。";
      }
      assert.equal(role, mode);
      assert.equal(o.reminders, undefined);
      return answer;
    };
    await f.emit("三分钟后" + instruction, sender);
    await f.bridge.waitForIdle();
    assert.equal(f.bridge.reminderOverview()!.length, 1);
    assert.equal(f.bridge.reminderOverview()![0].status, "active");
    const [receipt] = f.cards();
    const setup = JSON.parse(receipt.data.content);
    assert.equal(setup.header.template, "green");
    assert.equal(setup.body.elements[0].text.content, instruction);
    assert.match(setup.header.title.content, mode === "work" ? /定时任务已设置/ : /提醒已设置/);
    assert.equal(receipt.data.receive_id, f.chat);
    assert.match(receipt.data.content, /已设置/);
    assert.match(receipt.data.content, /结果将发到本群/);
    assert.match(receipt.data.content, /查看我在本群的任务/);
    assert.doesNotMatch(receipt.data.content, /尚未生效|\/timer confirm|请确认/);
    await f.due();
    await eventually(() => f.cards().some((p) => p.data.content.includes(answer)));
    assert.deepEqual(
      f.model.calls.map((c) => c.role),
      ["main", mode],
    );
    assert.equal(f.model.calls[1].sessionId, f.model.calls[0].sessionId);
    assert.ok(f.model.calls[1].input.endsWith(instruction));
    const results = f.cards().filter((p) => p.data.content.includes(answer));
    assert.equal(results.length, 1);
    const card = JSON.parse(results[0].data.content);
    assert.equal(card.header, undefined);
    assert.equal(card.body.elements[0].text.content, answer);
    assert.doesNotMatch(results[0].data.content, /Chat-Codex|计划时间|09:03:00/);
    assert.equal(results[0].params.receive_id_type, "chat_id");
    assert.equal(results[0].data.receive_id, f.chat);
  });
}

test("Feishu group reminder edits, pause, resume and undo return receipts without any confirmation cards", async (t) => {
  const f = await feishuGroup(t);
  f.model.step = (role, o) => {
    if (role !== "main") return "项目检查完成";
    const invoke = o.reminders!.invoke;
    const [job] = JSON.parse(invoke({ action: "list" }).text);
    const result = job
      ? invoke({ action: "move_once", id: job.id, revision: job.revision, kind: "after", seconds: 180 })
      : invoke({ ...create, mode: "work", instruction: "通知本群项目进展", seconds: 600 });
    assert.ok(result.success);
    return "安排好了。";
  };
  await f.emit("十分钟后通知本群项目进展");
  await f.bridge.waitForIdle();
  const [original] = f.bridge.reminderOverview()!;
  await f.emit("改到三分钟后");
  await f.bridge.waitForIdle();
  assert.match(f.bridge.reminderOverview()![0].next, /09:03:00/);
  for (const [operation, status] of [
    ["pause", "paused"],
    ["resume", "active"],
    ["cancel", "cancelled"],
    ["undo", "active"],
  ]) {
    await f.emit("/timer " + operation + " " + original.id);
    const jobs = f.bridge.reminderOverview()!;
    if (status === "cancelled") assert.equal(jobs.length, 0);
    else assert.equal(jobs[0].status, status);
  }
  assert.equal(f.bridge.reminderOverview()![0].revision, 6);
  assert.equal(f.cards().length, 6);
  for (const card of f.cards()) {
    assert.equal(card.data.receive_id, f.chat);
    assert.doesNotMatch(card.data.content, /尚未生效|请确认|\/timer confirm|放弃/);
    assert.match(card.data.content, /查看我在本群的任务/);
  }
  await f.due();
  await eventually(() => f.cards().some((c) => c.data.content.includes("项目检查完成")));
  assert.equal(f.model.calls.filter((c) => c.role === "work").length, 1);
});

test("Feishu without cards receives the receipt and a single timed post in the same group", async (t) => {
  const f = await feishuGroup(t, false);
  f.model.step = (role, o) => {
    if (role !== "main") return "全群会议开始了。";
    o.reminders!.invoke({ ...create, instruction: "提醒本群开会" });
    return "已安排。";
  };
  await f.emit("三分钟后提醒本群开会");
  await f.bridge.waitForIdle();
  const texts = f.client.sentTexts().join("\n");
  assert.match(texts, /已设置[\s\S]*提醒时间[\s\S]*结果将发到本群/);
  await f.due();
  await eventually(() => f.client.createPayloads.some((p) => p.data.content.includes("全群会议开始了")));
  const results = f.client.createPayloads.filter((p) => p.data.content.includes("全群会议开始了"));
  assert.equal(results.length, 1);
  assert.equal(results[0].data.receive_id, f.chat);
  assert.equal(results[0].data.msg_type, "post");
  assert.equal(JSON.parse(results[0].data.content).zh_cn.content[0][0].text, "全群会议开始了。");
  assert.equal(f.cards().length, 0);
});

test("open approvals do not grant timer access and removing the admin role blocks the due turn", async (t) => {
  const f = await feishuGroup(t);
  f.access.mutate(f.routeKey, { kind: "local" }, { action: "approval", policy: "any_non_blocked" });
  let memberHadTool = false;
  f.model.step = (_, o) => {
    memberHadTool = !!o.reminders;
    return "请联系管理员。";
  };
  await f.emit("三分钟后提醒全群开会", "ou_member");
  await f.bridge.waitForIdle();
  assert.equal(f.model.calls.length, 1);
  assert.equal(memberHadTool, false);
  assert.equal(f.bridge.reminderOverview()!.length, 0);
  f.model.step = (_, o) => {
    assert.ok(o.reminders!.invoke({ ...create, instruction: "提醒本群开会" }).success);
    return "已安排。";
  };
  await f.emit("三分钟后提醒本群开会");
  await f.bridge.waitForIdle();
  assert.equal(f.bridge.reminderOverview()![0].status, "active");
  f.access.mutate(f.routeKey, { kind: "local" }, { action: "admin_remove", target: "ou_admin" });
  const before = f.client.createPayloads.length;
  await f.due();
  await eventually(() => f.bridge.reminderOverview()![0].last.includes("已停止"));
  assert.equal(f.model.calls.length, 2);
  assert.equal(f.client.createPayloads.length, before);
});

test("group guidance keeps personal reminders in DMs and does not create a job on a context lookup", async (t) => {
  const f = await feishuGroup(t);
  await f.emit("/timer");
  await f.emit("/help");
  const help = f.client.sentTexts().join("\n");
  assert.match(help, /提醒全群开会/);
  assert.match(help, /私人提醒请发私聊/);
  assert.doesNotMatch(help, /确认后向全群发送|提醒我喝水/);
  let context: { chat: string; guidance: string } | undefined;
  f.model.step = (_, o) => {
    context = JSON.parse(o.reminders!.invoke({ action: "context" }).text);
    return "个人提醒请在私聊中设置。";
  };
  await f.emit("三分钟后提醒我喝水");
  await f.bridge.waitForIdle();
  assert.equal(context?.chat, "group");
  assert.match(context.guidance, /explicitly requests delivery to the whole current group/);
  assert.match(context.guidance, /private chat/);
  assert.ok(reminderTool.description.includes(context.guidance));
  assert.ok(timerHelp.includes(context.guidance));
  assert.equal(f.bridge.reminderOverview()!.length, 0);
  assert.ok(!f.cards().some((p) => p.data.content.includes("已设置")));
});

test("a group timer cannot bypass execution approval or let a regular member approve", async (t) => {
  const f = await feishuGroup(t);
  f.model.step = (_, o) => {
    assert.ok(o.reminders!.invoke({ ...create, instruction: "检查项目并在本群汇报", mode: "work" }).success);
    return "我会按时检查。";
  };
  await f.emit("三分钟后检查项目并在本群汇报");
  await f.bridge.waitForIdle();
  const [job] = f.bridge.reminderOverview()!;
  assert.equal(job.status, "active");
  const session = f.model.calls[0].sessionId;
  const policy = f.model.getRunPolicy(session);
  const decisions: string[] = [];
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.model.resolveApproval = async (id, decision) => {
    decisions.push(id + ":" + decision);
    finish();
  };
  f.model.run = async function* (sessionId, _prompt, options): AsyncIterable<CodexEvent> {
    assert.equal(sessionId, session);
    assert.ok(options?.scheduled?.work);
    options.scheduled.beforeStart();
    const scope = { sessionId, turnId: "scheduled-group-work" };
    yield { type: "turn.started", ...scope };
    yield {
      type: "approval.requested",
      ...scope,
      approval: {
        ...scope,
        itemId: "cmd",
        adapterApprovalId: "run-check",
        kind: "command",
        command: "echo check",
        availableDecisions: ["approve", "deny"],
      },
    };
    await waiting;
    yield { type: "approval.resolved", ...scope, adapterApprovalId: "run-check" };
    yield { type: "assistant.completed", ...scope, text: "本群检查完成" };
    yield { type: "turn.completed", ...scope };
  };
  try {
    await f.due();
    await eventually(() => f.approvals.list(f.routeKey)[0]?.presentation?.phase === "ready");
    const [pending] = f.approvals.list(f.routeKey);
    assert.equal(pending.requestedBy, "ou_admin");
    assert.match(pending.approvalKey, /^g/);
    assert.deepEqual(f.model.getRunPolicy(session), policy);
    const approve = "/ok " + pending.approvalKey;
    await f.emit(approve, "ou_member");
    assert.deepEqual(decisions, []);
    assert.ok(!f.cards().some((p) => p.data.content.includes("本群检查完成")));
    await f.emit(approve, "ou_super");
    await eventually(() => f.cards().some((p) => p.data.content.includes("本群检查完成")));
    assert.deepEqual(decisions, ["run-check:approve"]);
    assert.equal(f.cards().at(-1)!.data.receive_id, f.chat);
  } finally {
    finish();
    await f.bridge.waitForIdle();
  }
});

test("loss of group management authority during a scheduled check prevents result delivery", async (t) => {
  const f = await feishuGroup(t);
  f.model.step = (role, o) => {
    if (role === "main") {
      o.reminders!.invoke({ ...create, mode: "work", instruction: "向本群汇报项目状态" });
      return "已安排。";
    }
    f.access.mutate(f.routeKey, { kind: "local" }, { action: "admin_remove", target: "ou_admin" });
    return "不得投递的结果";
  };
  await f.emit("三分钟后向本群汇报项目状态");
  await f.bridge.waitForIdle();
  await f.due();
  await eventually(() => f.model.calls.length === 2);
  await f.bridge.waitForIdle();
  await eventually(() => f.bridge.reminderOverview()![0].last.includes("已停止"));
  assert.equal(f.model.calls[1].role, "work");
  assert.doesNotMatch(JSON.stringify([f.client.createPayloads, f.client.replyPayloads]), /不得投递的结果/);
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

for (const native of [true, false]) {
  test(`one ${native ? "native" : "CLI"} message creates two tasks and edits one twice, even with retries`, async (t) => {
    const f = await fixture(t);
    f.model.native = native;
    f.model.step = (_, options) => {
      const invoke = options.reminders!.invoke;
      const first = JSON.parse(invoke(create, "A").text);
      assert.equal(first.moreChangesAllowed, true);
      const second = JSON.parse(invoke({ ...create, instruction: "取件" }, "B").text);
      assert.notEqual(first.ref, second.ref);
      const edit = { action: "replace", id: first.ref, revision: first.version, instruction: "喝茶" };
      const result = JSON.parse(invoke(edit, "edit").text);
      assert.equal(result.version, 2);
      assert.equal(invoke(edit, "stale").success, false);
      assert.ok(
        invoke({ action: "move_once", id: first.ref, revision: result.version, kind: "after", seconds: 120 }, "move")
          .success,
      );
      assert.equal(JSON.parse(invoke(create, "A").text).ref, first.ref);
      assert.equal(JSON.parse(invoke(edit, "edit").text).version, 2);
      return "两项都安排好了。";
    };
    const request = "提醒我喝水和取件，第一项换成喝茶，再提前一分钟";
    assert.equal(await f.send(request, "batch"), "两项都安排好了。");
    const notices = f.channel.sentMessages.map((m) => m.text).filter((s) => s.startsWith("【Chat-Codex ·"));
    assert.deepEqual(
      notices.map((s) => s.split("\n")[0]),
      [
        "【Chat-Codex · 已设置】",
        "【Chat-Codex · 已设置】",
        "【Chat-Codex · 已更新】",
        "【Chat-Codex · 定时提示】",
        "【Chat-Codex · 已改本次时间】",
      ],
    );
    assert.equal(f.model.calls.length, 1);
    const jobs = f.overview();
    assert.deepEqual(
      jobs.map((j) => [j.title, j.revision]),
      [
        ["喝茶", 3],
        ["取件", 1],
      ],
    );
    assert.match(jobs[0].next, /09:02:00/);
    assert.match(jobs[1].next, /09:03:00/);
    await f.restart();
    assert.match(await f.send(request, "batch"), /4 次定时操作/);
    assert.equal(f.model.calls.length, 1);
    assert.deepEqual(f.overview(), jobs);
  });
}

test("each Feishu group mutation gets its own stored receipt and member-bound button", async (t) => {
  const f = await feishuGroup(t);
  f.model.step = (_, o) => {
    const invoke = o.reminders!.invoke;
    const a = JSON.parse(invoke({ ...create, instruction: "本群检查甲" }, "create-1").text);
    const b = JSON.parse(invoke({ ...create, instruction: "本群检查乙" }, "create-2").text);
    assert.ok(invoke({ action: "pause", id: a.ref, revision: a.version }, "pause").success);
    assert.ok(
      invoke({ action: "replace", id: b.ref, revision: b.version, instruction: "本群检查丙" }, "rename").success,
    );
    return "都处理好了。";
  };
  await f.emit("在本群设甲和乙两项检查，暂停甲，把乙改为丙");
  await f.bridge.waitForIdle();
  const cards = f.cards();
  assert.equal(cards.length, 4);
  assert.deepEqual(
    f.bridge.reminderOverview()!.map((j) => [j.title, j.status]),
    [
      ["本群检查丙", "active"],
      ["本群检查甲", "paused"],
    ],
  );
  for (const [i, c] of cards.entries()) {
    assert.equal(c.data.receive_id, f.chat);
    assert.match(c.data.content, /查看我在本群的任务/);
    assert.ok(c.data.content.includes(["本群检查甲", "本群检查乙", "已暂停", "本群检查丙"][i]));
  }
});

test("a clarification can anchor to the preceding accepted user input but never to a different session", async (t) => {
  const f = await fixture(t);
  const clocks: Array<{ receivedAt: string; priorReceivedAt?: string }> = [];
  f.model.step = (_, o) => {
    const invoke = o.reminders!.invoke;
    clocks.push(JSON.parse(invoke({ action: "context" }).text));
    if (clocks.length === 2) assert.ok(invoke({ ...create, anchor: "prior" }, "prior").success);
    if (clocks.length === 3) assert.equal(invoke({ ...create, anchor: "prior" }, "wrong-session").success, false);
    return "答复";
  };
  await f.send("三分钟后提醒我");
  f.advance(30000);
  await f.send("/status");
  await f.send("喝水，从刚才那条开始算");
  assert.equal(clocks[0].priorReceivedAt, undefined);
  assert.equal(clocks[1].priorReceivedAt, clocks[0].receivedAt);
  assert.match(f.overview()[0].next, /09:03:00/);
  await f.send("/new");
  await f.send("上次那条呢");
  assert.equal(clocks[2].priorReceivedAt, undefined);
  assert.equal(f.overview().length, 1);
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
  const ui = new RuntimeLogStore();
  const f = await fixture(t, false, ui);
  await f.send("喝水");
  ui.clear();
  f.channel.reject = true;
  await f.restart(180000);
  assert.ok(ui.snapshot().some((e) => e.kind === "warn" && /微信拒绝发送.*排查号/.test(e.message)));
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
  assert.equal(ui.snapshot().filter((e) => e.kind === "timer").length, 1);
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
  assert.equal(
    f.model.calls.at(-1)!.input,
    "This is a scheduled task.\n\nScheduled for: 2026-12-14 09:03:00 Monday\nDispatched at: 2026-12-14 09:03:00 Monday\nTimezone: Asia/Shanghai\n\n喝水",
  );
  f.model.step = () => "看到了";
  assert.equal(await f.send("刚才提醒我什么"), "看到了");
  assert.equal(f.model.calls.at(-1)!.sessionId, current);
});

for (const mode of ["reminder", "work"]) {
  test(`recurring ${mode} edits from B take effect immediately and each occurrence follows /new then /resume`, async (t) => {
    const f = await fixture(t);
    let edits = 0;
    f.model.step = (role, o) => {
      if (role !== "main") return "本次执行完成";
      const invoke = o.reminders!.invoke;
      const [current] = JSON.parse(invoke({ action: "list" }).text);
      const schedule = { kind: "interval", mode, instruction: "定期查看进度" };
      const result = current
        ? invoke({ ...schedule, action: "replace", seconds: 120, id: current.id, revision: current.revision })
        : invoke({ ...schedule, action: "create", seconds: 60 });
      assert.ok(result.success);
      assert.equal(JSON.parse(result.text).version, ++edits);
      return "安排好了。";
    };
    await f.send("每分钟查看进度");
    const a = f.state.getBinding(f.routeKey)!.sessionId;
    const first = f.overview()[0];
    await f.send("/new");
    const b = f.state.getBinding(f.routeKey)!.sessionId;
    assert.notEqual(a, b);
    await f.send("改成每两分钟一次", "change", { messageId: "old", text: "每分钟查看进度" });
    assert.equal(f.overview()[0].id, first.id);
    assert.equal(f.overview()[0].revision, 2);
    assert.match(f.channel.sentMessages.at(-2)!.text, /已更新[\s\S]*09:02:00/);
    assert.ok(!f.channel.sentMessages.some((m) => m.text.includes("/timer confirm")));
    await f.restart(60000);
    assert.equal(f.model.calls.length, 2);
    await f.restart(60000);
    assert.equal(f.model.calls.at(-1)?.sessionId, b);
    await f.send("/resume " + a);
    assert.equal(f.state.getBinding(f.routeKey)?.sessionId, a);
    f.advance(120000);
    await f.pulse();
    await eventually(() => f.channel.sentMessages.filter((m) => m.options?.scheduled).length === 2);
    assert.deepEqual(
      f.model.calls.filter((c) => c.role === mode).map((c) => c.sessionId),
      [b, a],
    );
    assert.ok(
      f.channel.sentMessages.filter((m) => m.options?.scheduled).every((m) => m.target.routeKey === f.routeKey),
    );
  });
}

test("directly scheduled work still waits for Codex execution approval and answers in the bound session", async (t) => {
  const f = await fixture(t);
  f.model.step = (_, options) => {
    assert.ok(options.reminders!.invoke({ ...create, mode: "work", instruction: "检查项目" }).success);
    return "我会按时检查。";
  };
  await f.send("三分钟后检查项目");
  assert.equal(f.overview()[0].status, "active");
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
    assert.ok(options?.scheduled?.work);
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
    await eventually(() => f.channel.sentMessages.some((m) => m.text.includes("echo demo")));
    assert.equal(approval, "");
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

test("unbound triggers notify the chat without launching a hidden session", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  f.state.unbindSession(f.routeKey);
  await f.restart(180000);
  assert.equal(f.model.calls.length, 1);
  assert.match(f.overview()[0].last, /未绑定会话/);
  assert.match(f.channel.sentMessages.at(-1)!.text, /未绑定会话/);
});

test("directly scheduled work cannot follow a later binding into a different project", async (t) => {
  const f = await fixture(t);
  f.model.step = (_, options) => {
    assert.ok(options.reminders!.invoke({ ...create, mode: "work", instruction: "查看变更" }).success);
    return "已安排检查。";
  };
  await f.send("三分钟后查看项目变更");
  const [job] = f.overview();
  assert.equal(job.status, "active");
  const other = await f.model.startSession({ routeKey: f.routeKey, cwd: path.join(job.project!, "other") });
  f.state.bindSession(f.routeKey, other);
  await f.restart(180000);
  assert.equal(f.model.calls.length, 1);
  assert.match(f.overview()[0].last, /当前绑定项目已改变/);
  assert.match(f.channel.sentMessages.at(-1)!.text, /当前绑定项目已改变/);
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
  const before = ui.latestId;
  await withTrace(() => f.restart(180000), "bb11223344");
  const log = ui
    .snapshot()
    .map((item) => item.source + " " + item.message)
    .join("\n");
  assert.equal(ui.snapshot().filter((x) => x.kind === "timer" && x.message.includes("已设置")).length, 1);
  assert.match(log, /已设置.*喝水.*09:03/);
  const submitted = ui.snapshot().filter((x) => x.id > before && x.kind === "timer");
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].source, /微信.*T-.*已提交给 Codex/);
  assert.match(submitted[0].message, /当前会话 .*排查号/);
  assert.match(
    submitted[0].message,
    /This is a scheduled task\.[\s\S]*Scheduled for:[\s\S]*Dispatched at:[\s\S]*│ 喝水/,
  );
  assert.doesNotMatch(
    log,
    /已到点|准备提交|Codex 开始执行|工具执行开始|工具执行结束|执行完成.*用时|结果已保存|页已受理/,
  );
  assert.equal(ui.snapshot().filter((x) => x.kind === "commentary" && x.message.includes("测试专用旁白")).length, 1);
  assert.equal(ui.snapshot().filter((x) => x.kind === "outbound" && x.message.includes("到喝水时间啦")).length, 1);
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
  assert.ok(submitted[0].message.includes(due.traceId));
  assert.deepEqual(
    rows.filter((x) => x.traceId === due.traceId && x.event === "reminder.progress").map((x) => x.phase),
    ["commentary", "start", "end"],
  );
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

for (const status of ["running", "waiting_input", "waiting_approval"] as const) {
  test(`a due trigger goes directly to an active ${status} turn and never sends the answer twice`, async (t) => {
    const ui = new RuntimeLogStore();
    const f = await fixture(t, false, ui);
    await f.send("设置");
    ui.clear();
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const steers: string[] = [];
    let active = false;
    Object.assign(f.model, {
      async getStatus() {
        return { type: status };
      },
      async steer(id: string, input: string, turn: string) {
        assert.equal(id, f.model.calls[0].sessionId);
        assert.equal(turn, "foreground");
        steers.push(input);
      },
    });
    f.model.run = async function* (sessionId, _prompt, opts): AsyncIterable<CodexEvent> {
      assert.equal(opts?.scheduled, undefined);
      const scope = { sessionId, turnId: "foreground" };
      yield { ...scope, type: "turn.started" };
      active = true;
      await hold;
      yield { ...scope, type: "assistant.completed", text: "已收到任务" };
      yield { ...scope, type: "turn.completed" };
    };
    const foreground = f.send("正在执行");
    try {
      await eventually(() => active);
      f.advance(181000);
      await f.channel.emitText("/timer", { senderId: "peer", conversationId: "peer" });
      await eventually(() => steers.length === 1);
      assert.doesNotMatch(steers[0], /当前会话|排查号|Chat-Codex|foreground/);
      assert.match(steers[0], /Scheduled for: .*09:03:00 Monday/);
      assert.match(steers[0], /Dispatched at: .*09:03:01 Monday/);
      await eventually(() => f.overview()[0].last.includes("已投递"));
    } finally {
      release();
      await foreground;
    }
    assert.equal(f.channel.sentMessages.filter((m) => m.text === "已收到任务").length, 1);
    assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 0);
    const timers = ui.snapshot().filter((x) => x.kind === "timer");
    assert.equal(timers.length, 1);
    assert.match(timers[0].message, /This is a scheduled task/);
    assert.equal(ui.snapshot().filter((x) => x.kind === "outbound" && x.message.includes("已收到任务")).length, 1);
  });
}

test("scheduled stream ignores foreign turns and never promotes partial output after failure", async (t) => {
  const ui = new RuntimeLogStore();
  const f = await fixture(t, false, ui);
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
  const warnings = ui.snapshot().filter((x) => x.kind === "warn" && x.message.includes("定时 · "));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /执行失败.*排查号/);
  assert.doesNotMatch(warnings[0].message, /partial-result|private failure detail/);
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
    const notices = f.channel.sentMessages.filter((m) => m.options?.scheduled);
    assert.equal(notices.length, timeout ? 1 : 0);
    if (timeout) assert.match(notices[0].text, /定时任务待核实/);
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
      const context = JSON.parse(handle!.invoke({ action: "context" }).text);
      assert.match(context.receivedAt, /09:00:06/);
      assert.match(context.priorReceivedAt, /09:00:00/);
      const change = { ...create, instruction: "取件", seconds: 900 };
      for (const action of [change, { action: "context" }, { action: "list" }, change])
        assert.equal(handle!.invoke(action).success, true);
      await eventually(() => f.channel.sentMessages.some((m) => m.text.includes("已设置")));
      assert.equal(f.channel.sentMessages.filter((m) => m.text.includes("已设置")).length, 1);
      assert.equal(f.overview().length, 1);
      assert.match(f.overview()[0].next, /09:15:06/);
      const userInvoke = handle!.invoke;
      f.advance(900000);
      await f.pulse();
      await eventually(() => f.overview()[0].last.includes("已投递"));
      // The automatic input must not inherit a human's timer management authority.
      assert.equal(handle!.invoke({ action: "list" }).success, false);
      assert.equal(handle!.invoke(create).success, false);
      const autoInvoke = handle!.invoke;
      assert.notEqual(autoInvoke, userInvoke);
      f.advance(2000);
      await f.channel.emitMessage({ senderId: "peer", conversationId: "peer", text: "再提醒我喝水" });
      await eventually(() => handle!.invoke !== autoInvoke);
      assert.equal(handle!.invoke(create).success, true);
      assert.ok(f.overview().some((j) => j.next.includes("09:18:08")));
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

for (const recovery of ["restart", "suspend"] as const) {
  test(`Weixin ${recovery}: a missed one-shot issues a single warning, never a delayed Codex call`, async (t) => {
    const ui = new RuntimeLogStore();
    const f = await fixture(t, false, ui);
    await f.send("设置");
    ui.clear();
    if (recovery === "restart") await f.restart(180001);
    else {
      f.suspend(5 * 60_000);
      await f.pulse();
    }
    await eventually(() => f.overview()[0].last.includes("已错过"));
    assert.equal(ui.snapshot().filter((x) => x.kind === "timer").length, 0);
    assert.equal(ui.snapshot().filter((x) => x.kind === "warn" && x.message.includes("定时 · ")).length, 1);
    await f.restart();
    assert.equal(f.model.calls.length, 1);
    const warnings = f.channel.sentMessages.filter((m) => m.options?.scheduled);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].target.conversation.id, "peer");
    assert.match(warnings[0].text, /定时任务错过执行[\s\S]*09:03:00[\s\S]*未投递给 Codex/);
    assert.doesNotMatch(warnings[0].text, /This is a scheduled task/);
  });
}
test("simultaneous reminders are individually submitted in order, not limited by two model completions", async (t) => {
  const f = await fixture(t);
  const titles = ["甲", "乙", "丙", "丁"];
  let i = 0;
  f.model.step = (_, opts) => {
    assert.ok(opts.reminders!.invoke({ ...create, instruction: titles[i++] }).success);
    return "好了";
  };
  for (const title of titles) await f.send(title);
  const inputs: string[] = [];
  let resume!: () => void;
  const working = new Promise<void>((r) => {
    resume = r;
  });
  const turnId = "first-scheduled";
  f.model.run = async function* (sessionId, input, o): AsyncIterable<CodexEvent> {
    o!.scheduled!.beforeStart();
    inputs.push(String(input));
    yield { type: "turn.started", sessionId, turnId };
    await working;
    yield { type: "assistant.completed", sessionId, turnId, text: "四项统一回答" };
    yield { type: "turn.completed", sessionId, turnId };
  };
  Object.assign(f.model, {
    async steer(_id: string, prompt: string, expected: string) {
      assert.equal(expected, turnId);
      inputs.push(prompt);
    },
  });
  try {
    f.advance(180000);
    await f.pulse();
    await eventually(() => inputs.length === 4);
    assert.deepEqual(
      inputs.map((i) => i.slice(-1)),
      titles,
    );
    assert.ok(inputs.every((i) => i.startsWith("This is a scheduled task.\n\nScheduled for: ")));
    await eventually(() => f.overview().filter((j) => j.last.includes("已投递")).length === 3);
  } finally {
    resume();
    await f.idle();
  }
  await eventually(() => f.channel.sentMessages.some((m) => m.text === "四项统一回答"));
  assert.equal(f.channel.sentMessages.filter((m) => m.options?.scheduled).length, 1);
});

test("a rejected busy input emits a system diagnostic without interrupting or replaying the running turn", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  let resume!: () => void;
  const task = new Promise<void>((r) => {
    resume = r;
  });
  let started = false,
    attempts = 0;
  f.model.run = async function* (sessionId): AsyncIterable<CodexEvent> {
    const turnId = "current";
    yield { type: "turn.started", sessionId, turnId };
    started = true;
    await task;
    yield { type: "turn.completed", sessionId, turnId };
  };
  Object.assign(f.model, {
    async steer() {
      attempts++;
      throw new AppServerRequestError(-32600, "cannot steer a compact turn");
    },
  });
  const current = f.send("检查");
  try {
    await eventually(() => started);
    f.advance(180000);
    await f.pulse();
    await eventually(() => f.channel.sentMessages.some((m) => m.text.includes("定时任务未完成")));
    assert.equal(attempts, 1);
  } finally {
    resume();
    await current;
  }
});

for (const recovery of ["restart", "suspend"] as const) {
  test(`Feishu ${recovery}: overdue intervals notify the original chat once and continue on the original cadence`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-clock-"));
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
    const factory = new FakeFeishuTransportFactory();
    const channel = new FeishuAdapter({
      accountId: "work",
      appId: "cli_1234567890abcdef",
      appSecret: "fixture",
      transportFactory: factory,
    });
    const model = new Model();
    let now = then,
      awake = 0;
    const options = {
      state,
      codex: model,
      cwd: dir,
      channel,
      reminders: {
        zone: "Asia/Shanghai",
        file: path.join(dir, "test.sqlite"),
        now: () => now,
        monotonicNow: () => awake,
      },
    };
    let bridge = new Bridge(options);
    t.after(async () => {
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    model.step = (role, o) => {
      if (role !== "main") return "本次检查完成";
      assert.ok(o.reminders!.invoke({ ...create, kind: "interval", seconds: 30 }).success);
      return "设置成功。";
    };
    await bridge.start();
    await factory.dispatcher.emitReceive(sampleFeishuTextEvent());
    await bridge.waitForIdle();
    const emit = (n: number) =>
      factory.dispatcher.emitReceive(
        sampleFeishuTextEvent({
          event_id: "tick" + n,
          message: { message_id: "om_tick" + n, content: JSON.stringify({ text: "/timer" }) },
        }),
      );
    if (recovery === "restart") await bridge.stop();
    now += 95000;
    if (recovery === "restart") {
      bridge = new Bridge(options);
      await bridge.start();
    } else await emit(1);
    const alerts = () => factory.client.createPayloads.filter((p) => p.data.content.includes("错过执行"));
    await eventually(() => alerts().length === 1);
    assert.equal(model.calls.length, 1);
    const [notice] = alerts();
    assert.equal(notice.data.receive_id, "oc_direct");
    assert.match(notice.data.content, /错过 3 次/);
    assert.match(notice.data.content, /09:02:00/);
    assert.equal(notice.data.msg_type, "post");
    now += 25000;
    awake += 25000;
    await emit(2);
    await eventually(() => factory.client.createPayloads.some((p) => p.data.content.includes("本次检查完成")));
    const card = JSON.parse(factory.client.createPayloads.at(-1)!.data.content);
    assert.equal(card.header, undefined);
    assert.equal(card.body.elements[0].text.content, "本次检查完成");
    assert.doesNotMatch(JSON.stringify(card), /Chat-Codex|计划时间|Asia\/Shanghai/);
    assert.deepEqual(
      card.body.elements
        .filter((e: { tag: string }) => e.tag === "button")
        .map((e: { text: { content: string } }) => e.text.content),
      ["知道了", "延后 10 分钟", "暂停"],
    );
    assert.equal(alerts().length, 1);
    assert.equal(model.calls.length, 2);
    assert.equal(model.calls[0].sessionId, model.calls[1].sessionId);
    assert.match(model.calls[1].input, /Scheduled for: 2026-12-14 09:02:00 Monday/);
  });
}

test("missed notices cannot cross a revoked pairing or a replaced Weixin login", async (t) => {
  for (const opt of ["pair", "login"]) {
    const f = await fixture(t);
    await f.send("设置");
    if (opt === "pair") f.state.revokeRouteTrust(f.routeKey);
    else f.channel.generation = "other";
    await f.restart(900000);
    assert.equal(f.model.calls.length, 1);
    assert.ok(!f.channel.sentMessages.some((m) => m.options?.scheduled));
  }
});

test("Weixin rejecting a missed alert recovers the notice on a trusted inbound without replaying the task", async (t) => {
  const f = await fixture(t);
  await f.send("设置");
  f.channel.reject = true;
  await f.restart(181000);
  await eventually(() => f.overview()[0].last.includes("拒绝"));
  f.channel.reject = false;
  await f.pulse();
  await eventually(() => f.overview()[0].last.includes("已错过"));
  await f.pulse();
  const alerts = f.channel.sentMessages.filter((m) => m.options?.scheduled);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /错过执行/);
  assert.equal(f.model.calls.length, 1);
});
