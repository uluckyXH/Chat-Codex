import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { chatCodexVersion } from "../../src/runtime/package-info.js";

test("short commands and headless startup do not import the TUI or Feishu SDK", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-startup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const guard = path.resolve("scripts/fixtures/check-startup.mjs");
  const cli = path.resolve("dist/src/cli.js");
  const run = (args: string[], status = 0) => {
    const result = spawnSync(process.execPath, [guard, cli, ...args], {
      cwd: root, encoding: "utf8", timeout: 15000,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: root, USERPROFILE: root, CODEX_HOME: root, CHAT_CODEX_STATE_DIR: path.join(root, "state"),
        CHAT_CODEX_LOG_DIR: path.join(root, "logs"), CHAT_CODEX_BIN: process.execPath,
      },
    });
    assert.equal(result.status, status, args.join(" ") + "\n" + result.stderr);
    assert.doesNotMatch(result.stderr, /Unexpected eager/);
    return status ? result.stderr : result.stdout;
  };
  for (const flag of ["-v", "--version"]) assert.equal(run([flag]).trim(), chatCodexVersion());
  assert.match(run(["version"]), /Node\.js/);
  for (const flag of ["-h", "--help", "help"]) assert.match(run([flag]), /--no-interactive/);
  run(["timer", "--help"]);
  run(["logs", "--path"]);
  run(["weixin", "status"]);
  run(["feishu", "status"]);
  for (const mode of ["--no-tui", "--no-interactive"]) {
    assert.match(run([mode], 1), /未发现可启动的渠道/);
  }
});
