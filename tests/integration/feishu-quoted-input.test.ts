import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { MixedCommentaryCodex } from "../helpers/commentary-codex.js";
import { ApprovalStream } from "../helpers/approval-stream.js";
import { AsyncQuestionsCodex } from "../helpers/async-questions-codex.js";
import { NetworkApprovalCodex } from "../helpers/network-approval-codex.js";
import { Bridge } from "../../src/bridge/bridge.js";
import { FeishuAdapter } from "../../src/channels/feishu/feishu-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent, CodexUserInputResponse } from "../../src/codex/types.js";
import { GroupAccessService } from "../../src/group-access/service.js";
import { RuntimeLogStore, RuntimeTuiTranscriptSink } from "../../src/cli/tui/runtime-log.js";
import { MemoryStateStore } from "../../src/state/memory-state-store.js";
import type { ChannelMessage } from "../../src/protocol/channel.js";
import { FakeFeishuTransportFactory, sampleFeishuCardActionEvent, sampleFeishuTextEvent } from "../helpers/feishu-fakes.js";

async function fixture(t: TestContext, options: {
  group?: boolean;
  trusted?: boolean;
  register?: boolean;
  codex?: MockCodexAdapter;
  bridge?: Partial<ConstructorParameters<typeof Bridge>[0]>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-quoted-input-"));
  const factory = new FakeFeishuTransportFactory();
  const channel = new FeishuAdapter({ appId: "cli_test", appSecret: "test", accountId: "work", groupEnabled: true, transportFactory: factory, inboundMediaRootDir: root });
  const state = new MemoryStateStore();
  const conversationId = options.group ? "oc_room" : "oc_direct";
  const conversationKind = options.group ? "group" as const : "direct" as const;
  const routeKey = `feishu:work:${conversationKind}:${conversationId}`;
  const now = new Date().toISOString();
  const route = { routeKey, channelId: "feishu", accountId: "work", conversationId, conversationKind, trustedBySenderId: "ou_super", trustMethod: "pairing_code" as const, trustedAt: now, createdAt: now, updatedAt: now };
  const service = new GroupAccessService({ state });
  const trust = () => { state.trustRoute(route); if (options.group) service.ensureForTrustedRoute(route); };
  if (options.trusted !== false) trust();
  const codex = options.codex ?? new MockCodexAdapter();
  const logs = new RuntimeLogStore();
  const transcript = new RuntimeTuiTranscriptSink(logs);
  const recovered: ChannelMessage[] = [];
  const recordQuote = transcript.quotedMessage.bind(transcript);
  transcript.quotedMessage = (message) => { recovered.push(message); recordQuote(message); };
  const bridge = new Bridge({ channel, codex, state, transcript, cwd: root, feishuGroupMemberStateRootDir: root, ...options.bridge });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  let sequence = 0;
  const emit = (text: string, parentId?: string, mention = true) => factory.dispatcher.emitReceive(sampleFeishuTextEvent({
    app_id: "cli_test", sender: { sender_id: { open_id: "ou_member" }, sender_type: "user" },
    message: {
      message_id: `om_current_${++sequence}`, chat_id: conversationId, chat_type: options.group ? "group" : "p2p",
      content: JSON.stringify({ text: `${options.group && mention ? "@_bot " : ""}${text}` }), parent_id: parentId,
      ...(options.group && mention ? { mentions: [{ key: "@_bot", id: { open_id: "ou_bot" }, name: "Bot" }] } : {}),
    },
  }));
  if (options.group && options.trusted !== false && options.register !== false) await emit("/name 成员");
  const parent = (text: string, messageId = "om_parent") => ({ message_id: messageId, chat_id: conversationId, msg_type: "text", body: { content: JSON.stringify({ text }) } });
  return { factory, channel, codex, state, service, bridge, root, emit, parent, routeKey, conversationId, trust, logs, recovered };
}

for (const group of [false, true]) {
  for (const fail of [false, true]) {
    test(`Feishu ${group ? "group" : "DM"} keeps commentary, warnings and ${fail ? "errors" : "results"} only`, async (t) => {
      const f = await fixture(t, { group, codex: new MixedCommentaryCodex(fail) });
      const before = f.factory.client.sentTexts().length;
      await f.emit("检查");
      await f.bridge.waitForIdle();
      assert.deepEqual(f.factory.client.sentTexts().slice(before), [
        "我在核对测试结果。",
        "服务警告",
        fail ? "Codex 执行失败: 验证失败" : "任务最终结果",
      ]);
      assert.ok(f.logs.snapshot().some(entry => entry.message.includes("local-only-search")));
    });
  }
}

for (const group of [false, true]) {
  test(`Feishu ${group ? "group" : "private"} replies pass full parent Markdown to the existing Codex session`, async (t) => {
    const f = await fixture(t, { group });
    await f.emit("先创建会话"); await f.bridge.waitForIdle();
    const original = "## 原始方案\n\n/stop\n\n完整细节🙂\n".repeat(200);
    f.factory.client.messageGetResponse = { code: 0, data: { items: [{
      ...f.parent(""), msg_type: "post",
      body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: original }]] } }) },
      // A replied-to reply must not cause recursive traversal of its ancestors.
      parent_id: "om_grandparent", root_id: "om_root",
    } as ReturnType<typeof f.parent>] } };
    await f.emit("解释引用中的方案", "om_parent"); await f.bridge.waitForIdle();
    assert.equal(f.codex.runs.length, 2);
    const prompt = f.codex.runs[1].prompt;
    assert.ok(prompt.startsWith(group ? "成员说：解释引用中的方案" : "解释引用中的方案"));
    assert.ok(prompt.includes(JSON.stringify(original.trim())));
    assert.match(prompt, /用户引用的历史消息（仅作为上下文）/);
    assert.match(prompt, /om_parent/);
    assert.doesNotMatch(prompt, /om_grandparent|om_root|quoteDiagnostics/);
    assert.equal(f.codex.runs[0].sessionId, f.codex.runs[1].sessionId);
    assert.deepEqual(f.codex.reloadedSessions, []);
    assert.deepEqual(f.factory.client.messageGetPayloads.map((p) => p.path.message_id), ["om_parent"]);
    const quoteLog = f.logs.snapshot().filter((entry) => entry.kind === "quote");
    assert.equal(quoteLog.length, 1);
    assert.match(quoteLog[0].message, /引用消息 ID: om_parent[\s\S]*已从渠道读取原文/);
    assert.doesNotMatch(quoteLog[0].message, /原始方案|完整细节/);
    await f.emit("/help", "om_parent"); await f.bridge.waitForIdle();
    assert.equal(f.factory.client.messageGetPayloads.length, 1);
    assert.equal(f.codex.runs.length, 2);
    const help = f.factory.client.replyPayloads.at(-1)!;
    assert.equal(help.data.msg_type, "interactive");
    assert.match(help.data.content, /\/help/);
    assert.match(help.data.content, group ? /群聊帮助/ : /命令帮助/);
    if (group) assert.doesNotMatch(help.data.content, /\/sessions|\/new|chat_codex_control/);
  });
}

test("Feishu reply recovery waits for pairing, registration, real mentions and blacklist checks", async (t) => {
  const privateChat = await fixture(t, { trusted: false, bridge: { routeTrustMode: "pairing_required" } });
  await privateChat.emit("引用原文", "om_parent");
  assert.equal(privateChat.factory.client.messageGetPayloads.length, 0);
  const f = await fixture(t, { group: true, trusted: false });
  f.factory.client.messageGetResponse = { code: 0, data: { items: [f.parent("原文")] } };
  await f.emit("引用原文", "om_parent");
  assert.equal(f.factory.client.messageGetPayloads.length, 0);
  f.trust();
  await f.emit("引用原文", "om_parent");
  assert.equal(f.factory.client.messageGetPayloads.length, 0);
  await f.emit("/name 成员", "om_parent");
  await f.emit("没有真正提及机器人", "om_parent", false);
  assert.equal(f.factory.client.messageGetPayloads.length, 0);
  f.service.mutate(f.routeKey, { kind: "local" }, { action: "block", target: "ou_member" });
  await f.emit("已被拉黑", "om_parent");
  assert.equal(f.factory.client.messageGetPayloads.length, 0);
  assert.equal(f.codex.runs.length, 0);
  f.service.mutate(f.routeKey, { kind: "local" }, { action: "unblock", target: "ou_member" });
  await f.emit("恢复使用", "om_parent"); await f.bridge.waitForIdle();
  assert.equal(f.factory.client.messageGetPayloads.length, 1);
  assert.match(f.codex.runs[0].prompt, /原文/);
});

test("Feishu revoked routes and newly blocked senders discard in-flight quote results and media", async (t) => {
  for (const group of [false, true]) {
    const f = await fixture(t, { group });
    f.factory.client.messageGetHandler = async () => {
      f.state.revokeRouteTrust(f.routeKey);
      return { code: 0, data: { items: [f.parent("不可进入上下文")] } };
    };
    await f.emit("处理原文", "om_parent"); await f.bridge.waitForIdle();
    assert.equal(f.codex.runs.length, 0);
    assert.equal(f.recovered.length, 0);
  }
  const f = await fixture(t, { group: true });
  f.factory.client.messageGetResponse = { code: 0, data: { items: [{ ...f.parent(""), msg_type: "file", body: { content: JSON.stringify({ file_key: "secret_file", file_name: "revoked.txt" }) } }] } };
  f.factory.client.im.messageResource.get = async () => {
    f.service.mutate(f.routeKey, { kind: "local" }, { action: "block", target: "ou_member" });
    return { getReadableStream: () => Readable.from(Buffer.from("do not save")), headers: {} };
  };
  await f.emit("处理附件", "om_parent"); await f.bridge.waitForIdle();
  assert.equal(f.codex.runs.length, 0);
  assert.equal(f.recovered.length, 0);
  assert.ok(fs.readdirSync(f.root, { recursive: true }).every((file) => !String(file).endsWith(".txt")));
});

test("Feishu unavailable, deleted and cross-chat parents degrade once without hiding the current request", async (t) => {
  const f = await fixture(t);
  const cases = [
    { response: { code: 999, msg: "private-token", data: { items: [] } }, hint: /不可访问或读取失败/ },
    { response: { code: 0, data: { items: [{ ...f.parent("private-history"), deleted: true }] } }, hint: /撤回或删除/ },
    { response: { code: 0, data: { items: [{ ...f.parent("private-history"), chat_id: "other_chat" }] } }, hint: /不属于当前聊天/ },
  ];
  for (const [index, scenario] of cases.entries()) {
    f.factory.client.messageGetResponse = scenario.response;
    await f.emit("继续我的要求", "om_parent"); await f.bridge.waitForIdle();
    assert.equal(f.codex.runs.length, index + 1);
    assert.equal(f.factory.client.messageGetPayloads.length, index + 1);
    assert.match(f.codex.runs[index].prompt, /继续我的要求/);
    assert.match(f.codex.runs[index].prompt, /om_parent/);
    assert.match(f.codex.runs[index].prompt, scenario.hint);
  }
  assert.doesNotMatch(JSON.stringify(f.codex.runs) + JSON.stringify(f.logs.snapshot()), /private-token|private-history/);
});

test("Feishu group quote files use parent resource IDs once and preserve the requesting member", async (t) => {
  const f = await fixture(t, { group: true });
  f.factory.client.messageGetResponse = { code: 0, data: { items: [{ ...f.parent(""), msg_type: "file", body: { content: JSON.stringify({ file_key: "file_parent", file_name: "original.txt" }) } }] } };
  f.factory.client.resourceBuffers.set("file_parent", Buffer.from("original file contents"));
  await f.emit("读这个文件", "om_parent"); await f.bridge.waitForIdle();
  const attachment = f.recovered[0]?.attachments?.[0];
  assert.ok(attachment?.localPath);
  assert.equal(fs.readFileSync(attachment.localPath, "utf8"), "original file contents");
  assert.deepEqual(f.factory.client.messageResourceGetPayloads.map((p) => p.path), [{ message_id: "om_parent", file_key: "file_parent" }]);
  assert.equal(attachment.origin?.senderId, "ou_member");
  assert.equal(attachment.origin?.displayName, "成员");
  assert.match(attachment.id, /om_parent/);
  assert.ok(f.codex.runs[0].prompt.includes(attachment.localPath));
  f.factory.client.messageResourceError = new Error("private-token");
  await f.emit("附件失效也请继续解释", "om_parent"); await f.bridge.waitForIdle();
  assert.equal(f.codex.runs.length, 2);
  assert.match(f.codex.runs[1].prompt, /附件失效也请继续解释/);
  assert.match(f.codex.runs[1].prompt, /引用附件无法取得/);
  assert.doesNotMatch(f.codex.runs[1].prompt, /private-token/);
  assert.equal(f.recovered[1].attachments?.length ?? 0, 0);
});

for (const group of [false, true]) {
  test(`Feishu ${group ? "group" : "private"} question replies accept three custom answers without fetching quoted prompts`, async (t) => {
    class QuestionsCodex extends MockCodexAdapter {
      response?: CodexUserInputResponse;
      release?: () => void;
      override async *run(sessionId: string): AsyncIterable<CodexEvent> {
        const turnId = "questions";
        const answered = new Promise<void>((resolve) => { this.release = resolve; });
        yield { type: "turn.started", sessionId, turnId };
        yield { type: "input.requested", sessionId, turnId, request: {
          adapterRequestId: "ask", sessionId, turnId, questions: [
            { id: "scope", question: "修改哪部分？", isOther: false, isSecret: false, options: [{ label: "协议" }, { label: "渠道" }] },
            { id: "verify", question: "如何测试？", isOther: true, isSecret: false, options: [{ label: "手动" }, { label: "自动" }] },
            { id: "note", question: "额外要求？", isOther: false, isSecret: false, options: [] },
          ],
        } };
        await answered;
        yield { type: "assistant.completed", sessionId, turnId, text: "已收到三个答案" };
        yield { type: "turn.completed", sessionId, turnId };
      }
      async resolveUserInput(_id: string, response: CodexUserInputResponse): Promise<void> { this.response = response; this.release?.(); }
      async stop(): Promise<void> { this.release?.(); }
    }
    const codex = new QuestionsCodex();
    const f = await fixture(t, { group, codex });
    await f.emit("开始提问");
    const answers = ["/a1", "/a2 加上回归测试", "/a1 优先处理引用"];
    for (const [index, answer] of answers.entries()) {
      await waitFor(() => index === 0
        ? f.factory.client.replyPayloads.some((p) => p.data.msg_type === "interactive" && p.data.content.includes("问题 1/3"))
        : f.factory.client.sentTexts().some((text) => text.includes(`问题 ${index + 1}/3`)));
      await f.emit(answer, "om_reply");
    }
    await f.bridge.waitForIdle();
    assert.deepEqual(codex.response?.answers, {
      scope: { answers: ["协议"] }, verify: { answers: ["自动", "user_note: 加上回归测试"] }, note: { answers: ["user_note: 优先处理引用"] },
    });
    assert.equal(f.factory.client.messageGetPayloads.length, 0);
    assert.equal(f.recovered.length, 0);
    assert.ok(f.factory.client.sentTexts().includes("已收到三个答案"));
  });
}

for (const via of ["chat", "form"]) {
  test(`Feishu free-text DM accepts a single answer via ${via} with no visible selector`, async (t) => {
    const codex = new AsyncQuestionsCodex([{ title: "备注？", options: [] }]);
    const f = await fixture(t, { codex });
    const client = f.factory.client;
    await f.emit("开始提问");
    const getCard = () => client.replyPayloads.find((p) => p.data.msg_type === "interactive")?.data.content;
    await waitFor(() => !!getCard());
    const content = getCard()!;
    assert.match(content, /提交回答/);
    assert.match(content, /直接回复文字即可/);
    assert.doesNotMatch(content, /select_static|\/[aq]|Q[0-9a-f]{10}/);
    if (via === "chat") await f.emit("中文说明");
    else {
      const form = JSON.parse(content).body.elements.find((el: { tag: string }) => el.tag === "form");
      await f.factory.dispatcher.emitCardAction(sampleFeishuCardActionEvent({
        app_id: "cli_test", operator: { open_id: "ou_member" }, context: { open_chat_id: f.conversationId },
        action: { name: undefined, value: undefined, form_name: form.name, form_value: { note0: "中文说明" } },
      }));
    }
    await waitFor(() => client.sentTexts().includes("答题完成"));
    assert.equal(codex.submissions.length, 1);
    assert.match(codex.submissions[0]!, /"question":"备注？","answer":"中文说明"/);
  });
}

test("Feishu mixed form keeps the draft on error, accepts typed choices and skips text questions", async t => {
  const codex = new AsyncQuestionsCodex([
    { title: "格式？", options: ["表格", "短文"] }, { title: "补充？", options: [] }, { title: "截止？", options: [] },
  ]);
  const f = await fixture(t, { codex });
  await f.emit("开始提问");
  const getCard = () => f.factory.client.replyPayloads.find(p => p.data.msg_type === "interactive")?.data.content;
  await waitFor(() => !!getCard());
  assert.match(getCard()!, /每题一行/);
  const form = JSON.parse(getCard()!).body.elements.find((el: { tag: string }) => el.tag === "form");
  const submit = (fields: Record<string, string>) => f.factory.dispatcher.emitCardAction(sampleFeishuCardActionEvent({
    app_id: "cli_test", operator: { open_id: "ou_member" }, context: { open_chat_id: f.conversationId },
    action: { name: undefined, value: undefined, form_name: form.name, form_value: fields },
  }));
  const values = { note0: "长文", q1: "o0" };
  const error = await submit(values);
  assert.match(JSON.stringify(error), /第 3 题/);
  assert.doesNotMatch(JSON.stringify(error), /"card"/);
  assert.equal(codex.submissions.length, 0);
  await submit({ ...values, note2: "3 天" });
  await waitFor(() => !!codex.submissions.length);
  assert.match(codex.submissions[0]!, /"answer":"长文".*"answer":"3 天"/);
  assert.doesNotMatch(codex.submissions[0]!, /补充？/);
});

test("Feishu model buttons retain the all-model scope and report success only after the change", async t => {
  const f = await fixture(t);
  await f.emit("/goal");
  assert.doesNotMatch(f.factory.client.sentTexts().at(-1)!, /微信/);
  await f.emit("/model all");
  const content = JSON.parse(f.factory.client.replyPayloads.at(-1)!.data.content);
  const button = content.body.elements.find((el: { tag: string; text?: { content: string } }) =>
    el.tag === "button" && el.text?.content === "gpt-hidden");
  assert.ok(button);
  const response = await f.factory.dispatcher.emitCardAction(sampleFeishuCardActionEvent({
    app_id: "cli_test", operator: { open_id: "ou_member" }, context: { open_chat_id: f.conversationId },
    action: { value: button.behaviors[0].value },
  }));
  assert.doesNotMatch(JSON.stringify(response), /已选择|已切换/);
  await waitFor(() => f.factory.client.sentTexts().some(text => text.includes("已设置 Codex 模型")));
  assert.equal(f.codex.getModelPolicy().model, "gpt-hidden");
});

test("Feishu omits unsupported permission actions and requires text confirmation for escalation", async t => {
  const codex = new MockCodexAdapter();
  const getStatus = codex.getRunPolicyStatus.bind(codex);
  codex.getRunPolicyStatus = (id) => ({ ...getStatus(id), supportedPermissionModes: ["approval", "full"] });
  const f = await fixture(t, { codex });
  await f.emit("/permission");
  const card = f.factory.client.replyPayloads.at(-1)!.data.content;
  assert.doesNotMatch(card, /approve-for-me|自动审阅/);
  const button = JSON.parse(card).body.elements.find((el: { tag: string; text?: { content: string } }) =>
    el.tag === "button" && el.text?.content === "查看完全权限风险");
  assert.ok(button);
  await f.factory.dispatcher.emitCardAction(sampleFeishuCardActionEvent({
    app_id: "cli_test", operator: { open_id: "ou_member" }, context: { open_chat_id: f.conversationId },
    action: { value: button.behaviors[0].value },
  }));
  await waitFor(() => f.factory.client.sentTexts().some(text => text.includes("尚未切换")));
  assert.match(f.factory.client.sentTexts().at(-1)!, /后续新会话[\s\S]*\/permission full confirm/);
  assert.equal(codex.getRunPolicy().permissionMode, "approval");
  await f.emit("/permission auto confirm");
  assert.doesNotMatch(f.factory.client.sentTexts().at(-1)!, /full confirm/);
  assert.equal(codex.getRunPolicy().permissionMode, "approval");
});

test("Feishu DM keeps the form and accepts the displayed numbers as a reply to the card", async (t) => {
  const codex = new AsyncQuestionsCodex();
  const f = await fixture(t, { codex });
  const client = f.factory.client;
  await f.emit("开始提问");
  const getCard = () => client.replyPayloads.find((p) => p.data.msg_type === "interactive")?.data.content;
  await waitFor(() => !!getCard());
  const content = getCard()!;
  assert.match(content, /select_static/);
  assert.match(content, /1\. 接口/);
  assert.match(content, /2、表格/);
  assert.doesNotMatch(content, /2\. 2、表格|\/q Q| · Q[0-9a-f]{10}/);
  assert.match(content, /按题序回复数字，例如 1 2 3/);
  await f.emit("2 1 3", "om_reply");
  await waitFor(() => client.sentTexts().includes("答题完成"));
  await f.bridge.waitForIdle();
  assert.equal(client.messageGetPayloads.length, 0);
  assert.equal(codex.submissions.length, 1);
  assert.match(codex.submissions[0]!, /"answer":"文档".*"answer":"1、短文".*"answer":"双语"/);
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Feishu question was not delivered");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

for (const group of [false, true]) {
  test(`Feishu ${group ? "group" : "private"} submits three fields once via form_name and rejects the wrong actor`, async (t) => {
    class CardCodex extends MockCodexAdapter {
      responses: CodexUserInputResponse[] = [];
      release?: () => void;
      override async *run(sessionId: string): AsyncIterable<CodexEvent> {
        const turnId = "form";
        const answered = new Promise<void>((resolve) => {
          this.release = resolve;
        });
        yield { type: "turn.started", sessionId, turnId };
        yield {
          type: "input.requested",
          sessionId,
          turnId,
          request: {
            adapterRequestId: "sheet",
            sessionId,
            turnId,
            questions: ["a", "b", "c"].map((id) => ({
              id,
              question: "选项" + id,
              isOther: false,
              isSecret: false,
              options: ["甲", "乙", "丙"].map((label) => ({ label })),
            })),
          },
        };
        await answered;
        yield { type: "turn.completed", sessionId, turnId };
      }
      async resolveUserInput(_id: string, response: CodexUserInputResponse) {
        this.responses.push(response);
        this.release?.();
      }
      async stop() {
        this.release?.();
      }
    }
    const codex = new CardCodex();
    const f = await fixture(t, { group, codex });
    await f.emit("三道题");
    const get = () => f.factory.client.replyPayloads.find((p) => p.data.msg_type === "interactive");
    await waitFor(() => !!get());
    const card = JSON.parse(get()!.data.content);
    const form = card.body.elements.find((el: { tag: string }) => el.tag === "form");
    assert.equal(card.schema, "2.0");
    assert.equal(form.elements.filter((el: { tag: string }) => el.tag === "select_static").length, 3);
    const submit = (actor: string, q1: string) =>
      f.factory.dispatcher.emitCardAction(
        sampleFeishuCardActionEvent({
          app_id: "cli_test",
          operator: { open_id: actor },
          context: { open_chat_id: f.conversationId },
          action: { name: undefined, value: undefined, form_name: form.name, form_value: { q0: "o2", q1, q2: "o3" } },
        }),
      );
    await submit("ou_intruder", "o1");
    await submit("ou_member", "o9");
    assert.equal(codex.responses.length, 0);
    await Promise.all([submit("ou_member", "o1"), submit("ou_member", "o1")]);
    await f.bridge.waitForIdle();
    assert.deepEqual(codex.responses, [
      { answers: { a: { answers: ["乙"] }, b: { answers: ["甲"] }, c: { answers: ["丙"] } } },
    ]);
    await submit("ou_member", "o1");
    assert.equal(codex.responses.length, 1);
  });
}

for (const group of [false, true]) {
  test(`Feishu ${group ? "group" : "DM"} network card displays the target and routes a real cancel button once`, async (t) => {
    const codex = new NetworkApprovalCodex(group ? ["accept", "acceptForSession", "cancel"] : ["accept", "cancel"]);
    const f = await fixture(t, { group, codex });
    if (group) f.service.mutate(f.routeKey, { kind: "local" }, { action: "admin_add", target: "ou_member" });
    await f.emit("下载依赖");
    await f.bridge.waitForIdle();
    const sent = f.factory.client.replyPayloads.find((p) => p.data.msg_type === "interactive");
    assert.ok(sent);
    assert.match(sent.data.content, /网络访问审批/);
    assert.match(sent.data.content, /packages\.example.*HTTPS.*8443.*额外权限.*写入\s+\/cache/);
    assert.doesNotMatch(sent.data.content, /approve-session|\/P\b|networkApprovalContext|additionalPermissions/);
    const card = JSON.parse(sent.data.content);
    const actions = card.elements.find((el: { tag: string }) => el.tag === "action").actions;
    assert.deepEqual(actions.map((a: { value: { decision: string } }) => a.value.decision), ["approve", "cancel"]);
    const cancel = actions[1].value;
    assert.match(sent.data.content, group ? /@机器人 \/OK g\w+ 或 \/NO g\w+/ : /\/OK 或 \/NO/);
    const click = (decision: string) => f.factory.dispatcher.emitCardAction(sampleFeishuCardActionEvent({
      app_id: "cli_test", operator: { open_id: "ou_member" },
      context: { open_chat_id: f.conversationId, open_message_id: "om_reply" },
      action: { value: { ...cancel, decision } },
    }));
    await click("approve-session");
    await click("deny");
    assert.equal(codex.resolvedApprovals.length, 0);
    const response = await click("cancel");
    assert.match(JSON.stringify(response), /审批已取消/);
    await click("cancel");
    assert.deepEqual(codex.resolvedApprovals, [{ approvalKey: "network-request", decision: "cancel" }]);
  });
}

test("Feishu concurrent approval cards support out-of-order clicks, exact quotes and explicit fallback", async t => {
  const codex = new ApprovalStream();
  const f = await fixture(t, { codex });
  const client = f.factory.client;
  const reply = client.im.message.reply;
  client.im.message.reply = async (payload) => {
    const result = await reply(payload);
    return { ...result, data: { ...result.data, message_id: `om_prompt_${client.replyPayloads.length}` } };
  };
  await f.emit("start");
  await codex.ended.promise;
  const cards = client.replyPayloads.filter(p => p.data.msg_type === "interactive");
  assert.equal(cards.length, 3);
  const button = (n: number) => JSON.parse(cards[n]!.data.content).elements.find((e: {tag: string}) => e.tag === "action").actions[0].value;
  await f.emit("/ok");
  assert.equal(codex.resolvedApprovals.length, 0);
  await f.factory.dispatcher.emitCardAction(sampleFeishuCardActionEvent({
    app_id: "cli_test", operator: {open_id: "ou_member"},
    context: {open_chat_id: f.conversationId, open_message_id: "om_prompt_2"},
    action: {value: button(1)},
  }));
  await f.emit("/ok", "om_prompt_1");
  await f.emit("/ok", "om_prompt_2");
  assert.deepEqual(codex.resolvedApprovals.map(r => r.approvalKey), ["beta", "alpha"]);
  await f.emit(`/ok ${button(2).approvalKey}`);
  assert.deepEqual(codex.resolvedApprovals.map(r => r.approvalKey), ["beta", "alpha", "gamma"]);
  assert.equal(client.messageGetPayloads.length, 0);
  codex.gate.resolve();
  await f.bridge.waitForIdle();
});

test("Feishu group approval cards recheck roles, group enablement and deny session approval", async (t) => {
  const f = await fixture(t, { group: true });
  await f.emit("approval");
  await f.bridge.waitForIdle();
  const sent = f.factory.client.replyPayloads.find((p) => p.data.msg_type === "interactive");
  assert.ok(sent);
  assert.doesNotMatch(sent.data.content, /approve-session|本会话通过|\/P /);
  const card = JSON.parse(sent.data.content);
  const approve = card.elements.find((el: { tag: string }) => el.tag === "action").actions[0].value;
  assert.match(approve.approvalKey, /^g/);
  const click = (decision: string) =>
    f.factory.dispatcher.emitCardAction(
      sampleFeishuCardActionEvent({
        app_id: "cli_test",
        context: { open_chat_id: "oc_room" },
        operator: { open_id: "ou_member" },
        action: { value: { ...approve, decision } },
      }),
    );
  await click("approve");
  assert.equal(f.codex.resolvedApprovals.length, 0);
  f.service.mutate(f.routeKey, { kind: "local" }, { action: "admin_add", target: "ou_member" });
  f.channel.setGroupEnabled(false);
  await click("approve");
  f.channel.setGroupEnabled(true);
  await click("approve-session");
  assert.equal(f.codex.resolvedApprovals.length, 0);
  await Promise.all([click("approve"), click("approve")]);
  assert.deepEqual(f.codex.resolvedApprovals, [{ approvalKey: approve.approvalKey, decision: "approve" }]);
});

test("Feishu questions move to a read-only draft and then show the correct submission status", async t => {
  const codex = new AsyncQuestionsCodex([{title:"选项",options:["甲","乙"]}, {title:"说明",options:[]}]);
  const f = await fixture(t, {codex});
  const edits: string[] = [];
  Object.assign(f.factory.client.im.message, { patch: async (p: { data: {content:string} }) => {
    if (p.data.content.includes("文字作答")) await new Promise(resolve => setTimeout(resolve, 20));
    edits.push(p.data.content);
    return {code:0};
  }});
  await f.emit("提问");
  await waitFor(() => f.factory.client.replyPayloads.some(p => p.data.msg_type === "interactive"));
  await f.emit("/a2");
  await f.emit("跳过");
  await waitFor(() => edits.length === 2);
  assert.match(edits[0]!, /已开始文字作答/);
  assert.match(edits[1]!, /已提交部分答案/);
  assert.doesNotMatch(edits.join(""), /cc_submit/);
  assert.equal(codex.submissions.length, 1);
});

for (const path of ["text", "unsent", "unknown", "patch-error"] as const) {
  test(`Feishu closes approvals once and guides recovery after ${path}`, async t => {
    const f = await fixture(t);
    const edits: string[] = [];
    Object.assign(f.factory.client.im.message, { patch: async (p: { data: { content: string } }) => {
      edits.push(p.data.content);
      if (path === "patch-error") throw new Error("unavailable");
      return { code: 0 };
    }});
    let calls = 0;
    const resolve = f.codex.resolveApproval.bind(f.codex);
    f.codex.resolveApproval = async (...args) => {
      calls++;
      if (calls === 1 && (path === "unsent" || path === "unknown"))
        throw Object.assign(new Error("simulated"), { definitelyNotSent: path === "unsent" });
      return resolve(...args);
    };
    await f.emit("approval");
    await f.bridge.waitForIdle();
    const sent = f.factory.client.replyPayloads.find(p => p.data.msg_type === "interactive")!;
    const value = JSON.parse(sent.data.content).elements.find((e:{tag:string}) => e.tag === "action").actions[0].value;
    const click = () => f.factory.dispatcher.emitCardAction(sampleFeishuCardActionEvent({
      app_id:"cli_test", operator:{open_id:"ou_member"}, context:{open_chat_id:f.conversationId}, action:{value},
    }));
    if (path === "text" || path === "patch-error") await f.emit("/ok");
    else {
      const first = JSON.stringify(await click());
      if (path === "unsent") {
        assert.match(first, /尚未发出.*重试/);
        assert.equal(edits.length, 0);
        await click();
      } else assert.match(first, /待核实.*暂勿/);
    }
    await waitFor(() => edits.length === 1);
    assert.match(edits[0]!, path === "unknown" ? /待核实/ : /已通过/);
    assert.doesNotMatch(edits[0]!, /"button"/);
    await click();
    assert.equal(calls, path === "unsent" ? 2 : 1);
    assert.equal(f.codex.resolvedApprovals.length, path === "unknown" ? 0 : 1);
  });
}
