import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { WeixinAdapter, weixinMessageToChannelMessage, type WeixinAdapterOptions } from "../../src/channels/weixin/weixin-adapter.js";
import { FileWeixinAccountStore } from "../../src/channels/weixin/weixin-account-store.js";
import type { ChannelMessage, ChannelTarget } from "../../src/protocol/channel.js";
import type { FetchLike } from "../../src/channels/weixin/weixin-api.js";
import type { WeixinMessage } from "../../src/channels/weixin/weixin-types.js";
import { MixedCommentaryCodex } from "../helpers/commentary-codex.js";
import { ApprovalStream } from "../helpers/approval-stream.js";
import { AsyncQuestionsCodex } from "../helpers/async-questions-codex.js";
import { NetworkApprovalCodex } from "../helpers/network-approval-codex.js";
import { Bridge } from "../../src/bridge/bridge.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent, CodexUserInputResponse } from "../../src/codex/types.js";
import { RuntimeLogStore, RuntimeTuiTranscriptSink } from "../../src/cli/tui/runtime-log.js";

function makeFixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "weixin-quote-protocol-"));
  const store = new FileWeixinAccountStore(path.join(root, "state"));
  store.saveAccount({ accountId: "bot", token: "fake", baseUrl: "https://example.invalid", savedAt: "now" });
  const packets: string[] = [];
  const received: ChannelMessage[] = [];
  const sends: unknown[] = [];
  const urls: string[] = [];
  const adapters: WeixinAdapter[] = [];
  let sendSequence = 0;
  const fetch: FetchLike = async (input, init) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("getupdates")) {
      const packet = packets.shift();
      if (packet) return new Response(packet);
      return new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException("aborted", "AbortError"));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (url.includes("sendmessage")) {
      sends.push(JSON.parse(String(init?.body)));
      sendSequence++;
      return new Response(`{"ret":0,"message_id":${18446744073709551000n + BigInt(sendSequence)}}`);
    }
    if (url.includes("getuploadurl")) return Response.json({ upload_full_url: "https://cdn.example/upload" });
    if (url === "https://cdn.example/upload") return new Response("", { headers: { "x-encrypted-param": "fake-param" } });
    if (url === "https://cdn.example/file") return new Response("file contents", { headers: { "Content-Type": "text/plain" } });
    return Response.json(url.includes("getconfig") ? { typing_ticket: "fake-ticket" } : {});
  };
  const create = (overrides: Partial<WeixinAdapterOptions> = {}) => {
    const adapter = new WeixinAdapter({ id: "wx", accountId: "bot", store, apiOptions: { fetch }, inboundMediaRootDir: path.join(root, "uploads"), outboundMinIntervalMs: 0, outboundMaxRetries: 0, ...overrides });
    adapter.onMessage(async (message) => { received.push(message); });
    adapters.push(adapter);
    return adapter;
  };
  t.after(async () => { for (const adapter of adapters) await adapter.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const target: ChannelTarget = { channelId: "wx", accountId: "bot", routeKey: "wx:bot:direct:user", conversation: { id: "user", kind: "direct" }, recipient: { id: "user" }, context: { contextToken: "ctx" } };
  return { root, store, packets, received, sends, urls, create, target, fetch };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) throw new Error("timed out"); await new Promise((resolve) => setTimeout(resolve, 5)); }
}

test("Weixin preserves wire IDs and restores received and sent text references after restart", async (t) => {
  const f = makeFixture(t);
  f.packets.push('{"ret":0,"msgs":[{"message_id":18446744073709551615,"from_user_id":"user","item_list":[{"type":1,"text_item":{"text":"原始消息"}}]}]}');
  const first = f.create();
  await first.start();
  await waitFor(() => f.received.length === 1);
  const sent = await first.sendText(f.target, "助手回复");
  assert.equal(sent.serverMessageId, "18446744073709551001");
  assert.match(sent.messageId, /^codex-weixin-/);
  await first.stop();
  f.packets.push(`{"ret":0,"msgs":[
    {"message_id":100,"from_user_id":"user","item_list":[{"type":1,"text_item":{"text":"解释这个"},"ref_msg":{"svr_id":18446744073709551615}}]},
    {"message_id":101,"from_user_id":"user","item_list":[{"type":1,"text_item":{"text":"继续"},"ref_msg":{"svr_id":18446744073709551001}}]},
    {"message_id":102,"from_user_id":"other","item_list":[{"type":1,"text_item":{"text":"引用"},"ref_msg":{"svr_id":18446744073709551001}}]}
  ]}`);
  await f.create().start();
  await waitFor(() => f.received.length === 4);
  assert.equal(f.received[0].id, "18446744073709551615");
  assert.equal(f.received[1].text, "解释这个");
  assert.equal(f.received[1].quotedMessage?.text, "原始消息");
  assert.equal(f.received[2].quotedMessage?.text, "助手回复");
  assert.match(f.received[3].quotedMessage?.text ?? "", /缓存未命中/);
  assert.match(f.received[3].quotedMessage?.text ?? "", /无法确认是否过期/);
  assert.deepEqual(f.received[2].quoteDiagnostics, { source: "cache", cache: "hit", selection: "none", media: "none" });
  assert.deepEqual(f.received[3].quoteDiagnostics, { source: "unavailable", cache: "miss", selection: "none", media: "none" });
});

test("Weixin clears downloaded outbound media after sending or failing, while preserving quote data and local originals", async (t) => {
  const f = makeFixture(t);
  t.mock.method(os, "tmpdir", () => f.root);
  const tempDir = path.join(f.root, "codex-weixin-media");
  const local = path.join(f.root, "local.txt");
  fs.writeFileSync(local, "keep");
  let failUpload = false;
  let sawPrivateDownload = false;
  const adapter = f.create({ apiOptions: { fetch: async (url, init) => {
    if (String(url).includes("getuploadurl")) {
      const files = fs.readdirSync(tempDir);
      if (files.length === 1) {
        const filePath = path.join(tempDir, files[0]);
        assert.equal(fs.readFileSync(filePath, "utf8"), "file contents");
        if (process.platform !== "win32") assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
        sawPrivateDownload = true;
      }
      if (failUpload) return Response.json({ ret: -1 });
    }
    return f.fetch(url, init);
  } } });
  await adapter.start();
  const remote = { type: "file" as const, url: "https://cdn.example/file", name: "remote.txt" };
  const sent = await adapter.sendMedia(f.target, remote);
  assert.ok(sawPrivateDownload);
  assert.deepEqual(fs.readdirSync(tempDir), []);
  failUpload = true;
  await assert.rejects(adapter.sendMedia(f.target, remote), /getuploadurl/);
  assert.deepEqual(fs.readdirSync(tempDir), []);
  await assert.rejects(adapter.sendMedia(f.target, { type: "file", path: local }), /getuploadurl/);
  assert.equal(fs.readFileSync(local, "utf8"), "keep");
  await adapter.stop();
  f.packets.push(JSON.stringify({ msgs: [{ message_id: "20", from_user_id: "user", item_list: [
    { type: 1, text_item: { text: "查看文件" }, ref_msg: { svr_id: sent.serverMessageId } },
  ] }] }));
  await f.create().start();
  await waitFor(() => f.received.length === 1);
  assert.equal(fs.readFileSync(f.received[0].attachments![0].localPath!, "utf8"), "file contents");
});

test("Weixin rejects a blocked media redirect without losing the accompanying text or another attachment", async (t) => {
  const f = makeFixture(t);
  const file = (name: string) => ({ type: 4, file_item: {
    file_name: name, media: { full_url: "https://cdn.example/" + name, encrypt_type: 0 },
  } });
  f.packets.push(JSON.stringify({ msgs: [{ message_id: "21", from_user_id: "user", item_list: [
    { type: 1, text_item: { text: "一起看看" } }, file("blocked"), file("file"),
  ] }] }));
  const adapter = f.create({ apiOptions: { fetch: async (url, init) =>
    String(url).endsWith("/blocked") ? Response.redirect("http://localhost/private") : f.fetch(url, init) } });
  await adapter.start();
  await waitFor(() => f.received.length === 1);
  assert.equal(f.received[0].text, "一起看看");
  const [blocked, good] = f.received[0].attachments!;
  assert.equal(blocked.downloadState, "failed");
  assert.match(blocked.error ?? "", /公网/);
  assert.equal(good.downloadState, "available");
  assert.equal(fs.readFileSync(good.localPath!, "utf8"), "file contents");
  assert.ok(!f.urls.some(url => url.includes("localhost")));
});

test("Weixin restores inline, incoming and outgoing quoted files into independent active uploads", async (t) => {
  const f = makeFixture(t);
  const fileItem = { type: 4, msg_id: "file-item", file_item: { file_name: "report.txt", media: { full_url: "https://cdn.example/file", encrypt_type: 0 } } };
  f.packets.push(JSON.stringify({ msgs: [{ message_id: "10", from_user_id: "user", item_list: [fileItem] }] }));
  const first = f.create();
  await first.start();
  await waitFor(() => f.received.length === 1);
  const original = f.received[0].attachments?.[0]?.localPath;
  assert.ok(original);
  const outbound = path.join(f.root, "outbound.txt");
  fs.writeFileSync(outbound, "outbound contents");
  const sent = await first.sendMedia(f.target, { type: "file", path: outbound, name: "outbound.txt", caption: "附件说明" });
  assert.equal(sent.serverMessageId, "18446744073709551002");
  await first.sendTyping(f.target, true);
  // sendTyping only queues the operation. stop now cancels in-flight requests.
  await waitFor(() => f.urls.some((url) => url.endsWith("sendtyping")));
  await first.stop();
  fs.rmSync(original);
  fs.rmSync(outbound);
  f.packets.push(JSON.stringify({ msgs: [
    { message_id: "11", from_user_id: "user", item_list: [{ type: 1, text_item: { text: "查看收到的附件" }, ref_msg: { svr_id: "10" } }] },
    { message_id: "12", from_user_id: "user", item_list: [{ type: 1, text_item: { text: "查看发出的附件" }, ref_msg: { svr_id: sent.serverMessageId } }] },
    { message_id: "13", from_user_id: "user", item_list: [{ type: 1, text_item: { text: "旧版引用" }, ref_msg: { message_item: fileItem } }] },
  ] }));
  await f.create().start();
  await waitFor(() => f.received.length === 4);
  for (const [index, expected] of [[1, "file contents"], [2, "outbound contents"], [3, "file contents"]] as const) {
    const attachment = f.received[index].attachments?.[0];
    assert.ok(attachment?.localPath);
    assert.equal(attachment.downloadState, "available");
    assert.equal(attachment.caption, "引用附件");
    assert.equal(fs.readFileSync(attachment.localPath, "utf8"), expected);
    assert.ok(attachment.localPath.startsWith(path.join(f.root, "uploads")));
  }
  assert.equal(f.sends.length, 2);
  const cgi = f.urls.filter((url) => url.includes("/ilink/bot/"));
  assert.ok(cgi.every((url) => url.startsWith("https://example.invalid/")), "authenticated CGI calls must use the account's returned base URL");
  for (const endpoint of ["getupdates", "sendmessage", "getuploadurl", "getconfig", "sendtyping", "notifystart", "notifystop"]) {
    assert.ok(cgi.some((url) => url.endsWith(endpoint)), `missing ${endpoint}`);
  }
});

test("Weixin cache failures never turn successful deliveries into retries", async (t) => {
  const f = makeFixture(t);
  const blocked = path.join(f.root, "unwritable-cache");
  fs.writeFileSync(blocked, "not a directory");
  const adapter = f.create({ stateDir: blocked });
  const sent = await adapter.sendText(f.target, "正常发送");
  assert.equal(sent.serverMessageId, "18446744073709551001");
  assert.equal(f.sends.length, 1);
  assert.equal((await adapter.getStatus()).state, "connected");
  assert.equal((await adapter.getStatus()).details?.quoteCache, "unavailable");
});

test("Weixin diagnoses partial recovery, missing originals and unavailable quoted media", async (t) => {
  const f = makeFixture(t);
  const body = "甲开头，中间🙂，结尾乙";
  const selected = "开头，中间🙂，结尾";
  const partial = { start: "开头", end: "结尾", startindex: 0, endindex: 0, quotemd5: createHash("md5").update(selected).digest("hex") };
  const refs = [
    { svr_id: "original", partial_text: partial },
    { svr_id: "original", partial_text: { ...partial, quotemd5: "mismatch" } },
    { svr_id: "unknown", partial_text: partial },
    { title: body, partial_text: partial },
    {},
    { message_item: { type: 4, file_item: { file_name: "missing.txt" } } },
    { svr_id: "empty", partial_text: partial },
  ];
  f.packets.push(JSON.stringify({ msgs: [
    { message_id: "original", from_user_id: "user", item_list: [{ type: 1, text_item: { text: body } }] },
    { message_id: "empty", from_user_id: "user", item_list: [] },
    ...refs.map((ref_msg, index) => ({ message_id: `reply-${index}`, from_user_id: "user", item_list: [{ type: 1, text_item: { text: "解释" }, ref_msg }] })),
  ] }));
  await f.create().start();
  await waitFor(() => f.received.length === 9);
  assert.deepEqual(f.received.slice(2).map((m) => m.quoteDiagnostics), [
    { source: "cache", cache: "hit", selection: "restored", media: "none" },
    { source: "cache", cache: "hit", selection: "fallback", media: "none" },
    { source: "unavailable", cache: "miss", selection: "unavailable", media: "none" },
    { source: "inline", cache: "not-needed", selection: "restored", media: "none" },
    { source: "unavailable", cache: "missing-id", selection: "none", media: "none" },
    { source: "inline", cache: "not-needed", selection: "none", media: "unavailable" },
    { source: "unavailable", cache: "hit", selection: "unavailable", media: "none" },
  ]);
  assert.equal(f.received[2].quotedMessage?.selectedText, selected);
  assert.equal(f.received[3].quotedMessage?.selectedText, undefined);
  assert.equal(f.received[3].quotedMessage?.text, body);
  assert.match(f.received[8].quotedMessage?.text ?? "", /缓存没有可用正文/);
});

test("Weixin reports disabled, unconfigured and broken caches without claiming expiry or blocking messages", async (t) => {
  const f = makeFixture(t);
  const blocked = path.join(f.root, "blocked");
  fs.writeFileSync(blocked, "not a directory");
  const customStore = {
    listAccountIds: () => f.store.listAccountIds(), loadAccount: (id: string) => f.store.loadAccount(id),
    saveAccount: f.store.saveAccount.bind(f.store), getDefaultAccount: () => f.store.getDefaultAccount(),
    saveGetUpdatesBuf: f.store.saveGetUpdatesBuf.bind(f.store),
  };
  const cases = [
    { options: { quoteCache: { enabled: false } }, status: "disabled", hint: /未启用/ },
    { options: { stateDir: blocked }, status: "unavailable", hint: /不可用或读取失败/ },
    { options: { store: customStore }, status: "not-configured", hint: /未配置引用缓存目录/ },
  ];
  for (const [index, scenario] of cases.entries()) {
    f.packets.push(JSON.stringify({ msgs: [{ message_id: `${index}`, from_user_id: "user", item_list: [{ type: 1, text_item: { text: "继续" }, ref_msg: { svr_id: "old" } }] }] }));
    const adapter = f.create(scenario.options);
    await adapter.start();
    await waitFor(() => f.received.length === index + 1);
    assert.equal(f.received[index].quoteDiagnostics?.cache, scenario.status);
    assert.match(f.received[index].quotedMessage?.text ?? "", scenario.hint);
    assert.doesNotMatch(f.received[index].quotedMessage?.text ?? "", /过期/);
    assert.equal((await adapter.getStatus()).state, "connected");
    await adapter.stop();
  }
});

test("Weixin HTTP replies and later references share receipt IDs in the Bridge transcript", async (t) => {
  const f = makeFixture(t);
  const logs = new RuntimeLogStore();
  const codex = new MockCodexAdapter();
  const adapter = f.create();
  const bridge = new Bridge({ channel: adapter, codex, cwd: process.cwd(), transcript: new RuntimeTuiTranscriptSink(logs) });
  t.after(() => bridge.stop());
  f.packets.push(JSON.stringify({ msgs: [{ message_id: "first", from_user_id: "user", item_list: [{ type: 1, text_item: { text: "记录方案" } }] }] }));
  await bridge.start();
  await waitFor(() => logs.snapshot().some((entry) => entry.kind === "outbound"));
  await bridge.waitForIdle();
  const receipt = logs.snapshot().find((entry) => entry.kind === "outbound")?.message.match(/服务端消息 ID: (\d+)/)?.[1];
  assert.ok(receipt);
  // Restart the HTTP poller to pick up this fixture's next queued response.
  await adapter.stop();
  f.packets.push(JSON.stringify({ msgs: [{ message_id: "second", from_user_id: "user", context_token: "private-token", item_list: [{ type: 1, text_item: { text: "解释引用" }, ref_msg: { svr_id: receipt } }] }] }));
  await adapter.start();
  await waitFor(() => logs.snapshot().some((entry) => entry.kind === "inbound" && entry.message.includes("解释引用")));
  await bridge.waitForIdle();
  const inbound = logs.snapshot().find((entry) => entry.kind === "inbound" && entry.message.includes("解释引用"))!;
  assert.ok(inbound.message.includes(`引用消息 ID: ${receipt}`));
  assert.match(inbound.message, /本地缓存命中/);
  assert.match(codex.runs.at(-1)?.prompt ?? "", /用户引用的历史消息/);
  assert.doesNotMatch(codex.runs.at(-1)?.prompt ?? "", /quoteDiagnostics/);
  assert.doesNotMatch(JSON.stringify(logs.snapshot()), /private-token/);
});

test("Weixin HTTP receive/send completes three Codex questions with custom text under default progress", async (t) => {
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
  const f = makeFixture(t);
  const texts = () => f.sends.flatMap((body) => (body as { msg?: { item_list?: Array<{ text_item?: { text?: string } }> } }).msg?.item_list ?? []).map((item) => item.text_item?.text ?? "");
  let step = 0;
  const answers = ["发起任务", "/a1", "/a2 先保留配置", "/a1 我希望先完成协议适配"];
  const fetch: FetchLike = async (input, init) => {
    if (String(input).includes("getupdates") && step < answers.length) {
      const current = step++;
      if (current > 0) await waitFor(() => texts().some((text) => text.includes(`问题 ${current}/3`)));
      return Response.json({ msgs: [{ message_id: String(100 + current), from_user_id: "user", context_token: "ctx", item_list: [{ type: 1, text_item: { text: answers[current] }, ...(current === 3 ? { ref_msg: { svr_id: "18446744073709551001", message_item: { type: 1, text_item: { text: "/stop 不应进入回答" } } } } : {}) }] }] });
    }
    return f.fetch(input, init);
  };
  const channel = f.create({ apiOptions: { fetch } });
  const codex = new QuestionsCodex();
  const bridge = new Bridge({ channel, codex, cwd: process.cwd() });
  t.after(async () => { codex.release?.(); await bridge.stop(); });
  await bridge.start();
  await waitFor(() => texts().includes("已收到三个答案"));
  await bridge.waitForIdle();
  assert.deepEqual(codex.response?.answers, {
    scope: { answers: ["协议"] }, verify: { answers: ["自动", "user_note: 先保留配置"] }, note: { answers: ["user_note: 我希望先完成协议适配"] },
  });
  assert.equal(texts().filter((text) => text.includes("问题 ")).length, 3);
});

test("Weixin polls cannot pre-approve two prompts, and an old server ID never redirects to the new request", async t => {
  const f = makeFixture(t);
  const codex = new ApprovalStream();
  const texts = () => f.sends.map(body => (body as { msg: WeixinMessage }).msg.item_list?.[0]?.text_item?.text ?? "");
  const message = (id: string, text: string, quote?: string) => ({
    message_id: id, from_user_id: "user", context_token: "ctx",
    item_list: [{ type: 1, text_item: { text }, ...(quote ? { ref_msg: { svr_id: quote } } : {}) }],
  });
  let step = 0;
  const fetch: FetchLike = async (url, init) => {
    if (!String(url).endsWith("getupdates")) return f.fetch(url, init);
    switch (step++) {
      case 0: return Response.json({ msgs: [message("1", "start")] });
      case 1:
        await codex.ended.promise;
        return Response.json({ msgs: [message("2", "/ok"), message("3", "/ok")] });
      case 2: return Response.json({ msgs: [message("4", "/ok", "18446744073709551001")] });
      default: return f.fetch(url, init);
    }
  };
  const channel = f.create({ apiOptions: { fetch } });
  const bridge = new Bridge({ channel, codex, cwd: f.root });
  t.after(async () => { codex.gate.resolve(); await bridge.stop(); });
  await bridge.start();
  await waitFor(() => texts().some(s => s.includes("引用无法对应")));
  assert.ok(texts().some(s => s.includes("早于当前提示")));
  assert.ok(texts().some(s => s.includes("run-beta")));
  assert.ok(!texts().some(s => s.includes("run-gamma")));
  assert.deepEqual(codex.resolvedApprovals, [{ approvalKey: "alpha", decision: "approve" }]);
});

test("Weixin shows the network scope in the prompt and full status and maps /NO to the advertised cancel", async (t) => {
  const f = makeFixture(t);
  const channel = f.create({ pollOnStart: false });
  const codex = new NetworkApprovalCodex();
  const bridge = new Bridge({ channel, codex, cwd: f.root });
  t.after(() => bridge.stop());
  await bridge.start();
  let seq = 0;
  const send = (text: string) => bridge.handleMessage(weixinMessageToChannelMessage(channel.id, "bot", {
    message_id: String(++seq), from_user_id: "user", context_token: "ctx",
    item_list: [{ type: 1, text_item: { text } }],
  }));
  await send("下载依赖");
  await bridge.waitForIdle();
  await send("/status full");
  const messages = f.sends.map((body) => (body as { msg: WeixinMessage }).msg.item_list?.[0]?.text_item?.text ?? "");
  const prompts = messages.filter((text) => text.includes("packages.example"));
  assert.equal(prompts.length, 2);
  for (const text of prompts) {
    assert.match(text, /网络协议\s+HTTPS/);
    assert.match(text, /目标端口\s+8443/);
    assert.match(text, /写入\s+\/cache/);
    assert.match(text, /\/OK/);
    assert.match(text, /\/NO/);
    assert.doesNotMatch(text, /\/P\b|additionalPermissions|networkApprovalContext/);
  }
  assert.match(prompts[0]!, /网络访问审批/);
  await send("/P");
  assert.equal(codex.resolvedApprovals.length, 0);
  await send("/NO");
  assert.deepEqual(codex.resolvedApprovals, [{ approvalKey: "network-request", decision: "cancel" }]);
});

for (const image of [false, true]) {
  test(`Weixin optional text prompt preserves ${image ? "a staged screenshot and caption" : "a literal answer"}`, async (t) => {
    const f = makeFixture(t);
    const channel = f.create({ pollOnStart: false });
    const codex = new AsyncQuestionsCodex([{ title: "剩余多少？", options: [] }]);
    const bridge = new Bridge({ channel, codex, cwd: f.root, steerDebounceMs: 0 });
    t.after(() => bridge.stop());
    await bridge.start();
    const texts = () => f.sends.map((body) => (body as { msg: WeixinMessage }).msg.item_list?.[0]?.text_item?.text ?? "");
    let seq = 0;
    const inbound = (text: string) => weixinMessageToChannelMessage(channel.id, "bot", {
      message_id: String(++seq), from_user_id: "user", context_token: "ctx",
      item_list: [{ type: 1, text_item: { text } }],
    });
    await bridge.handleMessage(inbound("开始提问"));
    await waitFor(() => texts().some((text) => text.includes("剩余多少？")));
    const prompt = texts().find((text) => text.includes("剩余多少？"))!;
    assert.match(prompt, /直接回复文字即可/);
    assert.doesNotMatch(prompt, /\/[aq]|Q[0-9a-f]{10}/);
    if (image) {
      await bridge.handleMessage({
        ...inbound(""), attachments: [{ id: "image", type: "image", localPath: path.join(f.root, "screenshot.png") }],
      });
      assert.ok(texts().some((text) => text.includes("已收到 1 个附件")));
    }
    await bridge.handleMessage(inbound("/status"));
    assert.equal(codex.submissions.length, 0);
    await bridge.handleMessage(inbound(image ? "看这张图" : "剩余 42%"));
    await waitFor(() => texts().includes("答题完成"));
    await bridge.waitForIdle();
    assert.equal(codex.submissions.length, 1);
    if (image) assert.match(codex.submissions[0]!, /"question":"剩余多少？","answer":"看这张图"[\s\S]*screenshot\.png/);
    else assert.match(codex.submissions[0]!, /"question":"剩余多少？","answer":"剩余 42%"/);
  });
}

test("Weixin delivers a single optional sheet and accepts a space-separated reply over HTTP", async (t) => {
  const f = makeFixture(t);
  const codex = new AsyncQuestionsCodex();
  const texts = () => f.sends.map((body) => (body as { msg: WeixinMessage }).msg.item_list?.[0]?.text_item?.text);
  const messages = ["开始提问", "1 2 3"];
  const fetch: FetchLike = async (url, init) => {
    if (!String(url).includes("getupdates") || !messages.length) return f.fetch(url, init);
    const text = messages.shift();
    if (text === "1 2 3") await waitFor(() => texts().some((s) => s?.includes("范围？")));
    return Response.json({ msgs: [{
      message_id: String(messages.length + 1), from_user_id: "user", context_token: "ctx",
      item_list: [{ type: 1, text_item: { text } }],
    }] });
  };
  const channel = f.create({ apiOptions: { fetch } });
  const bridge = new Bridge({ channel, codex, cwd: f.root });
  t.after(() => bridge.stop());
  await bridge.start();
  await waitFor(() => texts().includes("答题完成"));
  await bridge.waitForIdle();
  const prompts = texts().filter((s) => s?.includes("可选问答"));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /❶ 范围？[\s\S]*❷ 格式？[\s\S]*❸ 语言？[\s\S]*例如 1 2 3/);
  assert.doesNotMatch(prompts[0]!, /\/[aq]|Q[0-9a-f]{10}/);
  assert.equal(codex.submissions.length, 1);
  assert.match(codex.submissions[0]!, /"answer":"接口".*"answer":"2、表格".*"answer":"双语"/);
});

test("Weixin file adapter drains an interrupted poll before asking for the next page", async (t) => {
  const f = makeFixture(t);
  const { WeixinInbox } = await import("../../src/channels/weixin/weixin-inbox.js");
  const inbox = new WeixinInbox(f.store.getStateDir(), f.store.loadAccount("bot")!, "wx");
  inbox.stage(
    "safe-cursor",
    ["恢复这条消息", "/OK", "/a1", "3", "1 2", " 2\n1　3 "].map((text, i) => ({
      message_id: String(i + 1),
      from_user_id: "user",
      item_list: [{ type: 1, text_item: { text } }],
    })),
    () => "s",
  );
  let polled = false;
  const adapter = f.create({
    apiOptions: {
      fetch: async (url, init) => {
        if (String(url).includes("getupdates")) {
          polled = true;
          assert.equal(JSON.parse(String(init!.body)).get_updates_buf, "safe-cursor");
          assert.deepEqual(
            f.received.map((m) => m.text),
            ["恢复这条消息"],
          );
          return Response.json({ ret: -14 });
        }
        return f.fetch(url, init);
      },
    },
  });
  adapter.setRecoveryScope(() => "s");
  await adapter.start();
  await waitFor(() => polled);
  assert.equal((await adapter.getStatus()).state, "login_required");
});

test("a broken quoted file does not hide the current request or reorder working attachments", async (t) => {
  const f = makeFixture(t);
  const file = (name: string, url: string) => ({
    type: 4,
    file_item: { file_name: name, media: { full_url: url, encrypt_type: 0 } },
  });
  f.packets.push(
    JSON.stringify({
      msgs: [
        {
          message_id: "42",
          from_user_id: "user",
          item_list: [
            file("one.txt", "https://cdn.example/file"),
            {
              type: 1,
              text_item: { text: "current text" },
              ref_msg: { message_item: file("old.txt", "https://cdn.example/missing") },
            },
            file("two.txt", "https://cdn.example/file"),
          ],
        },
      ],
    }),
  );
  const adapter = f.create({
    apiOptions: {
      fetch: async (url, init) =>
        String(url).endsWith("/missing") ? new Response("missing", { status: 404 }) : f.fetch(url, init),
    },
  });
  await adapter.start();
  await waitFor(() => f.received.length === 1);
  const inbound = f.received[0]!;
  assert.equal(inbound.text, "current text");
  assert.deepEqual(
    inbound.attachments?.map((a) => [a.name, a.downloadState]),
    [
      ["one.txt", "available"],
      ["old.txt", "failed"],
      ["two.txt", "available"],
    ],
  );
});

for (const mode of ["silent", "brief"] as const) {
  for (const fail of [false, true]) {
    test(`Weixin ${mode} sends text only, preserves alerts and ${fail ? "errors" : "results"}`, async (t) => {
      const f = makeFixture(t);
      const channel = f.create({ pollOnStart: false });
      const logs = new RuntimeLogStore();
      const bridge = new Bridge({
        channel, codex: new MixedCommentaryCodex(fail), cwd: f.root,
        transcript: new RuntimeTuiTranscriptSink(logs),
      });
      t.after(() => bridge.stop());
      await bridge.start();
      const input = (text: string, id: string) => weixinMessageToChannelMessage(channel.id, "bot", {
        message_id: id, from_user_id: "user", context_token: "ctx", item_list: [{ type: 1, text_item: { text } }],
      });
      if (mode === "brief") await bridge.handleMessage(input("/progress brief", "123"));
      const before = f.sends.length;
      await bridge.handleMessage(input("检查", "124"));
      await bridge.waitForIdle();
      const sent = f.sends.slice(before).map(body => (body as { msg: WeixinMessage }).msg);
      const items = sent.flatMap(msg => msg.item_list ?? []);
      assert.ok(sent.every(m => m.context_token === "ctx" && m.run_id && m.run_id === sent[0].run_id));
      assert.ok(items.every(item => item.type === 1));
      assert.deepEqual(items.map(item => item.text_item?.text), [
        ...(mode === "brief" ? ["我在核对测试结果。"] : []),
        "服务警告",
        fail ? "Codex 执行失败: 验证失败" : "任务最终结果",
      ]);
      assert.ok(logs.snapshot().some(entry => entry.message.includes("local-only-search")));
    });
  }
}
