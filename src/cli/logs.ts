import fs from "node:fs";
import { logDirectory, logFiles, processAlive } from "../logging/runtime-events.js";
import { formatTimerText, readTimerTexts } from "../logging/timer-messages.js";

export function showLogs(args: string[]): void {
  const bodyFlag = args.find((arg) => arg === "--text" || arg === "--no-text");
  const params = args.filter((arg) => arg !== "--text" && arg !== "--no-text");
  const [mode = "--last", value] = params;
  const showText = bodyFlag ? bodyFlag === "--text" : mode === "--timer";
  const dir = logDirectory();
  if (
    params.length > 2 ||
    args.length - params.length > 1 ||
    (bodyFlag && !["--timer", "--trace", "--tail", "--last"].includes(mode)) ||
    (!["--trace", "--tail", "--timer"].includes(mode) && value !== undefined) ||
    (mode === "--timer" && value !== undefined && !/^(?:T-)?[0-9a-f]{4,10}$/i.test(value)) ||
    (mode === "--trace" && !/^[0-9a-f]{4,10}$/i.test(value ?? "")) ||
    (mode === "--tail" && !/^(?:[1-9]\d{0,2}|1000)$/.test(value ?? "100")) ||
    !["--path", "--last", "--trace", "--tail", "--timer"].includes(mode)
  ) {
    throw new Error(
      "用法 chat-codex logs [--path | --last | --timer [任务编号] | --trace 编号 | --tail 1-1000] [--text | --no-text]",
    );
  }
  if (mode === "--path") {
    console.log(dir);
    return;
  }
  const files = fs.existsSync(dir) ? logFiles(dir) : [];
  const latest = files.at(-1);
  if (!latest) {
    console.log("没有运行日志。");
    return;
  }
  const rows: string[] = [];
  const limit = mode === "--tail" ? Number(value ?? 100) : mode === "--last" ? 50 : 1000;
  let ended = false;
  for (const f of files) {
    if (mode === "--last" && latest.runId !== f.runId) continue;
    if (f.size > 11 * 1024 * 1024 || /[/\\]crash-/.test(f.file)) continue;
    let contents: string;
    try {
      contents = fs.readFileSync(f.file, "utf8");
    } catch {
      continue;
    }
    let messages: ReturnType<typeof readTimerTexts> | undefined;
    for (const line of contents.split("\n")) {
      if (!line || line.length > 16384) continue;
      try {
        const row = JSON.parse(line);
        if (row.schemaVersion !== 1 || row.runId !== f.runId || typeof row.event !== "string") continue;
        if (
          mode === "--timer" &&
          (value
            ? !String(row.timerRef ?? "").startsWith(value.replace(/^T-/i, "").toLowerCase())
            : !row.timerRef && !row.event.startsWith("reminder."))
        )
          continue;
        if (mode === "--trace" && !String(row.traceId ?? "").startsWith(value!.toLowerCase())) continue;
        if (/^runtime\.(stop|fatal|failed)$/.test(row.event)) ended = true;
        let body = "";
        if (showText && row.timerRef && (row.event === "reminder.input" || row.event === "delivery.attempt")) {
          messages ??= readTimerTexts(f.file);
          body = formatTimerText(row, messages);
        }
        const info = Object.entries(row).filter(([k]) => !["ts", "runId", "event", "seq", "schemaVersion"].includes(k));
        rows.push(
          [
            new Date(row.ts).toLocaleString(),
            row.runId.slice(0, 8),
            row.event,
            ...info.map(
              ([k, v]) =>
                `${k}=${(k === "nextAt" || k === "dueAt") && typeof v === "number" ? new Date(v).toLocaleString() : v}`,
            ),
          ]
            .join(" ")
            .replace(/[\u0000-\u001f\u007f-\u009f]/g, "") + body,
        );
        if (rows.length > limit) rows.shift();
      } catch {
        /* An interrupted final line must not hide earlier events. */
      }
    }
  }
  console.log(rows.join("\n") || "没有匹配的日志。");
  if (mode === "--last" && !ended)
    console.log(processAlive(latest.pid) ? "服务进程仍在运行。" : "未记录正常结束，请查看最后完成的阶段。");
}
