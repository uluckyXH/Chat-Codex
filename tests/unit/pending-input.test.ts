import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalManager } from "../../src/approvals/approval-manager.js";
import { BridgeDelivery } from "../../src/bridge/delivery.js";
import { BridgePendingInputManager } from "../../src/bridge/pending-input.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexPromptInput, CodexUserInputRequest, CodexUserInputResponse } from "../../src/codex/types.js";
import { SilentLogger } from "../../src/logging/logger.js";
import type { ChannelRegistry } from "../../src/channels/registry.js";
import type { ChannelMessage, ChannelTarget } from "../../src/protocol/channel.js";

test("BridgePendingInputManager clears only requests from the failed turn", async () => {
  const codex = new InputCapableCodexAdapter();
  const manager = new BridgePendingInputManager({
    codex,
    delivery: delivery(),
  });

  await manager.start(startInput("route-a", "session-a", "turn-a", "input-a-1"));
  await manager.start(startInput("route-a", "session-a", "turn-a", "input-a-2"));
  await manager.start(startInput("route-b", "session-b", "turn-b", "input-b-1"));

  assert.equal(manager.clearTurn("route-a", "session-a", "other-turn"), 0);
  assert.equal(manager.has("route-a"), true);
  assert.equal(manager.clearTurn("route-a", "session-a", "turn-a"), 2);
  assert.equal(manager.has("route-a"), false);
  assert.equal(manager.has("route-b"), true);

  assert.equal(manager.clearTurn("route-b", "session-b", "turn-b"), 1);
  assert.equal(manager.has("route-b"), false);
  manager.clearAll();
});

test("nonblocking requests coexist, allow regular input, never auto-answer, and route explicit selectors", async () => {
  const codex = new InputCapableCodexAdapter();
  const texts: string[] = [];
  const manager = new BridgePendingInputManager({ codex, delivery: delivery(texts), timeoutMs: 1 });
  const first = startInput("r", "s", "t", "optional-1");
  first.request.isBlocking = false;
  const second = startInput("r", "s", "t", "optional-2");
  second.request.isBlocking = false;
  await manager.start(first);
  await manager.start(first);
  await manager.start(second);
  const firstSelector = questionSelector(texts[0]);
  const secondSelector = questionSelector(texts[1]);
  assert.equal(manager.has("r"), false);
  assert.equal(await manager.handleMessage({ ...first, rawText: "继续执行" }), false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(codex.answers.length, 0);
  await manager.handleMessage({ ...first, rawText: `/a1@Q${secondSelector}` });
  assert.equal(codex.answers[0]?.id, "optional-2");
  await manager.handleResolved("r", "optional-1");
  await manager.handleMessage({ ...first, rawText: `/a1@Q${firstSelector}` });
  assert.equal(codex.answers.length, 1);
  manager.clearAll();
});

test("answering an optional request keeps a blocking request and its queue intact", async () => {
  const codex = new InputCapableCodexAdapter();
  const texts: string[] = [];
  const manager = new BridgePendingInputManager({ codex, delivery: delivery(texts) });
  const blocking = startInput("r", "s", "t", "blocking");
  await manager.start(blocking);
  await manager.start(startInput("r", "s", "t", "queued"));
  const optional = startInput("r", "s", "t", "optional");
  optional.request.isBlocking = false;
  await manager.start(optional);
  await manager.handleMessage({ ...optional, rawText: `/a1@Q${questionSelector(texts.at(-1))}` });
  assert.equal(manager.has("r"), true);
  await manager.handleMessage({ ...blocking, rawText: "/a1" });
  assert.equal(manager.has("r"), true);
  assert.deepEqual(codex.answers.map((answer) => answer.id), ["optional", "blocking"]);
  assert.equal(manager.clearTurn("r", "s", "t"), 1);
  manager.clearAll();
});

class InputCapableCodexAdapter extends MockCodexAdapter {
  answers: Array<{ id: string; response: CodexUserInputResponse }> = [];
  async resolveUserInput(id: string, response: CodexUserInputResponse): Promise<void> { this.answers.push({ id, response }); }
}

test("resolved notification during submission advances a blocking queue exactly once", async () => {
  const codex = new InputCapableCodexAdapter();
  const manager = new BridgePendingInputManager({ codex, delivery: delivery() });
  const first = startInput("r", "s", "t", "one");
  await manager.start(first);
  await manager.start(startInput("r", "s", "t", "two"));
  await manager.start(startInput("r", "s", "t", "three"));
  codex.resolveUserInput = async (id) => { await manager.handleResolved("r", id); };
  await manager.handleMessage({ ...first, rawText: "/a1" });
  assert.equal(manager.clearTurn("r", "s", "t"), 2);
  manager.clearAll();
});

function delivery(texts?: string[]): BridgeDelivery {
  const approvals = new ApprovalManager();
  return new BridgeDelivery({
    channels: {
      sendText: async (_target: ChannelTarget, text: string) => {
        texts?.push(text);
        return { channelId: "mock", messageId: `mock-${texts?.length}`, deliveredAt: new Date().toISOString() };
      },
    } as unknown as ChannelRegistry,
    approvals,
    logger: new SilentLogger(),
    approvalSendRetryDelayMs: 1,
  });
}

function questionSelector(text: string | undefined): string {
  const selector = text?.match(/@Q([a-z0-9_-]+)/i)?.[1];
  assert.ok(selector);
  return selector;
}

test("optional question selectors cannot be reused across bridge restarts or fall through to blocking input", async () => {
  const codex = new InputCapableCodexAdapter();
  const texts: string[] = [];
  const first = new BridgePendingInputManager({ codex, delivery: delivery(texts) });
  const request = startInput("r", "s", "t", "old");
  request.request.isBlocking = false;
  await first.start(request);
  const oldSelector = questionSelector(texts.at(-1));
  first.clearAll();
  const restarted = new BridgePendingInputManager({ codex, delivery: delivery(texts) });
  const next = startInput("r", "s", "next", "new");
  next.request.isBlocking = false;
  await restarted.start(next);
  assert.notEqual(questionSelector(texts.at(-1)), oldSelector);
  await restarted.start(startInput("r", "s", "next", "blocking"));
  await restarted.handleMessage({ ...request, rawText: `/a1@Q${oldSelector}` });
  await restarted.handleMessage({ ...request, rawText: "/a1@Q?invalid" });
  assert.equal(codex.answers.length, 0);
  assert.equal(restarted.has("r"), true);
  restarted.clearAll();
});

function startInput(routeKey: string, sessionId: string, turnId: string, adapterRequestId: string) {
  const target: ChannelTarget = {
    channelId: "mock",
    routeKey,
    conversation: { id: routeKey, kind: "direct" },
    recipient: { id: "user" },
  };
  const message: ChannelMessage = {
    id: `message-${adapterRequestId}`,
    routeKey,
    channelId: "mock",
    sender: { id: "user" },
    conversation: target.conversation,
    timestamp: new Date().toISOString(),
  };
  const request: CodexUserInputRequest = {
    adapterRequestId,
    sessionId,
    turnId,
    itemId: `item-${adapterRequestId}`,
    questions: [{
      id: "choice",
      question: "Continue?",
      isOther: false,
      isSecret: false,
      options: [{ label: "Yes" }],
    }],
  };
  return { routeKey, target, message, request };
}

test("three questions are visible together and an invalid batch cannot partially commit", async () => {
  const input = startInput("r", "s", "t", "rpc");
  input.request.questions = [1, 2, 3].map((i) => ({
    ...input.request.questions[0]!,
    id: "q" + i,
    question: "问题" + i,
    options: [1, 2, 3].map((j) => ({ label: "选项" + i + "-" + j })),
  }));
  const codex = new InputCapableCodexAdapter();
  const sent: string[] = [];
  const manager = new BridgePendingInputManager({ codex, delivery: delivery(sent) });
  await manager.start(input);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.match(/选项\d-\d/g)?.length, 9);
  assert.match(sent[0]!, /等待回答 · 任务已暂停/);
  await manager.handleMessage({ ...input, rawText: "/a 2 9 1" });
  assert.match(sent.at(-1)!, /第 2 题/);
  await manager.handleMessage({ ...input, rawText: "/q" });
  assert.doesNotMatch(sent.at(-1)!, /（已答）/);
  await Promise.all(["/a 2 1 3", "/a 1 1 1"].map((rawText) => manager.handleMessage({ ...input, rawText })));
  assert.deepEqual(codex.answers, [
    {
      id: "rpc",
      response: {
        answers: {
          q1: { answers: ["选项1-2"] },
          q2: { answers: ["选项2-1"] },
          q3: { answers: ["选项3-3"] },
        },
      },
    },
  ]);
});

const twoQuestions = [
  { title: "格式？", options: ["文字", "表格"] },
  { title: "语言？", options: ["1、中文", "2、英文", "3、双语"] },
];

function asyncQuestions() {
  const input = startInput("r", "s", "t", "rpc");
  const calls: [string, CodexPromptInput, string?][] = [];
  const codex = Object.assign(new InputCapableCodexAdapter(), {
    async steer(...args: [string, CodexPromptInput, string?]) {
      calls.push(args);
    },
  });
  const texts: string[] = [];
  const flags = { approval: false, allowed: true, shortcut: true };
  const manager = new BridgePendingInputManager({
    codex, delivery: delivery(texts), hasApproval: () => flags.approval, canAnswer: () => flags.allowed,
    canUseShortcut: () => flags.shortcut,
  });
  const ask = (itemId: string, questions = twoQuestions) =>
    manager.presentAssistant(input.target, input.message, "s", "t", { itemId, delivery: "async", text: "", questions });
  let sequence = 0;
  const reply = (rawText: string, extra: Partial<ChannelMessage> = {}) =>
    manager.handleMessage({ ...input, rawText, message: { ...input.message, id: String(++sequence), ...extra } });
  return { input, manager, codex, calls, texts, flags, ask, reply };
}

const freeText = [{ title: "还剩多少？", options: [] }];

test("mixed and open-ended sheets accept one line per question and reject shifted input atomically", async () => {
  const f = asyncQuestions();
  await f.ask("mixed", [twoQuestions[0]!, ...freeText, { title: "哪一年？", options: [] }]);
  assert.match(f.texts[0]!, /每题一行.*3 行[\s\S]*选项数字 → 文字 → 文字/);
  assert.doesNotMatch(f.texts[0]!, /@Q|\/q/);
  assert.equal(await f.reply("先等等"), false);
  await f.reply("2\nprivate note");
  assert.match(f.texts.at(-1)!, /共 3 题，收到 2 行/);
  assert.doesNotMatch(f.texts.at(-1)!, /private/);
  await f.reply("2\n\n2027");
  assert.match(f.texts.at(-1)!, /第 2 行为空/);
  await f.reply("9\n3 天\n2027");
  assert.match(f.texts.at(-1)!, /第 1 题/);
  assert.equal(f.calls.length, 0);
  await f.reply("2\r\n3 天\r\n2027");
  assert.deepEqual(JSON.parse(String(f.calls[0]![1]).split("\n")[1]!).map((a: { answer: string }) => a.answer),
    ["表格", "3 天", "2027"]);
  assert.match(f.texts.at(-1)!, /已提交 3 题/);
  const g = asyncQuestions();
  await g.ask("plain", [...freeText, ...freeText, ...freeText]);
  await g.reply("1\n跳过\n0");
  const entries = JSON.parse(String(g.calls[0]![1]).split("\n")[1]!);
  assert.deepEqual(entries.map((a: { answer: string }) => a.answer), ["1", "0"]);
  assert.equal(entries[1].questionItemId, JSON.stringify(["request_user_input_async", "plain", 2]));
  assert.match(g.texts.at(-1)!, /已提交 2 题，跳过 1 题/);
});

test("literal option labels resolve exactly once and ambiguous duplicates require an index", async () => {
  for (const answer of ["英文", "2、英文"]) {
    const f = asyncQuestions();
    await f.ask("choice", [twoQuestions[1]!]);
    await f.reply(answer);
    assert.match(String(f.calls[0]![1]), /"answer":"2、英文"/);
    assert.equal(f.manager.overview("r"), undefined);
  }
  const d = asyncQuestions();
  await d.ask("duplicates", [{ title: "语言？", options: ["中文", "中文"] }]);
  await d.reply("中文");
  assert.match(d.texts.at(-1)!, /歧义/);
  assert.equal(d.calls.length, 0);
  await d.reply("2");
  assert.equal(d.calls.length, 1);
});

test("skip closes the optional prompt without posting a literal answer or locking later shortcuts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const { ask, reply, calls, texts, manager } = asyncQuestions();
  await ask("one", freeText);
  await reply("跳过");
  assert.match(texts.at(-1)!, /已跳过/);
  assert.equal(manager.overview("r"), undefined);
  assert.equal(calls.length, 0);
  await ask("two");
  assert.match(texts.at(-1)!, /引用本条/);
  t.mock.timers.tick(61000);
  await reply("1 2");
  assert.equal(calls.length, 1);
});

test("review lists titles and progress and uses the current question for partial drafts", async () => {
  const f = asyncQuestions();
  await f.ask("one", [twoQuestions[0]!, ...freeText]);
  await f.reply("/a2");
  await f.reply("/q");
  assert.match(f.texts.at(-1)!, /已答 1\/2，当前第 2 题[\s\S]*没有预设选项/);
  await f.ask("two", [twoQuestions[1]!]);
  await f.reply("/q");
  assert.match(f.texts.at(-1)!, /已答 1\/2.*还剩多少？[\s\S]*已答 0\/1.*语言？/);
  await f.reply("/a1 2027", { quotedMessage: { messageId: "mock-1", text: "old" } });
  assert.match(String(f.calls[0]![1]), /表格.*2027/);
});

test("numeric notes only count as free text on a text question, never fall through an unknown quote", async () => {
  const f = asyncQuestions();
  const input = f.input;
  input.request.questions.push({ ...input.request.questions[0]!, id: "year", options: [] });
  await f.manager.start(input);
  await f.reply("/a1 2 3");
  assert.match(f.texts.at(-1)!, /每题选一项/);
  await f.reply("/a1", { quotedMessage: { messageId: "lost", text: "old" } });
  assert.match(f.texts.at(-1)!, /引用无法对应/);
  await f.reply("/a1");
  await f.reply("/a1 3 天");
  assert.deepEqual(f.codex.answers[0]?.response.answers.year?.answers, ["user_note: 3 天"]);
});

test("one optional free-text question accepts literal text, amounts, newlines and digits without a selector", async () => {
  for (const answer of ["已用 $12.50，剩余 42%", "第一行\n第二行", "3", "0", "1 2"]) {
    const { ask, reply, texts, calls, codex } = asyncQuestions();
    await ask("free", freeText);
    assert.match(texts[0]!, /可选问答[\s\S]*还剩多少？\n\n💡 直接回复文字即可。暂时不答就回「跳过」。$/);
    assert.doesNotMatch(texts[0]!, /\/[aq]|Q[0-9a-f]{10}|选项/);
    assert.equal(await reply(answer), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]![0], "s");
    assert.equal(calls[0]![2], "t");
    assert.deepEqual(JSON.parse(String(calls[0]![1]).split("\n")[1]!), [
      { questionItemId: JSON.stringify(["request_user_input_async", "free", 0]), question: "还剩多少？", answer },
    ]);
    assert.equal(codex.answers.length, 0);
    assert.equal(await reply("普通对话"), false);
  }
});

test("free-text shortcuts leave commands, attachments, approvals and other chat interactions alone", async () => {
  const { ask, reply, calls, flags, texts } = asyncQuestions();
  await ask("free", freeText);
  for (const text of ["", "  ", "/status", "/stop", "/OK", "/help"]) assert.equal(await reply(text), false);
  assert.equal(await reply("说明", { attachments: [{ id: "image", type: "image" }] }), false);
  assert.equal(await reply("说明", { quotedMessage: { text: "未知引用" } }), false);
  flags.shortcut = false;
  assert.equal(await reply("附件说明"), false);
  flags.shortcut = true;
  flags.approval = true;
  assert.equal(await reply("继续"), false);
  flags.approval = false;
  await reply("无权回答", { sender: { id: "other" } });
  assert.match(texts.at(-1)!, /无法回答/);
  assert.equal(calls.length, 0);
  await reply("/q");
  assert.equal(texts.at(-1), texts[0]);
  await reply("42%");
  assert.equal(calls.length, 1);
});

test("conflicting free-text prompts accept only a live quoted answer or an explicit fallback", async () => {
  const { ask, reply, texts, calls } = asyncQuestions();
  const quote = (messageId: string) => ({ quotedMessage: { messageId, text: "原题内容不能进入答案" } });
  await ask("first", freeText);
  await ask("second", freeText);
  assert.match(texts[1]!, /引用本条消息/);
  assert.doesNotMatch(texts[1]!, /@Q|\/q/);
  assert.equal(await reply("继续任务"), false);
  assert.equal(await reply("补充说明", quote("unrelated")), false);
  await reply("第一份答案", quote("mock-1"));
  assert.match(String(calls[0]![1]), /first.*第一份答案/);
  assert.doesNotMatch(String(calls[0]![1]), /原题内容/);
  assert.equal(await reply("过期回复", quote("mock-1")), true);
  assert.match(texts.at(-1)!, /问题已失效/);
  await reply("/q");
  const fallback = texts.at(-1)!.match(/\/q Q\w+ 1 文本/)?.[0];
  assert.ok(fallback);
  await reply(`${fallback} 2027`);
  assert.equal(calls.length, 2);
  assert.match(String(calls[1]![1]), /second.*2027/);
});

test("async number replies preserve original labels, item identity and expected turn", async () => {
  const { input, calls, texts, manager, codex } = asyncQuestions();
  await manager.presentAssistant(input.target, input.message, "s", "t", {
    itemId: "m",
    delivery: "async",
    text: "水果？\n- 1、苹果\n- 2、香蕉\n- 3、橙子",
    questions: [{ title: "水果？", options: ["1、苹果", "2、香蕉", "3、橙子"] }],
  });
  assert.equal(manager.has("r"), false);
  assert.match(texts[0]!, /直接回复 1、2、3/);
  assert.doesNotMatch(texts[0]!, /\/[aq]|Q[0-9a-f]{10}/);
  assert.equal(await manager.handleMessage({ ...input, rawText: "9" }), true);
  assert.match(texts.at(-1)!, /只有 3 个选项/);
  assert.equal(calls.length, 0);
  await manager.handleMessage({ ...input, rawText: "3" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[2], "t");
  assert.deepEqual(JSON.parse(String(calls[0]?.[1]).split("\n")[1]!), [
    { questionItemId: JSON.stringify(["request_user_input_async", "m", 0]), question: "水果？", answer: "3、橙子" },
  ]);
  assert.equal(codex.answers.length, 0);
  assert.equal(await manager.handleMessage({ ...input, rawText: "3" }), false);
});

test("a compact two-question prompt accepts one ordered reply, with no partial or duplicate steer", async () => {
  const { ask, reply, calls, texts } = asyncQuestions();
  await ask("two");
  assert.match(texts[0]!, /❶ 格式？\n1\. 文字\n2\. 表格\n\n❷ 语言？\n1、中文\n2、英文\n3、双语/);
  assert.match(texts[0]!, /按题序回复数字，例如 1 2/);
  assert.doesNotMatch(texts[0]!, /\/[aq]|Q[0-9a-f]{10}/);
  for (const rawText of ["12", "1 2 加个标题", "2027", "直接写正文"]) assert.equal(await reply(rawText), false);
  assert.equal(await reply("1 2", { attachments: [{ id: "img-1", type: "image" }] }), false);
  assert.equal(await reply("1 0"), true);
  assert.match(texts.at(-1)!, /第 2 题/);
  await reply("1 9");
  assert.match(texts.at(-1)!, /第 2 题只有 3 个选项/);
  await reply("1 2 3");
  assert.match(texts.at(-1)!, /共 2 题/);
  await reply("/q");
  assert.equal(texts.at(-1), texts[0]);
  assert.equal(calls.length, 0);
  await Promise.all([reply(" 2　 3 "), reply("1 1")]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], "s");
  assert.equal(calls[0]![2], "t");
  assert.deepEqual(JSON.parse(String(calls[0]![1]).split("\n")[1]!), [
    { questionItemId: JSON.stringify(["request_user_input_async", "two", 0]), question: "格式？", answer: "表格" },
    { questionItemId: JSON.stringify(["request_user_input_async", "two", 1]), question: "语言？", answer: "3、双语" },
  ]);
});

test("the answer example follows each question's choices and supports more than three questions", async () => {
  const { ask, reply, calls, texts } = asyncQuestions();
  await ask("many", [...twoQuestions, ...twoQuestions]);
  assert.match(texts[0]!, /例如 1 2 2 3/);
  await reply("1\n2\n2\n3");
  const answers = JSON.parse(String(calls[0]![1]).split("\n")[1]!);
  assert.deepEqual(answers.map((a: { answer: string }) => a.answer), ["文字", "2、英文", "表格", "3、双语"]);
});

test("overlapping and recently closed questions need a live matching quote for numeric replies", async () => {
  const { ask, reply, calls, texts } = asyncQuestions();
  const quote = (n: number) => ({ quotedMessage: { messageId: `mock-${n}`, text: "2 3" } });
  await ask("first");
  assert.equal(await reply("1 2", quote(99)), false);
  assert.equal(await reply("1 2", { quotedMessage: { text: "上条消息" } }), false);
  await ask("second");
  assert.match(texts[1]!, /引用本条消息/);
  await reply("1 2");
  assert.match(texts.at(-1)!, /有多组/);
  assert.equal(calls.length, 0);
  await reply("/q", quote(2));
  assert.match(texts.at(-1)!, /无法引用时可发送 \/a@Q\w+ 1 2/);
  await reply("1 2", quote(2));
  assert.match(String(calls[0]![1]), /second/);
  assert.doesNotMatch(String(calls[0]![1]), /first|3、双语/);
  await reply("1 2", quote(2));
  assert.match(texts.at(-1)!, /问题已失效/);
  await reply("1 2");
  assert.match(texts.at(-1)!, /请引用/);
  assert.equal(calls.length, 1);
  await reply("2 3", quote(1));
  assert.match(String(calls[1]![1]), /first/);
});

test("reviewing a new sheet immediately after submission offers a working fallback without quotes", async () => {
  const { ask, reply, calls, texts } = asyncQuestions();
  await ask("old");
  await reply("1 2");
  await ask("new");
  assert.match(texts.at(-1)!, /引用本条消息/);
  assert.doesNotMatch(texts.at(-1)!, /@Q/);
  await reply("/q");
  await reply(`/a@Q${questionSelector(texts.at(-1))} 2 3`);
  assert.equal(calls.length, 2);
  assert.match(String(calls[1]![1]), /new.*表格.*3、双语/);
});

test("numbers cannot bypass approval, sender or session checks, or answer an ambiguous sheet", async () => {
  const { ask, reply, flags, calls, texts } = asyncQuestions();
  await ask("auth");
  flags.approval = true;
  assert.equal(await reply("1 2"), true);
  assert.match(texts.at(-1)!, /仍有待审批.*没有批准/);
  assert.equal(calls.length, 0);
  flags.approval = false;
  flags.allowed = false;
  await reply("1 2");
  assert.match(texts.at(-1)!, /无法回答/);
  flags.allowed = true;
  await reply("1 2", { sender: { id: "someone-else" } });
  assert.match(texts.at(-1)!, /无法回答/);
  assert.equal(calls.length, 0);
  for (const options of [[], ["2、甲", "1、乙"], Array(10).fill("文字")]) {
    const f = asyncQuestions();
    await f.ask("mixed", [twoQuestions[0]!, { title: "如何补充？", options }]);
    assert.doesNotMatch(f.texts[0]!, /按题序回复数字/);
    assert.equal(await f.reply("1 2"), false);
    assert.equal(f.calls.length, 0);
  }
});

test("group answers still require an explicit selector and preserve the original choice labels", async () => {
  const { input, ask, reply, texts, calls } = asyncQuestions();
  input.target.conversation.kind = "group";
  await ask("group");
  const selector = questionSelector(texts[0]);
  assert.equal(await reply("1 2"), false);
  assert.equal(calls.length, 0);
  await reply(`/a@Q${selector} 1 2`);
  assert.match(String(calls[0]![1]), /文字.*2、英文/);
});

test("a failed first prompt releases the RPC without selecting an answer", async () => {
  const codex = new InputCapableCodexAdapter();
  const broken = delivery();
  broken.deliverText = async () => {
    throw new Error("rejected");
  };
  const manager = new BridgePendingInputManager({ codex, delivery: broken });
  await manager.start(startInput("r", "s", "t", "rpc"));
  assert.equal(manager.has("r"), false);
  assert.deepEqual(codex.answers[0]?.response.answers.choice?.answers, []);
});

test("explicit free input can be numeric and the first responder owns the draft", async () => {
  const input = startInput("r", "s", "t", "rpc");
  input.target.conversation.kind = "group";
  input.request.questions.push({ ...input.request.questions[0]!, id: "free", options: [] });
  const codex = new InputCapableCodexAdapter();
  const texts: string[] = [];
  const manager = new BridgePendingInputManager({ codex, delivery: delivery(texts) });
  await manager.start(input);
  const ref = questionSelector(texts[0]);
  await manager.handleMessage({ ...input, rawText: "/q Q" + ref + " 2 文本 2027" });
  await manager.handleMessage({ ...input, rawText: "/a1", message: { ...input.message, id: "b", sender: { id: "other" } } });
  assert.equal(codex.answers.length, 0);
  await manager.handleMessage({ ...input, rawText: "/a1", message: { ...input.message, id: "c" } });
  assert.deepEqual(codex.answers[0]?.response.answers.free?.answers, ["user_note: 2027"]);
});

test("a reply quoting an expired question cannot consume the new question", async () => {
  const codex = new InputCapableCodexAdapter();
  const sent = delivery();
  let n = 0;
  sent.deliverText = async () => ({ channelId: "mock", messageId: "r" + ++n, deliveredAt: "now" });
  const manager = new BridgePendingInputManager({ codex, delivery: sent });
  const first = startInput("r", "s", "t", "first");
  await manager.start(first);
  await manager.handleMessage({ ...first, rawText: "/a1" });
  const second = startInput("r", "s", "new", "next");
  await manager.start(second);
  await manager.handleMessage({
    ...second,
    rawText: "/a1",
    message: { ...second.message, quotedMessage: { messageId: "r1", text: "old prompt" } },
  });
  assert.equal(codex.answers.length, 1);
  assert.equal(manager.has("r"), true);
  manager.clearAll();
});

test("mobile separators, two-digit choices and full-width numbers work without changing the original labels", async () => {
  for (const raw of ["2,1", "２，１", "2、1", "２\n１", "/a 2, 1"]) {
    const f = asyncQuestions();
    await f.ask("m");
    await f.reply(raw);
    assert.deepEqual(JSON.parse(String(f.calls[0]?.[1]).split("\n")[1]!).map((r: { answer: string }) => r.answer), ["表格", "1、中文"]);
  }
  const f = asyncQuestions();
  await f.ask("single", [{title:"哪一项", options:Array.from({length:10}, (_, i) => "候选" + (i+1))}]);
  assert.match(f.texts[0]!, /1 到 10/);
  await f.reply("１０");
  assert.match(String(f.calls[0]![1]), /候选10/);
});

test("bare replies to a paused group of questions use RPC, with no ordinary steer or partial writes", async () => {
  for (const mixed of [true, false]) {
    const f = asyncQuestions();
    const q = f.input.request.questions[0]!;
    f.input.request.questions = [q, { ...q, id: "two", options: mixed ? [] : q.options }];
    await f.manager.start(f.input);
    assert.match(f.texts[0]!, mixed ? /每题一行/ : /按题序回复数字/);
    await f.reply("2\n1");
    assert.equal(f.codex.answers.length, 0);
    await f.reply(mixed ? "１\n２０２７，第一期" : "１，１");
    assert.deepEqual(f.codex.answers[0]?.response.answers, {
      choice: { answers: ["Yes"] }, two: { answers: [mixed ? "user_note: ２０２７，第一期" : "Yes"] },
    });
    assert.equal(f.calls.length, 0);
  }
});

test("review of a partial draft can only guide the next question, never silently overwrite the first", async () => {
  const f = asyncQuestions();
  await f.ask("draft");
  await f.reply("/a2");
  await f.reply("/q");
  assert.match(f.texts.at(-1)!, /已答 1\/2，当前第 2 题/);
  assert.doesNotMatch(f.texts.at(-1)!, /按题序/);
  await f.reply("/a 1 2");
  assert.match(f.texts.at(-1)!, /已保留/);
  await f.reply("３");
  assert.match(String(f.calls[0]?.[1]), /表格.*双语/);
  const mixed = asyncQuestions();
  await mixed.ask("draft", [twoQuestions[0]!, ...freeText]);
  await mixed.reply("/a1");
  await mixed.reply("三天");
  assert.match(String(mixed.calls[0]?.[1]), /文字.*三天/);
});

test("skip is an action even when an option shares its name, and quoted multiple numbers are never free text", async () => {
  const f = asyncQuestions();
  await f.ask("collision", [{ title: "怎么做", options: ["跳过", "继续"] }, ...freeText]);
  assert.match(f.texts[0]!, /用序号/);
  await f.reply("跳过\n明天");
  assert.match(f.texts.at(-1)!, /跳过 1 题/);
  assert.doesNotMatch(String(f.calls[0]?.[1]), /怎么做/);
  const g = asyncQuestions();
  await g.ask("m", [twoQuestions[0]!]);
  await g.reply("1，2", { quotedMessage: { messageId: "mock-1", text: "原题" } });
  assert.match(g.texts.at(-1)!, /只能选一项/);
  assert.equal(g.calls.length, 0);
});

test("old label quotes expire and option normalization retains the original numbered answer", async () => {
  for (const options of [["1.苹果","2.香蕉"],["１、苹果","２、香蕉"]]) {
    const f=asyncQuestions();
    await f.ask("m", [{ title:"水果", options }]);
    assert.doesNotMatch(f.texts[0]!, /1\. [1１]/);
    await f.reply("苹果");
    assert.ok(String(f.calls[0]?.[1]).includes(options[0]!));
    for (const text of ["香蕉","跳过","２"]) {
      await f.reply(text, { quotedMessage: { messageId: "mock-1", text: "原题" } });
      assert.match(f.texts.at(-1)!, /问题已失效/);
    }
  }
});

test("group one-answer commands need a live card or explicit group reference, early replies cannot answer the next prompt", async () => {
  const f = asyncQuestions();
  f.input.target.conversation.kind = "group";
  await f.manager.start(f.input);
  const selector = questionSelector(f.texts[0]);
  await f.reply("/a1", {groupPolicy:"feishu"});
  assert.match(f.texts.at(-1)!, /引用原题/);
  await f.reply("/a1@Q"+selector, {groupPolicy:"feishu",receivedAt:0});
  assert.equal(f.codex.answers.length, 0);
  await f.reply("/a1@Q"+selector, {groupPolicy:"feishu"});
  assert.equal(f.codex.answers.length, 1);
});

test("timeout reports the actual partial answers and keeps uncertain writes visible until resolution", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const fail of [false, true]) {
    const codex = new InputCapableCodexAdapter();
    const sent: string[] = [];
    const m = new BridgePendingInputManager({ codex, delivery: delivery(sent), timeoutMs: 100 });
    const input = startInput("r", "s", "t", "one");
    input.request.questions.push({ ...input.request.questions[0]!, id: "second" });
    await m.start(input);
    await m.start(startInput("r", "s", "t", "next"));
    await m.handleMessage({ ...input, rawText: "/a1" });
    if (fail) codex.resolveUserInput = async () => { throw Error("lost acknowledgment"); };
    t.mock.timers.tick(110);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (fail) {
      assert.match(m.overview("r")!, /待核实/);
      await m.handleMessage({ ...input, rawText: "/q" });
      assert.match(sent.at(-1)!, /待核实/);
      assert.equal(m.has("r"), true);
      await m.handleResolved("r", "one");
    } else {
      assert.deepEqual(codex.answers[0]?.response.answers, { choice: {answers:["Yes"]}, second: {answers:[]} });
      assert.match(sent.join("\n"), /已提交 1 题，剩余 1 题按未回答处理/);
    }
    assert.equal(m.clearTurn("r", "s", "t"), 1);
  }
});

test("a lone choice in a set gets a correction, and an Other note can be entered on its own line", async () => {
  const f = asyncQuestions();
  await f.ask("two");
  assert.equal(await f.reply("1"), true);
  assert.match(f.texts.at(-1)!, /本组共 2 题/);
  assert.equal(f.calls.length, 0);
  const g = asyncQuestions();
  const q = g.input.request.questions[0]!;
  g.input.request.questions = [{ ...q, isOther: true }, { ...q, id:"note", options: [] }];
  await g.manager.start(g.input);
  await g.reply("2 换一种格式\n1，2 只是示例");
  assert.deepEqual(g.codex.answers[0]?.response.answers, {
    choice: { answers: ["None of the above", "user_note: 换一种格式"] },
    note: { answers: ["user_note: 1，2 只是示例"] },
  });
});
