// Optional integration check. Requires an installed Codex CLI. Never contacts a chat channel.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ApprovalManager } from "../dist/src/approvals/approval-manager.js";
import { FeishuAdapter } from "../dist/src/channels/feishu/feishu-adapter.js";
import { FakeFeishuTransportFactory, sampleFeishuCardActionEvent, sampleFeishuTextEvent } from "../dist/tests/helpers/feishu-fakes.js";
import { AppServerCodexAdapter } from "../dist/src/codex/app-server-codex-adapter.js";
import { WeixinAdapter, weixinMessageToChannelMessage } from "../dist/src/channels/weixin/weixin-adapter.js";
import { ReminderStore } from "../dist/src/reminders/store.js";
import { legacyGuide } from "../dist/src/reminders/legacy.js";
import { Bridge } from "../dist/src/bridge/bridge.js";
import { MockChannelAdapter } from "../dist/src/channels/mock/mock-channel-adapter.js";
import { SilentLogger } from "../dist/src/logging/logger.js";
import { startDiagnostics } from "../dist/src/logging/runtime-events.js";
import { FileStateStore } from "../dist/src/state/file-state-store.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-interop-"));
const cwd = path.join(root, "workspace");
const home = path.join(root, "home");
for (const dir of [cwd, home]) fs.mkdirSync(dir);
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|SYSTEMROOT|COMSPEC|PATHEXT|WINDIR|TMPDIR|TMP|TEMP|CHAT_CODEX_BIN)$/i.test(key)) delete process.env[key];
}
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: home, NO_PROXY: "127.0.0.1" });
process.chdir(cwd);

const questions = ["scope", "format", "delivery"].map((id, i) => ({
  id,
  header: id,
  question: `Question ${i + 1}?`,
  options: [1, 2, 3].map((v) => ({ label: `${id}-${v}`, description: `choice ${v}` })),
}));
const fruit = { title: "你选择哪一种水果？", options: ["1、苹果", "2、香蕉", "3、橙子"] };
const format = { title: "用哪种格式？", options: ["短文", "表格"] };
const note = { title: "还有什么补充？" };
const asyncSheets = {
  async: { questions: [fruit], hint: "直接回复 1、2、3", input: "3", answers: ["3、橙子"] },
  "async-batch": { questions: [format, fruit], hint: "按题序回复数字，例如 1 2", input: "1 2", answers: ["短文", "2、香蕉"] },
  "async-mobile": { questions: [format, fruit], hint: "按题序回复数字", input: "２，１", answers: ["表格", "1、苹果"] },
  "async-label": { questions: [fruit], hint: "选项原文", input: "香蕉", answers: ["2、香蕉"] },
  "async-lines": { questions: [note, { title: "哪一年？" }], hint: "每题一行", input: "写给用户\n2027", answers: ["写给用户", "2027"] },
  "async-mixed": { questions: [format, note], hint: "每题一行", input: "2\n3 天", answers: ["表格", "3 天"] },
  "async-text": { questions: [note], hint: "直接回复文字即可", input: "还剩 42%", answers: ["还剩 42%"] },
};
const summaries = ["核对当前协议。", "整理这次变更。", "检查测试结果。", "准备最终说明。"];
let scenario, counter, bodies, release, groupJob;
const server = http.createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url.endsWith("/responses")) return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  bodies.push(Buffer.concat(chunks).toString());
  const n = ++counter;
  if (asyncSheets[scenario] && n === 2)
    await new Promise((resolve) => {
      release = resolve;
    });
  const id = `resp-${n}`;
  let item = {
    type: "message",
    role: "assistant",
    phase: "final_answer",
    id: `msg-${n}`,
    content: [{ type: "output_text", text: `done-${scenario}` }],
  };
  if (n === 1 && (scenario === "rpc" || asyncSheets[scenario])) {
    item = {
      type: "function_call",
      call_id: `ask-${scenario}`,
      name: scenario === "rpc" ? "request_user_input" : "request_user_input_async",
      arguments: JSON.stringify({ questions: asyncSheets[scenario]?.questions ?? questions }),
    };
  }
  if (n === 1 && scenario.startsWith("mcp-")) {
    item = {
      type: "function_call",
      namespace: "mcp__fixture",
      name: "edit_note",
      call_id: "mock_edit",
      arguments: JSON.stringify({ label: "fixture-private-value" }),
    };
  }
  if (scenario === "timer-create" && n === 1) {
    item = {type:"function_call",call_id:"create-real",name:"manage_reminder",
      arguments:JSON.stringify({action:"create",kind:"after",seconds:180,instruction:"准备开会"})};
  }
  if (scenario === "timer-before-pause" && n === 1) {
    item = {
      type: "function_call",
      call_id: "before-pause",
      name: "manage_reminder",
      arguments: JSON.stringify({ action: "create", kind: "after", seconds: 30, instruction: "检查烤箱" }),
    };
  }
  if (scenario === "timer-web-create" && n === 1) {
    item = {
      type: "function_call",
      call_id: "web-check",
      name: "manage_reminder",
      arguments: JSON.stringify({
        action: "create",
        kind: "interval",
        seconds: 300,
        mode: "work",
        instruction: "联网查看示例服务的额度重置公告",
        condition: "仅在有新公告时通知",
      }),
    };
  }
  if (scenario === "timer-web-fired") {
    item.content[0].text = JSON.stringify({ status: "notify", summary: "模拟公告已更新。" });
  }
  if (["group-native", "group-cli"].includes(scenario) && n <= 2) {
    const action = n === 1 ? "context" : "create";
    const task = { kind: "after", seconds: 180, mode: "work", instruction: "在本群汇报项目变更" };
    const cmd =
      n === 1
        ? "chat-codex timer context"
        : "chat-codex timer create --stdin <<'JSON'\n" + JSON.stringify(task) + "\nJSON";
    item = {
      type: "function_call",
      call_id: scenario + "-" + n,
      name: scenario === "group-native" ? "manage_reminder" : "exec_command",
      arguments: JSON.stringify(scenario === "group-cli" ? { cmd } : n === 1 ? { action } : { action, ...task }),
    };
  }
  if (["group-native-update", "group-cli-update"].includes(scenario) && n <= 4) {
    const { id, revision } = groupJob;
    const { action, ...payload } = [
      { action: "list" },
      { action: "replace", id, revision, kind: "after", seconds: 120 },
      { action: "replace", id, revision: revision + 1, instruction: "在本群汇报最新项目变更" },
      { action: "create", kind: "after", seconds: 420, instruction: "提醒本群开会" },
    ][n - 1];
    const cmd =
      action === "list"
        ? "chat-codex timer list"
        : "chat-codex timer " +
          (action === "replace" ? "update" : action) +
          " --stdin <<'JSON'\n" +
          JSON.stringify(payload) +
          "\nJSON";
    item = {
      type: "function_call",
      call_id: scenario + "-" + n,
      name: scenario === "group-native-update" ? "manage_reminder" : "exec_command",
      arguments: JSON.stringify(scenario === "group-cli-update" ? { cmd } : { action, ...payload }),
    };
  }
  if (scenario === "legacy-work" && n === 1) {
    const cmd = 'chat-codex timer create --stdin <<\'JSON\'\n{"mode":"work","kind":"after","seconds":300,"instruction":"查看示例服务状态"}\nJSON';
    item = { type: "function_call", name: "exec_command", call_id: "legacy-work", arguments: JSON.stringify({ cmd }) };
  }
  if(n===1 && ["legacy-create","legacy-list"].includes(scenario)){
    const cmd=scenario==="legacy-list" ? "chat-codex timer list" :
      'chat-codex timer create --stdin <<\'JSON\'\n{"kind":"after","seconds":180,"instruction":"喝水测试"}\nJSON';
    item={type:"function_call",name:"exec_command",call_id:"call-"+scenario,arguments:JSON.stringify({cmd})};
  }
  if (n === 1 && scenario==="timer-list") {
    item = {type:"function_call",call_id:"scheduler",name:"manage_reminder",arguments:JSON.stringify({action:"list"})};
  }
  if ((scenario === "live-create" || scenario === "live-due") && n === 1) {
    // Codex's in-turn wait only. Never request any change to system power or the host clock.
    item = {
      type: "function_call",
      namespace: "clock",
      name: "sleep",
      call_id: "wait-" + scenario,
      arguments: JSON.stringify({ duration_ms: 8000 }),
    };
  }
  if (scenario === "live-create" && n === 2) {
    item = {
      type: "function_call",
      name: "manage_reminder",
      call_id: "supplement-create",
      arguments: JSON.stringify({ action: "create", kind: "after", seconds: 900, instruction: "模拟取件" }),
    };
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    [
      { type: "response.created", response: { id } },
      ...(["summaries","timer-fired"].includes(scenario) ? summaries.map((text, index) => ({
        type: "response.output_item.done",
        item: index === 0
          ? { type: "reasoning", id: "rs_demo", summary: [{ type: "summary_text", text }] }
          : { ...item, phase: "commentary", id: `comment-${index}`, content: [{ type: "output_text", text }] },
      })) : []),
      { type: "response.output_item.done", item },
      { type: "response.completed", response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
  );
});

function adapter() {
  return new AppServerCodexAdapter({
    codexHome: home,
    requestTimeoutMs: 10_000,
    runPolicy: { permissionMode: "approval", sandbox: "read-only" },
  });
}

async function until(predicate, label) {
  const deadline = Date.now() + 12_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await wait(10);
  }
}

function reset(name) {
  scenario = name;
  counter = 0;
  bodies = [];
  release = undefined;
}

async function restoredFirstMessage(session) {
  reset("restored-refresh");
  const rootDir = path.join(root, "bridge");
  const routeKey = "mock:mock-account:direct:mock-user";
  const previous = new FileStateStore({ rootDir });
  previous.bindSession(routeKey, session);
  previous.setSessionContextSnapshot({
    sessionId: session.id,
    observedBy: "chat-codex-turn",
    fingerprint: { sessionId: session.id, detectedAt: new Date(0).toISOString(), source: "rollout", updatedAtMs: 1 },
  });
  const state = new FileStateStore({ rootDir });
  assert.equal(state.getBinding(routeKey)?.sessionId, session.id);
  assert.equal(state.getSession(session.id), undefined);
  const channel = new MockChannelAdapter();
  const codex = adapter();
  const bridge = new Bridge({
    codex, channel, state, cwd, logger: new SilentLogger(),
    contextRefresh: { defaultPolicy: { mode: "reload" } },
  });
  const logs = path.join(root, "diagnostics");
  process.env.CHAT_CODEX_LOG_DIR = logs;
  const finish = startDiagnostics();
  try {
    await bridge.start();
    await channel.emitText("continue after restart");
    await until(() => channel.sentMessages.some(({ text }) => /done-restored-refresh|失败|未提交/.test(text)), "restored first reply");
    await bridge.waitForIdle();
  } finally {
    await bridge.stop();
    finish();
  }
  const events = fs.readdirSync(logs).flatMap((file) =>
    fs.readFileSync(path.join(logs, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
  const methods = events.filter((row) => row.event === "rpc.start").map((row) => row.method);
  const texts = channel.sentMessages.map(({ text }) => text);
  console.log(scenario, methods.join(" → "), counter, "local requests", texts.some((s) => s.includes("active writer")) ? "writer conflict" : "");
  assert.equal(methods.filter((m) => m === "initialize").length, 1);
  assert.equal(methods.filter((m) => m === "thread/resume").length, 1);
  assert.equal(methods.filter((m) => m === "turn/start").length, 1);
  assert.equal(counter, 1);
  assert.ok(texts.some((s) => s.includes("已在发送前重新加载") && s.includes("done-resume")));
  assert.equal(texts.filter((s) => s === "done-restored-refresh").length, 1);
  assert.equal(state.getBinding(routeKey)?.sessionId, session.id);
}

async function writerHandoff(session) {
  reset("writer-handoff");
  const owner = adapter();
  const next = adapter();
  const logs = path.join(root, "handoff-logs");
  process.env.CHAT_CODEX_LOG_DIR = logs;
  const finish = startDiagnostics();
  try {
    await owner.resumeSession(session.id);
    const acquiring = next.resumeSession(session.id);
    // Wait for a real writer conflict, not a fixed delay that might precede startup.
    await Promise.race([
      until(() => fs.readdirSync(logs).some((file) =>
        fs.readFileSync(path.join(logs, file), "utf8").includes('"session.writer_busy"')), "writer contention"),
      acquiring.then(() => assert.fail("two app servers acquired the same thread")),
    ]);
    assert.equal(counter, 0);
    await owner.stop();
    const resumed = await acquiring;
    assert.equal(resumed.id, session.id);
    const refreshed = await next.reloadSession(session.id);
    assert.equal(refreshed.session.id, session.id);
    assert.equal(counter, 0, "releasing, resuming and refreshing must not start model work");
    console.log(scenario, "ok", counter, "local requests");
  } finally {
    await Promise.all([owner.stop(), next.stop()]);
    finish();
  }
}

async function legacyConversation() {
  const stateDir = path.join(root, "legacy-chat");
  const file = path.join(stateDir, "reminders.sqlite");
  const routeKey = "mock:bot:direct:peer";
  const fresh = adapter();
  reset("legacy-existing");
  let old;
  try {
    old = await fresh.startSession({ cwd, routeKey });
    for await (const e of fresh.run(old.id, "Original session without dynamic tools"))
      assert.notEqual(e.type, "turn.failed");
  } finally {
    await fresh.stop();
  }
  const state = new FileStateStore({ rootDir: stateDir });
  const at = new Date().toISOString();
  state.trustRoute({
    routeKey,
    channelId: "mock",
    accountId: "bot",
    conversationKind: "direct",
    conversationId: "peer",
    trustedAt: at,
    trustedBySenderId: "peer",
    trustMethod: "pairing_code",
    createdAt: at,
    updatedAt: at,
  });
  state.bindSession(routeKey, old);
  let now = Date.now();
  const staleDir = path.join(root, "stale");
  fs.mkdirSync(staleDir);
  fs.writeFileSync(path.join(staleDir, "chat-codex"), "#!/bin/sh\necho STALE_GLOBAL\nexit 97\n", { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = staleDir + path.delimiter + originalPath;
  for (const phase of [1, 2]) {
    const channel = new MockChannelAdapter({ id: "mock", accountId: "bot" });
    channel.reminderIdentity = () => "test";
    const codex = new AppServerCodexAdapter({
      codexHome: home,
      requestTimeoutMs: 10000,
      runPolicy: { permissionMode: "approval", sandbox: "workspace-write" },
    });
    const current = new FileStateStore({ rootDir: stateDir });
    const bridge = new Bridge({
      channel,
      codex,
      state: current,
      cwd,
      progressMode: "silent",
      reminders: { file, now: () => now, zone: "Asia/Shanghai" },
    });
    async function send(name, prompt) {
      reset(name);
      await channel.emitText(prompt, { senderId: "peer", conversationId: "peer" });
      await bridge.waitForIdle();
      assert.equal(current.getBinding(routeKey).sessionId, old.id);
      const user = JSON.parse(bodies[0])
        .input.filter((i) => i.role === "user")
        .at(-1);
      const input = user.content.map((x) => x.text).join("");
      assert.equal(input, prompt + (name === "legacy-create" ? "\n\n" + legacyGuide : ""));
      assert.equal(bodies.at(-1).split(legacyGuide).length - 1, 1);
      assert.ok(!bodies.join("").includes("[Chat-Codex clock]"));
      assert.ok(!bodies.join("").includes("STALE_GLOBAL"));
      return channel.sentMessages.at(-1).text;
    }
    try {
      if (phase === 2) reset("legacy-fired");
      await bridge.start();
      if (phase === 1) {
        assert.equal(await send("legacy-create", "三分钟后提醒我喝水"), "done-legacy-create");
        assert.match(channel.sentMessages.at(-2).text, /^【Chat-Codex · 已设置】/);
        assert.doesNotMatch(channel.sentMessages.at(-2).text, /done-legacy-create/);
        assert.equal(bridge.reminderOverview().length, 1);
        assert.equal(await send("legacy-list", "我目前有哪些定时任务？"), "done-legacy-list");
        const output = JSON.parse(bodies[1]).input.filter(i=>i.type==="function_call_output").at(-1);
        assert.match(JSON.stringify(output),/喝水测试/);
        assert.match(JSON.stringify(output),/revision/);
      } else {
        await until(() => channel.sentMessages.length > 0, "legacy timer");
        assert.equal(channel.sentMessages.at(-1).text, "done-legacy-fired");
        assert.equal(counter, 1);
        assert.ok(bodies[0].includes("This is a scheduled task."));
        const db = new ReminderStore(file);
        try {
          assert.equal(db.recent(db.list()[0].id)[0].thread, old.id);
        } finally {
          db.close();
        }
        assert.equal(await send("legacy-follow", "刚才那个提醒是什么？"), "done-legacy-follow");
        assert.equal(counter, 1);
        assert.ok(bodies[0].includes("done-legacy-fired"));
        assert.equal(await send("legacy-work", "五分钟后查看示例服务的状态"), "done-legacy-work");
        assert.match(channel.sentMessages.at(-2).text, /^【Chat-Codex · 已设置】/);
        const work = bridge.reminderOverview().filter((job) => job.status === "active");
        assert.equal(work.length, 1);
        assert.equal(work[0].project, cwd);
        console.log("legacy private work ok · local timer CLI activates a project check without a draft");
      }
    } finally {
      await bridge.stop();
    }
    now += 180000;
  }
  process.env.PATH = originalPath;
  console.log("legacy ok · one guide, local create/list, restart, bound turn and follow-up");
}

async function scheduledGroup(name) {
  const dir = path.join(root, name);
  const setup = new FileStateStore({ rootDir: dir });
  const channel = new MockChannelAdapter({ id: "mock", accountId: "bot", groupPolicy: "feishu" });
  channel.reminderIdentity = () => "fixture";
  const sendText = channel.sendText.bind(channel);
  channel.sendText = async (...args) => {
    const result = await sendText(...args);
    return { ...result, serverMessageId: "ack-" + result.messageId };
  };
  const key = "mock:bot:group:oc_team";
  const at = new Date().toISOString();
  const peer = { conversationKind: "group", conversationId: "oc_team", senderId: "ou_super" };
  setup.trustRoute({
    routeKey: key,
    channelId: "mock",
    accountId: "bot",
    conversationKind: "group",
    conversationId: "oc_team",
    trustedAt: at,
    trustedBySenderId: peer.senderId,
    trustMethod: "pairing_code",
    createdAt: at,
    updatedAt: at,
  });
  if (name === "group-cli") {
    const old = adapter();
    try {
      reset("original-group");
      const session = await old.startSession({ cwd, routeKey: key });
      for await (const event of old.run(session.id, "Existing group conversation"))
        assert.notEqual(event.type, "turn.failed");
      setup.bindSession(key, session);
    } finally {
      await old.stop();
    }
  }
  // A new process restores the binding from disk without inheriting a live adapter.
  const state = new FileStateStore({ rootDir: dir });
  let now = Date.now();
  const codex = new AppServerCodexAdapter({
    codexHome: home,
    requestTimeoutMs: 10000,
    runPolicy: { permissionMode: "approval", sandbox: "workspace-write" },
  });
  const bridge = new Bridge({
    state,
    channel,
    codex,
    cwd,
    feishuGroupMemberStateRootDir: dir,
    reminders: { file: path.join(dir, "timers.sqlite"), now: () => now, zone: "Asia/Shanghai" },
  });
  try {
    await bridge.start();
    await channel.emitText("/name 管理员", peer);
    reset(name);
    await channel.emitText("三分钟后在本群汇报项目变更", peer);
    await bridge.waitForIdle();
    assert.equal(counter, 3, JSON.stringify(channel.sentMessages.map((m) => m.text)));
    const context = JSON.parse(bodies[1])
      .input.filter((i) => i.type === "function_call_output")
      .at(-1);
    assert.match(JSON.stringify(context), /whole current group/);
    assert.ok(channel.sentMessages.some((m) => m.text.includes("已设置") && m.text.includes("结果将发到本群")));
    assert.ok(!channel.sentMessages.some((m) => m.text.includes("/timer confirm")));
    const sessionId = state.getBinding(key).sessionId;
    if (name === "group-cli") assert.equal(sessionId, setup.getBinding(key).sessionId);
    assert.equal(bridge.reminderOverview()[0].status, "active");
    groupJob = bridge.reminderOverview()[0];
    reset(name + "-update");
    await channel.emitText("先改成两分钟后，再把内容改成汇报最新变更，另外七分钟后提醒本群开会", peer);
    await bridge.waitForIdle();
    assert.equal(counter, 5);
    assert.ok(bodies[1].includes(groupJob.id));
    const edited = bridge.reminderOverview().find(job => job.id === groupJob.id);
    assert.equal(bridge.reminderOverview().length, 2);
    assert.equal(edited.revision, groupJob.revision + 2);
    assert.equal(edited.title, "在本群汇报最新项目变更");
    assert.ok(bridge.reminderOverview().some(job => job.title === "提醒本群开会"));
    assert.equal(channel.sentMessages.filter((m) => m.text.includes("已更新")).length, 2);
    assert.equal(channel.sentMessages.filter((m) => m.text.includes("已设置")).length, 2);
    assert.ok(!channel.sentMessages.some((m) => /\/timer confirm|尚未生效/.test(m.text)));
    reset("group-fired");
    now += 120000;
    await channel.emitText("/timer", peer);
    const scheduled = () => channel.sentMessages.filter((m) => m.options?.scheduled);
    await until(() => bridge.reminderOverview().find(job => job.id === groupJob.id).last.includes("已受理"), "scheduled group delivery");
    assert.equal(counter, 1);
    assert.equal(scheduled().length, 1);
    assert.equal(scheduled()[0].target.routeKey, key);
    assert.equal(scheduled()[0].text, "done-group-fired");
    assert.equal(state.getBinding(key).sessionId, sessionId);
    assert.match(bodies[0], /This is a scheduled task/);
    assert.ok(bodies[0].includes("三分钟后在本群汇报项目变更"));
    const due = JSON.parse(bodies[0]).input.filter((message) => message.role === "user").at(-1);
    assert.ok(JSON.stringify(due).includes("在本群汇报最新项目变更"));
    console.log(name, "ok · two edits plus a second schedule in one message, delivery to the original group");
  } finally {
    await bridge.stop();
  }
}

async function liveSteering() {
  const dir = path.join(root, "live");
  const state = new FileStateStore({ rootDir: dir });
  const channel = new MockChannelAdapter({ id: "mock", accountId: "bot" });
  channel.reminderIdentity = () => "fixture";
  const key = "mock:bot:direct:peer";
  const at = new Date().toISOString();
  state.trustRoute({
    routeKey: key,
    channelId: "mock",
    accountId: "bot",
    conversationKind: "direct",
    conversationId: "peer",
    trustedAt: at,
    trustedBySenderId: "peer",
    trustMethod: "pairing_code",
    createdAt: at,
    updatedAt: at,
  });
  const file = path.join(dir, "timers.sqlite");
  let now = Date.parse("2026-12-15T19:42:44+08:00");
  const codex = adapter();
  const run = codex.run.bind(codex);
  let waits = 0;
  const turns = [];
  codex.run = async function* (...args) {
    for await (const event of run(...args)) {
      if (event.type === "assistant.progress" && event.text.includes("Codex 正在等待")) waits++;
      if (event.type === "turn.started") turns.push(event.turnId);
      yield event;
    }
  };
  const bridge = new Bridge({
    state,
    channel,
    codex,
    cwd,
    steerDebounceMs: 5,
    reminders: { file, now: () => now, zone: "Asia/Shanghai" },
  });
  const send = (text) => channel.emitText(text, { senderId: "peer", conversationId: "peer" });
  try {
    await bridge.start();
    reset("live-create");
    await send("先处理第一件事情");
    await until(() => waits === 1 || counter > 1, "foreground Codex clock tool");
    assert.equal(waits, 1, "Codex must actually enter its clock tool");
    now += 6000;
    await send("15分钟后提醒我取件");
    await until(() => channel.sentMessages.some((m) => m.text === "done-live-create"), "steered timer create");
    await bridge.waitForIdle();
    assert.equal(turns.length, 1);
    assert.ok(bodies[1].includes("Sleep interrupted by new input"));
    assert.ok(bodies[1].includes("15分钟后提醒我取件"));
    assert.match(bridge.reminderOverview()[0].next, /19:57:50/);
    assert.equal(channel.sentMessages.filter((m) => m.text.startsWith("【Chat-Codex · 已设置】")).length, 1);
    reset("live-due");
    await send("继续处理另一件事");
    await until(() => waits === 2 || counter > 1, "second Codex clock tool");
    assert.equal(waits, 2);
    now += 901000;
    await send("/timer");
    await until(
      () => channel.sentMessages.some((m) => m.text === "done-live-due"),
      "scheduled input interrupts Codex clock",
    );
    await bridge.waitForIdle();
    assert.ok(bodies[1].includes("Sleep interrupted by new input"));
    assert.match(bodies[1], /Scheduled for: 2026-12-15 19:57:50 Tuesday/);
    assert.match(bodies[1], /Dispatched at: 2026-12-15 19:57:51 Tuesday/);
    const supplement = JSON.parse(bodies[1]).input.filter((item) => item.role === "user").at(-1);
    assert.match(JSON.stringify(supplement), /Scheduled for:/);
    assert.doesNotMatch(JSON.stringify(supplement), /当前会话|排查号|Chat-Codex/);
    assert.equal(turns.length, 2);
    const db = new ReminderStore(file);
    try {
      const [entry] = db.recent(db.list()[0].id);
      assert.equal(entry.turn, turns[1]);
      assert.equal(entry.state, "submitted");
    } finally {
      db.close();
    }
    assert.equal(channel.sentMessages.filter((m) => m.text === "done-live-due").length, 1);
    console.log(
      "live steering ok · original turn + 6s supplement → anchored timer → Codex clock interrupted by due input",
    );
  } finally {
    await bridge.stop();
  }
}

async function mcpApproval(platform, native, allow) {
  const name = ["mcp", platform, native ? "form" : "legacy", allow ? "allow" : "deny"].join("-");
  const dir = path.join(root, name);
  const factory = new FakeFeishuTransportFactory();
  const sent = [];
  const account = { accountId: "bot", token: "fixture", savedAt: "login", baseUrl: "https://example.invalid" };
  const weixin = platform === "weixin";
  const channel = weixin
    ? new WeixinAdapter({
        id: "weixin-fixture",
        accountId: "bot",
        pollOnStart: false,
        stateDir: dir,
        outboundMinIntervalMs: 0,
        store: { loadAccount: () => account, getDefaultAccount: () => account, rootDir: dir },
        apiOptions: {
          fetch: async (url, init) => {
            if (String(url).endsWith("/sendmessage")) sent.push(JSON.parse(init.body).msg.item_list[0].text_item.text);
            return Response.json({ ret: 0, message_id: "wx-" + sent.length, typing_ticket: "test" });
          },
        },
      })
    : new FeishuAdapter({
        accountId: "bot",
        appId: "cli_1234567890abcdef",
        appSecret: "fixture",
        transportFactory: factory,
      });
  const state = new FileStateStore({ rootDir: dir });
  const approvals = new ApprovalManager();
  const chat = weixin ? "peer" : "oc_direct";
  const key = channel.id + ":bot:direct:" + chat;
  const at = new Date().toISOString();
  state.trustRoute({
    routeKey: key,
    channelId: channel.id,
    accountId: "bot",
    conversationKind: "direct",
    conversationId: chat,
    trustedAt: at,
    trustedBySenderId: weixin ? "peer" : "ou_user",
    trustMethod: "pairing_code",
    createdAt: at,
    updatedAt: at,
  });
  const bridge = new Bridge({
    channel,
    codex: adapter(),
    state,
    approvals,
    cwd,
    routeTrustMode: "real_channels",
    progressMode: "silent",
  });
  let seq = 0;
  const send = (text) =>
    weixin
      ? bridge.handleMessage(
          weixinMessageToChannelMessage(channel.id, "bot", {
            message_id: String(++seq),
            create_time_ms: Date.now(),
            from_user_id: "peer",
            context_token: "wx_fixture",
            item_list: [{ type: 1, text_item: { text } }],
          }),
        )
      : factory.dispatcher.emitReceive(sampleFeishuTextEvent({ message: { content: JSON.stringify({ text }) } }));
  try {
    reset(name);
    await bridge.start();
    await send("只调用本机测试工具");
    await until(() => approvals.list(key)[0]?.presentation?.phase === "ready" || counter > 1, name + " approval");
    const [pending] = approvals.list(key);
    assert.equal(pending?.kind, "mcp_tool", name);
    assert.equal(counter, 1);
    if (weixin) {
      const prompt = sent.find((s) => s.includes("MCP 工具审批"));
      assert.match(prompt, /fixture[\s\S]*edit_note[\s\S]*\/OK[\s\S]*\/NO/);
      assert.doesNotMatch(prompt, /fixture-private-value|\/P /);
      await send("/p");
      assert.equal(approvals.list(key).length, 1);
      await send(allow ? "/ok" : "/no");
    } else {
      const [card] = [...factory.client.replyPayloads, ...factory.client.createPayloads].filter(
        (p) => p.data.msg_type === "interactive",
      );
      const data = JSON.parse(card.data.content);
      assert.equal(data.header.title.content, "MCP 工具审批");
      assert.match(card.data.content, /fixture.*edit_note/);
      assert.doesNotMatch(card.data.content, /fixture-private-value/);
      const buttons = data.elements.find((e) => e.tag === "action").actions;
      assert.deepEqual(
        buttons.map((b) => b.value.decision),
        ["approve", "deny"],
      );
      const event = sampleFeishuCardActionEvent({ action: { value: buttons[allow ? 0 : 1].value } });
      const click = (input) => factory.dispatcher.emitCardAction(input);
      await click({ ...event, operator: { open_id: "ou_elsewhere" } });
      assert.equal(approvals.list(key).length, 1);
      const result = await click(event);
      assert.equal(result.toast.type, "success");
      assert.notEqual((await click(event)).toast.type, "success");
    }
    await until(() => counter === 2, name + " response");
    await bridge.waitForIdle();
    const output = JSON.stringify(
      JSON.parse(bodies[1])
        .input.filter((i) => i.type === "function_call_output")
        .at(-1),
    );
    if (allow) assert.match(output, /MOCK_NOTE_EDIT_1/);
    else {
      assert.doesNotMatch(output, /MOCK_NOTE_EDIT/);
      assert.match(output, /user (rejected|cancelled) MCP tool call/);
    }
    assert.equal(approvals.open(key).length, 0);
    assert.equal((weixin ? sent : factory.client.sentTexts()).filter((s) => s.includes("done-" + name)).length, 1);
    console.log(name, "ok · scoped approval and tool outcome");
  } finally {
    await bridge.stop();
  }
}

async function scheduledWeixin() {
  const file = path.join(root, "reminders.sqlite");
  const stateDir = path.join(root, "weixin");
  const stateRoot = path.join(root, "bridge");
  const sent = [];
  const account = { accountId: "bot", token: "fixture", savedAt: "login", baseUrl: "https://example.invalid" };
  const inbound = weixinMessageToChannelMessage("weixin-fixture", "bot", {
    message_id: "100",
    from_user_id: "peer",
    context_token: "test_weixin_context",
    item_list: [{ type: 1, text_item: { text: "记得三分钟后叫我开会" } }],
  });
  let clock = Date.now();
  function open() {
    const channel = new WeixinAdapter({
      id: "weixin-fixture",
      accountId: "bot",
      pollOnStart: false,
      stateDir,
      store: { loadAccount: () => account, getDefaultAccount: () => account, rootDir: stateDir },
      outboundMinIntervalMs: 0,
      apiOptions: {
        fetch: async (url, init) => {
          if (String(url).endsWith("/sendmessage")) sent.push(JSON.parse(init.body).msg);
          return Response.json({ ret: 0, message_id: "999", typing_ticket: "fixture" });
        },
      },
    });
    const state = new FileStateStore({ rootDir: stateRoot });
    if (!state.getTrustedRoute(inbound.routeKey)) {
      const at = new Date(clock).toISOString();
      state.trustRoute({
        routeKey: inbound.routeKey,
        channelId: channel.id,
        accountId: "bot",
        conversationKind: "direct",
        conversationId: "peer",
        trustedAt: at,
        trustedBySenderId: "peer",
        trustMethod: "pairing_code",
        createdAt: at,
        updatedAt: at,
      });
    }
    return new Bridge({
      state,
      codex: adapter(),
      channel,
      cwd,
      routeTrustMode: "real_channels",
      reminders: { file, now: () => clock, monotonicNow: () => 0, zone: "Asia/Shanghai" },
    });
  }
  reset("timer-create");
  const first = open();
  try {
    await first.start();
    await first.handleMessage(inbound);
    await until(() => sent.length > 0, "timer receipt");
    await first.waitForIdle();
    assert.equal(sent.length, 2);
    assert.match(sent[0].item_list[0].text_item.text, /^【Chat-Codex · 已设置】/);
    assert.doesNotMatch(sent[0].item_list[0].text_item.text, /done-timer-create/);
    assert.equal(sent[1].item_list[0].text_item.text, "done-timer-create");
    assert.notEqual(sent[0].client_id, sent[1].client_id);
    assert.ok(sent.every((page) => page.to_user_id === "peer" && page.context_token === "test_weixin_context"));
    assert.equal(first.reminderOverview().length, 1);
  } finally {
    await first.stop();
  }
  const bound = new FileStateStore({ rootDir: stateRoot }).getBinding(inbound.routeKey)?.sessionId;
  assert.ok(bound);
  sent.length = 0;
  clock += 180_000;
  reset("timer-fired");
  const logs = path.join(root, "timer-logs");
  process.env.CHAT_CODEX_LOG_DIR = logs;
  const finish = startDiagnostics();
  const second = open();
  try {
    await second.start();
    await until(() => sent.length > 0, "scheduled result");
    assert.equal(sent.length, 1, "Weixin stays silent through scheduled commentary after restart");
    assert.equal(sent[0].item_list[0].text_item.text, "done-timer-fired");
    assert.equal(sent[0].to_user_id, "peer");
    assert.equal(sent[0].context_token, "test_weixin_context");
    assert.equal(sent[0].run_id, undefined);
    assert.equal(counter, 1);
    assert.ok(bodies[0].includes("This is a scheduled task."));
    assert.ok(bodies[0].includes("准备开会"));
    assert.doesNotMatch(bodies[0], /test_weixin_context/);
    assert.ok(bodies[0].includes("记得三分钟后叫我开会"), "bound history is available");
    const submitted = JSON.parse(bodies[0]).input.filter((item) => item.role === "user").at(-1);
    const prompt = submitted.content.map((part) => part.text).join("");
    assert.doesNotMatch(prompt, /当前会话|排查号|Chat-Codex/);
    assert.ok(!prompt.includes(bound.slice(-8)));
    const privateDir = path.join(logs, "timer-messages");
    const messages = fs.readdirSync(privateDir).flatMap((file) =>
      fs.readFileSync(path.join(privateDir, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
    assert.deepEqual(messages.map(({ event, text }) => [event, text]), [
      ["reminder.input", prompt],
      ["delivery.attempt", sent[0].item_list[0].text_item.text],
    ]);
    assert.doesNotMatch(JSON.stringify(messages), /test_weixin_context|记得三分钟后叫我开会|done-timer-create/);
    const db = new ReminderStore(file);
    try {
      const [run] = db.recent(db.list()[0].id);
      assert.equal(run.thread, bound);
      assert.ok(run.turn);
    } finally {
      db.close();
    }
    reset("timer-list");
    await second.handleMessage({ ...inbound, id: "101", text: "我目前有哪些定时任务？" });
    await second.waitForIdle();
    assert.equal(counter, 2);
    const nativeResult=JSON.parse(bodies[1]).input.filter(i=>i.type==="function_call_output").at(-1);
    assert.match(JSON.stringify(nativeResult),/准备开会/);
    assert.match(JSON.stringify(nativeResult),/lastOccurrence/);
    assert.ok(!bodies.join("").includes(legacyGuide));
    assert.ok(!bodies.join("").includes("[Chat-Codex clock]"));
    assert.equal(sent.at(-1).item_list[0].text_item.text, "done-timer-list");
    console.log("weixin scheduled ok · same bound thread, private log matches Codex input and Weixin page, native list");
    reset("timer-before-pause");
    await second.handleMessage({ ...inbound, id: "102", text: "30 秒后提醒我检查烤箱" });
    await second.waitForIdle();
    assert.match(sent.at(-2).item_list[0].text_item.text, /已设置/);
    sent.length = 0;
    reset("timer-after-pause");
    // Advance only the injected wall clock. Let the service poll without an inbound message.
    clock += 95_000;
    await until(() => sent.length > 0, "automatic missed notice via Weixin sendmessage");
    await second.waitForIdle();
    assert.equal(counter, 0);
    assert.equal(sent.length, 1);
    const [warning] = sent;
    assert.equal(warning.to_user_id, "peer");
    assert.equal(warning.context_token, "test_weixin_context");
    assert.equal(warning.item_list[0].type, 1);
    assert.match(warning.item_list[0].text_item.text, /错过执行[\s\S]*检查烤箱[\s\S]*未投递给 Codex/);
    assert.doesNotMatch(warning.item_list[0].text_item.text, /test_weixin_context|This is a scheduled task/);
    console.log("weixin wake ok · one missed notice with the trusted token, no inbound or model request");
    sent.length = 0;
    reset("timer-web-create");
    await second.handleMessage({ ...inbound, id: "103", text: "每五分钟联网检查示例服务的额度重置公告，有新公告才告诉我。" });
    await second.waitForIdle();
    assert.equal(counter, 2);
    assert.match(sent[0].item_list[0].text_item.text, /^【Chat-Codex · 已设置】/);
    assert.match(sent[0].item_list[0].text_item.text, /╭─ 下次执行[\s\S]*通知条件\n仅在有新公告时通知/);
    assert.equal(sent[1].item_list[0].text_item.text, "done-timer-web-create");
    assert.doesNotMatch(JSON.stringify(sent), /尚未生效|\/timer confirm/);
    const work = second.reminderOverview().filter((job) => job.status === "active");
    assert.equal(work.length, 1);
    assert.equal(work[0].project, cwd);
  } finally {
    await second.stop();
    finish();
  }
  sent.length = 0;
  clock += 300_000;
  reset("timer-web-fired");
  const third = open();
  try {
    await third.start();
    await until(() => sent.length > 0, "Weixin direct work result");
    await third.waitForIdle();
    assert.equal(counter, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to_user_id, "peer");
    assert.equal(sent[0].context_token, "test_weixin_context");
    assert.equal(sent[0].item_list[0].text_item.text, "模拟公告已更新。");
    const request = JSON.parse(bodies[0]).input.filter((i) => i.role === "user").at(-1);
    assert.match(request.content.map((s) => s.text).join(""), /联网查看示例服务的额度重置公告\n\n仅在有新公告时通知$/);
    const db = new ReminderStore(file);
    try {
      const active = db.list().filter((job) => job.status === "active");
      assert.equal(active.length, 1);
      assert.equal(active[0].boundWork, true);
      assert.equal(active[0].next, clock + 300_000);
      assert.equal(db.recent(active[0].id)[0].thread, bound);
    } finally {
      db.close();
    }
    console.log("weixin private work ok · immediate activation, conditional check, same thread and recipient after restart");
  } finally {
    await third.stop();
  }
}

async function weixinCommentary(mode) {
  reset("summaries");
  // Send the real CLI a reasoning summary, three commentary items and an
  // answer. Capture all Weixin requests locally without contacting a real bot.
  const sent = [];
  const account = { accountId: "bot", token: "fixture", baseUrl: "https://example.invalid" };
  const channel = new WeixinAdapter({
    id: "local-chat",
    store: { loadAccount: () => account, getDefaultAccount: () => account },
    pollOnStart: false,
    outboundMinIntervalMs: 0,
    apiOptions: {
      fetch: async (url, init) => {
        if (String(url).endsWith("/sendmessage")) sent.push(JSON.parse(init.body).msg);
        return Response.json({ ret: 0, typing_ticket: "fixture" });
      },
    },
  });
  const bridge = new Bridge({ codex: adapter(), channel, cwd, logger: new SilentLogger() });
  try {
    await bridge.start();
    const emit = (text, messageId) => bridge.handleMessage(weixinMessageToChannelMessage(channel.id, account.accountId, {
      message_id: messageId, from_user_id: "demo", context_token: "local",
      item_list: [{ type: 1, text_item: { text } }],
    }));
    if (mode === "brief") {
      await emit("/progress brief", "1");
      assert.match(sent[0].item_list[0].text_item.text, /当前模式\s+brief/);
      sent.length = 0;
    }
    await emit("test", "2");
    await until(() => sent.some((msg) => msg.item_list[0].text_item?.text === "done-summaries"), "commentary result");
    await bridge.waitForIdle();
    const items = sent.flatMap((msg) => msg.item_list);
    assert.ok(items.every((item) => item.type === 1));
    const texts = items.map((item) => item.text_item.text);
    assert.equal(texts.at(-1), "done-summaries");
    // Brief may coalesce adjacent messages, but must retain every commentary in order.
    assert.deepEqual(texts.slice(0, -1).flatMap((text) => text.split("\n\n")), mode === "brief" ? summaries.slice(1) : []);
    assert.ok(sent.every((msg) => msg.run_id && msg.run_id === sent[0].run_id && msg.context_token === "local"));
    assert.equal(counter, 1);
    console.log("weixin", mode, "ok", texts.length - 1, "commentary messages, no analysis or tool events, one final text");
  } finally {
    await bridge.stop();
  }
}

async function conversation(name) {
  reset(name);
  const codex = adapter();
  const channel = new MockChannelAdapter();
  const bridge = new Bridge({ codex, channel, cwd, logger: new SilentLogger() });
  const texts = () => channel.sentMessages.map((m) => m.text);
  try {
    await bridge.start();
    await channel.emitText(name === "rpc" ? "/plan test" : "test");
    const sheet = asyncSheets[name];
    const title = sheet?.questions[0].title ?? "Question 1?";
    await until(() => texts().some((text) => text.includes(title)), name + " question");
    const prompt = texts().find((text) => text.includes(title));
    assert.equal(prompt.split(title).length, 2);
    if (name === "rpc") {
      for (const q of questions) for (const item of q.options) assert.ok(prompt.includes(item.label));
      assert.match(prompt, /按题序回复数字/);
      await channel.emitText("2 1 3");
      await until(() => counter >= 2, "RPC response");
      const outputs = JSON.parse(bodies[1]).input.filter((i) => i.type === "function_call_output");
      const result = JSON.stringify(outputs);
      for (const label of ["scope-2", "format-1", "delivery-3"]) assert.ok(result.includes(label), label);
    } else {
      if (sheet.questions.includes(fruit)) assert.equal(prompt.split("橙子").length, 2);
      assert.ok(prompt.includes(sheet.hint));
      assert.doesNotMatch(prompt, /\/[aq]|Q[0-9a-f]{10}/);
      await until(() => !!release, "continuing turn");
      await channel.emitText(sheet.input);
      await until(() => texts().some((s) => s.includes(`已提交 ${sheet.questions.length} 题`)), "async submission");
      release();
    }
    await until(() => texts().some((s) => s === "done-" + name), name + " result");
    await bridge.waitForIdle();
    assert.equal(texts().filter((s) => s === "done-" + name).length, 1);
    if (sheet) {
      const reply = JSON.parse(bodies[2]).input
        .flatMap((item) => Array.isArray(item.content) ? item.content : [])
        .find((part) => part.text?.startsWith("<send_user_message_question_reply>"));
      assert.ok(reply, "turn must consume structured steer");
      const pairs = JSON.parse(reply.text.split("\n")[1]).map(({ question, answer }) => [question, answer]);
      assert.deepEqual(pairs, sheet.questions.map((q, i) => [q.title, sheet.answers[i]]));
    }
    console.log(name, "ok", counter, "local requests");
  } finally {
    release?.();
    await bridge.stop();
  }
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  fs.writeFileSync(
    path.join(home, "config.toml"),
    `model_provider = "offline"
model = "gpt-6.3-astra"
[model_providers.offline]
name = "Local Test Fixture"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`,
  );
  const originalConfig=fs.readFileSync(path.join(home,"config.toml"));
  const configFile = path.join(home, "config.toml");
  const toolPath = fileURLToPath(new URL("./fixtures/approval-mcp.mjs", import.meta.url));
  try {
    for (const native of [true, false]) {
      fs.writeFileSync(
        configFile,
        [
          originalConfig.toString(),
          "[mcp_servers.fixture]",
          "command = " + JSON.stringify(process.execPath),
          "args = " + JSON.stringify([toolPath]),
          'default_tools_approval_mode = "prompt"',
          "required = true",
          "[features]",
          "tool_call_mcp_elicitation = " + native,
        ].join("\n"),
      );
      for (const platform of ["weixin", "feishu"])
        for (const allow of [true, false]) await mcpApproval(platform, native, allow);
    }
  } finally {
    fs.writeFileSync(configFile, originalConfig);
  }
  await legacyConversation();
  await scheduledGroup("group-native");
  await scheduledGroup("group-cli");
  const fixtureConfig = path.join(home, "config.toml");
  try {
    fs.appendFileSync(fixtureConfig, "\n[features.current_time_reminder]\nenabled = true\nsleep_tool = true\n");
    await liveSteering();
  } finally {
    fs.writeFileSync(fixtureConfig, originalConfig);
  }
  await scheduledWeixin();
  assert.deepEqual(fs.readFileSync(path.join(home,"config.toml")),originalConfig);
  let session;
  for (const name of ["cold", "resume"]) {
    reset(name);
    const codex = adapter();
    try {
      const [, opened] = await Promise.all([
        codex.warmup(),
        session ? codex.resumeSession(session.id) : codex.startSession({ cwd, routeKey: "mock:r" }),
      ]);
      session = opened;
      let last;
      const timer = setTimeout(() => void codex.stop(), 15_000);
      try {
        for await (const e of codex.run(session.id, "fixture")) last = e.type;
      } finally {
        clearTimeout(timer);
      }
      assert.equal(last, "turn.completed");
      assert.equal(counter, 1);
      console.log(name, "ok", counter, "local request");
    } finally {
      await codex.stop();
    }
  }
  await restoredFirstMessage(session);
  await writerHandoff(session);
  await weixinCommentary("silent");
  await weixinCommentary("brief");
  await conversation("rpc");
  for (const name of Object.keys(asyncSheets)) await conversation(name);
} finally {
  server.closeAllConnections();
  server.close();
  process.chdir(os.tmpdir());
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
}
