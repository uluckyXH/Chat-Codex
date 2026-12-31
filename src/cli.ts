#!/usr/bin/env node
import { cliInfo } from "./cli/info.js";

const args = process.argv.slice(2);
const info = cliInfo(args[0]);
const readOnly = info !== undefined || ["timer", "logs", "weixin", "feishu", "test", "mock"].includes(args[0] ?? "");
const finish = readOnly ? undefined : (await import("./logging/runtime-events.js")).startDiagnostics();
try {
  if (info !== undefined) console.log(info);
  else if (args[0] === "timer") await (await import("./reminders/timer-cli.js")).timerCli(args.slice(1));
  else if (args[0] === "logs") (await import("./cli/logs.js")).showLogs(args.slice(1));
  else await (await import("./cli-main.js")).main(args);
  finish?.();
} catch (error) {
  finish?.(error);
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
