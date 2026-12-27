import type { ApprovalManager } from "../approvals/approval-manager.js";
import { randomUUID } from "node:crypto";
import { currentTrace, diagnostic, withTrace } from "../logging/runtime-events.js";
import { formatAssistantMessage } from "./assistant-message.js";
import { isInvalidCwdError } from "../codex/cwd-diagnostic.js";
import type { CodexAdapter, CodexCollaborationMode, CodexProgressKind, CodexPromptInput, CodexSession, CodexSessionStatus } from "../codex/types.js";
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
import {
  composeFinalAnswer,
  truncateForChannel,
  withSendFileInstruction,
} from "./formatters.js";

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
    this.progressDelivery = options.progressDelivery ?? new BridgeProgressDelivery({
      delivery: this.delivery,
      transcript: this.transcript,
      shouldDeliverProgress: options.shouldDeliverProgressWithPolicy,
    });
    this.commentaryDelivery = options.commentaryDelivery ?? new BridgeCommentaryDelivery({
      delivery: this.delivery,
      transcript: this.transcript,
      shouldDeliverCommentary: options.shouldDeliverCommentaryWithPolicy,
      isRealtimeCommentary: options.isRealtimeCommentaryWithPolicy,
    });
    this.shouldDeliverToolProgressWithPolicy = options.shouldDeliverToolProgressWithPolicy;
    this.notificationDelivery = options.notificationDelivery ?? new BridgeNotificationDelivery({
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
    if (!this.workers.has(message.routeKey) && !this.hasBackgroundTurnForRoute(message.routeKey)) {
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

  isRouteBusy(routeKey: string): boolean {
    return this.workers.has(routeKey) || this.hasBackgroundTurnForRoute(routeKey);
  }

  hasWorker(routeKey: string): boolean {
    return this.workers.has(routeKey);
  }

  workerCount(): number {
    return this.workers.size;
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
    if (this.workers.size > 0) {
      await Promise.all([...this.workers.values()]);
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
          return this.forwardPrompt(task.message, task.target, task.input, queue?.length ?? 0, task.sendFile, task.collaborationMode, controller.signal);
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
          await this.delivery.sendText(task.target, `Codex 执行失败: ${error instanceof Error ? error.message : String(error)}${traceHint()}`);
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
      onFreshResume: (loaded) => { freshlyResumed = loaded; },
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
      await this.delivery.sendText(target, [
        "已清理失效的 Codex 会话绑定，已为本条消息创建新会话。",
        `原 Session: ${stale.sessionId}`,
        `新 Session: ${session.id}`,
      ].join("\n"));
    }
    if (signal.aborted) return;
    const refreshResult = await this.contextRefresh?.beforeRun({
      routeKey: message.routeKey,
      sessionId: session.id,
      freshlyResumed,
    });
    if (signal.aborted) return;
    if (refreshResult?.type === "detect_only" || refreshResult?.type === "reloaded") {
      const refreshNotice = refreshResult.type === "reloaded" && refreshResult.lastAssistantMessage
        ? [
            refreshResult.notice,
            "当前 session 最后一条回复：",
            refreshResult.lastAssistantMessage,
          ].join("\n\n")
        : refreshResult.notice;
      await this.delivery.sendText(target, refreshNotice);
    } else if (refreshResult?.type === "reload_failed") {
      await this.delivery.sendText(target, refreshResult.errorText + traceHint());
      return;
    }
    const promptText = codexInputText(prompt);
    try {
      await this.turnScheduler.run({
        routeKey: message.routeKey,
        sessionId: session.id,
        enqueuedAt: new Date().toISOString(),
      }, async () => {
        const deliveryPolicy = this.deliveryPolicyFor(message);
        if (deliveryPolicy.taskStart === "send") {
          await this.delivery.sendText(target, [
            "Codex 正在处理这条消息。",
            "可发送 /status 查看状态，/stop 终止。",
            sendFile ? "本轮已启用 /sendfile，只会发送最终回复中明确声明的文件。" : undefined,
            remainingQueued > 0 ? `Queue: 后面还有 ${remainingQueued} 条` : undefined,
          ].filter(Boolean).join("\n"));
        }
        await this.delivery.withTyping(target, async () => {
          let finalText = "";
          let finalPlanText = "";
          let lastCommentary: CommentaryDeliveryResult | undefined;
          let turnFailed = false;
          let currentTurnStartedAt: string | undefined;
          const prepared = this.preparePrompt ? this.preparePrompt(message, prompt, sendFile) : prompt;
          if (prepared === undefined) return;
          prompt = prepared;
          const codexPrompt = sendFile
            ? typeof prompt === "string"
              ? withSendFileInstruction(prompt)
              : withCodexInputText(prompt, withSendFileInstruction(codexInputText(prompt)))
            : prompt;
          if (signal.aborted || this.state.getBinding(message.routeKey)?.sessionId !== session.id) return;
          const reminders = !sendFile && typeof prompt === "string" ? this.reminders?.foreground(message,session,signal) : undefined;
          for await (const event of this.codex.run(session.id, codexPrompt, { collaborationMode, signal, ...(reminders ? {reminders} : {}) })) {
            if (event.type === "turn.started" || event.type === "turn.completed" || event.type === "turn.interrupted" || event.type === "turn.failed") {
              diagnostic(event.type, { turn: event.turnId, session: event.sessionId });
            }
            if (event.type === "turn.started") {
              currentTurnStartedAt = event.startedAt ?? new Date().toISOString();
              attachTurnRunId(target, event.turnId, deliveryPolicy);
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
              if (event.request.isBlocking !== false) this.state.setSessionStatus(session.id, {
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
              if (!this.pendingInput?.has(message.routeKey) && !this.approvals.open(message.routeKey).length) this.state.setSessionStatus(session.id, {
                type: "running",
                turnId: event.turnId,
                task: truncateForChannel(promptText || codexInputPlainText(prompt), 120),
                startedAt: currentTurnStartedAt,
              });
            } else if (event.type === "assistant.plan") {
              finalPlanText = event.text;
            } else if (event.type === "assistant.message") {
              if (this.pendingInput) await this.pendingInput.presentAssistant(target, message, event.sessionId, event.turnId, event.message);
              else await this.delivery.sendText(target, formatAssistantMessage(event.message));
            } else if (event.type === "assistant.delta") {
              finalText = event.snapshot ?? (finalText + event.text);
            } else if (event.type === "assistant.completed") {
              finalText = event.text;
            } else if (event.type === "approval.requested") {
              this.state.setSessionStatus(session.id, {
                type: "waiting_approval",
                detail: event.approval.reason ?? event.approval.kind,
                startedAt: currentTurnStartedAt,
              });
              const pending = this.approvals.create(message.routeKey, message.sender.id, event.approval, message.groupPolicy === "feishu");
              await this.delivery.sendApprovalUntilDelivered(message.routeKey, target, pending);
            } else if (event.type === "approval.resolved") {
              if (event.turnEnded) {
                this.approvals.cancelTurn(message.routeKey, event.sessionId, event.turnId, "本轮任务已结束。");
              } else {
                this.approvals.resolveAdapterApproval(message.routeKey, event.adapterApprovalId, "Codex 已在本机处理该请求。");
              }
              await this.delivery.advanceApprovals(message.routeKey);
              if (!this.approvals.open(message.routeKey).length) this.state.setSessionStatus(session.id, {
                type: "running",
                turnId: event.turnId,
                task: truncateForChannel(promptText || codexInputPlainText(prompt), 120),
                startedAt: currentTurnStartedAt,
              });
            } else if (event.type === "turn.completed") {
              this.pendingInput?.clearTurn(message.routeKey, event.sessionId, event.turnId);
              if (!isTerminalLifecycleStatus(this.state.getSession(session.id)?.status)) {
                this.state.setSessionStatus(session.id, { type: "idle" });
              }
            } else if (event.type === "turn.retrying") {
              await this.progressDelivery.handleProgress({ routeKey: message.routeKey, target, policy: deliveryPolicy, text: `Codex 正在重试: ${event.error}`, kind: "other" });
            } else if (event.type === "turn.interrupted") {
              turnFailed = true;
              this.approvals.cancelTurn(message.routeKey, event.sessionId, event.turnId, "Codex 当前任务已中断。");
              await this.delivery.advanceApprovals(message.routeKey);
              this.pendingInput?.clearTurn(message.routeKey, event.sessionId, event.turnId);
              this.state.setSessionStatus(session.id, { type: "interrupted" });
              await this.delivery.sendText(target, "Codex 当前任务已中断。");
            } else if (event.type === "turn.failed") {
              turnFailed = true;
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
              await this.delivery.sendText(target, `Codex 执行失败: ${event.error}${traceHint()}`);
            }
          }
          await this.progressDelivery.flushRoute(message.routeKey);
          await this.commentaryDelivery.flushRoute(message.routeKey);
          if (reminders?.change || reminders?.error) {
            if (!signal.aborted) {
              const receipt = reminders.change?.message ?? reminders.error!;
              const answer = !turnFailed && reminders.change && reminders.compound ? composeFinalAnswer(finalPlanText,finalText) : "";
              const messageText = answer ? receipt+"\n\n"+answer : receipt;
              if (!await this.reminders?.offerReceipt(message,messageText)) await this.delivery.sendFinal(target,messageText);
            }
            return;
          }
          const composedFinalText = composeFinalAnswer(finalPlanText, finalText);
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
        });
      }, { signal });
    } finally {
      await this.contextRefresh?.recordAfterRun(session.id);
      await this.progressDelivery.flushRoute(message.routeKey);
      await this.commentaryDelivery.flushRoute(message.routeKey);
      this.progressDelivery.clearRoute(message.routeKey);
      this.commentaryDelivery.clearRoute(message.routeKey);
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
  return status?.type === "unknown" && (
    status.detail === "thread archived"
    || status.detail === "thread closed"
    || status.detail === "thread deleted"
  );
}

function attachTurnRunId(target: ChannelTarget, turnId: string, policy: ChannelDeliveryPolicy): void {
  if (!turnId || !policy.turnRunId) return;
  target.context = {
    ...target.context,
    runId: randomUUID(),
  };
}
