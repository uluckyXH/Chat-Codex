import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bridge } from "../../src/bridge/bridge.js";
import { PairingCodeManager } from "../../src/bridge/pairing-code-manager.js";
import { FileWeixinAccountStore } from "../../src/channels/weixin/weixin-account-store.js";
import { WeixinAdapter, weixinMessageToChannelMessage } from "../../src/channels/weixin/weixin-adapter.js";
import { weixinContextDirectory, weixinContextFile } from "../../src/channels/weixin/weixin-context-store.js";
import { ChannelActions } from "../../src/cli/actions/channel-actions.js";
import { LauncherActions } from "../../src/cli/actions/launcher-actions.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import { ChannelConfigStore } from "../../src/state/channel-config-store.js";
import { FileStateStore } from "../../src/state/file-state-store.js";
import type { ChannelTarget } from "../../src/protocol/channel.js";

function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "weixin-context-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const configStore = new ChannelConfigStore({ bridgeDir: path.join(base, "state", "bridge") });
  const actions = new ChannelActions({ configStore, legacyWeixinStore: new FileWeixinAccountStore(path.join(base, "legacy")) });
  const account = { accountId: "bot", token: "fixture-credential", baseUrl: "https://example.invalid", savedAt: "first" };
  const record = actions.registerWeixinAccount(account);
  const dir = configStore.resolveStateDir(record.stateDir);
  const store = new FileWeixinAccountStore(dir);
  const peer = "test-peer@im.wechat";
  const sent: Array<{ context_token?: string; to_user_id?: string }> = [];
  const adapter = (id = record.id, accountId = "bot") => new WeixinAdapter({
    id, accountId, store, pollOnStart: false, outboundMinIntervalMs: 0, outboundMaxRetries: 0,
    apiOptions: { fetch: async (url, init) => {
      if (String(url).includes("sendmessage")) sent.push(JSON.parse(String(init?.body)).msg);
      return Response.json({ ret: 0, message_id: "7488812345123456789" });
    } },
  });
  const inbound = (token: string, n: number, text = "private-message", user = peer) =>
    weixinMessageToChannelMessage(record.id, "bot", {
      from_user_id: user, message_id: "private-id-" + n, create_time_ms: 1700000000000 + n,
      context_token: token, item_list: [{ type: 1, text_item: { text } }],
    });
  const target = (user = peer, channelId = record.id, accountId = "bot"): ChannelTarget => ({
    channelId, accountId, routeKey: `${channelId}:${accountId}:direct:${user}`,
    conversation: { id: user, kind: "direct" }, recipient: { id: user },
  });
  const file = weixinContextFile(dir, "bot", record.id, target().routeKey);
  const bridge = (channel: WeixinAdapter) => new Bridge({
    channel, codex: new MockCodexAdapter(), cwd: base,
    state: new FileStateStore({ rootDir: configStore.bridgeDir }),
    routeTrustMode: "real_channels", pairingCodeManager: new PairingCodeManager({ codeGenerator: () => "WXT-123" }),
  });
  return { base, dir, store, peer, actions, account, sent, adapter, inbound, target, file, bridge };
}

test("trusted Weixin replies survive restart without an inbound message or an active Codex session", async t => {
  const f = fixture(t);
  const first = f.adapter();
  await first.start();
  first.acceptContext(f.inbound("private-context-A", 1), "private-session");
  first.acceptContext(f.inbound("private-context-B", 3), "private-session");
  f.store.saveGetUpdatesBuf("bot", "cursor");
  await first.stop();
  const stored = fs.readFileSync(f.file, "utf8");
  assert.doesNotMatch(stored, /private-|fixture-credential|test-peer/);
  assert.ok(f.file.startsWith(path.join(f.dir, "accounts", "bot", "context-tokens") + path.sep));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(f.file)).mode & 0o777, 0o700);
  }
  const next = f.adapter();
  await next.start();
  await next.sendText(f.target(), "first proactive message");
  next.acceptContext(f.inbound("older", 2));
  next.acceptContext(f.inbound("duplicate", 3));
  await next.sendText(f.target(), "again");
  await next.sendText({ ...f.target(), context: { sessionId: "unrelated" } }, "different bound session");
  assert.deepEqual(f.sent.map(x => x.context_token), ["private-context-B", "private-context-B", undefined]);
  assert.equal(f.sent[0]?.to_user_id, f.peer);
  await next.stop();
});

test("only an accepted pairing creates a cache, and revocation removes just that private chat", async t => {
  const f = fixture(t);
  const first = f.bridge(f.adapter());
  await first.start();
  await first.handleMessage(f.inbound("before-pair", 1));
  await first.handleMessage(f.inbound("bad-pair", 2, "/pair BAD-999"));
  assert.equal(fs.existsSync(f.file), false);
  await first.handleMessage(f.inbound("paired", 3, "/pair WXT-123"));
  assert.ok(fs.existsSync(f.file));
  await first.stop();
  const a = f.adapter();
  const second = f.bridge(a);
  await second.start();
  await a.sendText(f.target(), "after restart");
  assert.equal(f.sent.at(-1)?.context_token, "paired");
  await second.handleMessage(f.inbound("latest", 4, "/status"));
  await a.sendText(f.target(), "updated");
  assert.equal(f.sent.at(-1)?.context_token, "latest");
  const unrelated = f.adapter();
  unrelated.acceptContext(f.inbound("unrelated", 5, "test", "another"));
  const launcher = new LauncherActions({
    adapterMode: "app-server", cwd: f.base, policy: { permissionMode: "approval", sandbox: "workspace-write" },
  }, { unboundRoutePolicy: "auto_new" }, f.actions);
  assert.equal(launcher.revokeRouteTrust(f.target().routeKey).ok, true);
  assert.equal(fs.existsSync(f.file), false);
  await a.sendText(f.target(), "revocation check");
  assert.equal(f.sent.at(-1)?.context_token, undefined);
  await f.adapter().sendText(f.target("another"), "other");
  assert.equal(f.sent.at(-1)?.context_token, "unrelated");
  await second.stop();
});

test("wrong peer, route, channel, account, or copied ciphertext never supplies another chat's token", async t => {
  const f = fixture(t);
  const a = f.adapter();
  const msg = f.inbound("secret", 1);
  a.acceptContext({ ...msg, routeKey: "wrong" });
  a.acceptContext({ ...msg, sender: { id: "wrong" } });
  a.acceptContext({ ...msg, conversation: { id: f.peer, kind: "group" } });
  a.acceptContext({ ...msg, raw: { from_user_id: "other", context_token: "wrong" } });
  assert.equal(fs.existsSync(f.file), false);
  a.acceptContext(msg);
  await a.sendText({ ...f.target(), recipient: { id: "another" } }, "mismatch");
  const other = f.target("another");
  fs.copyFileSync(f.file, weixinContextFile(f.dir, "bot", a.id, other.routeKey));
  await f.adapter().sendText(other, "different peer");
  await f.adapter("weixin-alt").sendText(f.target(f.peer, "weixin-alt"), "different channel");
  f.store.saveAccount({ ...f.account, accountId: "alt" });
  await f.adapter(a.id, "alt").sendText(f.target(f.peer, a.id, "alt"), "different bot");
  assert.deepEqual(f.sent.map(x => x.context_token), [undefined, undefined, undefined, undefined]);
});

test("rotated login, new pairing generation and account removal invalidate old reply contexts", async t => {
  const f = fixture(t);
  const a = f.adapter();
  let generation: string | undefined = "pair-1";
  a.setContextTrustScope(() => generation);
  a.acceptContext(f.inbound("private", 1));
  const old = fs.readFileSync(f.file);
  generation = undefined;
  await a.sendText(f.target(), "not paired");
  generation = "pair-2";
  await a.sendText(f.target(), "paired again");
  a.acceptContext(f.inbound("new", 2));
  f.store.saveAccount({ ...f.account, token: "new-login" });
  assert.equal(fs.existsSync(f.file), false);
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  fs.writeFileSync(f.file, old);
  generation = "pair-1";
  await a.sendText(f.target(), "rotated");
  assert.deepEqual(f.sent.map(x => x.context_token), [undefined, undefined, undefined]);
  f.store.removeAccount("bot");
  assert.equal(fs.existsSync(weixinContextDirectory(f.dir, "bot")), false);
});

test("cache corruption or an unwritable directory never blocks messaging or exposes tokens in diagnostics", async t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  fs.writeFileSync(f.file, "private-bad-data");
  const a = f.adapter();
  await a.sendText(f.target(), "cold");
  assert.equal(f.sent[0]?.context_token, undefined);
  a.acceptContext(f.inbound("private-recovered", 1));
  await f.adapter().sendText(f.target(), "recovered");
  assert.equal(f.sent[1]?.context_token, "private-recovered");
  fs.rmSync(path.dirname(f.file), { recursive: true });
  fs.writeFileSync(path.dirname(f.file), "unwritable");
  const b = f.adapter();
  b.acceptContext(f.inbound("private-volatile", 2));
  await b.sendText(f.target(), "memory");
  assert.equal(f.sent[2]?.context_token, "private-volatile");
  const status = await b.getStatus();
  assert.equal(status.details?.contextCache, "unavailable");
  assert.doesNotMatch(JSON.stringify(status), /private-|fixture-credential/);
});

test("a running Weixin sender sees newer context saved by another adapter and ignores older updates", async t => {
  const f = fixture(t);
  const listener = f.adapter();
  const sender = f.adapter();
  listener.acceptContext(f.inbound("first", 1));
  await sender.sendText(f.target(), "first");
  listener.acceptContext(f.inbound("third", 3));
  sender.acceptContext(f.inbound("second", 2));
  await sender.sendText(f.target(), "updated");
  await f.adapter().sendText(f.target(), "cold");
  assert.deepEqual(f.sent.map(x => x.context_token), ["first", "third", "third"]);
});

test("scheduled Weixin uses only the latest trusted context and no old session, run, quote or tool metadata",async t=>{
  const f = fixture(t);
  const adapter = f.adapter();
  await adapter.start();
  t.after(()=>adapter.stop());
  const identity = adapter.reminderIdentity("bot");
  adapter.acceptContext(f.inbound("fresh",1),"other-session");
  const target = {...f.target(),context:{sessionId:"stale",runId:"private",contextToken:"old",sourceMessageId:"private"}};
  const options = {scheduled:{uuid:"internal"},correlationId:"private",replyToMessageId:"stale"};
  await adapter.sendText(target,"hello",options);
  assert.equal(f.sent[0]?.context_token,"fresh");
  assert.doesNotMatch(JSON.stringify(f.sent),/internal|private|old|stale|tool_call/);
  await assert.rejects(adapter.sendText({...target,recipient:{id:"other"}},"blocked",options));
  assert.equal(f.sent.length,1);
  f.store.saveAccount({...f.account,savedAt:"later"});
  assert.ok(identity);
  assert.notEqual(adapter.reminderIdentity("bot"),identity);
});
