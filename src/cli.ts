#!/usr/bin/env node
import { startDiagnostics } from "./logging/runtime-events.js";
import { showLogs } from "./cli/logs.js";

const args = process.argv.slice(2);
const readOnly = ["timer", "logs", "-v", "--version", "version", "help", "--help", "-h", "weixin", "feishu", "test", "mock"].includes(args[0] ?? "");
const finish = readOnly ? undefined : startDiagnostics();
try {
  if (args[0] === "timer") await (await import("./reminders/timer-cli.js")).timerCli(args.slice(1));
  else if (args[0] === "logs") showLogs(args.slice(1));
  else await (await import("./cli-main.js")).main(args);
  finish?.();
} catch (error) {
  finish?.(error);
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
