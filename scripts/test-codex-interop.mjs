// Optional integration check. Requires an installed Codex CLI. Never contacts a chat channel.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { AppServerCodexAdapter } from "../dist/src/codex/app-server-codex-adapter.js";
import { WeixinAdapter, weixinMessageToChannelMessage } from "../dist/src/channels/weixin/weixin-adapter.js";
import { isolatedTurn } from "../dist/src/reminders/execute.js";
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
let scenario, counter, bodies, release;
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
  if (scenario === "timer-create" && n === 1) {
    item = {type:"function_call",call_id:"create-real",name:"manage_reminder",
      arguments:JSON.stringify({action:"create",kind:"after",seconds:180,instruction:"准备开会"})};
  }
  if (n === 1 && ["reminder-route","reminder-main"].includes(scenario)) {
    item = {type:"function_call",call_id:"scheduler",name:"manage_reminder",arguments:JSON.stringify({action:"list"})};
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    [
      { type: "response.created", response: { id } },
      ...(scenario === "summaries" ? summaries.map((text, index) => ({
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

async function scheduledWeixin() {
  const file = path.join(root,"reminders.sqlite");
  const stateDir = path.join(root,"weixin");
  const stateRoot = path.join(root,"bridge");
  const sent = [];
  const account = {accountId:"bot",token:"fixture",savedAt:"login",baseUrl:"https://example.invalid"};
  const inbound = weixinMessageToChannelMessage("weixin-fixture","bot",{
    message_id:"100",from_user_id:"peer",context_token:"test_weixin_context",
    item_list:[{type:1,text_item:{text:"记得三分钟后叫我开会"}}],
  });
  let clock = Date.now();
  function open() {
    const channel = new WeixinAdapter({id:"weixin-fixture",accountId:"bot",pollOnStart:false,stateDir,
      store:{loadAccount:()=>account,getDefaultAccount:()=>account,rootDir:stateDir},
      outboundMinIntervalMs:0,
      apiOptions:{fetch:async(url,init)=>{
        if (String(url).endsWith("/sendmessage")) sent.push(JSON.parse(init.body).msg);
        return Response.json({ret:0,message_id:"999",typing_ticket:"fixture"});
      }}});
    const state = new FileStateStore({rootDir:stateRoot});
    if (!state.getTrustedRoute(inbound.routeKey)) {
      const at = new Date(clock).toISOString();
      state.trustRoute({routeKey:inbound.routeKey,channelId:channel.id,accountId:"bot",conversationKind:"direct",
        conversationId:"peer",trustedAt:at,trustedBySenderId:"peer",trustMethod:"pairing_code",createdAt:at,updatedAt:at});
    }
    return new Bridge({state,codex:adapter(),channel,cwd,routeTrustMode:"real_channels",
      reminders:{file,now:()=>clock,zone:"Asia/Shanghai"}});
  }
  reset("timer-create");
  const first = open();
  try {
    await first.start();
    await first.handleMessage(inbound);
    await until(()=>sent.length>0,"timer receipt");
    await first.waitForIdle();
    assert.equal(sent.length,1);
    assert.match(sent[0].item_list[0].text_item.text,/已设置/);
    assert.equal(first.reminderOverview().length,1);
  } finally { await first.stop(); }
  clock+=180_000;
  reset("timer-fired");
  const second = open();
  try {
    await second.start();
    await until(()=>sent.length===2,"scheduled result");
    assert.equal(sent[1].item_list[0].text_item.text,"done-timer-fired");
    assert.equal(sent[1].to_user_id,"peer");
    assert.equal(sent[1].context_token,"test_weixin_context");
    assert.equal(sent[1].run_id,undefined);
    assert.equal(counter,1);
    assert.ok(bodies[0].includes("This is a scheduled task."));
    assert.ok(bodies[0].includes("准备开会"));
    assert.doesNotMatch(bodies[0],/test_weixin_context|manage_reminder/);
    console.log("weixin scheduled ok · tool → restart → new Codex turn → captured sendmessage");
  } finally { await second.stop(); }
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
  for (const role of ["route","main","reminder","work"]) {
    reset("reminder-"+role);
    const configPath = path.join(home,"config.toml");
    const original = fs.readFileSync(configPath);
    if (role === "work") {
      fs.appendFileSync(configPath,'\n[mcp_servers.test_chat_sender]\ncommand = "nonexistent-fixture"\n');
    }
    const host = adapter();
    const client = role === "main" ? host : host.reminderClient(role);
    const management = role === "route" || role === "main";
    if (role === "main") host.enableReminderTool();
    let calls = 0;
    const output = await isolatedTurn(client,{
      key:"scheduled:fixture",cwd,signal:AbortSignal.timeout(15_000),input:{instruction:"fixture"},
      reminders:management ? {clock:"2026-12-14T00:00 Asia/Shanghai",invoke(args) {
        assert.deepEqual(args,{action:"list"});
        calls++;
        return {success:true,text:"test-receipt"};
      }} : undefined,
    });
    assert.equal(output,"done-"+scenario);
    assert.equal(calls,management ? 1 : 0);
    if (management) {
      assert.ok(bodies[0].includes("manage_reminder"));
      assert.ok(bodies[1].includes("test-receipt"));
    } else {
      assert.ok(!bodies[0].includes("manage_reminder"));
      assert.ok(bodies[0].includes("This is a scheduled task."));
      if (role === "reminder") assert.equal(JSON.parse(bodies[0]).tools?.length ?? 0,0);
    }
    if (role === "work") fs.writeFileSync(configPath,original);
    assert.ok(!bodies.some(body=>body.includes("test_chat_sender")));
    console.log(scenario,"ok",counter,"local requests");
  }
  await scheduledWeixin();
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
