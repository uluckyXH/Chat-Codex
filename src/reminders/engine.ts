import { withRunTrace } from "./diagnostics.js";
import type { TurnScheduler } from "../bridge/turn-scheduler.js";
import { ChannelDeliveryUnknownError, type SendResult } from "../protocol/channel.js";
import { requireInput, TimerInputError } from "./calendar.js";
import { scheduledResult, LegacyWorkError, ReminderInterrupted, ReminderBusyError, type RunInChat } from "./execute.js";
import type { Destination, ReminderStore, Run } from "./store.js";

export interface EngineOptions {
  now(): number;
  inChat: RunInChat;
  store: ReminderStore;
  scheduler: TurnScheduler;
  authorize(destination: Destination): boolean;
  pages(run: Run, text: string): string[];
  send(run: Run, beforeSend: () => void): Promise<SendResult>;
  failureNotice?(run: Run): string;
  report(state: string, run?: Run): void;
}

interface Lease {
  run: Run;
  controller: AbortController;
  done: Promise<void>;
}

export class ReminderEngine {
  private running = false;
  private timer?: NodeJS.Timeout;
  private readonly active = new Set<Lease>();
  private pruned = -Infinity;

  constructor(private readonly options: EngineOptions) {}

  start() {
    this.running = true;
    this.wake();
  }

  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    for (const lease of this.active) lease.controller.abort();
    await this.drain();
  }

  async drain() {
    while (this.active.size) await Promise.allSettled(Array.from(this.active, (l) => l.done));
  }

  /** Also called after mutations, on channel recovery and when a slot becomes free. */
  wake() {
    if (!this.running) return;
    clearTimeout(this.timer);
    const { store, now, report } = this.options;
    let delay = 30_000;
    try {
      if (now() - this.pruned >= 86400_000) {
        store.prune(now());
        this.pruned = now();
      }
      for (const { run, controller } of this.active) {
        if (!store.valid(run)) controller.abort();
      }
      while (this.active.size < 2) {
        const run = store.claim(now(), undefined, (ended) =>
          withRunTrace(ended, () => report(ended.state === "unknown" ? "recovered" : ended.state, ended)),
        );
        if (!run) break;
        const controller = new AbortController();
        const lease: Lease = { run, controller, done: Promise.resolve() };
        this.active.add(lease);
        lease.done = withRunTrace(run, () => this.process(run, controller))
          .catch(() => report("storage_error"))
          .finally(() => {
            this.active.delete(lease);
            this.wake();
          });
      }
      const next = store.nextWake();
      if (next !== undefined && this.active.size < 2) delay = Math.max(10, Math.min(delay, next - now()));
    } catch {
      report("storage_error");
    }
    this.timer = setTimeout(() => this.wake(), delay);
    this.timer.unref();
  }

  private async process(run: Run, controller: AbortController) {
    const { store, authorize, now, report } = this.options;
    const from = run.state;
    if (from === "running" && !run.waiting) report("due", run);
    const { signal } = controller;
    const heartbeat = setInterval(() => {
      try {
        if (!authorize(run.job.destination) || !store.renew(run, now())) controller.abort();
      } catch {
        controller.abort();
      }
    }, 20_000);
    const timeout = setTimeout(() => controller.abort(), 15 * 60_000);
    const guard = () => {
      signal.throwIfAborted();
      requireInput(
        store.valid(run) && store.run(run.id)?.state === from && authorize(run.job.destination),
        "配对、登录或任务已变更，已停止。",
      );
    };
    const checkpoint = () => {
      guard();
      requireInput(store.update(run, from, now() + 120_000), "本次任务已失效。");
    };
    try {
      guard();
      if (from === "running") {
        const text = await this.options.scheduler.run(
          {
            routeKey: run.job.destination.routeKey,
            enqueuedAt: new Date(now()).toISOString(),
            background: true,
          },
          async () => {
            guard();
            requireInput(now() - run.due <= 30 * 60_000, "已超过补跑时限。");
            if (run.job.condition) run.previous = store.baseline(run.job);
            return scheduledResult(run, await this.options.inChat(run, signal, checkpoint));
          },
          { signal },
        );
        guard();
        delete run.previous;
        delete run.note;
        if (text !== undefined) {
          run.pages = this.options.pages(run, text);
          requireInput(run.pages.length && run.pages.every((p) => p.trim()), "没有可发送的内容。");
          run.state = "ready";
        } else run.state = "quiet";
      } else {
        while (run.page < run.pages.length) {
          guard();
          report("sending", run);
          const result = await this.options.send(run, guard);
          if (!result.serverMessageId) {
            run.clientReceipt = result.messageId;
            run.state = "unknown";
            run.note = "平台未返回服务端消息编号，请核对后再补发";
            break;
          }
          run.receipts.push(result.serverMessageId);
          run.page++;
          if (run.page < run.pages.length) checkpoint();
        }
        if (run.page === run.pages.length) run.state = run.diagnostic ? "failed" : "sent";
      }
    } catch (error) {
      if (error instanceof ReminderBusyError && from === "running" && !run.turn && !signal.aborted) {
        const first = !run.waiting;
        run.waiting = true;
        run.note = error.message || "等待当前会话空闲";
        run.state = "queued";
        if (store.update(run, from, now() + 1500) && first) report("queued", run);
        return;
      }
      const message = error instanceof Error ? error.message : "";
      const uncertain = signal.aborted || error instanceof ChannelDeliveryUnknownError || !!run.submitting;
      run.state = uncertain ? "unknown" : "failed";
      if (error instanceof ReminderInterrupted) {
        run.state = "cancelled";
        run.note = "本轮已中止，未发送结果";
      } else if (uncertain)
        run.note =
          from === "sending"
            ? "发送中断，送达待核实"
            : run.submitting
              ? "提交结果待核实，请先查看绑定会话的历史。"
              : "执行中断，结果待核实";
      else if (error instanceof LegacyWorkError) {
        run.note = "旧项目任务已暂停，当前会话权限超出原只读范围。请重新确认任务。";
        store.atomic(() => {
          const job = store.get(run.job.id);
          if (job && store.valid(run)) store.save({ ...job, status: "paused", next: run.due, updated: now() });
        });
      } else if (error instanceof TimerInputError) run.note = message;
      else if (from === "running") run.note = "Codex 执行失败，未获得最终结果";
      else if (/\bret=-2\b/.test(message)) {
        run.retryOnInbound = !run.retryAttempted;
        run.note = run.retryOnInbound ? "微信拒绝发送，等待新消息" : "微信再次拒绝，请稍后手动补发";
      } else if (/未登录|登录失效|(?:ret|errcode)=-14\b/.test(message)) run.note = "请重新登录渠道";
      else if (/45009|45011|45047|45048|429/.test(message)) run.note = "渠道限流，稍后可补发";
      else run.note = "渠道发送失败，可核对后补发";
      if (
        from === "running" &&
        run.state === "failed" &&
        this.options.failureNotice &&
        store.valid(run) &&
        authorize(run.job.destination)
      ) {
        // A separate, explicitly labelled failure notice, never the saved prompt.
        run.diagnostic = true;
        run.pages = this.options.pages(run, this.options.failureNotice(run));
        run.state = "ready";
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
    }
    if (store.update(run, from, run.state === "ready" ? now() : null)) report(run.state, run);
    else if (store.run(run.id)?.state === "cancelled")
      report("cancelled", { ...run, state: "cancelled", note: "任务已取消或变更" });
  }
}

/** Requeue saved pages only. An ambiguous request needs a second explicit choice. */
export function resend(store: ReminderStore, run: Run, now: number, confirmed = false) {
  requireInput(
    store.valid(run) && run.page < run.pages.length && (run.state === "failed" || run.state === "unknown"),
    "没有可补发的结果，请发 /timer 核对。",
  );
  requireInput(
    confirmed || run.state !== "unknown",
    "送达情况未知，可能重复。核对后发 /timer retry " + run.id + " confirm 补发。",
  );
  const next: Run = {
    ...run,
    state: "ready",
    note: run.diagnostic ? "执行失败" : undefined,
    retryOnInbound: false,
    retryAttempted: true,
  };
  requireInput(store.update(next, run.state, now), "记录已变化，请重新查看。");
}
