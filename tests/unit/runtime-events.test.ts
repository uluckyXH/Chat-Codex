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
