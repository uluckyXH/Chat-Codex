import type { ApprovalManager } from "../approvals/approval-manager.js";
import type { PendingApproval } from "../approvals/types.js";
import { channelApprovalRequestFromPending } from "../approvals/channel-approval.js";
import type { Logger } from "../logging/logger.js";
import type { TranscriptSink } from "../logging/transcript.js";
import type { ChannelRegistry } from "../channels/registry.js";
import type { CodexEvent } from "../codex/types.js";
import { panelText } from "./command-panels.js";
import type { SendOptions, ChannelPanel, ChannelMedia, ChannelQuestion, ChannelTarget, ChannelToolProgress, QuestionCardStatus } from "../protocol/channel.js";
import { extractBridgeSendFileRefs } from "./media-extractor.js";
import { PROGRESS_SEND_FAILURE_COOLDOWN_MS, SEND_FILE_MAX_FILES } from "./bridge-types.js";
import { sleep } from "./formatters.js";
import { interactionHeader } from "./assistant-message.js";
import { diagnostic, timerMessage } from "../logging/runtime-events.js";
import { ChannelDeliveryUnknownError } from "../protocol/channel.js";
import { FailedReplies, type FailedReply } from "./failed-replies.js";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

export interface Control {
  label: string;
  command:
    | "progress"
    | "status"
    | "stop"
    | "goal"
    | "compact"
    | "cancel"
    | "model"
    | "permission"
    | "code"
    | "plan"
    | "keep"
    | "resume"
    | "page";
  args?: string[];
}

export interface BridgeDeliveryOptions {
  declineUndelivered?(pending: PendingApproval): Promise<void>;
  acceptsApproval?(pending: PendingApproval): boolean;
  bindControl?(target: ChannelTarget): (control: Control) => string | undefined;
  authorizeMedia?(target: ChannelTarget): boolean;
  auditMedia?(target: ChannelTarget, media: ChannelMedia, outcome: "allowed" | "denied" | "failed", messageId?: string): void;
  channels: ChannelRegistry;
  approvals: ApprovalManager;
  logger: Logger;
  transcript?: TranscriptSink;
  approvalSendRetryDelayMs: number;
}

export class BridgeDelivery {
  private readonly failed = new FailedReplies();
  private readonly authorizeMedia?: BridgeDeliveryOptions["authorizeMedia"];
  private readonly auditMedia?: BridgeDeliveryOptions["auditMedia"];
  private readonly channels: ChannelRegistry;
  private readonly approvals: ApprovalManager;
  private readonly logger: Logger;
  private readonly transcript?: TranscriptSink;
  private readonly approvalSendRetryDelayMs: number;
  private readonly textProgressSendSuppressedUntil = new Map<string, number>();
  private readonly textProgressSendSuppressionReason = new Map<string, string>();
  private readonly commentarySendSuppressedUntil = new Map<string, number>();
  private readonly commentarySendSuppressionReason = new Map<string, string>();
  private readonly toolProgressSendSuppressedUntil = new Map<string, number>();
  private readonly toolProgressSendSuppressionReason = new Map<string, string>();

  constructor(private readonly options: BridgeDeliveryOptions) {
    this.channels = options.channels;
    this.authorizeMedia = options.authorizeMedia;
    this.auditMedia = options.auditMedia;
    this.approvals = options.approvals;
    this.logger = options.logger;
    this.transcript = options.transcript;
    this.approvalSendRetryDelayMs = options.approvalSendRetryDelayMs;
  }

  async sendText(target: ChannelTarget, text: string, delivered?: () => void): Promise<void> {
    try {
      await this.deliverText(target, text);
      delivered?.();
    } catch (error) {
      this.logger.warn("channel text send failed", {
        ...deliveryLogMeta(target),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  clearFailedReplies() { this.failed.clear(); }

  async offerControls(target: ChannelTarget, title: string, body: string | ChannelPanel, actions: Control[]): Promise<boolean> {
    const adapter = this.channels.get?.(target.channelId);
    if (!adapter?.sendControls || !this.options.bindControl || (!actions.length && typeof body === "string")) return false;
    const invoke = this.options.bindControl(target);
    try {
      return await adapter.sendControls(target, {
        title,
        body: typeof body === "string" ? body : panelText(title, body),
        ...(typeof body === "string" ? {} : { panel: body }),
        labels: actions.map((a) => a.label),
        invoke: (i) => (actions[i] ? invoke(actions[i]) : "操作已失效。"),
      });
    } catch (error) {
      diagnostic("delivery.failed", { channelId: target.channelId, error });
      return false;
    }
  }

  async sendControls(target: ChannelTarget, title: string, body: string | ChannelPanel, actions: Control[], delivered?: () => void) {
    if (await this.offerControls(target, title, body, actions)) return delivered?.();
    const text = typeof body === "string" ? body : panelText(title, body);
    await this.sendText(target, text, delivered);
  }

  pages(target: ChannelTarget, text: string, ref?: string): string[] {
    return this.channels.get?.(target.channelId)?.textPages?.(target, text, ref) ?? [text];
  }

  async sendFinal(target: ChannelTarget, text: string): Promise<void> {
    const pages = this.pages(target, text);
    if (
      pages.length > 8 &&
      this.channels.getCapabilities(target.channelId).media &&
      (!this.authorizeMedia || this.authorizeMedia(target))
    ) {
      return this.sendResult(target, ["【Chat-Codex 提示】回复较长，将以 Markdown 文件发送完整内容。"], text);
    }
    await this.sendResult(target, pages);
  }

  async retry(target: ChannelTarget, id: string, confirm: boolean): Promise<void> {
    const record = this.failed.take(target, id, confirm);
    if (typeof record === "string") return this.sendText(target, record);
    await this.sendResult(target, record.remaining, record.file, record);
  }

  private async sendResult(target: ChannelTarget, pages: string[], file?: string, previous?: FailedReply) {
    let index = 0;
    try {
      for (const page of pages) {
        await this.deliverText(target, page);
        index++;
      }
      if (file) {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-codex-answer-"));
        try {
          const name = "Codex-reply.md";
          const filePath = path.join(dir, name);
          await fs.writeFile(filePath, file, { mode: 0o600 });
          await this.trySendMedia(target, { type: "file", name, path: filePath, mimeType: "text/markdown" }, true);
        } finally {
          await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    } catch (error) {
      const uncertain = error instanceof ChannelDeliveryUnknownError;
      const id = this.failed.remember(target, pages.slice(index), file, uncertain, previous);
      this.logger.warn("Codex 已完成，回复未确认送达", { id, acceptedPages: index, uncertain });
      const hint = id ? `30 分钟内可回复 /retry ${id} 补发未完成部分。` : "请在本机 Codex 查看原文。";
      await this.sendText(
        target,
        `【Chat-Codex 提示】任务已完成，${uncertain ? "送达情况未知，请先核实。" : "回复发送失败。"}\n${hint}`,
      );
    }
  }

  async sendQuestion(target: ChannelTarget, question: ChannelQuestion) {
    try {
      return await this.channels.get?.(target.channelId)?.sendQuestion?.(target, question);
    } catch (error) {
      diagnostic("delivery.failed", { route: target.routeKey, channelId: target.channelId, error });
      return undefined;
    }
  }

  closeQuestion(target: ChannelTarget, ref: string, status: QuestionCardStatus) {
    this.channels.get?.(target.channelId)?.closeQuestion?.(ref, status);
  }

  async deliverText(target: ChannelTarget, text: string, options?: SendOptions, page?: number) {
    const meta = {
      channelId: target.channelId,
      route: target.routeKey,
      bytes: Buffer.byteLength(text),
      page,
      attempt: options?.scheduled ? 1 : undefined,
    };
    if (options?.scheduled) timerMessage("delivery.attempt", text, meta);
    else diagnostic("delivery.attempt", meta);
    // Scheduled pages have already been split and checkpointed individually.
    const sending = options?.scheduled
      ? this.channels.require(target.channelId).sendText(target, text, options)
      : this.channels.sendText(target, text, options);
    const result = await sending.catch((error) => {
      const message = error instanceof Error ? error.message : "";
      const code = options?.scheduled
        ? /\b(?:ret|errcode|code)=(-2|-14|45009|45011|45047|45048|429)\b/.exec(message)?.[1]
        : undefined;
      diagnostic(error instanceof ChannelDeliveryUnknownError ? "delivery.unknown" : "delivery.failed", {
        ...meta,
        error,
        code: code ? Number(code) : undefined,
        phase: code === "-14" ? "login" : code === "-2" ? "delivery" : code ? "rate_limit" : undefined,
      });
      throw error;
    });
    diagnostic(options?.scheduled && !result.serverMessageId ? "delivery.unknown" : "delivery.accepted", meta);
    try {
      this.transcript?.outbound(target, text, result);
    } catch {
      this.logger.warn("channel transcript unavailable");
    }
    return result;
  }

  logLocalNotification(target: ChannelTarget, event: Extract<CodexEvent, { type: "codex.notification" }>): void {
    this.logger.info("Codex 通知仅本地记录（未投递）", {
      ...deliveryLogMeta(target),
      sessionId: event.sessionId,
      ...(event.turnId.startsWith("notification:") ? { notificationId: event.turnId } : { turnId: event.turnId }),
      method: event.notification.method,
      kind: event.notification.kind,
      text: event.notification.text,
    });
  }

  async sendApprovalUntilDelivered(routeKey: string, target: ChannelTarget, pending: PendingApproval): Promise<void> {
    if (pending.presentation || pending.status !== "pending") return;
    const sequential = this.channels.get?.(target.channelId)?.getDeliveryPolicy?.().sequentialApprovals === true;
    pending.presentation = { sequential, phase: "queued", receipts: new Set(), queuedTarget: target };
    if (sequential) {
      await this.advanceApprovals(routeKey);
      return;
    }
    const open = this.approvals.open(routeKey);
    if (open.length > 1) {
      for (const item of open) if (item.presentation) item.presentation.requiresTarget = true;
    }
    await this.presentApproval(pending, target);
  }

  /** Reserve the head synchronously, before the first channel or adapter await. */
  async advanceApprovals(routeKey: string, previousResult?: string): Promise<boolean> {
    let sent = false;
    for (;;) {
      const [head] = this.approvals.open(routeKey);
      const display = head?.presentation;
      if (!head || head.status !== "pending" || !display?.sequential || display.phase !== "queued" || !display.queuedTarget) break;
      if (this.options.acceptsApproval?.(head) === false) {
        this.approvals.cancelTurn(routeKey, head.sessionId, head.turnId, "当前会话已变更");
        continue;
      }
      await this.presentApproval(head, display.queuedTarget, previousResult);
      sent ||= display.readyAt !== undefined;
      previousResult = undefined;
    }
    return sent;
  }

  private async presentApproval(pending: PendingApproval, target: ChannelTarget, previousResult?: string): Promise<void> {
    const { routeKey } = pending;
    const display = pending.presentation!;
    display.phase = "sending";
    delete display.queuedTarget;
    const group = target.conversation.kind === "group" && this.channels.get(target.channelId)?.groupPolicy === "feishu";
    const body = group ? this.approvals.formatForGroup(pending) : this.approvals.formatForChannel(pending);
    const waiting = display.sequential ? this.approvals.open(routeKey).length - 1 : 0;
    const header = interactionHeader("approval", waiting > 0 ? `后面还有 ${waiting} 项` : undefined);
    const text = [previousResult, header, body, waiting > 0 ? "处理完会自动显示下一项，看到新提示再回复。" : ""]
      .filter(Boolean).join("\n\n");
    const ready = () => {
      display.phase = "ready";
      display.readyAt = performance.now();
      display.readyWallTime = Date.now();
    };
    const approvalRequest = channelApprovalRequestFromPending(pending);
    if (group)
      approvalRequest.availableDecisions = approvalRequest.availableDecisions.filter((d) => d !== "approve-session");
    const adapter = this.channels.get?.(target.channelId);
    const active = () => this.isApprovalStillPending(routeKey, pending.approvalKey);
    if (active() && approvalRequest.availableDecisions.length && adapter?.sendApprovalRequest) {
      try {
        const result = await this.channels.sendApprovalRequest?.(target, approvalRequest);
        if (result) {
          const id = result.serverMessageId ?? result.messageId;
          display.receipts.add(id);
          if (adapter.closeApproval) {
            const key = pending.approvalKey;
            display.closeCard = outcome => {
              try { adapter.closeApproval?.(id, key, outcome); }
              catch (error) { diagnostic("delivery.failed", { channelId: adapter.id, error }); }
            };
            if (!active()) {
              display.closeCard("ended");
              delete display.closeCard;
              return;
            }
          }
          ready();
          try {
            this.transcript?.outbound(target, text, result);
          } catch {
            this.logger.warn("channel approval transcript unavailable");
          }
          return;
        }
      } catch (error) {
        if (error instanceof ChannelDeliveryUnknownError) {
          display.phase = "unknown";
          this.logger.warn("审批消息送达结果未知，请在本机核实。");
          await this.sendText(target, "审批提示送达情况未知，请在本机 Codex 核实。");
          return;
        }
        this.logger.warn("approval card send failed; falling back to text", {
          ...deliveryLogMeta(target),
          approvalKey: pending.approvalKey,
        });
      }
    }
    // Never restart a completed page or stack a second retry loop on the adapter's budget.
    const attempts = adapter?.retriesTextInternally ? 1 : 3;
    for (const page of this.pages(target, text)) {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (!active()) return;
        try {
          const receipt = await this.deliverText(target, page);
          const id = receipt.serverMessageId ?? (display.sequential ? undefined : receipt.messageId);
          if (id) display.receipts.add(id);
          break;
        } catch (error) {
          if (error instanceof ChannelDeliveryUnknownError) {
            display.phase = "unknown";
            this.logger.warn("审批消息送达结果未知，请在本机核实。");
            await this.sendText(target, "审批提示送达情况未知，请在本机 Codex 核实。");
            return;
          }
          this.logger.warn("approval message send failed", {
            ...deliveryLogMeta(target),
            approvalKey: pending.approvalKey,
            attempt,
          });
          if (attempt === attempts) {
            display.phase = "unknown";
            if (active()) await this.options.declineUndelivered?.(pending);
            return;
          }
          await sleep(this.approvalSendRetryDelayMs);
        }
      }
    }
    if (active()) ready();
  }

  async sendProgressText(routeKey: string, target: ChannelTarget, text: string): Promise<void> {
    const suppressedUntil = this.textProgressSendSuppressedUntil.get(routeKey) ?? 0;
    if (Date.now() < suppressedUntil) {
      this.transcript?.localProgress?.(target, formatProgressDeliverySuppressedText(text, {
        reason: this.textProgressSendSuppressionReason.get(routeKey),
        cooldownMs: Math.max(0, suppressedUntil - Date.now()),
      }));
      return;
    }
    const meta = {
      ...deliveryLogMeta(target),
      routeKey,
      messageChars: text.length,
      preview: deliveryTextPreview(text),
    };
    try {
      const result = await this.channels.sendText(target, text);
      if (this.transcript?.outboundProgress) {
        this.transcript.outboundProgress(target, text, result);
      } else {
        this.transcript?.outbound(target, text, result);
      }
      this.textProgressSendSuppressedUntil.delete(routeKey);
      this.textProgressSendSuppressionReason.delete(routeKey);
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.textProgressSendSuppressedUntil.set(routeKey, Date.now() + PROGRESS_SEND_FAILURE_COOLDOWN_MS);
      this.textProgressSendSuppressionReason.set(routeKey, errorText);
      this.logger.warn("progress message send failed", {
        ...meta,
        error: errorText,
        cooldownMs: PROGRESS_SEND_FAILURE_COOLDOWN_MS,
      });
      this.transcript?.localProgress?.(target, formatProgressDeliveryFailureText(text, errorText));
    }
  }

  async sendRealtimeProgressText(routeKey: string, target: ChannelTarget, text: string): Promise<void> {
    const meta = {
      ...deliveryLogMeta(target),
      routeKey,
      messageChars: text.length,
      preview: deliveryTextPreview(text),
    };
    try {
      const result = await this.channels.sendText(target, text);
      if (this.transcript?.outboundProgress) {
        this.transcript.outboundProgress(target, text, result);
      } else {
        this.transcript?.outbound(target, text, result);
      }
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.logger.warn("realtime progress message send failed", {
        ...meta,
        error: errorText,
      });
      this.transcript?.localProgress?.(target, formatProgressDeliveryFailureText(text, errorText));
    }
  }

  async sendCommentaryText(routeKey: string, target: ChannelTarget, text: string): Promise<boolean> {
    const suppressedUntil = this.commentarySendSuppressedUntil.get(routeKey) ?? 0;
    if (Date.now() < suppressedUntil) {
      const localText = formatCommentaryDeliverySuppressedText(text, {
        reason: this.commentarySendSuppressionReason.get(routeKey),
        cooldownMs: Math.max(0, suppressedUntil - Date.now()),
      });
      if (this.transcript?.localCommentary) {
        this.transcript.localCommentary(target, localText);
      } else {
        this.transcript?.localProgress?.(target, localText);
      }
      return false;
    }
    const meta = {
      ...deliveryLogMeta(target),
      routeKey,
      messageChars: text.length,
      preview: deliveryTextPreview(text),
    };
    try {
      const result = await this.channels.sendText(target, text);
      if (this.transcript?.outboundCommentary) {
        this.transcript.outboundCommentary(target, text, result);
      } else if (this.transcript?.outboundProgress) {
        this.transcript.outboundProgress(target, text, result);
      } else {
        this.transcript?.outbound(target, text, result);
      }
      this.commentarySendSuppressedUntil.delete(routeKey);
      this.commentarySendSuppressionReason.delete(routeKey);
      return true;
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.commentarySendSuppressedUntil.set(routeKey, Date.now() + PROGRESS_SEND_FAILURE_COOLDOWN_MS);
      this.commentarySendSuppressionReason.set(routeKey, errorText);
      this.logger.warn("commentary message send failed", {
        ...meta,
        error: errorText,
        cooldownMs: PROGRESS_SEND_FAILURE_COOLDOWN_MS,
      });
      const localText = formatCommentaryDeliveryFailureText(text, errorText);
      if (this.transcript?.localCommentary) {
        this.transcript.localCommentary(target, localText);
      } else {
        this.transcript?.localProgress?.(target, localText);
      }
      return false;
    }
  }

  async sendRealtimeCommentaryText(routeKey: string, target: ChannelTarget, text: string): Promise<boolean> {
    const meta = {
      ...deliveryLogMeta(target),
      routeKey,
      messageChars: text.length,
      preview: deliveryTextPreview(text),
    };
    try {
      const result = await this.channels.sendText(target, text);
      if (this.transcript?.outboundCommentary) {
        this.transcript.outboundCommentary(target, text, result);
      } else if (this.transcript?.outboundProgress) {
        this.transcript.outboundProgress(target, text, result);
      } else {
        this.transcript?.outbound(target, text, result);
      }
      return true;
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.logger.warn("realtime commentary message send failed", {
        ...meta,
        error: errorText,
      });
      const localText = formatCommentaryDeliveryFailureText(text, errorText);
      if (this.transcript?.localCommentary) {
        this.transcript.localCommentary(target, localText);
      } else {
        this.transcript?.localProgress?.(target, localText);
      }
      return false;
    }
  }

  async sendToolProgress(routeKey: string, target: ChannelTarget, progress: ChannelToolProgress): Promise<void> {
    const suppressedUntil = this.toolProgressSendSuppressedUntil.get(routeKey) ?? 0;
    if (Date.now() < suppressedUntil) {
      this.transcript?.localProgress?.(target, formatToolProgressDeliverySuppressedText(progress, {
        reason: this.toolProgressSendSuppressionReason.get(routeKey),
        cooldownMs: Math.max(0, suppressedUntil - Date.now()),
      }));
      return;
    }
    const meta = {
      ...deliveryLogMeta(target),
      routeKey,
      toolName: progress.toolName,
      toolCallId: progress.toolCallId,
      phase: progress.phase,
      status: progress.status,
    };
    try {
      await this.channels.sendToolProgress(target, progress);
      this.toolProgressSendSuppressedUntil.delete(routeKey);
      this.toolProgressSendSuppressionReason.delete(routeKey);
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.toolProgressSendSuppressedUntil.set(routeKey, Date.now() + PROGRESS_SEND_FAILURE_COOLDOWN_MS);
      this.toolProgressSendSuppressionReason.set(routeKey, errorText);
      this.logger.warn("tool progress send failed", {
        ...meta,
        error: errorText,
        cooldownMs: PROGRESS_SEND_FAILURE_COOLDOWN_MS,
      });
      this.transcript?.localProgress?.(target, formatToolProgressDeliveryFailureText(progress, errorText));
    }
  }

  async sendRequestedFiles(
    target: ChannelTarget,
    finalText: string,
    cwd: string,
  ): Promise<void> {
    const extraction = extractBridgeSendFileRefs(finalText, cwd, SEND_FILE_MAX_FILES);
    if (extraction.requestedCount === 0) return;

    const failed: string[] = [];
    for (const media of extraction.media) {
      const delivered = await this.trySendMedia(target, media);
      if (!delivered) failed.push(this.channels.get(target.channelId)?.groupPolicy === "feishu" && target.conversation.kind === "group" ? "文件未发送" : media.name ?? media.path ?? media.url ?? "unknown");
    }

    const notes = [
      extraction.invalidRefs.length > 0 ? `有 ${extraction.invalidRefs.length} 个文件路径无效或不存在，未发送。` : undefined,
      extraction.overflowCount > 0 ? `超过每轮 ${SEND_FILE_MAX_FILES} 个文件上限，已跳过 ${extraction.overflowCount} 个。` : undefined,
      failed.length > 0 ? `有 ${failed.length} 个文件发送失败: ${failed.join(", ")}` : undefined,
    ].filter(Boolean);
    if (notes.length > 0) {
      await this.sendText(target, ["文件发送结果", ...notes.map((note) => `- ${note}`)].join("\n"));
    }
  }

  async withTyping<T>(target: ChannelTarget, operation: () => Promise<T>): Promise<T> {
    const capabilities = this.channels.getCapabilities(target.channelId);
    if (!capabilities.typing) {
      return operation();
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await this.sendTyping(target, true);
      if (stopped) return;
      timer = setTimeout(() => {
        void tick();
      }, 5000);
      timer.unref?.();
    };
    await tick();
    try {
      return await operation();
    } finally {
      stopped = true;
      if (timer) clearTimeout(timer);
      await this.sendTyping(target, false);
    }
  }

  async sendTyping(target: ChannelTarget, typing: boolean): Promise<void> {
    const capabilities = this.channels.getCapabilities(target.channelId);
    if (!capabilities.typing) return;
    try {
      await this.channels.sendTyping(target, typing);
    } catch (error) {
      this.logger.warn("channel typing send failed", {
        ...deliveryLogMeta(target),
        typing,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private isApprovalStillPending(routeKey: string, approvalKey: string): boolean {
    const approval = this.approvals.get(approvalKey);
    return approval?.routeKey === routeKey && approval.status === "pending";
  }

  private recordMediaAudit(target: ChannelTarget, media: ChannelMedia, outcome: "allowed" | "denied" | "failed", messageId?: string): void {
    try { this.auditMedia?.(target, media, outcome, messageId); }
    catch (error) {
      // Delivery may already have succeeded. An audit failure must not claim the remote send failed.
      this.logger.error("group file audit persistence failed", { routeKey: target.routeKey, messageId, outcome, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async trySendMedia(target: ChannelTarget, media: ChannelMedia, required = false): Promise<boolean> {
    if (this.authorizeMedia && !this.authorizeMedia(target)) {
      this.recordMediaAudit(target, media, "denied");
      if (required) throw new Error("文件发送权限已撤销");
      return false;
    }
    const capabilities = this.channels.getCapabilities(target.channelId);
    if (!capabilities.media) {
      if (required) throw new Error("当前渠道不支持文件");
      this.logger.warn("channel media send skipped", {
        ...deliveryLogMeta(target),
        media: media.path ?? media.url ?? media.name,
        reason: "media unsupported",
      });
      return false;
    }
    try {
      const result = await this.channels.sendMedia(target, media, { beforeSend: () => {
        if (this.authorizeMedia && !this.authorizeMedia(target)) throw new Error("文件发送权限已撤销");
      } });
      this.recordMediaAudit(target, media, "allowed", result.messageId);
      try { this.transcript?.outboundMedia?.(target, media, result); }
      catch { this.logger.warn("channel media transcript unavailable"); }
      return true;
    } catch (error) {
      this.recordMediaAudit(target, media, "failed");
      if (required) throw error;
      this.logger.warn("channel media send failed", {
        ...deliveryLogMeta(target),
        media: media.path ?? media.url ?? media.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}

function deliveryLogMeta(target: ChannelTarget): Record<string, unknown> {
  return {
    channel: target.channelId,
    routeKey: target.routeKey,
    account: target.accountId,
    conversationKind: target.conversation.kind,
    conversationId: target.conversation.id,
  };
}

function deliveryTextPreview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= 160) return normalized;
  return `${normalized.slice(0, 157)}...`;
}

function formatProgressDeliveryFailureText(text: string, error: string): string {
  return [
    "发送失败，未投递到聊天渠道。",
    text,
    "",
    `错误: ${error}`,
  ].join("\n");
}

function formatProgressDeliverySuppressedText(text: string, input: { reason?: string; cooldownMs: number }): string {
  return [
    "发送暂缓，未投递到聊天渠道。",
    `原因: 前一次进度投递失败，当前处于 ${Math.ceil(input.cooldownMs / 1000)}s 冷却期。`,
    input.reason ? `上次错误: ${input.reason}` : undefined,
    text,
  ].filter((line): line is string => line !== undefined).join("\n");
}

function formatCommentaryDeliveryFailureText(text: string, error: string): string {
  return [
    "旁白发送失败，未投递到聊天渠道。",
    text,
    "",
    `错误: ${error}`,
  ].join("\n");
}

function formatCommentaryDeliverySuppressedText(text: string, input: { reason?: string; cooldownMs: number }): string {
  return [
    "旁白发送暂缓，未投递到聊天渠道。",
    `原因: 前一次旁白投递失败，当前处于 ${Math.ceil(input.cooldownMs / 1000)}s 冷却期。`,
    input.reason ? `上次错误: ${input.reason}` : undefined,
    text,
  ].filter((line): line is string => line !== undefined).join("\n");
}

function formatToolProgressDeliveryFailureText(progress: ChannelToolProgress, error: string): string {
  return [
    "工具进度发送失败，未投递到聊天渠道。",
    formatToolProgressBody(progress),
    "",
    `错误: ${error}`,
  ].join("\n");
}

function formatToolProgressDeliverySuppressedText(progress: ChannelToolProgress, input: { reason?: string; cooldownMs: number }): string {
  return [
    "工具进度发送暂缓，未投递到聊天渠道。",
    `原因: 前一次进度投递失败，当前处于 ${Math.ceil(input.cooldownMs / 1000)}s 冷却期。`,
    input.reason ? `上次错误: ${input.reason}` : undefined,
    formatToolProgressBody(progress),
  ].filter((line): line is string => line !== undefined).join("\n");
}

function formatToolProgressBody(progress: ChannelToolProgress): string {
  return [
    "工具进度:",
    `工具: ${progress.toolName}`,
    `阶段: ${progress.phase === "start" ? "开始" : "结束"}`,
    progress.status ? `状态: ${progress.status}` : undefined,
    progress.toolCallId ? `调用 ID: ${progress.toolCallId}` : undefined,
  ].filter((line): line is string => line !== undefined).join("\n");
}
