import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

export type TimerTextEvent = "reminder.input" | "delivery.attempt";

interface TimerTextKey {
  runId: string;
  seq: number;
  traceId: string;
  timerRef: string;
  event: TimerTextEvent;
}

export interface TimerText extends TimerTextKey {
  ts: string;
  channel?: string;
  page?: number;
  text: string;
}

const filePattern = /^messages-\d{8}-\d+-[0-9a-f]{16}-\d+\.jsonl$/;
const maxFileSize = 11 * 1024 * 1024;

// The transcript directory is never followed through a symlink. Keep it
// separate from runtime-*.jsonl so sharing diagnostic files stays safe.
function directory(root: string, create = false) {
  if (!fs.lstatSync(root).isDirectory()) throw new Error("Invalid log root");
  const dir = path.join(root, "timer-messages");
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (
    !stat.isDirectory() ||
    (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
  )
    throw new Error("Unsafe timer message directory");
  return dir;
}

function filename(runtimeFile: string, create = false) {
  const name = path.basename(runtimeFile).replace(/^runtime-/, "messages-");
  if (!filePattern.test(name)) throw new Error("Invalid timer log name");
  return path.join(directory(path.dirname(runtimeFile), create), name);
}

export function timerTextFiles(root: string) {
  const files = new Map<string, { file: string; size: number; modified: number }>();
  try {
    const dir = directory(root);
    for (const name of fs.readdirSync(dir)) {
      if (!filePattern.test(name)) continue;
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile())
        files.set(path.join(root, name.replace(/^messages-/, "runtime-")), {
          file,
          size: stat.size,
          modified: stat.mtimeMs,
        });
    }
  } catch {
    /* There may be no messages yet. */
  }
  return files;
}

/** Only the actual scheduled prompt and the user-facing page can enter this file.
 * Avoid persisting common credentials even if they occur inside the message itself. */
export function maskTimerText(text: string) {
  return text
    .replace(
      /(-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----)[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(
      /(\b(?:api[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|context[_-]?token|password|token|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}\]]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\bBearer\s+[a-z0-9._~+\/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[a-zA-Z0-9_-]{16,}/g, "[REDACTED]");
}

/** Prevent message contents from controlling the terminal or imitating a new log entry. */
export function displayTimerText(text: string) {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\u2028\u2029]/g, "\n")
    .split("\n")
    .map((line) => "    │ " + line)
    .join("\n");
}

export class TimerTextWriter {
  private fd?: number;
  private unavailable = false;
  constructor(private readonly enabled = process.env.CHAT_CODEX_TIMER_LOG_TEXT !== "0") {}

  prepare(entry: TimerText) {
    if (!this.enabled || this.unavailable) return;
    return JSON.stringify({ ...entry, text: maskTimerText(entry.text) }) + "\n";
  }

  write(runtimeFile: string, line: string) {
    try {
      this.fd ??= fs.openSync(filename(runtimeFile, true), "wx", 0o600);
      fs.writeFileSync(this.fd, line);
    } catch {
      this.unavailable = true;
      this.close();
      try {
        process.stderr.write(
          "Chat-Codex 无法写入定时正文日志，请检查 timer-messages 目录权限。任务与诊断日志继续运行。\n",
        );
      } catch {}
    }
  }

  close() {
    if (this.fd === undefined) return;
    try {
      fs.closeSync(this.fd);
    } catch {
      /* best effort */
    }
    this.fd = undefined;
  }
}

export function readTimerTexts(runtimeFile: string) {
  const messages = new Map<number, TimerText>();
  try {
    const file = filename(runtimeFile);
    const info = fs.lstatSync(file);
    if (
      !info.isFile() ||
      info.size > maxFileSize ||
      (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
    )
      return messages;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        if (Number.isSafeInteger(message?.seq) && typeof message.text === "string") messages.set(message.seq, message);
      } catch {
        /* Skip truncated records without losing complete messages. */
      }
    }
  } catch {
    /* No matching file, disabled logging, or concurrent pruning. */
  }
  return messages;
}

export function formatTimerText(row: TimerTextKey, messages: ReadonlyMap<number, TimerText>) {
  if (row.event !== "reminder.input" && row.event !== "delivery.attempt") return "";
  const item = messages.get(row.seq);
  if (
    !item ||
    item.runId !== row.runId ||
    item.event !== row.event ||
    item.traceId !== row.traceId ||
    item.timerRef !== row.timerRef ||
    !/^[0-9a-f]{10}$/.test(row.timerRef) ||
    !/^[0-9a-f]{10}$/.test(row.traceId)
  )
    return "";
  const label =
    row.event === "reminder.input"
      ? "已提交给 Codex"
      : "尝试发送到" + (item.channel === "weixin" ? "微信" : item.channel === "feishu" ? "飞书" : "原聊天");
  return "\n    " + label + "\n" + displayTimerText(item.text);
}
