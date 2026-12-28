import type { ChannelDeliveryPolicy } from "./delivery-policy.js";

export type ChannelLoginMode = "none" | "qr" | "token" | "external";

export type ChannelState =
  | "stopped"
  | "starting"
  | "login_required"
  | "connected"
  | "degraded"
  | "failed";

export type ConversationKind = "direct" | "group" | "thread";

export interface ChannelPeer {
  id: string;
  displayName?: string;
}

export interface ChannelConversation {
  id: string;
  kind: ConversationKind;
  displayName?: string;
}

export interface ChannelTarget {
  channelId: string;
  routeKey: string;
  accountId?: string;
  conversation: ChannelConversation;
  recipient: ChannelPeer;
  context?: Record<string, unknown>;
}

export interface ChannelAttachment {
  origin?: { senderId: string; displayName?: string; messageId: string; receivedAt: string; sequence: number };
  id: string;
  type: "image" | "voice" | "file" | "video" | "unknown";
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  caption?: string;
  localPath?: string;
  url?: string;
  downloadState?: "available" | "failed" | "unsupported";
  error?: string;
  raw?: unknown;
}

export interface ChannelMessage {
  /** Local monotonic clock at receipt, shared by all items from one poll. */
  receivedAt?: number;
  /** Assigned by the registered adapter, never inferred from channel names. */
  groupPolicy?: "feishu";
  id: string;
  routeKey: string;
  channelId: string;
  accountId?: string;
  sender: ChannelPeer;
  conversation: ChannelConversation;
  text?: string;
  /** Historical content, kept separate so it cannot become a chat command or answer. */
  quotedMessage?: { messageId?: string; text: string; selectedText?: string; conflictingIds?: boolean };
  /** Content-free diagnostics for local logs, not part of the model's quoted context. */
  quoteDiagnostics?: ChannelQuoteDiagnostics;
  attachments?: ChannelAttachment[];
  timestamp: string;
  raw?: unknown;
}

export interface ChannelQuoteDiagnostics {
  source: "inline" | "cache" | "remote" | "unavailable";
  cache: "not-needed" | "hit" | "miss" | "disabled" | "unavailable" | "not-configured" | "missing-id";
  fetch?: "pending" | "success" | "missing" | "deleted" | "failed" | "timeout" | "chat-mismatch" | "unsupported" | "empty";
  fetchCode?: number;
  selection: "none" | "restored" | "fallback" | "unavailable";
  media: "none" | "available" | "unavailable";
}

export type ChannelApprovalDecision = "approve" | "approve-session" | "deny" | "cancel";

export interface ChannelApprovalRequest {
  approvalKey: string;
  routeKey: string;
  requestedBy: string;
  kind: string;
  sessionId: string;
  turnId: string;
  itemId: string;
  command?: string;
  environmentId?: string;
  cwd?: string;
  reason?: string;
  accessDetails?: string[];
  terminalId?: string;
  terminalInput?: string;
  risk?: "low" | "medium" | "high" | "unknown";
  availableDecisions: ChannelApprovalDecision[];
}

export interface ChannelApprovalAction {
  approvalKey: string;
  decision: ChannelApprovalDecision;
  message: ChannelMessage;
}

export type QuestionCardStatus = "submitted" | "expired" | "unknown" | "skipped" | "partial" | "draft";

export interface ChannelQuestion {
  beforeSend?(): void;
  ref: string;
  blocking: boolean;
  context?: string;
  /** How to answer this sheet directly in chat, when a shortcut is available. */
  replyHint?: string;
  questions: Array<{
    title: string;
    options: Array<{ label: string; description?: string; requiresNote?: boolean }>;
    allowText: boolean;
  }>;
  /** Synchronously validate and reserve the submission. Only the bridge may resolve it. */
  submit(message: ChannelMessage, answers: Array<{ value: number; note?: string }>): string | undefined;
}

export interface ChannelPanel {
  headline: string;
  sections: Array<{ title: string; lines: string[] }>;
}

export interface ChannelControls {
  beforeSend?(): void;
  panel?: ChannelPanel;
  tone?: "success";
  title: string;
  body: string;
  labels: string[];
  invoke(index: number): string | undefined;
}

export type ChannelApprovalActionResult =
  | {
    status: "resolved";
    text: string;
    decision: ChannelApprovalDecision;
  }
  | {
    status: "rejected";
    text: string;
  };

export interface ChannelStatus {
  channelId: string;
  state: ChannelState;
  account?: string;
  lastInboundAt?: string;
  lastOutboundAt?: string;
  lastError?: string;
  details?: Record<string, unknown>;
}

export interface ChannelCapabilities {
  text: boolean;
  media: boolean;
  receiveMedia?: boolean;
  typing: boolean;
  direct: boolean;
  group: boolean;
  thread: boolean;
  login: ChannelLoginMode;
  messageUpdate: boolean;
  streamingHint: boolean;
}

export interface ChannelLoginResult {
  state: ChannelState;
  message: string;
  qrCodeText?: string;
  details?: Record<string, unknown>;
}

export interface ChannelMedia {
  type: "image" | "voice" | "file" | "video";
  path?: string;
  url?: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  caption?: string;
}

export type ChannelToolProgressPhase = "start" | "end";
export type ChannelToolProgressStatus = "completed" | "failed" | "blocked" | "unknown";

export interface ChannelToolProgress {
  phase: ChannelToolProgressPhase;
  toolName: string;
  toolCallId?: string;
  status?: ChannelToolProgressStatus;
}

export type ReminderCardHandler = (action: {
  ref: string; index: number; chat: string; messageId: string; actor: string;
}) => { label: string; body: string } | undefined;

export interface ReminderCard {
  ref: string;
  recurring: boolean;
}

export type TextPageFormat = "numbered" | "plain";

export interface SendOptions {
  /** Internal only. Never use a reply target or a foreground correlation ID for a scheduled page. */
  scheduled?: { uuid: string; card?: ReminderCard };
  /** Recheck authorization immediately before sending, including reply fallbacks. */
  beforeSend?(): void;
  replyToMessageId?: string;
  correlationId?: string;
  metadata?: Record<string, unknown>;
}

export interface SendResult {
  channelId: string;
  messageId: string;
  serverMessageId?: string;
  deliveredAt: string;
  raw?: unknown;
}

export class ChannelDeliveryUnknownError extends Error {
  constructor(cause: unknown) {
    super("渠道未返回可确认的发送结果，请先核对是否收到。", {cause});
    this.name = "ChannelDeliveryUnknownError";
  }
}

export type ChannelMessageHandler = (message: ChannelMessage) => Promise<void>;
export type ChannelApprovalActionHandler = (action: ChannelApprovalAction) => Promise<ChannelApprovalActionResult>;

export interface ChannelAdapter {
  reminderIdentity?(accountId: string): string | undefined;
  onReminderAction?(handler: ReminderCardHandler): void;
  readonly retriesTextInternally?: boolean;
  sendControls?(target: ChannelTarget, controls: ChannelControls): Promise<boolean>;
  textPages?(target: ChannelTarget, text: string, questionRef?: string, format?: TextPageFormat): string[];
  acceptContext?(message: ChannelMessage, sessionId?: string): void;
  /** Return the current pairing generation, or undefined when the route is untrusted. */
  setContextTrustScope?(resolve: (routeKey: string) => string | undefined): void;
  setRecoveryScope?(scope: (message: ChannelMessage) => string | undefined): void;
  readonly groupPolicy?: "feishu";
  /** Called for ordinary prompts only, after admission and command/answer handling. */
  hydrateQuotedMessage?(message: ChannelMessage, authorize: () => boolean): Promise<void>;
  hydrateAttachments?(message: ChannelMessage, authorize?: () => boolean): Promise<void>;
  id: string;
  label: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  login?(): Promise<ChannelLoginResult>;
  getStatus(): Promise<ChannelStatus>;
  getCapabilities(): ChannelCapabilities;
  getDeliveryPolicy?(message?: ChannelMessage): ChannelDeliveryPolicy;
  onMessage(handler: ChannelMessageHandler): void;
  onApprovalAction?(handler: ChannelApprovalActionHandler): void;
  sendText(target: ChannelTarget, text: string, options?: SendOptions): Promise<SendResult>;
  sendApprovalRequest?(target: ChannelTarget, approval: ChannelApprovalRequest): Promise<SendResult>;
  closeApproval?(messageId: string, key: string, result: ChannelApprovalDecision | "unknown" | "ended"): void;
  sendQuestion?(target: ChannelTarget, question: ChannelQuestion): Promise<SendResult | undefined>;
  closeQuestion?(ref: string, status: QuestionCardStatus): void;
  sendMedia?(target: ChannelTarget, media: ChannelMedia, options?: SendOptions): Promise<SendResult>;
  sendTyping?(target: ChannelTarget, typing: boolean, options?: SendOptions): Promise<void>;
  sendToolProgress?(target: ChannelTarget, progress: ChannelToolProgress, options?: SendOptions): Promise<SendResult>;
}

/** Only normalize option positions. Keep free text, dates and decimal amounts intact. */
export function numberReply(text: string): number[] | undefined {
  const normalized = text.trim().replace(/[０-９]/g, ch => String(ch.charCodeAt(0) - 0xff10));
  if (!/^\d{1,2}(?:(?:\s*[,，、]\s*|\s+)\d{1,2})*$/.test(normalized)) return;
  return normalized.split(/[\s,，、]+/).map(Number);
}

export function isNumberReply(text: string): boolean {
  return numberReply(text) !== undefined;
}

export function isChannelApprovalDecision(value: unknown): value is ChannelApprovalDecision {
  return value === "approve" || value === "approve-session" || value === "deny" || value === "cancel";
}

export function buildRouteKey(input: {
  channelId: string;
  accountId?: string;
  conversationKind: ConversationKind;
  conversationId: string;
}): string {
  const account = input.accountId?.trim() || "default";
  return `${input.channelId}:${account}:${input.conversationKind}:${input.conversationId}`;
}

export function replyTargetFromMessage(message: ChannelMessage): ChannelTarget {
  const raw = message.raw && typeof message.raw === "object" ? message.raw as Record<string, unknown> : undefined;
  const contextToken = typeof raw?.context_token === "string" ? raw.context_token : undefined;
  return {
    channelId: message.channelId,
    routeKey: message.routeKey,
    accountId: message.accountId,
    conversation: message.conversation,
    recipient: message.sender,
    context: {
      sourceMessageId: message.id,
      ...(contextToken ? { contextToken } : {}),
    },
  };
}
