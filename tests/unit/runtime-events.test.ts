import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logFiles, RuntimeEvents, withTrace } from "../../src/logging/runtime-events.js";

function sandbox(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-logs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CHAT_CODEX_LOG_DIR: dir };
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["dist/src/cli.js", "logs", ...args], { encoding: "utf8", env });
  const read = () =>
    logFiles(dir)
      .map((f) => fs.readFileSync(f.file, "utf8"))
      .join("");
  return { dir, env, cli, read };
}

test("runtime events rotate, isolate concurrent traces, hide nested errors and tolerate torn lines", async (t) => {
  const { dir, read, cli } = sandbox(t);
  const logger = new RuntimeEvents(dir, 512);
  const error = new Error("secret-phrase", { cause: { token: "secret-phrase" } });
  const extra = { text: "secret-phrase", route: "secret-phrase", error, token: "secret-phrase" };
  await Promise.all(
    ["1111111111", "2222222222"].map((id) =>
      withTrace(async () => {
        await Promise.resolve();
        for (let i = 0; i < 5; i++) logger.record("queue.failed", extra);
      }, id),
    ),
  );
  logger.close();
  assert.doesNotMatch(read(), /secret-phrase/);
  assert.ok(logFiles(dir).length > 1);
  if (process.platform !== "win32") assert.equal(fs.statSync(logFiles(dir)[0]!.file).mode & 0o777, 0o600);
  fs.appendFileSync(logFiles(dir).at(-1)!.file, '{"torn":');
  assert.equal(cli("--trace", "1111111111").stdout.match(/queue.failed/g)?.length, 5);
  assert.doesNotMatch(cli("--trace", "1111111111").stdout, /2222222222/);
  assert.equal(cli("--tail", "2").stdout.trim().split("\n").length, 2);
  assert.equal(cli("--path").stdout.trim(), dir);
  assert.equal(cli("--tail", "9000").status, 1);
});

test("uncaught exception retains a fatal record, exits unsuccessfully and logs --last is read-only", (t) => {
  const { dir, env, read, cli } = sandbox(t);
  const proc = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { startDiagnostics, diagnostic } from "./dist/src/logging/runtime-events.js";
    startDiagnostics();
    diagnostic("rpc.start", {method:"initialize"});
    setImmediate(() => { throw new Error("private-body"); });
  `,
    ],
    { env },
  );
  assert.equal(proc.status, 1);
  assert.doesNotMatch(read(), /private-body/);
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith("crash-")));
  const before = read();
  assert.match(cli("--last").stdout, /initialize[\s\S]*runtime.fatal/);
  assert.equal(read(), before);
});

test("an interrupted run is detected and a bad log directory cannot break the task", (t) => {
  const { dir, env, cli } = sandbox(t);
  const proc = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { startDiagnostics } from "./dist/src/logging/runtime-events.js";
    startDiagnostics();
    process.kill(process.pid, "SIGKILL");
  `,
    ],
    { env },
  );
  assert.notEqual(proc.status, 0);
  assert.match(cli("--last").stdout, /未记录正常结束/);
  const unavailable = path.join(dir, "file");
  fs.writeFileSync(unavailable, "keep");
  const logger = new RuntimeEvents(unavailable);
  assert.doesNotThrow(() => logger.record("runtime.start"));
  logger.close();
  assert.equal(fs.readFileSync(unavailable, "utf8"), "keep");
});

test("timer text is private, scoped to the correct part, and safely rendered in the local CLI", (t) => {
  const { dir, read, cli } = sandbox(t);
  const logger = new RuntimeEvents(dir, 512);
  const prompt = "This is a scheduled task.\n\n" + "带我去看风景。".repeat(3500) + "\n\nPrevious result:\n最后一行";
  logger.record("runtime.start");
  logger.recordTimerText("reminder.input", "ordinary-content", { timerRef: "aaaabbbbcc" });
  withTrace(
    () => {
      logger.recordTimerText("reminder.input", prompt, {
        channelId: "weixin-demo",
        route: "sensitive-peer",
        session: "private-thread",
      });
      logger.recordTimerText(
        "delivery.attempt",
        "第一页\n\u001b[31m回执\u001b[0m\nAuthorization: Bearer secret-one\ncontext_token=secret-two",
        { page: 1, channelId: "weixin-demo" },
      );
      logger.recordTimerText("delivery.attempt", "第二页", { page: 2, channelId: "weixin-demo" });
      logger.record("delivery.unknown", { page: 2 });
    },
    "1111222233",
    "aaaabbbbcc",
  );
  withTrace(
    () => logger.recordTimerText("delivery.attempt", "另一次任务", { page: 1, channelId: "feishu-team" }),
    "9999888877",
    "ccccddddaa",
  );
  logger.record("runtime.stop");
  logger.close();
  const privateDir = path.join(dir, "timer-messages");
  const files = fs.readdirSync(privateDir).map((name) => path.join(privateDir, name));
  assert.ok(files.length > 1);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(privateDir).mode & 0o777, 0o700);
    for (const file of files) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const raw = files.map((f) => fs.readFileSync(f, "utf8")).join("");
  assert.doesNotMatch(raw, /ordinary-content|secret-one|secret-two|sensitive-peer|private-thread/);
  assert.doesNotMatch(read(), /This is a scheduled|第一页|第二页|另一次任务|ordinary-content/);
  fs.appendFileSync(files[0], '{"bad":');
  const timer = cli("--timer", "T-AAAABBBBCC");
  assert.equal(timer.status, 0, timer.stderr);
  assert.match(timer.stdout, /最后一行/);
  assert.match(timer.stdout, /尝试发送到微信/);
  assert.match(timer.stdout, /第一页\n    │ 回执/);
  assert.match(timer.stdout, /第二页/);
  assert.match(timer.stdout, /delivery.unknown/);
  assert.doesNotMatch(timer.stdout, /\u001b|另一次任务|secret-one|secret-two/);
  assert.match(cli("--trace", "9999888877", "--text").stdout, /尝试发送到飞书[\s\S]*另一次任务/);
  assert.doesNotMatch(cli("--timer", "--no-text").stdout, /最后一行|另一次任务/);
  assert.equal(cli("--timer", "--text", "--no-text").status, 1);
});

test("disabled or unavailable timer storage preserves metadata without falling back to plaintext", (t) => {
  const { dir, cli, read } = sandbox(t);
  const old = process.env.CHAT_CODEX_TIMER_LOG_TEXT;
  const privateDir = path.join(dir, "timer-messages");
  const write = () => {
    const logger = new RuntimeEvents(dir);
    withTrace(() => logger.recordTimerText("reminder.input", "standalone-private-body"), "0123456789", "aabbccddee");
    logger.close();
  };
  try {
    process.env.CHAT_CODEX_TIMER_LOG_TEXT = "0";
    write();
    assert.equal(fs.existsSync(privateDir), false);
    process.env.CHAT_CODEX_TIMER_LOG_TEXT = "1";
    fs.writeFileSync(privateDir, "keep");
    assert.doesNotThrow(write);
    assert.equal(fs.readFileSync(privateDir, "utf8"), "keep");
  } finally {
    if (old === undefined) delete process.env.CHAT_CODEX_TIMER_LOG_TEXT;
    else process.env.CHAT_CODEX_TIMER_LOG_TEXT = old;
  }
  assert.equal(read().match(/reminder.input/g)?.length, 2);
  assert.doesNotMatch(cli("--timer").stdout, /standalone-private-body/);
});

test("rotating old runtime logs removes their paired timer messages and ignores other files", (t) => {
  const { dir } = sandbox(t);
  // Log rotation deliberately leaves files from other live processes alone.
  const first = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { RuntimeEvents, withTrace } from "./dist/src/logging/runtime-events.js";
    const first = new RuntimeEvents(process.argv[1]);
    withTrace(() => first.recordTimerText("reminder.input", "body"), "1234567890", "fedcba9876");
    first.close();
  `,
      dir,
    ],
    { encoding: "utf8", env: { ...process.env, CHAT_CODEX_TIMER_LOG_TEXT: "1" } },
  );
  assert.equal(first.status, 0, first.stderr);
  const privateDir = path.join(dir, "timer-messages");
  const body = path.join(privateDir, fs.readdirSync(privateDir)[0]);
  const extra = path.join(privateDir, "personal.txt");
  fs.writeFileSync(extra, "keep");
  const old = logFiles(dir)[0].file;
  fs.utimesSync(old, 0, 0);
  const next = new RuntimeEvents(dir);
  next.record("runtime.start");
  next.close();
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(body), false);
  assert.equal(fs.readFileSync(extra, "utf8"), "keep");
});
