import { scheduledContext, targetFor } from "../reminders/interactions.js";
import type { Exchange } from "../reminders/service.js";
import {
  LegacyWorkError,
  ReminderInterrupted,
  type RunInChat,
  type ScheduledTurn,
  scheduledPrompt,
  conditionSchema,
} from "../reminders/execute.js";
import { AppServerRequestError } from "../codex/app-server/rpc-client.js";
import { requireInput, TimerInputError } from "../reminders/calendar.js";
import type { ApprovalManager } from "../approvals/approval-manager.js";
import { randomUUID } from "node:crypto";
import { currentTrace, diagnostic, withTrace } from "../logging/runtime-events.js";
import { formatAssistantMessage } from "./assistant-message.js";
import { isInvalidCwdError } from "../codex/cwd-diagnostic.js";
import type {
  CodexAdapter,
  CodexCollaborationMode,
  CodexProgressKind,
  CodexPromptInput,
  CodexSession,
  CodexSessionStatus,
} from "../codex/types.js";
import { codexInputPlainText, codexInputText, withCodexInputText } from "../codex/input.js";
import { SilentLogger, type Logger } from "../logging/logger.js";
import type { TranscriptSink } from "../logging/transcript.js";
import type { ChannelMessage, ChannelTarget } from "../protocol/channel.js";
import type { ChannelDeliveryPolicy } from "../protocol/delivery-policy.js";
import type { MemoryStateStore } from "../state/memory-state-store.js";
import type { QueuedPrompt, QueuedSteer } from "./bridge-types.js";
import { stripBridgeSendFileRefs } from "./media-extractor.js";
import type { TurnScheduler } from "./turn-scheduler.js";
import { TurnSchedulerAbortError } from "./turn-scheduler.js";
import type { BridgeDelivery } from "./delivery.js";
import type { SessionContextRefreshManager } from "./context-refresh.js";
import { contextCompactionNotice } from "./context-compaction.js";
import { BridgeProgressDelivery } from "./progress-delivery.js";
import { BridgeCommentaryDelivery, type CommentaryDeliveryResult } from "./commentary-delivery.js";
import { BridgeNotificationDelivery } from "./notification-delivery.js";
import { BridgePendingInputManager } from "./pending-input.js";
import type { BridgeSessionFlow } from "./session-flow.js";
import { StaleCodexSessionBindingError, type StaleCodexSessionBindingInfo } from "./session-flow.js";
import { composeFinalAnswer, truncateForChannel, withSendFileInstruction } from "./formatters.js";

export interface BridgeRouteQueueOptions {
  reminders?: import("../reminders/service.js").ReminderService;
  preparePrompt?(message: ChannelMessage, input: CodexPromptInput, sendFile: boolean): CodexPromptInput | undefined;
  codex: CodexAdapter;
  state: MemoryStateStore;
  approvals: ApprovalManager;
  logger?: Logger;
  turnScheduler: TurnScheduler;
  transcript?: TranscriptSink;
  delivery: BridgeDelivery;
  sessionFlow: BridgeSessionFlow;
  hasBackgroundTurnForRoute(routeKey: string): boolean;
  currentCollaborationMode(routeKey: string): CodexCollaborationMode | undefined;
  deliveryPolicyFor(message: ChannelMessage | undefined): ChannelDeliveryPolicy;
  shouldDeliverProgressWithPolicy(
    policy: ChannelDeliveryPolicy,
    routeKey: string,
    kind: CodexProgressKind | undefined,
  ): boolean;
  shouldDeliverCommentaryWithPolicy(policy: ChannelDeliveryPolicy, routeKey: string): boolean;
  isRealtimeCommentaryWithPolicy(policy: ChannelDeliveryPolicy, routeKey: string): boolean;
  shouldDeliverToolProgressWithPolicy(policy: ChannelDeliveryPolicy, routeKey: string): boolean;
  progressDelivery?: BridgeProgressDelivery;
  commentaryDelivery?: BridgeCommentaryDelivery;
  notificationDelivery?: BridgeNotificationDelivery;
  pendingInput?: BridgePendingInputManager;
  contextRefresh?: SessionContextRefreshManager;
}

export class BridgeRouteQueue {
  private readonly preparePrompt?: BridgeRouteQueueOptions["preparePrompt"];
  private readonly codex: CodexAdapter;
  private readonly state: MemoryStateStore;
  private readonly approvals: ApprovalManager;
  private readonly logger: Logger;
  private readonly turnScheduler: TurnScheduler;
  private readonly transcript?: TranscriptSink;
  private readonly delivery: BridgeDelivery;
  private readonly sessionFlow: BridgeSessionFlow;
  private readonly hasBackgroundTurnForRoute: BridgeRouteQueueOptions["hasBackgroundTurnForRoute"];
  private readonly currentCollaborationMode: BridgeRouteQueueOptions["currentCollaborationMode"];
  private readonly deliveryPolicyFor: BridgeRouteQueueOptions["deliveryPolicyFor"];
  private readonly contextRefresh?: SessionContextRefreshManager;
  private readonly progressDelivery: BridgeProgressDelivery;
  private readonly commentaryDelivery: BridgeCommentaryDelivery;
  private readonly shouldDeliverToolProgressWithPolicy: BridgeRouteQueueOptions["shouldDeliverToolProgressWithPolicy"];
  private readonly notificationDelivery: BridgeNotificationDelivery;
  private readonly pendingInput?: BridgePendingInputManager;
  private readonly queues = new Map<string, QueuedPrompt[]>();
  private readonly workers = new Map<string, Promise<void>>();
  private readonly scheduled = new Map<string, Promise<void>>();
  private readonly submissions = new Map<string, Promise<void>>();
  private readonly active = new Map<string, { session: string; turn: string }>();
  private readonly reminderTurns = new Map<string, { sessionId: string; turnId: string; exchange: Exchange }>();
  private readonly abortControllers = new Map<string, AbortController>();

  private readonly reminders?: BridgeRouteQueueOptions["reminders"];

  constructor(options: BridgeRouteQueueOptions) {
    this.reminders = options.reminders;
    this.codex = options.codex;
    this.preparePrompt = options.preparePrompt;
    this.state = options.state;
    this.approvals = options.approvals;
    this.logger = options.logger ?? new SilentLogger();
    this.turnScheduler = options.turnScheduler;
    this.transcript = options.transcript;
    this.delivery = options.delivery;
    this.sessionFlow = options.sessionFlow;
    this.hasBackgroundTurnForRoute = options.hasBackgroundTurnForRoute;
    this.currentCollaborationMode = options.currentCollaborationMode;
    this.deliveryPolicyFor = options.deliveryPolicyFor;
    this.contextRefresh = options.contextRefresh;
    this.progressDelivery =
      options.progressDelivery ??
      new BridgeProgressDelivery({
        delivery: this.delivery,
        transcript: this.transcript,
        shouldDeliverProgress: options.shouldDeliverProgressWithPolicy,
      });
    this.commentaryDelivery =
      options.commentaryDelivery ??
      new BridgeCommentaryDelivery({
        delivery: this.delivery,
        transcript: this.transcript,
        shouldDeliverCommentary: options.shouldDeliverCommentaryWithPolicy,
        isRealtimeCommentary: options.isRealtimeCommentaryWithPolicy,
      });
    this.shouldDeliverToolProgressWithPolicy = options.shouldDeliverToolProgressWithPolicy;
    this.notificationDelivery =
      options.notificationDelivery ??
      new BridgeNotificationDelivery({
        state: this.state,
        delivery: this.delivery,
      });
    this.pendingInput = options.pendingInput;
  }

  async enqueuePrompt(
    message: ChannelMessage,
    target: ChannelTarget,
    prompt: CodexPromptInput,
    options?: { collaborationMode?: CodexCollaborationMode; sendFile?: boolean },
  ): Promise<void> {
    if (this.sessionFlow.shouldAskBeforeBindingSession(message)) {
      await this.delivery.sendText(target, this.sessionFlow.unboundRoutePromptText(message));
      return;
    }
    const queue = this.queues.get(message.routeKey) ?? [];
    const pendingAhead = queue.length + (this.isRouteBusy(message.routeKey) ? 1 : 0);
    queue.push({
      traceId: currentTrace(),
      message,
      target,
      input: prompt,
      collaborationMode: options?.collaborationMode ?? this.currentCollaborationMode(message.routeKey),
      sendFile: options?.sendFile ?? false,
    });
    this.queues.set(message.routeKey, queue);
    if (pendingAhead > 0) {
      await this.delivery.sendText(target, `已加入队列，前面还有 ${pendingAhead} 条消息。`);
    }
    if (!this.isRouteBusy(message.routeKey)) {
      this.startRouteWorker(message.routeKey);
    }
  }

  async enqueuePromptFallback(items: QueuedSteer[]): Promise<void> {
    for (const item of items) {
      await this.enqueuePrompt(item.message, item.target, item.input);
    }
  }

  startRouteWorker(routeKey: string): void {
    const worker = this.drainRouteQueue(routeKey).finally(() => {
      this.workers.delete(routeKey);
      if ((this.queues.get(routeKey)?.length ?? 0) > 0) {
        this.startRouteWorker(routeKey);
      } else {
        this.queues.delete(routeKey);
      }
    });
    this.workers.set(routeKey, worker);
  }

  isScheduled(routeKey: string): boolean {
    return this.scheduled.has(routeKey);
  }

  prepareSteer(routeKey: string, sessionId: string, batch: QueuedSteer[]) {
    const current = this.reminderTurns.get(routeKey);
    if (current?.sessionId !== sessionId) return;
    const accept = current.exchange.prepareSteer(batch);
    return {
      turnId: current.turnId,
      accepted: () => {
        if (this.reminderTurns.get(routeKey) === current) accept();
      },
    };
  }

  /** Serialize submissions to a single chat, never the time the model spends answering. */
  private async submit<T>(key: string, start: (accepted: () => void) => Promise<T>): Promise<T> {
    const prior = this.submissions.get(key);
    let release!: () => void;
    const fence = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.submissions.set(key, fence);
    const accepted = () => {
      release();
      if (this.submissions.get(key) === fence) this.submissions.delete(key);
    };
    try {
      if (prior) await prior;
      return await start(accepted);
    } finally {
      accepted();
    }
  }

  runScheduled: RunInChat = (run, signal, checkpoint) => {
    const key = run.job.destination.routeKey;
    return this.submit(key, async (accepted) => {
      const id = this.state.getBinding(key)?.sessionId;
      requireInput(id, "当前聊天未绑定会话，请先用 /new 或 /resume 绑定。");
      const check = () => {
        signal.throwIfAborted();
        requireInput(
          this.state.getBinding(key)?.sessionId === id && this.state.getSessionOwner(id)?.ownerRouteKey === key,
          "聊天绑定已变化，本次未继续执行。",
        );
      };
      check();
      let fresh: CodexSession | undefined;
      const session = await this.codex.resumeSession(id, (loaded) => {
        fresh = loaded;
      });
      check();
      requireInput(session.id === id, "恢复的会话与当前绑定不一致。");
      if (!this.state.getSession(id)) {
        requireInput(this.state.activateOwnedSession(key, session).ok, "当前会话归属已变化。");
        const policy = this.state.getSessionRunPolicy(id);
        if (policy) this.codex.setRunPolicy?.(policy, id);
      }
      const scope = (current: CodexSession) => {
        check();
        requireInput(current.id === id, "当前会话已变化。");
        requireInput(!run.job.cwd || run.job.cwd === current.cwd, "当前绑定项目已改变，请重新确认项目。");
        const policy = this.codex.getRunPolicy?.(id);
        if (run.job.cwd && !run.job.boundWork && (policy?.sandbox !== "read-only" || policy.permissionMode === "full"))
          throw new LegacyWorkError();
      };
      scope(session);
      // During an active turn use its input path directly, including questions,
      // approvals and sleep. Never open a second stream for the same turn.
      const steerActive = async (resolved: CodexSession) => {
        const active = this.active.get(key);
        let turn = this.codex.activeTurnId
          ? this.codex.activeTurnId(id)
          : active?.session === id
            ? active.turn
            : undefined;
        if (!turn) {
          const status = await this.codex.getStatus(id);
          if (status.type === "running") turn = status.turnId;
          else if (status.type !== "waiting_input" && status.type !== "waiting_approval") return false;
        }
        const steer = this.codex.steer?.bind(this.codex);
        requireInput(steer, "当前 Codex 不支持向运行中的会话提交消息。");
        scope(resolved);
        this.reminders?.stamp(run, id);
        const text = scheduledPrompt(run);
        run.submitting = true;
        checkpoint();
        const current = this.reminderTurns.get(key);
        const restore =
          current?.sessionId === id && current.turnId === turn ? current.exchange.beginScheduledInput() : undefined;
        try {
          const actual = await steer(id, text, turn);
          run.thread = id;
          run.turn = actual || turn;
          delete run.submitting;
          checkpoint();
          this.reminders?.logs.submitted(run, text);
          return true;
        } catch (error) {
          if (
            error instanceof AppServerRequestError ||
            (error instanceof Error &&
              /^(no active turn to steer|question turn is no longer active)$/.test(error.message))
          ) {
            restore?.();
            delete run.submitting;
            // An acknowledged rejection after the previous turn finished can be retried as a new turn.
            if (/^no active turn to steer/.test(error.message) && (await this.codex.getStatus(id)).type === "idle") {
              check();
              return false;
            }
            throw new TimerInputError("Codex 未接收本次补充消息，请在原会话核对。");
          }
          throw error;
        }
      };
      if (await steerActive(session)) return null;
      const refresh = await this.contextRefresh?.beforeRun({ routeKey: key, sessionId: id, freshlyResumed: fresh });
      requireInput(refresh?.type !== "reload_failed", "绑定会话刷新失败，已停止执行。");
      const current = refresh?.type === "reloaded" ? await this.codex.resumeSession(id) : session;
      scope(current);
      if (this.codex.activeTurnId?.(id) && (await steerActive(current))) return null;
      const onAbort = () => {
        if (run.turn && this.active.get(key)?.turn === run.turn) void this.codex.cancel?.(id).catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.reminders?.stamp(run, id);
      const work = this.runTurn(
        scheduledContext(run),
        targetFor(run.job.destination),
        scheduledPrompt(run),
        current,
        false,
        this.currentCollaborationMode(key),
        signal,
        accepted,
        { run, check, checkpoint },
      );
      let finish!: () => void;
      const worker = new Promise<void>((resolve) => {
        finish = resolve;
      });
      this.scheduled.set(key, worker);
      try {
        const text = await work;
        requireInput(text, "Codex 没有生成最终答复。");
        return text;
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (run.turn) {
          if (this.active.get(key)?.turn === run.turn) this.active.delete(key);
          this.pendingInput?.clearTurn(key, id, run.turn);
          this.approvals.cancelTurn(key, id, run.turn, "本轮任务已结束。");
          await this.contextRefresh?.recordAfterRun(id).catch(() => this.logger.warn("记录定时执行的会话快照失败。"));
        }
        finish();
        if (this.scheduled.get(key) === worker) {
          this.progressDelivery.clearRoute(key);
          this.commentaryDelivery.clearRoute(key);
          this.scheduled.delete(key);
          if (this.queueLength(key) && !this.isRouteBusy(key)) this.startRouteWorker(key);
        }
      }
    });
  };

  isRouteBusy(routeKey: string): boolean {
    return this.hasWorker(routeKey) || this.hasBackgroundTurnForRoute(routeKey);
  }

  hasWorker(routeKey: string): boolean {
    return this.workers.has(routeKey) || this.scheduled.has(routeKey);
  }

  workerCount(): number {
    return this.workers.size + this.scheduled.size;
  }

  queueLength(routeKey: string): number {
    return this.queues.get(routeKey)?.length ?? 0;
  }

  clearQueued(routeKey: string): number {
    const queued = this.queues.get(routeKey);
    const cleared = queued?.length ?? 0;
    if (queued) queued.length = 0;
    return cleared;
  }

  abortRoute(routeKey: string): void {
    this.abortControllers.get(routeKey)?.abort();
  }

  abortAll(): void {
    for (const controller of this.abortControllers.values()) controller.abort();
    for (const queue of this.queues.values()) queue.length = 0;
  }

  async waitForWorkers(): Promise<void> {
    if (this.workerCount() > 0) {
      await Promise.all([...this.workers.values(), ...this.scheduled.values()]);
    }
  }

  private async drainRouteQueue(routeKey: string): Promise<void> {
    for (;;) {
      const queue = this.queues.get(routeKey);
      const task = queue?.shift();
      if (!task) return;
      const controller = new AbortController();
      this.abortControllers.set(routeKey, controller);
      try {
        await withTrace(() => {
          diagnostic("queue.start", { route: routeKey, channelId: task.message.channelId });
          return this.forwardPrompt(
            task.message,
            task.target,
            task.input,
            queue?.length ?? 0,
            task.sendFile,
            task.collaborationMode,
            controller.signal,
          );
        }, task.traceId);
      } catch (error) {
        if (error instanceof TurnSchedulerAbortError || controller.signal.aborted) continue;
        if (error instanceof StaleCodexSessionBindingError) {
          await this.delivery.sendText(task.target, this.staleBindingClearedText(task.message, error));
          continue;
        }
        this.logCwdDiagnostic(error);
        this.logTransportDiagnostic(error);
        await withTrace(async () => {
          diagnostic("queue.failed", { route: routeKey, error });
          await this.delivery.sendText(
            task.target,
            `Codex 执行失败: ${error instanceof Error ? error.message : String(error)}${traceHint()}`,
          );
        }, task.traceId);
      } finally {
        if (this.abortControllers.get(routeKey) === controller) this.abortControllers.delete(routeKey);
      }
    }
  }

  private async forwardPrompt(
    message: ChannelMessage,
    target: ChannelTarget,
    prompt: CodexPromptInput,
    remainingQueued: number,
    sendFile: boolean,
    collaborationMode: CodexCollaborationMode | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.preparePrompt && this.preparePrompt(message, prompt, sendFile) === undefined) return;
    const refreshMode = this.contextRefresh?.effectivePolicy(message.routeKey).policy.mode;
    const staleBindingsCleared: StaleCodexSessionBindingInfo[] = [];
    let freshlyResumed: CodexSession | undefined;
    const session = await this.sessionFlow.ensureSession(message, {
      recordResumeSnapshot: !refreshMode || refreshMode === "off",
      onFreshResume: (loaded) => {
        freshlyResumed = loaded;
      },
      onStaleBindingCleared: (info) => {
        staleBindingsCleared.push(info);
      },
    });
    if (signal.aborted) return;
    if (target.context?.mediaSessionId && target.context.mediaSessionId !== session.id) {
      await this.delivery.sendText(target, "会话已变更，带附件的任务未发送。请在目标会话重新发送附件。");
      return;
    }
    target = { ...target, context: { ...target.context, sessionId: session.id } };
    diagnostic("session.ready", { session: session.id });
    for (const stale of staleBindingsCleared) {
      await this.delivery.sendText(
        target,
        [
          "已清理失效的 Codex 会话绑定，已为本条消息创建新会话。",
          `原 Session: ${stale.sessionId}`,
          `新 Session: ${session.id}`,
        ].join("\n"),
      );
    }
    if (signal.aborted) return;
    const refreshResult = await this.contextRefresh?.beforeRun({
      routeKey: message.routeKey,
      sessionId: session.id,
      freshlyResumed,
    });
    if (signal.aborted) return;
    if (refreshResult?.type === "detect_only" || refreshResult?.type === "reloaded") {
      const refreshNotice =
        refreshResult.type === "reloaded" && refreshResult.lastAssistantMessage
          ? [refreshResult.notice, "当前 session 最后一条回复：", refreshResult.lastAssistantMessage].join("\n\n")
          : refreshResult.notice;
      await this.delivery.sendText(target, refreshNotice);
    } else if (refreshResult?.type === "reload_failed") {
      await this.delivery.sendText(target, refreshResult.errorText + traceHint());
      return;
    }
    try {
      await this.turnScheduler.run(
        {
          routeKey: message.routeKey,
          sessionId: session.id,
          enqueuedAt: new Date().toISOString(),
        },
        async () => {
          const deliveryPolicy = this.deliveryPolicyFor(message);
          if (deliveryPolicy.taskStart === "send") {
            await this.delivery.sendText(
              target,
              [
                "Codex 正在处理这条消息。",
                "可发送 /status 查看状态，/stop 终止。",
                sendFile ? "本轮已启用 /sendfile，只会发送最终回复中明确声明的文件。" : undefined,
                remainingQueued > 0 ? `Queue: 后面还有 ${remainingQueued} 条` : undefined,
              ]
                .filter(Boolean)
                .join("\n"),
            );
          }
          await this.delivery.withTyping(target, async () => {
            // Don't hold the submission fence while waiting for an earlier scheduled response.
            while (!signal.aborted) {
              const done = await this.submit(message.routeKey, async (accepted) => {
                if (this.isScheduled(message.routeKey)) return false;
                await this.runTurn(message, target, prompt, session, sendFile, collaborationMode, signal, accepted);
                return true;
              });
              if (done) return;
              await this.scheduled.get(message.routeKey);
            }
          });
        },
        { signal },
      );
    } finally {
      this.reminderTurns.delete(message.routeKey);
      if (!this.isScheduled(message.routeKey)) this.active.delete(message.routeKey);
      await this.contextRefresh?.recordAfterRun(session.id);
      await this.progressDelivery.flushRoute(message.routeKey);
      await this.commentaryDelivery.flushRoute(message.routeKey);
      this.progressDelivery.clearRoute(message.routeKey);
      this.commentaryDelivery.clearRoute(message.routeKey);
    }
  }

  /** One stream consumer for both foreground input and scheduled messages. */
  private async runTurn(
    message: ChannelMessage,
    target: ChannelTarget,
    prompt: CodexPromptInput,
    session: CodexSession,
    sendFile: boolean,
    collaborationMode: CodexCollaborationMode | undefined,
    signal: AbortSignal,
    accepted: () => void,
    scheduled?: ScheduledTurn,
  ): Promise<string | undefined> {
    const deliveryPolicy = this.deliveryPolicyFor(message);
    const promptText = codexInputText(prompt);
    let finalText = "";
    let finalPlanText = "";
    let lastCommentary: CommentaryDeliveryResult | undefined;
    const started = Date.now();
    let turnFailed = false;
    let currentTurnStartedAt: string | undefined;
    const prepared = !scheduled && this.preparePrompt ? this.preparePrompt(message, prompt, sendFile) : prompt;
    if (prepared === undefined) return;
    prompt = prepared;
    const codexPrompt = sendFile
      ? typeof prompt === "string"
        ? withSendFileInstruction(prompt)
        : withCodexInputText(prompt, withSendFileInstruction(codexInputText(prompt)))
      : prompt;
    scheduled?.check();
    if (signal.aborted || this.state.getBinding(message.routeKey)?.sessionId !== session.id) return;
    const reminders =
      !scheduled && !sendFile && typeof prompt === "string"
        ? this.reminders?.foreground(message, target, session, signal)
        : undefined;
    let complete = false;
    const options = {
      collaborationMode,
      signal,
      ...(reminders ? { reminders } : {}),
      ...(scheduled
        ? {
            scheduled: {
              work: !!scheduled.run.job.cwd,
              beforeStart: () => {
                scheduled.check();
                scheduled.run.submitting = true;
                scheduled.checkpoint();
              },
              rejected: () => {
                delete scheduled.run.submitting;
              },
            },
            ...(scheduled.run.job.condition ? { outputSchema: conditionSchema } : {}),
          }
        : {}),
    };
    for await (const event of this.codex.run(session.id, codexPrompt, options)) {
      if (scheduled) {
        if (event.sessionId !== session.id) continue;
        if (event.type === "turn.started" && !scheduled.run.turn) {
          delete scheduled.run.submitting;
          scheduled.run.thread = session.id;
          scheduled.run.turn = event.turnId;
          scheduled.checkpoint();
          this.reminders?.logs.submitted(scheduled.run, codexInputText(codexPrompt));
        }
        if (!scheduled.run.turn || scheduled.run.turn !== event.turnId) continue;
        scheduled.check();
        if (
          event.type === "approval.requested" ||
          event.type === "input.requested" ||
          event.type === "assistant.message" ||
          event.type === "assistant.commentary"
        ) {
          if (!this.reminders?.canContinue(scheduled.run)) {
            await this.codex.cancel?.(session.id);
            throw new ReminderInterrupted();
          }
        }
        this.reminders?.logs.event(scheduled.run, event, started);
      }
      if (
        event.type === "turn.started" ||
        event.type === "turn.completed" ||
        event.type === "turn.interrupted" ||
        event.type === "turn.failed"
      ) {
        diagnostic(event.type, { turn: event.turnId, session: event.sessionId });
      }
      if (event.type === "turn.started") {
        this.active.set(message.routeKey, { session: session.id, turn: event.turnId });
        accepted();
        if (reminders && event.sessionId === session.id) {
          this.reminderTurns.set(message.routeKey, {
            sessionId: session.id,
            turnId: event.turnId,
            exchange: reminders,
          });
        }
        currentTurnStartedAt = event.startedAt ?? new Date().toISOString();
        if (!scheduled) attachTurnRunId(target, event.turnId, deliveryPolicy);
        this.state.setSessionStatus(session.id, {
          type: "running",
          turnId: event.turnId,
          task: truncateForChannel(promptText || codexInputPlainText(prompt), 120),
          startedAt: currentTurnStartedAt,
        });
      } else if (event.type === "context.compaction") {
        await this.delivery.sendText(target, contextCompactionNotice(event));
      } else if (event.type === "assistant.progress") {
        await this.progressDelivery.handleProgress({
          routeKey: message.routeKey,
          target,
          policy: deliveryPolicy,
          text: event.text,
          kind: event.kind,
        });
      } else if (event.type === "assistant.commentary") {
        lastCommentary = await this.commentaryDelivery.handleCommentary({
          routeKey: message.routeKey,
          target,
          policy: deliveryPolicy,
          text: event.text,
          sessionId: event.sessionId,
          turnId: event.turnId,
          itemId: event.itemId,
        });
      } else if (event.type === "tool.progress") {
        if (this.shouldDeliverToolProgressWithPolicy(deliveryPolicy, message.routeKey)) {
          await this.delivery.sendToolProgress(message.routeKey, target, {
            phase: event.progress.phase,
            toolName: event.progress.toolName,
            toolCallId: event.progress.itemId,
            status: event.progress.status,
          });
        }
      } else if (event.type === "codex.notification") {
        await this.notificationDelivery.deliver({
          routeKey: message.routeKey,
          target,
          event,
        });
      } else if (event.type === "input.requested") {
        if (event.request.isBlocking !== false)
          this.state.setSessionStatus(session.id, {
            type: "waiting_input",
            detail: "Codex 等待用户输入",
            startedAt: currentTurnStartedAt,
          });
        await this.pendingInput?.start({
          routeKey: message.routeKey,
          target,
          message,
          request: event.request,
        });
      } else if (event.type === "input.resolved") {
        await this.pendingInput?.handleResolved(message.routeKey, event.adapterRequestId);
        if (!this.pendingInput?.has(message.routeKey) && !this.approvals.open(message.routeKey).length)
          this.state.setSessionStatus(session.id, {
            type: "running",
            turnId: event.turnId,
            task: truncateForChannel(promptText || codexInputPlainText(prompt), 120),
            startedAt: currentTurnStartedAt,
          });
      } else if (event.type === "assistant.plan") {
        finalPlanText = event.text;
      } else if (event.type === "assistant.message") {
        if (scheduled && event.message.phase === "final_answer") finalText = event.message.text;
        else if (this.pendingInput)
          await this.pendingInput.presentAssistant(target, message, event.sessionId, event.turnId, event.message);
        else await this.delivery.sendText(target, formatAssistantMessage(event.message));
      } else if (event.type === "assistant.delta") {
        finalText = event.snapshot ?? finalText + event.text;
      } else if (event.type === "assistant.completed") {
        finalText = event.text;
      } else if (event.type === "approval.requested") {
        this.state.setSessionStatus(session.id, {
          type: "waiting_approval",
          detail: event.approval.reason ?? event.approval.kind,
          startedAt: currentTurnStartedAt,
        });
        const pending = this.approvals.create(
          message.routeKey,
          message.sender.id,
          event.approval,
          message.groupPolicy === "feishu",
        );
        await this.delivery.sendApprovalUntilDelivered(message.routeKey, target, pending);
      } else if (event.type === "approval.resolved") {
        if (event.turnEnded) {
          this.approvals.cancelTurn(message.routeKey, event.sessionId, event.turnId, "本轮任务已结束。");
        } else {
          this.approvals.resolveAdapterApproval(
            message.routeKey,
            event.adapterApprovalId,
            "Codex 已在本机处理该请求。",
          );
        }
        await this.delivery.advanceApprovals(message.routeKey);
        if (!this.approvals.open(message.routeKey).length)
          this.state.setSessionStatus(session.id, {
            type: "running",
            turnId: event.turnId,
            task: truncateForChannel(promptText || codexInputPlainText(prompt), 120),
            startedAt: currentTurnStartedAt,
          });
      } else if (event.type === "turn.completed") {
        this.active.delete(message.routeKey);
        complete = true;
        this.pendingInput?.clearTurn(message.routeKey, event.sessionId, event.turnId);
        if (!isTerminalLifecycleStatus(this.state.getSession(session.id)?.status)) {
          this.state.setSessionStatus(session.id, { type: "idle" });
        }
      } else if (event.type === "turn.retrying") {
        await this.progressDelivery.handleProgress({
          routeKey: message.routeKey,
          target,
          policy: deliveryPolicy,
          text: `Codex 正在重试: ${event.error}`,
          kind: "other",
        });
      } else if (event.type === "turn.interrupted") {
        turnFailed = true;
        this.active.delete(message.routeKey);
        this.approvals.cancelTurn(message.routeKey, event.sessionId, event.turnId, "Codex 当前任务已中断。");
        await this.delivery.advanceApprovals(message.routeKey);
        this.pendingInput?.clearTurn(message.routeKey, event.sessionId, event.turnId);
        this.state.setSessionStatus(session.id, { type: "interrupted" });
        if (scheduled) throw new ReminderInterrupted();
        await this.delivery.sendText(target, "Codex 当前任务已中断。");
      } else if (event.type === "turn.failed") {
        turnFailed = true;
        this.active.delete(message.routeKey);
        this.approvals.cancelTurn(
          message.routeKey,
          event.sessionId,
          event.turnId,
          "Codex 当前任务已失败，审批不可再处理。",
        );
        await this.delivery.advanceApprovals(message.routeKey);
        this.pendingInput?.clearTurn(message.routeKey, event.sessionId, event.turnId);
        this.logTransportDiagnostic(new Error(event.error));
        this.state.setSessionStatus(session.id, { type: "failed", error: event.error });
        await this.progressDelivery.flushRoute(message.routeKey);
        await this.commentaryDelivery.flushRoute(message.routeKey);
        if (!scheduled) await this.delivery.sendText(target, `Codex 执行失败: ${event.error}${traceHint()}`);
      }
    }
    await this.progressDelivery.flushRoute(message.routeKey);
    await this.commentaryDelivery.flushRoute(message.routeKey);
    const composedFinalText = composeFinalAnswer(finalPlanText, finalText);
    if (scheduled) {
      requireInput(complete && !turnFailed, "Codex 执行失败或已中断。");
      return composedFinalText;
    }
    if (reminders?.delivery) {
      await reminders.delivery;
      // Let the usual Codex reply path send a separate message. Only skip a literal echo.
      if (signal.aborted || !complete || turnFailed || !composedFinalText || reminders.echoes.has(composedFinalText))
        return;
    }
    if (!turnFailed && composedFinalText) {
      const visibleText = sendFile ? stripBridgeSendFileRefs(composedFinalText) : composedFinalText;
      if (visibleText && finalPlanText && collaborationMode === "plan") {
        const offered = await this.delivery.offerControls(target, "计划确认", visibleText, [
          { label: "在当前会话执行计划", command: "code", args: ["请按刚才确认的计划执行。"] },
          { label: "继续修改", command: "plan" },
          { label: "保留计划", command: "keep" },
        ]);
        if (!offered)
          await this.delivery.sendFinal(
            target,
            visibleText + "\n\n【Chat-Codex 提示】继续回复可修改计划。确认执行请发 /code 按计划执行",
          );
      } else if (visibleText) await this.delivery.sendFinal(target, visibleText);
      if (sendFile) {
        await this.delivery.sendRequestedFiles(target, composedFinalText, session.cwd);
      }
    } else if (!turnFailed && lastCommentary?.text && !lastCommentary.delivered) {
      await this.delivery.sendFinal(target, lastCommentary.text);
    }
  }

  private staleBindingClearedText(message: ChannelMessage, error: StaleCodexSessionBindingError): string {
    return [
      "已清理失效的 Codex 会话绑定。",
      `原 Session: ${error.sessionId}`,
      "Codex 本地历史/rollout 不存在，无法恢复这个会话。",
      "",
      this.sessionFlow.unboundRoutePromptText(message),
    ].join("\n");
  }

  private logCwdDiagnostic(error: unknown): void {
    if (!isInvalidCwdError(error)) return;
    const diagnostic = this.codex.getCwdDiagnostic?.();
    if (!diagnostic) return;
    this.logger.error("codex invalid cwd diagnostic", {
      source: diagnostic.source,
      sessionId: diagnostic.sessionId,
      requestCwd: diagnostic.requestCwd.cwd,
      requestCwdState: diagnostic.requestCwd.state,
      requestCwdRealpath: diagnostic.requestCwd.realpath,
      inheritedProcessCwd: diagnostic.inheritedProcessCwd.cwd,
      inheritedProcessCwdState: diagnostic.inheritedProcessCwd.state,
      inheritedProcessCwdRealpath: diagnostic.inheritedProcessCwd.realpath,
      error: diagnostic.error,
    });
  }

  private logTransportDiagnostic(error: unknown): void {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const diagnostic = this.codex.getTransportDiagnostic?.();
    if (!diagnostic || diagnostic.error !== errorMessage) return;
    this.logger.error("codex app-server transport diagnostic", {
      kind: diagnostic.kind,
      observedAt: diagnostic.observedAt,
      processId: diagnostic.processId,
      stdoutLineLength: diagnostic.stdoutLineLength,
      exitCode: diagnostic.exitCode,
      signal: diagnostic.signal,
      pendingRequests: diagnostic.pendingRequests.map((request) => request.method),
      recentRequests: diagnostic.recentRequests.map((request) => request.method),
      stderrTail: diagnostic.stderrTail,
      error: diagnostic.error,
    });
  }
}

function traceHint(): string {
  const id = currentTrace();
  return id ? `\n本机排查编号 ${id}` : "";
}

function isTerminalLifecycleStatus(status: CodexSessionStatus | undefined): boolean {
  return (
    status?.type === "unknown" &&
    (status.detail === "thread archived" || status.detail === "thread closed" || status.detail === "thread deleted")
  );
}

function attachTurnRunId(target: ChannelTarget, turnId: string, policy: ChannelDeliveryPolicy): void {
  if (!turnId || !policy.turnRunId) return;
  target.context = {
    ...target.context,
    runId: randomUUID(),
  };
}
