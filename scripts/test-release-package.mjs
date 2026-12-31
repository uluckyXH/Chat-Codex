import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, "Run this check with npm run test:package [-- --keep].");
assert.ok(process.argv.slice(2).every((arg) => arg === "--keep"), "Only --keep is supported.");
const keep = process.argv.includes("--keep");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-package-"));
const cache = path.join(temp, "cache");
const prefix = path.join(temp, "install");
const packageJson = readJson(path.join(root, "package.json"));
const shrinkwrap = readJson(path.join(root, "npm-shrinkwrap.json"));
const checks = [];
let passed = false;

try {
  assert.equal(packageJson.version, shrinkwrap.version);
  assert.equal(packageJson.version, shrinkwrap.packages[""].version);
  checks.push("package.json and shrinkwrap versions match");

  // Packing runs the real prepack build and bundled-SDK metadata patch.
  const packedOutput = npm(["pack", "--json", "--pack-destination", temp], root);
  const json = packedOutput.match(/\[\s*\{[\s\S]*\}\s*\]\s*$/)?.[0];
  assert.ok(json, "npm pack did not return its JSON manifest");
  const [packed] = JSON.parse(json);
  assert.equal(packed.name, packageJson.name);
  assert.equal(packed.version, packageJson.version);
  const files = packed.files.map((entry) => entry.path);
  const rootFiles = new Set(["package.json", "npm-shrinkwrap.json", "LICENSE", "README.md", "README.zh-CN.md", "README.en.md"]);
  for (const file of files) {
    assert.ok(rootFiles.has(file) || /^dist\/src\/.+\.js$/.test(file) || file.startsWith("node_modules/"), `Unexpected published file: ${file}`);
    assert.ok(!/(^|\/)(\.env(?:\..*)?|\.npmrc|[^/]+\.(?:token|session|cookies)\.json)$/.test(file), `Sensitive file in package: ${file}`);
  }
  for (const file of rootFiles) assert.ok(files.includes(file), `Missing package file: ${file}`);
  checks.push("package allowlist excludes tests, references, state, logs and credentials");

  const expectedModules = sourceModules(path.join(root, "src"))
    .map((file) => `dist/${path.relative(root, file).replaceAll(path.sep, "/").replace(/\.tsx?$/, ".js")}`)
    .sort();
  const publishedModules = files.filter((file) => file.startsWith("dist/src/")).sort();
  assert.deepEqual(publishedModules, expectedModules, "Runtime modules must be complete, with no stale compiled files");
  assert.ok(files.includes(packageJson.bin[packageJson.name]));
  checks.push(`all ${expectedModules.length} runtime modules and the CLI entry point are packaged`);

  const tarball = path.join(temp, packed.filename);
  const bytes = fs.readFileSync(tarball);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  assert.equal(integrity, packed.integrity);
  checks.push("tarball SHA-512 matches the pack manifest");

  npm(["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", tarball], temp);
  npm(["ls", "--global", "--prefix", prefix, "--all", "--json"], temp);
  const installed = path.join(prefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", packageJson.name);
  assert.equal(readJson(path.join(installed, "package.json")).version, packageJson.version);
  checks.push("isolated tarball installation has a valid dependency tree");

  const cli = path.join(installed, packageJson.bin[packageJson.name]);
  const startupCheck = path.join(root, "scripts/fixtures/check-startup.mjs");
  for (const args of [["--version"], ["--help"], ["timer", "--help"], ["weixin", "status"]]) {
    run(process.execPath, [startupCheck, cli, ...args], temp);
  }
  checks.push("installed short commands and Weixin status run without Ink, React or the Feishu SDK");
  assert.equal(run(process.execPath, [cli, "--version"], temp).trim(), packageJson.version);
  assert.match(run(process.execPath, [cli, "version"], temp), new RegExp(`Chat-Codex ${packageJson.version.replaceAll(".", "\\.")}`));
  assert.match(run(process.execPath, [cli, "--help"], temp), /chat-codex/);
  if (process.platform !== "win32") {
    assert.equal(run(path.join(prefix, "bin", packageJson.name), ["--version"], temp).trim(), packageJson.version);
  }
  checks.push("installed CLI version, version summary, help and executable entry work");
  assert.match(run(process.execPath, [cli, "timer", "--help"], temp), /chat-codex timer create --stdin/);
  const standalone=spawnSync(process.execPath,[cli,"timer","list"],{
    cwd:temp,encoding:"utf8",timeout:10000,env:{...process.env,CHAT_CODEX_TIMER_PIPE:""},
  });
  assert.equal(standalone.status,1);
  assert.match(standalone.stderr,/无法连接/);
  assert.doesNotMatch(standalone.stdout,/instruction|threadId/);
  checks.push("installed timer CLI provides help and rejects unbound data access");

  const requireInstalled = createRequire(path.join(installed, "package.json"));
  const installedModule = (name) => import(pathToFileURL(path.join(installed, "dist/src", name)).href);
  const sdkPath = requireInstalled.resolve("@larksuiteoapi/node-sdk");
  await installedModule("cli-main.js");
  await installedModule("cli/tui/run-tui.js");
  const { FeishuAdapter } = await installedModule("channels/feishu/feishu-adapter.js");
  const { DefaultFeishuTransportFactory } = await installedModule("channels/feishu/feishu-transport.js");
  const fixture = { appId: "fixture", appSecret: "fixture-only" };
  const local = new FeishuAdapter({ ...fixture, connectOnStart: false, probeOnStart: false });
  await local.start();
  assert.equal((await local.getStatus()).details?.phase, "configuration-checked");
  assert.equal(requireInstalled.cache[sdkPath], undefined, "Dashboard must not load the Feishu SDK");
  const transport = new DefaultFeishuTransportFactory();
  const first = transport.createClient(fixture);
  assert.ok(requireInstalled.cache[sdkPath], "The real transport must load the bundled SDK");
  const second = transport.createClient({ ...fixture, appId: "second", domain: "lark" });
  assert.notEqual(first, second);
  assert.equal(first.appId, "fixture");
  assert.equal(first.domain, "https://open.feishu.cn");
  assert.equal(second.appId, "second");
  assert.equal(second.domain, "https://open.larksuite.com");
  assert.equal(transport.createWsClient(fixture, {}).getConnectionStatus().state, "idle");
  checks.push("dashboard defers the Feishu SDK and real Feishu and Lark clients remain independent");
  const sdk = requireInstalled("@larksuiteoapi/node-sdk");
  assert.equal(typeof sdk.Client, "function");
  assert.equal(typeof sdk.WSClient, "function");
  const dispatcher = transport.createDispatcher(fixture);
  const seen = [];
  dispatcher.register({
    "im.message.receive_v1": (event) => seen.push([
      event.message.message_id, event.sender.is_agent, event.message.mentions[0].is_agent,
      event.message.sync_to_chat_info.related_message_id,
    ]),
    "card.action.trigger": (event) => {
      seen.push(event.action.value?.ref ?? event.action.name ?? event.action.form_name);
      return { toast: { type: "info", content: "ok" } };
    },
  });
  const dispatch = (event_type, event) => dispatcher.invoke({
    schema: "2.0", header: { app_id: "fixture", event_type }, event,
  }, { needCheck: false });
  await dispatch("im.message.receive_v1", {
    sender: { sender_type: "user", is_agent: false },
    message: { message_id: "in", mentions: [{ is_agent: true }], sync_to_chat_info: { type: 1, related_message_id: "original" } },
  });
  for (const fields of [{ value: { ref: "value" } }, { name: "button" }, { form_name: "form" }]) {
    const ack = await dispatch("card.action.trigger", { action: { form_value: { q0: "o2" }, ...fields } });
    assert.equal(ack.toast.content, "ok");
  }
  assert.deepEqual(seen, [["in", false, true, "original"], "value", "button", "form"]);
  checks.push("installed SDK dispatches synthetic messages and all three form callback shapes");
  // Exercise discovery, without calling start() or opening any socket. Use the installed SDK.
  for (const [domain, host] of [[sdk.Domain.Feishu, "open.feishu.cn"], [sdk.Domain.Lark, "open.larksuite.com"]]) {
    const calls = [];
    const client = new sdk.WSClient({
      appId: "fixture", appSecret: "fixture-only", domain, autoReconnect: false, loggerLevel: sdk.LoggerLevel.error,
      httpInstance: {
        async request(config) {
          calls.push(config);
          return { code: 0, data: {
            URL: "wss://example.invalid/ws?device_id=demo&service_id=demo",
            ClientConfig: { PingInterval: 10, ReconnectCount: 1, ReconnectInterval: 20, ReconnectNonce: 1 },
          } };
        },
      },
    });
    assert.equal((await client.pullConnectConfig()).ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://${host}/callback/ws/endpoint`);
    assert.deepEqual(calls[0].data, { AppID: "fixture", AppSecret: "fixture-only" });
    assert.equal(calls[0].headers.Authorization, undefined);
  }
  checks.push("Feishu and Lark WebSocket discovery retain the app secret flow");
  // Resolve from each consumer, including versions nested inside the SDK bundle.
  const fromSdk = createRequire(requireInstalled.resolve("@larksuiteoapi/node-sdk"));
  const fromAxios = createRequire(fromSdk.resolve("axios"));
  const fromInk = createRequire(requireInstalled.resolve("ink"));
  const dependencies = {};
  for (const [name, resolveFrom] of [
    ["@larksuiteoapi/node-sdk", requireInstalled],
    ["axios", fromSdk],
    ["es-toolkit", fromInk],
    ["qs", fromSdk],
    ["protobufjs", fromSdk],
    ["ws", fromSdk],
    ["follow-redirects", fromAxios],
  ]) {
    dependencies[name] = resolveFrom(`${name}/package.json`).version;
    assert.equal(dependencies[name], shrinkwrap.packages[`node_modules/${name}`].version, `Unexpected installed ${name} version`);
  }
  assert.equal(fromInk("ws/package.json").version, dependencies.ws, "Ink must also resolve the patched ws version");
  for (const [name, major, minor, patch] of [["axios", 1, 22, 0], ["es-toolkit", 1, 53, 1], ["ws", 8, 23, 4]]) {
    const version = dependencies[name];
    assert.match(version, /^\d+\.\d+\.\d+$/);
    const [release, m, p] = version.split(".").map(Number);
    assert.equal(release, major, `Review ${name} advisory coverage before changing the release line`);
    assert.ok(m > minor || (m === minor && p >= patch), `Unsafe ${name}@${version} in installed package`);
  }
  checks.push("dependencies resolved from the installed Feishu SDK and Ink match shrinkwrap and security floors");

  const modules = [
    "codex/app-server/turn-controller.js", "codex/app-server/assistant-messages.js",
    "bridge/commentary-delivery.js", "bridge/pending-input.js", "group-access/service.js",
    "channels/weixin/weixin-adapter.js", "channels/weixin/weixin-quote-store.js",
    "channels/weixin/weixin-quotes.js", "channels/feishu/feishu-adapter.js", "channels/feishu/feishu-quotes.js",
  ];
  run(process.execPath, ["--input-type=module", "-e", `
    import { pathToFileURL } from 'node:url';
    for (const file of ${JSON.stringify(modules.map((file) => path.join(installed, "dist/src", file)))}) {
      const module = await import(pathToFileURL(file).href);
      if (Object.keys(module).length === 0) throw new Error('Missing exports: ' + file);
    }
  `], temp);
  checks.push("10 protocol, commentary, question, group and channel modules load from the installed package");

  run(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    const root = ${JSON.stringify(path.join(installed, "dist/src"))};
    const load = (file) => import(pathToFileURL(root + '/' + file).href);
    const { notificationText } = await load('codex/app-server/notification-mapper.js');
    const { BridgeNotificationDelivery } = await load('bridge/notification-delivery.js');
    const { BridgeDelivery } = await load('bridge/delivery.js');
    const { MemoryStateStore } = await load('state/memory-state-store.js');
    const { ApprovalManager } = await load('approvals/approval-manager.js');
    const sent = [], logs = [];
    const delivery = new BridgeDelivery({
      channels: { sendText: async (_target, text) => { sent.push(text); return {}; } },
      logger: { info: (message, meta) => logs.push({message, meta}), warn() {}, error() {}, debug() {} },
      approvals: new ApprovalManager(), approvalSendRetryDelayMs: 1,
    });
    const router = new BridgeNotificationDelivery({state: new MemoryStateStore(), delivery});
    const target = {channelId: 'mock', routeKey: 'route', recipient: {id: 'user'}, conversation: {id: 'user', kind: 'direct'}};
    for (const message of [
      'Automatic approval review approved (risk: low, authorization: high): Safe action.',
      'Automatic approval review denied (risk: high, authorization: low): Unsafe action.',
    ]) {
      await router.deliver({routeKey: 'route', target, event: {type: 'codex.notification', sessionId: 'session', turnId: 'turn',
        notification: {method: 'guardianWarning', ...notificationText('guardianWarning', {message}), dedupeKey: message}}});
    }
    await delivery.sendText(target, 'final');
    assert.equal(logs.length, 1);
    assert.match(logs[0].meta.text, /approved/);
    assert.equal(sent.length, 2);
    assert.match(sent[0], /denied/);
    assert.equal(sent[1], 'final');
  `], temp);
  checks.push("installed auto-review success stays local while rejection and final text are delivered");

  run(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    const root = ${JSON.stringify(path.join(installed, "dist/src"))};
    const load = (file) => import(pathToFileURL(root + '/' + file).href);
    const { ReminderStore } = await load('reminders/store.js');
    const { ReminderManager, reminderTool } = await load('reminders/manager.js');
    assert.equal(reminderTool.name, "manage_reminder");
    const store = new ReminderStore(":memory:");
    try {
      const now = Date.now();
      const manager = new ReminderManager(store, () => now);
      const destination = {channelId:"mock",accountId:"bot",kind:"direct",actor:"user",conversationId:"user",
        routeKey:"mock:bot:direct:user",pairing:"fixture",login:"fixture"};
      const actor = {destination,canManage:true,acceptedAt:now,requestId:"in",zone:"Asia/Shanghai",cwd:process.cwd()};
      const saved = manager.manage(actor,{action:"create",kind:"after",seconds:180,instruction:"fixture"});
      assert.ok(saved.ref);
      assert.equal(store.claim(now+179999),undefined);
      assert.equal(store.claim(now+180000)?.job.id,saved.ref);
      assert.equal(store.claim(now+180000),undefined);
    } finally {store.close();}
  `], temp);
  checks.push("installed reminder tool and SQLite scheduler claim a single occurrence");

  run(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    const root = ${JSON.stringify(path.join(installed, "dist/src"))};
    const load = (file) => import(pathToFileURL(root + '/' + file).href);
    const { ChannelActions } = await load('cli/actions/channel-actions.js');
    const { ChannelConfigStore } = await load('state/channel-config-store.js');
    const { launcherReminderPanel, reminderFile } = await load('cli/actions/reminder-actions.js');
    const { ReminderStore } = await load('reminders/store.js');
    const { ReminderView } = await load('cli/tui/reminder-view.js');
    assert.equal(typeof ReminderView, "function");
    const configStore = new ChannelConfigStore({bridgeDir:process.cwd()});
    const panel = launcherReminderPanel(new ChannelActions({configStore,env:{}}), process.cwd());
    assert.deepEqual(panel.list(), []);
    const store = new ReminderStore(reminderFile(configStore.bridgeDir));
    try {
      const next = Date.now() + 60000;
      store.save({id:"offline",revision:1,updated:Date.now(),status:"active",next,zone:"UTC",
        instruction:"offline task",rule:{kind:"once",at:next},destination:{platform:"weixin",kind:"direct",
          channelId:"wx",accountId:"bot",actor:"user",conversationId:"user",routeKey:"wx:bot:direct:user",
          pairing:"fixture",login:"fixture"}});
      const [item] = panel.list();
      assert.equal(item.title, "offline task");
      assert.equal(panel.apply(item,"pause"),"已暂停");
      assert.equal(store.get(item.id).status,"paused");
      assert.equal(store.nextWake(), undefined);
      assert.equal(panel.history(item.id,0).rows.length,0);
    } finally { store.close(); }
  `], temp);
  checks.push("installed launcher can inspect and pause a local schedule without starting a channel or Codex");

  const result = { name: packed.name, version: packed.version, checks, dependencies, size: packed.size, unpackedSize: packed.unpackedSize, entryCount: packed.entryCount, runtimeModules: expectedModules.length, integrity, shasum: packed.shasum, ...(keep ? { tarball, installPrefix: prefix } : {}) };
  fs.writeFileSync(path.join(temp, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  passed = true;
} finally {
  if (passed && !keep) fs.rmSync(temp, { recursive: true, force: true });
  else console.error(`Package test artifacts: ${temp}`);
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function run(executable, args, cwd) {
  try {
    return execFileSync(executable, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 20 * 1024 * 1024, timeout: 180_000 });
  } catch (error) {
    if (error.stdout) process.stderr.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    throw error;
  }
}
function npm(args, cwd) {
  return run(process.execPath, [npmCli, "--cache", cache, "--registry", "https://registry.npmjs.org", ...args], cwd);
}
function sourceModules(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceModules(file);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [file] : [];
  });
}
