import { withRunTrace } from "./diagnostics.js";
import { ChannelDeliveryUnknownError, type SendResult } from "../protocol/channel.js";
import { requireInput, TimerInputError } from "./calendar.js";
import { scheduledResult, missedNotice, LegacyWorkError, ReminderInterrupted, type RunInChat } from "./execute.js";
import type { Destination, ReminderStore, Run } from "./store.js";

export interface EngineOptions {
  now(): number;
  inChat: RunInChat;
  store: ReminderStore;
  monotonicNow?(): number;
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
  private completionWake?: Promise<void>;
  private readonly active = new Set<Lease>();
  private pruned = -Infinity;
  private sample?: { wall: number; monotonic: number };
  private nextPoll?: number;
  private readonly monotonic: () => number;

  constructor(private readonly options: EngineOptions) {
    this.monotonic = options.monotonicNow ?? (options.now === Date.now ? () => performance.now() : options.now);
  }

  private observeClock() {
    const wall = this.options.now();
    const monotonic = this.monotonic();
    const previous = this.sample;
    // Detect clocks that pause on suspend. On hosts whose clock includes sleep,
    // also detect a prolonged loss of the service heartbeat. Ordinary timer jitter
    // and a long model call don't stop the polling loop.
    const elapsed = previous ? wall - previous.wall : 0;
    const gap = previous && elapsed - (monotonic - previous.monotonic) > 1000;
    const lostHeartbeat = this.nextPoll !== undefined && Date.now() - this.nextPoll > 15_000;
    if (!previous) this.options.store.skipOffline(wall, "restart");
    else if (gap || lostHeartbeat) this.options.store.skipOffline(wall, "resume");
    this.sample = { wall, monotonic };
    return elapsed;
  }

  start() {
    this.running = true;
    this.wake();
  }

  async stop() {
    this.running = false;
    this.sample = undefined;
    clearTimeout(this.timer);
    for (const lease of this.active) lease.controller.abort();
    await this.drain();
  }

  async drain() {
    while (this.active.size || this.completionWake) {
      const work = Array.from(this.active, (lease) => lease.done);
      if (this.completionWake) work.push(this.completionWake);
      await Promise.allSettled(work);
    }
  }

  /** Also called after mutations, on channel recovery and after each state transition. */
  wake() {
    if (!this.running) return;
    clearTimeout(this.timer);
    const { store, now, report } = this.options;
    let delay = 5_000;
    try {
      const elapsed = this.observeClock();
      if (now() - this.pruned >= 86400_000) {
        store.prune(now());
        this.pruned = now();
      }
      for (const { run, controller } of this.active) {
        if (!store.valid(run) || (elapsed > 20_000 && !store.renew(run, now()))) controller.abort();
      }
      // An idle heartbeat needs only an indexed read. claim() still rechecks
      // ownership inside its transaction when a job or lease actually falls due.
      let next = store.nextWake();
      if (next !== undefined && next <= now()) {
        this.startDue();
        next = store.nextWake();
      }
      if (next !== undefined) delay = Math.max(10, Math.min(delay, next - now()));
    } catch {
      report("storage_error");
    }
    // Measure the timer itself independently of an injected scheduling clock.
    this.nextPoll = Date.now() + delay;
    this.timer = setTimeout(() => this.wake(), delay);
    this.timer.unref();
  }

  private startDue() {
    const { store, now, report } = this.options;
    for (let count = 0; count < 64; count++) {
      const run = store.claim(now(), (ended) =>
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
          // Completions in the same turn share one scan. Mutations and timer
          // callbacks still wake immediately, without waiting for model replies.
          if (!this.running || this.completionWake) return;
          this.completionWake = Promise.resolve().then(() => {
            this.completionWake = undefined;
            this.wake();
          });
        });
    }
  }

  private async process(run: Run, controller: AbortController) {
    const { store, authorize, now, report } = this.options;
    const from = run.state;
    if (from === "running") report("due", run);
    const { signal } = controller;
    const heartbeat = setInterval(() => {
      try {
        if (!authorize(run.job.destination) || !store.renew(run, now())) controller.abort();
      } catch {
        controller.abort();
      }
    }, 20_000);
    const guard = () => {
      signal.throwIfAborted();
      requireInput(store.valid(run, from) && authorize(run.job.destination), "配对、登录或任务已变更，已停止。");
    };
    const checkpoint = () => {
      guard();
      requireInput(store.update(run, from, now() + 120_000), "本次任务已失效。");
    };
    try {
      guard();
      if (from === "running") {
        if (run.job.condition) run.previous = store.baseline(run.job);
        run.dispatchedAt = now();
        const output = await this.options.inChat(run, signal, checkpoint);
        guard();
        delete run.previous;
        if (output === null) {
          run.state = "submitted";
          run.note = "由当前轮次统一回复";
        } else {
          const text = scheduledResult(run, output);
          if (text !== undefined) {
            run.pages = this.options.pages(run, text);
            if (run.job.condition && (run.pages.length > 1 || run.pages[0] !== text))
              run.baseline = text.slice(0, 4000);
            requireInput(run.pages.length && run.pages.every((p) => p.trim()), "没有可发送的内容。");
            run.state = "ready";
          } else run.state = "quiet";
        }
      } else {
        if (run.missed && !run.pages.length) {
          run.pages = this.options.pages(run, missedNotice(run));
          requireInput(run.pages.length, "没有可发送的错过提示。");
          checkpoint();
          report("missed_notice", run);
        }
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
        if (run.page === run.pages.length)
          run.state = run.missed ? "missed" : run.unconfirmed ? "unknown" : run.diagnostic ? "failed" : "sent";
      }
    } catch (error) {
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
        run.pauseNotice = true;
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
        (run.state === "failed" || (run.state === "unknown" && !signal.aborted)) &&
        this.options.failureNotice &&
        store.valid(run) &&
        authorize(run.job.destination)
      ) {
        // A separate, explicitly labelled failure notice, never the saved prompt.
        run.unconfirmed = run.state === "unknown";
        run.diagnostic = true;
        run.pages = this.options.pages(run, this.options.failureNotice(run));
        run.state = "ready";
      }
    } finally {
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
    note: run.missed ? "服务中断或休眠，未执行" : run.diagnostic ? "执行失败" : undefined,
    retryOnInbound: false,
    retryAttempted: true,
  };
  requireInput(store.update(next, run.state, now), "记录已变化，请重新查看。");
}
