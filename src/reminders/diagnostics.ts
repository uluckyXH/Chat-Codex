import { createHash } from "node:crypto";
import type { CodexEvent } from "../codex/types.js";
import type { Logger } from "../logging/logger.js";
import { currentTrace, diagnostic, timerMessage, withTrace } from "../logging/runtime-events.js";
import { displayTimerText, maskTimerText } from "../logging/timer-messages.js";
import { nextLabel, states } from "./manager.js";
import type { Destination, Job, Run } from "./store.js";

// Stable across restarts, independent of account identifiers and card/action handles.
function reference(kind: "task" | "execution", id: string) {
  return createHash("sha256")
    .update(kind + ":" + id)
    .digest("hex")
    .slice(0, 10);
}
export const timerRef = (job: Job) => reference("task", job.id);
export const runTrace = (run: Run) => reference("execution", run.id);
export function withRunTrace<T>(run: Run, fn: () => T) {
  return withTrace(fn, runTrace(run), timerRef(run.job));
}
const channel = (d: Destination) => (d.platform === "feishu" ? "飞书" : "微信");
const short = (id?: string) => (id ? "…" + id.replace(/[^a-z0-9_-]/gi, "").slice(-8) : "");
const title = (j: Job) =>
  maskTimerText(j.instruction)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .slice(0, 80);
const task = (j: Job) => "T-" + timerRef(j);
const operations: Record<string, string> = {
  context: "读取时间",
  list: "查询",
  create: "创建",
  replace: "修改",
  move_once: "改本次时间",
  snooze: "延后",
  skip: "跳过一次",
  pause: "暂停",
  resume: "恢复",
  cancel: "取消",
  undo: "撤销取消",
  discard: "放弃",
  acknowledge: "已知晓",
};

function log(logger: Logger, subject: string, text: string, warning = false) {
  // Logging must never turn a committed mutation or confirmed page into a failure.
  try {
    if (warning) logger.warn("定时 · " + subject + "  " + text);
    else if (logger.timer) logger.timer(subject, text);
    else logger.info("定时 · " + subject + "  " + text);
  } catch {}
}

export class TimerDiagnostics {
  constructor(
    private readonly logger: Logger,
    private readonly now = Date.now,
  ) {}

  capability(session: string, mode: string) {
    diagnostic("reminder.capability", { session, state: mode });
    log(
      this.logger,
      "会话 " + short(session),
      mode === "native"
        ? "已注册定时工具"
        : mode === "cli"
          ? "旧会话 · 使用本地定时命令"
          : "定时命令暂不可用，普通聊天继续。发 /timer 查看任务。",
      mode === "unknown" || mode === "unavailable",
    );
  }

  guide(session: string, accepted: boolean) {
    diagnostic("reminder.guide", { session, state: accepted ? "accepted" : "rejected" });
    log(this.logger, "会话 " + short(session), accepted ? "首次英文引导已提交" : "引导未提交，下次重试", !accepted);
  }

  tool(session: string, mode: string, operation: string) {
    diagnostic("reminder.tool", { session, state: mode, operation });
    log(
      this.logger,
      "会话 " + short(session),
      (mode === "cli" ? "本地命令" : "原生工具") + " · " + (operations[operation] ?? "处理") + "定时任务",
    );
  }

  rejected(session: string | undefined, error: unknown) {
    diagnostic("reminder.rejected", { session, error });
    log(this.logger, "会话 " + short(session), "定时操作未提交，请核对任务状态或操作权限。", true);
  }

  saved(job: Job, operation: string, pending: boolean) {
    const d = job.destination;
    const next = Math.min(job.next ?? Infinity, job.extra ?? Infinity);
    diagnostic(pending ? "reminder.pending" : "reminder.saved", {
      timerRef: timerRef(job),
      operation,
      revision: job.revision,
      route: d.routeKey,
      channelId: d.channelId,
      nextAt: job.status === "active" && Number.isFinite(next) ? next : undefined,
    });
    const label =
      operation === "discard"
        ? "已放弃草稿"
        : pending
          ? "待确认 · 尚未生效"
          : operation === "create"
            ? "已设置"
            : "已" + (operations[operation] ?? "更新");
    const trace = currentTrace();
    log(
      this.logger,
      channel(d) + " · " + task(job),
      [label, title(job), operation !== "discard" && nextLabel(job), trace && "排查号 " + trace]
        .filter(Boolean)
        .join(" · "),
    );
  }

  bound(run: Run, session: string) {
    const delay = Math.max(0, this.now() - run.due);
    diagnostic("reminder.bound", {
      session,
      elapsedMs: delay,
      channelId: run.job.destination.channelId,
      route: run.job.destination.routeKey,
    });
  }

  submitted(run: Run, text: string) {
    timerMessage("reminder.input", text, {
      session: run.thread,
      turn: run.turn,
      channelId: run.job.destination.channelId,
      bytes: Buffer.byteLength(text),
    });
    log(
      this.logger,
      channel(run.job.destination) + " · " + task(run.job) + " · 已提交给 Codex",
      `当前会话 ${short(run.thread)} · 排查号 ${runTrace(run)}\n${displayTimerText(maskTimerText(text))}`,
    );
  }

  // The normal turn pipeline owns live progress. Keep timer-specific events
  // on disk for trace correlation, without replaying them in the terminal.
  event(event: CodexEvent) {
    const fields = { session: event.sessionId, turn: event.turnId };
    switch (event.type) {
      case "assistant.commentary":
        diagnostic("reminder.progress", { ...fields, phase: "commentary", bytes: Buffer.byteLength(event.text) });
        break;
      case "tool.progress":
        diagnostic("reminder.progress", { ...fields, phase: event.progress.phase });
        break;
      case "approval.requested":
      case "input.requested":
        diagnostic("reminder.progress", {
          ...fields,
          phase: event.type === "approval.requested" ? "approval" : "question",
        });
        break;
      case "turn.retrying":
        diagnostic("reminder.progress", { ...fields, phase: "retry" });
        break;
    }
  }

  report(stage: string, run?: Run) {
    if (!run) {
      diagnostic("reminder.finished", { state: "storage_error" });
      log(this.logger, "存储", "无法读写任务记录，请检查数据目录。", true);
      return;
    }
    const j = run.job;
    const common = {
      timerRef: timerRef(j),
      revision: j.revision,
      dueAt: run.due,
      session: run.thread,
      turn: run.turn,
      route: j.destination.routeKey,
      channelId: j.destination.channelId,
      state: run.state,
      page: run.page,
      count: run.pages.length,
    };
    const subject = channel(j.destination) + " · " + task(j);
    const trace = "排查号 " + runTrace(run);
    switch (stage) {
      case "due":
        diagnostic("reminder.due", common);
        return;
      case "missed_notice":
        diagnostic("reminder.missed", { ...common, state: "missed" });
        log(this.logger, subject, "服务中断或休眠 · 未投递给 Codex · 发送错过提示 · " + trace, true);
        return;
      case "ready":
        diagnostic("reminder.result_saved", {
          ...common,
          bytes: run.pages.reduce((acc, p) => acc + Buffer.byteLength(p), 0),
          phase: run.diagnostic ? "model" : undefined,
        });
        if (run.diagnostic) log(this.logger, subject, "任务未完成 · " + run.note + " · " + trace, true);
        return;
      case "sending":
        if (run.retryAttempted) diagnostic("reminder.retry", { ...common, page: run.page + 1 });
        return;
      case "recovered":
        diagnostic("reminder.recovered", common);
        break;
      case "quiet":
        diagnostic("reminder.quiet", common);
        break;
    }
    diagnostic("reminder.finished", {
      ...common,
      phase:
        run.state === "missed"
          ? "expired"
          : run.state === "unknown"
            ? "unconfirmed"
            : run.diagnostic
              ? "model"
              : run.pages.length
                ? "delivery"
                : "model",
    });
    // The original error was already reported when its notice was prepared.
    // A failure to deliver that notice is a separate warning.
    if (run.diagnostic && run.pages.length && run.page === run.pages.length) return;
    if (run.state !== "unknown" && run.state !== "failed" && run.state !== "cancelled") return;
    const pages = run.pages.length ? `${run.page}/${run.pages.length} 页已受理` : undefined;
    log(this.logger, subject, [states[run.state], run.note, pages, trace].filter(Boolean).join(" · "), true);
  }
}
