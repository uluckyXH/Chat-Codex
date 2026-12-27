import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { TimerHost } from "../../src/reminders/timer-host.js";
import { ReminderManager } from "../../src/reminders/manager.js";
import { ReminderStore } from "../../src/reminders/store.js";

function run(env: NodeJS.ProcessEnv, args: string[], stdin = "", file = "chat-codex") {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const proc = spawn(file, args, { env, shell: process.platform === "win32" });
    let out = "",
      err = "";
    proc.stdout.on("data", (data) => {
      out += data;
    });
    proc.stderr.on("data", (data) => {
      err += data;
    });
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, out, err }));
    proc.stdin.on("error", () => {});
    proc.stdin.end(stdin);
  });
}

test("timer help works without a bridge or global installation and data commands fail closed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-timer-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, CHAT_CODEX_LOG_DIR: root, CHAT_CODEX_TIMER_PIPE: "" };
  const help = await run(env, ["dist/src/cli.js", "timer", "--help"], "", process.execPath);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /timer create --stdin/);
  const result = await run(env, ["dist/src/cli.js", "timer", "list"], "", process.execPath);
  assert.notEqual(result.code, 0);
  assert.match(result.err, /无法连接/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("private command uses this build before stale PATH and only serves the live, exact call", async (t) => {
  const host = new TimerHost();
  const db = new ReminderStore(":memory:");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "old install-"));
  t.after(() => {
    host.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, "chat-codex"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
  const currentPath = process.env.PATH;
  try {
    process.env.PATH = root + path.delimiter + currentPath;
    await host.start();
    const env: NodeJS.ProcessEnv = { ...host.environment(), CODEX_THREAD_ID: "thread", CODEX_TOOL_CALL_ID: "call" };
    assert.equal(process.env.PATH?.split(path.delimiter)[0], root);
    assert.match((await run(env, ["timer", "--help"])).out, /timer create/);
    const now = Date.UTC(2026, 11, 14, 9);
    const actor = {
      requestId: "one",
      acceptedAt: now,
      zone: "Asia/Shanghai",
      cwd: root,
      canManage: true,
      destination: {
        actor: "peer",
        accountId: "bot",
        channelId: "wx",
        routeKey: "wx:bot:direct:peer",
        login: "rev",
        pairing: "test",
        kind: "direct" as const,
        conversationId: "peer",
      },
    };
    const manager = new ReminderManager(db, () => now);
    const invoke = (args: unknown) => ({ success: true, text: manager.manage(actor, args).message });
    const args = ["timer", "create", "--stdin"];
    const json = JSON.stringify({ instruction: "喝水", kind: "after", seconds: 180 });
    host.open("thread", "turn", "call", "/bin/sh -lc 'chat-codex timer create --stdin'", invoke);
    assert.notEqual((await run(env, ["timer", "list"])).code, 0);
    assert.notEqual((await run({ ...env, CODEX_THREAD_ID: "other" }, args, json)).code, 0);
    assert.equal(db.list().length, 0);
    const created = await run(env, args, json);
    assert.equal(created.code, 0, created.err);
    assert.match(created.out, /已设置/);
    assert.notEqual((await run(env, args, json)).code, 0);
    assert.equal(db.list().length, 1);
    host.open("thread", "turn", "call", "chat-codex timer context", invoke);
    const result = await run(env, ["timer", "context"]);
    assert.match(JSON.parse(result.out).receivedAt, /2026-12-14T17:00/);
    assert.doesNotMatch(result.out, /peer|bot|pairing/);
    host.open("thread", "turn", "call", "chat-codex timer list", invoke);
    host.finishTurn("turn");
    assert.notEqual((await run(env, ["timer", "list"])).code, 0);
    host.close();
    assert.ok(!fs.existsSync(env.CHAT_CODEX_TIMER_PIPE!));
  } finally {
    process.env.PATH = currentPath;
  }
});
