import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultChatCodexHomeDir, resolveConfiguredUserPath } from "../runtime/user-data-dir.js";
import { chatCodexVersion } from "../runtime/package-info.js";

export function logDirectory(): string {
  return resolveConfiguredUserPath(process.env.CHAT_CODEX_LOG_DIR ?? "") || path.join(defaultChatCodexHomeDir(), "logs");
}

const trace = new AsyncLocalStorage<string>();
export const currentTrace = () => (active ? trace.getStore() : undefined);
export function withTrace<T>(action: () => T, id = randomBytes(5).toString("hex")): T {
  return trace.run(id, action);
}

type Stage =
  | "runtime.start"
  | "runtime.ready"
  | "runtime.stop"
  | "runtime.fatal"
  | "runtime.failed"
  | "inbound"
  | "queue.start"
  | "queue.failed"
  | "session.ready"
  | "session.resume_reused"
  | "session.writer_busy"
  | "codex.spawn"
  | "codex.ready"
  | "rpc.start"
  | "rpc.done"
  | "rpc.failed"
  | "codex.transport"
  | "turn.started"
  | "turn.completed"
  | "turn.failed"
  | "turn.interrupted"
  | "interaction.open"
  | "interaction.submit"
  | "interaction.resolved"
  | "delivery.attempt"
  | "delivery.accepted"
  | "delivery.failed"
  | "delivery.unknown"
  | "progress.start"
  | "progress.end"
  | "progress.suppressed";
type Fields = {
  channelId?: string;
  route?: string;
  session?: string;
  turn?: string;
  error?: unknown;
  method?: string;
  elapsedMs?: number;
  bytes?: number;
  count?: number;
  generation?: number;
  exitCode?: number | null;
  cliVersion?: string;
  attempt?: number;
  code?: number;
  blocking?: boolean;
  probe?: boolean;
  hasServerId?: boolean;
};

const filePattern = /^(runtime|crash)-(\d{8})-(\d+)-([0-9a-f]{16})-(\d+)\.jsonl$/;
export function logFiles(dir: string) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const match = filePattern.exec(entry.name);
      if (!match || !entry.isFile()) return [];
      const file = path.join(dir, entry.name);
      try {
        const stat = fs.lstatSync(file);
        return stat.isFile()
          ? [{ file, pid: Number(match[3]), runId: match[4], modified: stat.mtimeMs, size: stat.size }]
          : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.modified - b.modified || a.file.localeCompare(b.file));
}

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// No transcripts, raw stderr, error messages, request bodies or user-supplied keys.
function failure(error: unknown) {
  if (error === undefined) return undefined;
  if (!(error instanceof Error)) return "unknown";
  const code = (error as NodeJS.ErrnoException).code;
  if (code && /^(EACCES|ENOENT|EPERM|ECONNRESET|ETIMEDOUT|ENOSPC|EPIPE|ENOTFOUND|ECONNREFUSED)$/.test(code)) return code;
  if (/time[ d]*out/i.test(error.message)) return "timeout";
  if (/empty response/i.test(error.message)) return "empty_body";
  if (error instanceof SyntaxError) return "invalid_data";
  if (error instanceof TypeError) return "type_error";
  return error.name === "AbortError" ? "aborted" : "error";
}

const MiB = 1024 * 1024;
export class RuntimeEvents {
  private readonly key = randomBytes(32);
  private readonly runId = randomBytes(8).toString("hex");
  private readonly stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  private fd?: number;
  private size = 0;
  private part = 0;
  private seq = 0;
  private buffer: string[] = [];
  private timer?: NodeJS.Timeout;
  private retryAt = 0;
  private warned = false;
  private closed = false;

  constructor(
    readonly dir: string,
    private readonly limit = 10 * MiB,
  ) {}

  private anonymous(value?: string) {
    return value ? createHmac("sha256", this.key).update(value).digest("hex").slice(0, 16) : undefined;
  }

  private filename(kind: "runtime" | "crash") {
    return path.join(this.dir, `${kind}-${this.stamp}-${process.pid}-${this.runId}-${this.part}.jsonl`);
  }

  private prune() {
    const files = logFiles(this.dir);
    let bytes = files.reduce((total, f) => total + f.size, 0);
    for (const f of files) {
      if (bytes <= 100 * MiB - this.limit && Date.now() - f.modified < 7 * 86400000) break;
      if (f.runId !== this.runId && processAlive(f.pid)) continue;
      try {
        fs.unlinkSync(f.file);
        bytes -= f.size;
      } catch {
        /* best effort */
      }
    }
  }

  private closeFile() {
    if (this.fd === undefined) return;
    const fd = this.fd;
    this.fd = undefined;
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }

  private degrade() {
    this.closeFile();
    this.retryAt = Date.now() + 30_000;
    if (!this.warned) {
      this.warned = true;
      try {
        process.stderr.write("Chat-Codex 无法写入本机日志，将稍后重试。\n");
      } catch {
        /* no terminal */
      }
    }
  }

  record(event: Stage, data: Fields = {}) {
    if (this.closed || Date.now() < this.retryAt) return;
    try {
      const numbers: Record<string, number> = {};
      for (const key of ["elapsedMs", "bytes", "count", "generation", "exitCode", "attempt", "code"] as const) {
        const n = data[key];
        if (typeof n === "number" && Number.isFinite(n)) numbers[key] = Math.round(n);
      }
      const traceId = trace.getStore();
      const line =
        JSON.stringify({
          schemaVersion: 1,
          ts: new Date().toISOString(),
          runId: this.runId,
          seq: ++this.seq,
          event,
          traceId: traceId && /^[0-9a-f]{10}$/.test(traceId) ? traceId : undefined,
          ...(event === "runtime.start"
            ? { version: chatCodexVersion(), node: process.version, platform: process.platform }
            : {}),
          channel: data.channelId?.match(/^(weixin|feishu|terminal|mock)(?:-|$)/)?.[1],
          route: this.anonymous(data.route),
          session: this.anonymous(data.session),
          turn: this.anonymous(data.turn),
          method: data.method && /^[a-zA-Z]+(?:\/[a-zA-Z]+){0,4}$/.test(data.method) ? data.method : undefined,
          cliVersion: data.cliVersion?.match(/\b\d+\.\d+\.\d+\b/)?.[0],
          blocking: typeof data.blocking === "boolean" ? data.blocking : undefined,
          probe: typeof data.probe === "boolean" ? data.probe : undefined,
          hasServerId: typeof data.hasServerId === "boolean" ? data.hasServerId : undefined,
          reason: failure(data.error),
          ...numbers,
          ...((event === "runtime.failed" || event === "runtime.fatal") && data.error instanceof Error
            ? {
                frames: [...(data.error.stack ?? "").matchAll(/[/\\]dist[/\\]src[/\\]([a-z0-9/\\-]+\.js:\d+:\d+)/gi)]
                  .slice(0, 5)
                  .map((match) => match[1]),
              }
            : {}),
        }) + "\n";
      this.buffer.push(line);
      if (this.buffer.length >= 32 || /^(runtime\.|turn\.|codex\.|queue\.|delivery\.|interaction\.)/.test(event)) {
        this.flush();
      } else {
        this.timer ??= setTimeout(() => this.flush(), 250).unref();
      }
      if (event === "runtime.fatal") fs.writeFileSync(this.filename("crash"), line, { mode: 0o600, flag: "wx" });
    } catch {
      this.degrade();
    }
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.buffer.length) return;
    const batch = this.buffer.join("");
    this.buffer = [];
    try {
      const bytes = Buffer.byteLength(batch);
      if (this.fd === undefined || this.size + bytes > this.limit) {
        this.closeFile();
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(this.dir).isDirectory()) throw new Error("invalid log directory");
        this.prune();
        this.part++;
        this.fd = fs.openSync(this.filename("runtime"), "wx", 0o600);
        this.size = 0;
      }
      fs.writeFileSync(this.fd, batch);
      this.size += bytes;
    } catch {
      this.degrade();
    }
  }

  close() {
    this.flush();
    this.closeFile();
    this.closed = true;
  }
}

let active: RuntimeEvents | undefined;
export function diagnostic(event: Stage, fields?: Fields) {
  active?.record(event, fields);
}

export function startDiagnostics() {
  const events = new RuntimeEvents(logDirectory());
  active = events;
  events.record("runtime.start");
  const fatal = (error: Error) => {
    events.record("runtime.fatal", { error });
    events.close();
  };
  process.once("uncaughtExceptionMonitor", fatal);
  return (error?: unknown) => {
    process.off("uncaughtExceptionMonitor", fatal);
    events.record(error === undefined ? "runtime.stop" : "runtime.failed", { error });
    events.close();
    if (active === events) active = undefined;
  };
}
