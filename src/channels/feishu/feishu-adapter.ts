import {
  AppType,
  Client,
  Domain,
  EventDispatcher,
  LoggerLevel,
  WSClient,
} from "@larksuiteoapi/node-sdk";
import type {
  ChannelAdapter,
  ChannelApprovalActionHandler,
  ChannelApprovalDecision,
  ChannelApprovalRequest,
  ChannelCapabilities,
  ChannelControls,
  ChannelLoginResult,
  ChannelMedia,
  ChannelMessage,
  ChannelMessageHandler,
  ChannelQuestion,
  QuestionCardStatus,
  ChannelStatus,
  ChannelTarget,
  SendOptions,
  SendResult,
  TextPageFormat,
} from "../../protocol/channel.js";
import type { ChannelDeliveryPolicy } from "../../protocol/delivery-policy.js";
import { DEFAULT_CHANNEL_DELIVERY_POLICY } from "../../protocol/delivery-policy.js";
import {
  DEFAULT_FEISHU_ACCOUNT_ID,
  DEFAULT_FEISHU_DOMAIN,
  DEFAULT_FEISHU_STALE_MESSAGE_MS,
  FEISHU_CHANNEL_ID,
  buildFeishuMessageUuid,
  buildFeishuPostContent,
  feishuEventToChannelMessage,
  feishuStatusDetails,
  formatFeishuApiError,
  missingFeishuCredentials,
  normalizeFeishuCredentials,
} from "./feishu-message.js";
import { FeishuApprovalCardController } from "./feishu-approval-card-controller.js";
import { buildQuestionCard, FeishuQuestionCards, questionResult } from "./feishu-question-card.js";
import { createHash } from "node:crypto";
import type { ReminderCardHandler } from "../../protocol/channel.js";
import { FeishuActionCards, handleReminderAction, reminderCard } from "./feishu-action-card.js";
import { diagnostic } from "../../logging/runtime-events.js";
import { textPages } from "../text-pages.js";
import { ChannelDeliveryUnknownError } from "../../protocol/channel.js";
import { hydrateFeishuQuote } from "./feishu-quotes.js";
import { FEISHU_GROUP_RECEIVE_PUBLICLY_ENABLED } from "./feishu-feature-flags.js";
import {
  downloadFeishuInboundAttachments,
  feishuFileTypeForName,
  feishuUploadKey,
  materializeFeishuChannelMedia,
  parseMp4DurationMs,
} from "./feishu-media.js";
import type {
  FeishuAdapterOptions,
  FeishuApiResponse,
  FeishuBotIdentity,
  FeishuCardActionTriggerEvent,
  FeishuCredentials,
  FeishuEventDispatcher,
  FeishuEventHandlers,
  FeishuMessageReceiveEvent,
  FeishuProbeResult,
  FeishuReactionData,
  FeishuSdkClient,
  FeishuSentMessageData,
  FeishuTransportFactory,
  FeishuWsCallbacks,
  FeishuWsClient,
} from "./feishu-types.js";

const DEFAULT_SOURCE_VERSION = "node-sdk";
const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1000;
const FEISHU_TYPING_EMOJI_TYPE = "Typing";
const FEISHU_DELIVERY_POLICY: ChannelDeliveryPolicy = {
  ...DEFAULT_CHANNEL_DELIVERY_POLICY,
  taskStart: "suppress",
  progress: "commentary",
  commandPanels: true,
  realtimeProgress: "send",
  allowedProgressModes: ["realtime", "silent", "brief"],
  defaultProgressMode: "brief",
};
const SILENT_FEISHU_SDK_LOGGER = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
};

export class FeishuAdapter implements ChannelAdapter {
  readonly groupPolicy = "feishu" as const;

  async hydrateQuotedMessage(message: ChannelMessage, authorize: () => boolean): Promise<void> {
    await hydrateFeishuQuote({ client: this.ensureClient(), message, authorize,
      rootDir: this.inboundMediaRootDir, timeoutMs: this.quoteRequestTimeoutMs });
  }

  async hydrateAttachments(message: ChannelMessage, authorize?: () => boolean): Promise<void> {
    await downloadFeishuInboundAttachments({ client: this.ensureClient(), message, rootDir: this.inboundMediaRootDir, authorize });
  }
  readonly id: string;
  readonly label = "Feishu Adapter";
  private readonly credentials: FeishuCredentials;
  private readonly sourceVersion: string;
  private readonly quoteRequestTimeoutMs?: number;
  private readonly connectOnStart: boolean;
  private readonly probeOnStart: boolean;
  private readonly staleMessageMs: number;
  private readonly dedupTtlMs: number;
  private groupEnabled: boolean;
  private readonly transportFactory: FeishuTransportFactory;
  private readonly now: () => number;
  private readonly inboundMediaRootDir?: string;
  private handler?: ChannelMessageHandler;
  private readonly approvalCards: FeishuApprovalCardController;
  private readonly questionCards = new FeishuQuestionCards();
  private readonly cardEdits = new Map<string, Promise<void>>();
  private readonly actionCards: FeishuActionCards;
  private readonly useQuestionCards: boolean;
  private status: ChannelStatus;
  private client?: FeishuSdkClient;
  private dispatcher?: FeishuEventDispatcher;
  private wsClient?: FeishuWsClient;
  private botOpenId?: string;
  private botName?: string;
  private readonly seenMessages = new Map<string, { expiresAt: number; signature: string; relatedId?: string }>();
  private readonly typingReactions = new Map<string, string>();

  constructor(options: FeishuAdapterOptions = {}) {
    this.id = options.id ?? FEISHU_CHANNEL_ID;
    this.useQuestionCards = options.questionCards ?? process.env.CHAT_CODEX_FEISHU_QUESTION_CARDS !== "0";
    this.credentials = normalizeFeishuCredentials(options);
    this.sourceVersion = options.sourceVersion ?? DEFAULT_SOURCE_VERSION;
    this.quoteRequestTimeoutMs = options.quoteRequestTimeoutMs;
    this.connectOnStart = options.connectOnStart ?? true;
    this.probeOnStart = options.probeOnStart ?? true;
    this.staleMessageMs = options.staleMessageMs ?? DEFAULT_FEISHU_STALE_MESSAGE_MS;
    this.dedupTtlMs = options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;
    this.groupEnabled = FEISHU_GROUP_RECEIVE_PUBLICLY_ENABLED && (options.groupEnabled ?? false);
    this.transportFactory = options.transportFactory ?? new DefaultFeishuTransportFactory();
    this.now = options.now ?? Date.now;
    this.actionCards = new FeishuActionCards(this.now);
    this.inboundMediaRootDir = options.inboundMediaRootDir;
    this.approvalCards = new FeishuApprovalCardController({
      channelId: this.id,
      accountId: this.credentials.accountId ?? DEFAULT_FEISHU_ACCOUNT_ID,
      expectedAppId: this.credentials.appId,
      dedupTtlMs: this.dedupTtlMs,
      groupEnabled: () => this.groupEnabled,
      now: this.now,
      sendInteractiveCard: (target, content) => this.sendFeishuMessage(target, "interactive", content),
    });
    this.status = {
      channelId: this.id,
      state: missingFeishuCredentials(this.credentials).length > 0 ? "login_required" : "stopped",
      account: this.credentials.accountId ?? DEFAULT_FEISHU_ACCOUNT_ID,
      details: this.statusDetails("adapter-ready"),
    };
  }

  async start(): Promise<void> {
    const missing = missingFeishuCredentials(this.credentials);
    if (missing.length > 0) {
      this.status = {
        ...this.status,
        state: "login_required",
        lastError: `缺少飞书配置: ${missing.join(", ")}`,
        details: this.statusDetails("missing-credentials"),
      };
      return;
    }
    const required = this.requiredCredentials();
    this.status = {
      ...this.status,
      state: "starting",
      lastError: undefined,
      details: this.statusDetails("starting"),
    };
    this.client = this.transportFactory.createClient(required);
    if (this.probeOnStart) {
      const probe = await this.probeBotIdentity();
      if (!probe.ok) {
        this.status = {
          ...this.status,
          state: "failed",
          lastError: probe.error ?? "飞书机器人配置检查失败",
          details: this.statusDetails("probe-failed"),
        };
        return;
      }
    }
    if (!this.connectOnStart) {
      this.status = {
        ...this.status,
        state: "connected",
        details: this.statusDetails("configuration-checked"),
      };
      return;
    }
    this.dispatcher = this.transportFactory.createDispatcher(this.credentials);
    this.dispatcher.register(this.eventHandlers());
    this.wsClient = this.transportFactory.createWsClient(required, this.wsCallbacks());
    await this.wsClient.start({ eventDispatcher: this.dispatcher });
    this.status = {
      ...this.status,
      state: this.status.state === "connected" ? "connected" : "starting",
      details: this.statusDetails("websocket-started"),
    };
  }

  async stop(): Promise<void> {
    this.wsClient?.close({ force: true });
    this.wsClient = undefined;
    this.dispatcher = undefined;
    this.typingReactions.clear();
    this.approvalCards.clear();
    this.questionCards.clear();
    this.actionCards.clear();
    this.status = {
      ...this.status,
      state: "stopped",
      details: this.statusDetails("stopped"),
    };
  }

  async login(): Promise<ChannelLoginResult> {
    const missing = missingFeishuCredentials(this.credentials);
    if (missing.length > 0) {
      return {
        state: "login_required",
        message: `飞书没有扫码登录流程。请配置 ${missing.join(", ")} 后重新启动。`,
      };
    }
    return {
      state: "connected",
      message: "飞书使用 App ID / App Secret 连接，当前配置已存在。",
    };
  }

  async getStatus(): Promise<ChannelStatus> {
    const details = this.status.details;
    const lastSkipReason = stringDetail(details, "lastSkipReason");
    const lastTypingError = stringDetail(details, "lastTypingError");
    return {
      ...this.status,
      details: {
        ...this.statusDetails(stringDetail(details, "phase") ?? "status"),
        ...(lastSkipReason ? { lastSkipReason } : {}),
        ...(lastTypingError ? { lastTypingError } : {}),
      },
    };
  }

  getCapabilities(): ChannelCapabilities {
    return {
      text: true,
      media: true,
      receiveMedia: true,
      typing: true,
      direct: true,
      group: this.groupEnabled,
      thread: false,
      login: "token",
      messageUpdate: false,
      streamingHint: true,
    };
  }

  getDeliveryPolicy(): ChannelDeliveryPolicy {
    return FEISHU_DELIVERY_POLICY;
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handler = handler;
  }

  onApprovalAction(handler: ChannelApprovalActionHandler): void {
    this.approvalCards.onApprovalAction(handler);
  }

  setGroupEnabled(enabled: boolean): void {
    this.groupEnabled = FEISHU_GROUP_RECEIVE_PUBLICLY_ENABLED && enabled;
    this.status = {
      ...this.status,
      details: this.statusDetails(this.groupEnabled ? "group-enabled" : "group-disabled"),
    };
  }

  textPages(target: ChannelTarget, text: string, ref?: string, format?: TextPageFormat) {
    return textPages(
      text,
      (s) =>
        Buffer.byteLength(
          JSON.stringify({
            receive_id: target.conversation.id,
            content: buildFeishuPostContent(s),
            msg_type: "post",
            uuid: "x".repeat(64),
          }),
        ) <= 24_000,
      24_000,
      ref,
      format,
    );
  }

  private reminderHandler?: ReminderCardHandler;

  onReminderAction(handler: ReminderCardHandler) { this.reminderHandler = handler; }

  reminderIdentity(id: string) {
    return FeishuAdapter.reminderIdentity(id,this.credentials);
  }

  static reminderIdentity(id: string, credentials: FeishuCredentials) {
    const {accountId,appId,appSecret,domain} = normalizeFeishuCredentials(credentials);
    if (id !== (accountId ?? DEFAULT_FEISHU_ACCOUNT_ID) || !appId || !appSecret) return;
    return createHash("sha256").update(JSON.stringify([id,appId,appSecret,domain])).digest("hex");
  }

  async sendText(target: ChannelTarget, text: string, options?: SendOptions): Promise<SendResult> {
    if (options?.scheduled) {
      if (target.channelId !== this.id || !target.accountId || !this.reminderIdentity(target.accountId) ||
          (target.conversation.kind === "group" && !this.groupEnabled)) throw new Error("定时提醒的飞书目标不可用。");
      const card = options.scheduled.card;
      if (card && this.useQuestionCards) {
        const content = JSON.stringify(reminderCard(text, card));
        if (Buffer.byteLength(JSON.stringify({content,receive_id:target.conversation.id})) <= 23_800) {
          return this.sendFeishuMessage(target,"interactive",content,options);
        }
      }
    }
    return this.sendFeishuMessage(target, "post", buildFeishuPostContent(text), options);
  }

  async sendApprovalRequest(target: ChannelTarget, approval: ChannelApprovalRequest): Promise<SendResult> {
    return this.approvalCards.send(target, approval);
  }

  closeApproval(id: string, key: string, result: ChannelApprovalDecision | "unknown" | "ended") {
    const card = this.approvalCards.close(id, key, result);
    if (card) this.editCard(id, card);
  }

  async sendControls(target: ChannelTarget, controls: ChannelControls) {
    if (!this.useQuestionCards || (target.conversation.kind === "group" && !this.groupEnabled)) return false;
    return this.actionCards.send(
      target,
      controls,
      async (content) => (await this.sendFeishuMessage(target, "interactive", content, {beforeSend:controls.beforeSend})).serverMessageId,
    );
  }

  async sendQuestion(target: ChannelTarget, sheet: ChannelQuestion): Promise<SendResult | undefined> {
    const group = target.conversation.kind === "group";
    if (!this.useQuestionCards || (group && !this.groupEnabled)) return undefined;
    const content = JSON.stringify(buildQuestionCard(sheet, group));
    if (
      Buffer.byteLength(JSON.stringify({ content, receive_id: target.conversation.id, msg_type: "interactive" })) + 128 >
      24_000
    )
      return undefined;
    const receipt = await this.sendFeishuMessage(target, "interactive", content, {beforeSend:sheet.beforeSend});
    const response = receipt.raw as FeishuApiResponse<FeishuSentMessageData>;
    if (!response.data?.message_id) return undefined;
    this.questionCards.register(response.data.message_id, target, sheet);
    return receipt;
  }

  closeQuestion(ref: string, status: QuestionCardStatus): void {
    const card = this.questionCards.locate(ref, status !== "draft");
    if (card) this.editCard(card.id, questionResult(status, card.group));
  }

  private editCard(id: string, content: unknown) {
    const messages = this.client?.im.message;
    if (!messages?.patch) return;
    const previous = this.cardEdits.get(id) ?? Promise.resolve();
    const edit = previous.then(async () => {
      const result = await messages.patch!({ path: { message_id: id }, data: { content: JSON.stringify(content) } });
      if (result.code) throw new Error(`Feishu card update failed (${result.code})`);
    }).catch(error => diagnostic("delivery.failed", { channelId: this.id, error })).finally(() => {
      if (this.cardEdits.get(id) === edit) this.cardEdits.delete(id);
    });
    this.cardEdits.set(id, edit);
  }

  async sendMedia(target: ChannelTarget, media: ChannelMedia, options?: SendOptions): Promise<SendResult> {
    if (media.type !== "image" && media.type !== "file") {
      throw new Error(`FeishuAdapter 当前只支持图片和文件媒体发送: ${media.type}`);
    }
    const client = this.ensureClient();
    try {
      options?.beforeSend?.();
      const materialized = await materializeFeishuChannelMedia(media);
      options?.beforeSend?.();
      if (media.caption?.trim()) {
        await this.sendText(target, media.caption.trim(), options);
      }
      if (media.type === "image") {
        const upload = await client.im.image.create({
          data: {
            image_type: "message",
            image: materialized.buffer,
          },
        });
        const imageKey = feishuUploadKey(upload, "image_key");
        if (!imageKey) throw new Error("飞书图片上传响应缺少 image_key");
        return this.sendFeishuMessage(target, "image", JSON.stringify({ image_key: imageKey }), options);
      }
      const detectedFileType = feishuFileTypeForName(materialized.fileName, materialized.mimeType);
      const duration = detectedFileType === "mp4" ? parseMp4DurationMs(materialized.buffer) : undefined;
      // A malformed or fragmented MP4 can lack a readable movie header. It is
      // still useful as a downloadable file, so use Feishu's generic stream
      // upload instead of failing the whole /sendfile delivery.
      const uploadFileType = detectedFileType === "mp4" && duration === undefined
        ? "stream"
        : detectedFileType;
      const upload = await client.im.file.create({
        data: {
          file_type: uploadFileType,
          file_name: materialized.fileName,
          file: materialized.buffer,
          ...(duration !== undefined ? { duration } : {}),
        },
      });
      const fileKey = feishuUploadKey(upload, "file_key");
      if (!fileKey) throw new Error("飞书文件上传响应缺少 file_key");
      const messageType = uploadFileType === "mp4" ? "media" : "file";
      return this.sendFeishuMessage(target, messageType, JSON.stringify({ file_key: fileKey }), options);
    } catch (error) {
      this.recordSendError(error, "media-send-failed");
      throw error;
    }
  }

  private async sendFeishuMessage(
    target: ChannelTarget,
    msgType: string,
    content: string,
    options?: SendOptions,
  ): Promise<SendResult> {
    const client = this.ensureClient();
    const uuid = options?.scheduled?.uuid ?? buildFeishuMessageUuid();
    const sourceMessageId = options?.scheduled ? undefined : options?.replyToMessageId ?? stringDetail(target.context, "sourceMessageId");
    let response: FeishuApiResponse<FeishuSentMessageData> | undefined;
    if (sourceMessageId) {
      try {
        options?.beforeSend?.();
        response = await client.im.message.reply({
          path: { message_id: sourceMessageId },
          data: {
            content,
            msg_type: msgType,
            uuid,
          },
        });
        if (response.code === undefined || response.code === 0) {
          return this.recordSendResult(response, uuid);
        }
      } catch (error) {
        if (uncertainSend(error)) throw new ChannelDeliveryUnknownError(error);
        this.recordSendError(error, "reply-failed");
      }
    }
    options?.beforeSend?.();
    response = await client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: target.conversation.id,
        msg_type: msgType,
        content,
        uuid,
      },
    }).catch((error) => {
      if (uncertainSend(error)) throw new ChannelDeliveryUnknownError(error);
      throw error;
    });
    if (response.code !== undefined && response.code !== 0) {
      const errorText = formatFeishuApiError(response, "飞书消息发送失败");
      this.recordSendError(new Error(errorText), "create-failed");
      throw new Error(errorText);
    }
    return this.recordSendResult(response, uuid);
  }

  async sendTyping(target: ChannelTarget, typing: boolean, options?: SendOptions): Promise<void> {
    const messageId = options?.replyToMessageId ?? stringDetail(target.context, "sourceMessageId");
    if (!messageId) return;
    if (typing) {
      await this.addTypingReaction(messageId);
      return;
    }
    await this.removeTypingReaction(messageId);
  }

  private eventHandlers(): FeishuEventHandlers {
    return {
      "im.message.receive_v1": (event) => this.handleIncomingEvent(event as FeishuMessageReceiveEvent),
      "card.action.trigger": (event) => {
        const action = event as FeishuCardActionTriggerEvent;
        return handleReminderAction(action, this.credentials.appId, this.reminderHandler)
          ?? this.actionCards.handle(action, this.credentials.appId, this.groupEnabled)
          ?? this.questionCards.handle(action, this.credentials.appId, this.groupEnabled)
          ?? this.handleApprovalCardAction(action);
      },
    };
  }

  private async handleIncomingEvent(event: FeishuMessageReceiveEvent): Promise<void> {
    if (event.message?.chat_type === "group" && !this.groupEnabled) {
      this.status = {
        ...this.status,
        details: {
          ...this.statusDetails("event-skipped"),
          lastSkipReason: "group_disabled",
        },
      };
      return;
    }
    const mapped = feishuEventToChannelMessage(event, {
      channelId: this.id,
      accountId: this.credentials.accountId ?? DEFAULT_FEISHU_ACCOUNT_ID,
      botOpenId: this.botOpenId,
      expectedAppId: this.credentials.appId,
      now: this.now(),
      staleMessageMs: this.staleMessageMs,
    });
    if (!mapped.ok) {
      this.status = {
        ...this.status,
        details: {
          ...this.statusDetails("event-skipped"),
          lastSkipReason: mapped.reason,
        },
      };
      return;
    }
    let message = mapped.message;
    if (isFeishuGroupMessageWithoutBotMention(message)) {
      this.status = {
        ...this.status,
        details: {
          ...this.statusDetails("event-skipped"),
          lastSkipReason: "group_bot_not_mentioned",
        },
      };
      return;
    }
    if (!this.recordInboundMessage(message, event.message)) {
      this.status = {
        ...this.status,
        details: {
          ...this.statusDetails("duplicate-skipped"),
          lastSkipReason: "duplicate_message",
        },
      };
      return;
    }
    if (message.conversation.kind !== "group") await this.hydrateAttachments(message);
    this.status = {
      ...this.status,
      lastInboundAt: message.timestamp,
      details: this.statusDetails("message-received"),
    };
    try {
      await this.handler?.(message);
    } catch (error) {
      this.status = {
        ...this.status,
        state: "degraded",
        lastError: error instanceof Error ? error.message : String(error),
        details: this.statusDetails("handler-failed"),
      };
    }
  }

  private async handleApprovalCardAction(event: FeishuCardActionTriggerEvent): Promise<unknown> {
    const result = await this.approvalCards.handle(event);
    if (result.type === "skipped") {
      this.recordApprovalCardSkip(result.reason);
      return result.response;
    }
    this.status = {
      ...this.status,
      lastInboundAt: result.message.timestamp,
      details: this.statusDetails("approval-card-action"),
    };
    return result.response;
  }

  private async probeBotIdentity(): Promise<FeishuProbeResult> {
    const client = this.ensureClient();
    if (!client.request) return { ok: true, appId: this.credentials.appId };
    try {
      const response = await client.request<FeishuApiResponse<{
        pingBotInfo?: {
          botID?: string;
          botName?: string;
        };
      }>>({
        method: "POST",
        url: "/open-apis/bot/v1/openclaw_bot/ping",
        data: { needBotInfo: true },
      });
      if (response.code !== undefined && response.code !== 0) {
        return {
          ok: false,
          appId: this.credentials.appId,
          error: formatFeishuApiError(response, "飞书机器人配置检查失败"),
        };
      }
      const identity: FeishuBotIdentity = {
        appId: this.credentials.appId,
        botOpenId: response.data?.pingBotInfo?.botID,
        botName: response.data?.pingBotInfo?.botName,
      };
      this.botOpenId = identity.botOpenId;
      this.botName = identity.botName;
      this.status = {
        ...this.status,
        account: this.credentials.accountId ?? DEFAULT_FEISHU_ACCOUNT_ID,
        details: this.statusDetails("probe-ok"),
      };
      return { ok: true, ...identity };
    } catch (error) {
      return {
        ok: false,
        appId: this.credentials.appId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private wsCallbacks(): FeishuWsCallbacks {
    return {
      onReady: () => {
        this.status = {
          ...this.status,
          state: "connected",
          account: this.credentials.accountId ?? DEFAULT_FEISHU_ACCOUNT_ID,
          lastError: undefined,
          details: this.statusDetails("websocket-connected"),
        };
      },
      onError: (error) => {
        this.status = {
          ...this.status,
          state: this.status.state === "connected" ? "degraded" : "failed",
          lastError: error.message,
          details: this.statusDetails("websocket-error"),
        };
      },
      onReconnecting: () => {
        this.status = {
          ...this.status,
          state: "degraded",
          details: this.statusDetails("websocket-reconnecting"),
        };
      },
      onReconnected: () => {
        this.status = {
          ...this.status,
          state: "connected",
          lastError: undefined,
          details: this.statusDetails("websocket-reconnected"),
        };
      },
    };
  }

  private ensureClient(): FeishuSdkClient {
    if (this.client) return this.client;
    const missing = missingFeishuCredentials(this.credentials);
    if (missing.length > 0) {
      throw new Error(`飞书渠道未配置: ${missing.join(", ")}`);
    }
    this.client = this.transportFactory.createClient(this.requiredCredentials());
    return this.client;
  }

  private requiredCredentials(): Required<Pick<FeishuCredentials, "appId" | "appSecret">> & FeishuCredentials {
    const appId = this.credentials.appId;
    const appSecret = this.credentials.appSecret;
    if (!appId || !appSecret) {
      throw new Error(`飞书渠道未配置: ${missingFeishuCredentials(this.credentials).join(", ")}`);
    }
    return {
      ...this.credentials,
      appId,
      appSecret,
      domain: this.credentials.domain ?? DEFAULT_FEISHU_DOMAIN,
      accountId: this.credentials.accountId ?? DEFAULT_FEISHU_ACCOUNT_ID,
    };
  }

  private recordSendResult(response: FeishuApiResponse<FeishuSentMessageData>, fallbackMessageId: string): SendResult {
    const deliveredAt = new Date(this.now()).toISOString();
    this.status = {
      ...this.status,
      lastOutboundAt: deliveredAt,
      lastError: undefined,
      details: this.statusDetails("message-sent"),
    };
    return {
      channelId: this.id,
      messageId: response.data?.message_id ?? fallbackMessageId,
      ...(response.data?.message_id ? {serverMessageId:response.data.message_id} : {}),
      deliveredAt,
      raw: response,
    };
  }

  private async addTypingReaction(messageId: string): Promise<void> {
    if (this.typingReactions.has(messageId)) return;
    const client = this.ensureClient();
    try {
      const response: FeishuApiResponse<FeishuReactionData> = await client.im.messageReaction.create({
        path: { message_id: messageId },
        data: {
          reaction_type: {
            emoji_type: FEISHU_TYPING_EMOJI_TYPE,
          },
        },
      });
      if (response.code !== undefined && response.code !== 0) {
        this.recordTypingError(new Error(formatFeishuApiError(response, "飞书 typing 表情添加失败")), "typing-add-failed");
        return;
      }
      const reactionId = response.data?.reaction_id;
      if (reactionId) this.typingReactions.set(messageId, reactionId);
    } catch (error) {
      this.recordTypingError(error, "typing-add-failed");
    }
  }

  private async removeTypingReaction(messageId: string): Promise<void> {
    const reactionId = this.typingReactions.get(messageId);
    if (!reactionId) return;
    const client = this.ensureClient();
    try {
      const response = await client.im.messageReaction.delete({
        path: {
          message_id: messageId,
          reaction_id: reactionId,
        },
      });
      if (response.code !== undefined && response.code !== 0) {
        this.recordTypingError(new Error(formatFeishuApiError(response, "飞书 typing 表情移除失败")), "typing-remove-failed");
        return;
      }
      this.typingReactions.delete(messageId);
    } catch (error) {
      this.recordTypingError(error, "typing-remove-failed");
    }
  }

  private recordSendError(error: unknown, phase: string): void {
    this.status = {
      ...this.status,
      state: this.status.state === "connected" ? "degraded" : this.status.state,
      lastError: error instanceof Error ? error.message : String(error),
      details: this.statusDetails(phase),
    };
  }

  private recordTypingError(error: unknown, phase: string): void {
    this.status = {
      ...this.status,
      details: {
        ...this.statusDetails(phase),
        lastTypingError: error instanceof Error ? error.message : String(error),
      },
    };
  }

  private recordInboundMessage(message: ChannelMessage, source: FeishuMessageReceiveEvent["message"]): boolean {
    const now = this.now();
    const relatedId = source.sync_to_chat_info?.related_message_id;
    // Either side of a sync can arrive first. Never use a related ID alone as
    // authority to suppress another sender's message, or as a reply target.
    const signature = createHash("sha256").update(JSON.stringify([
      message.routeKey, message.sender.id, source.message_type, source.content, source.parent_id,
      source.mentions?.map(({ key, id }) => [key, id]),
    ])).digest("base64url");
    let synced = false;
    for (const [id, seen] of this.seenMessages) {
      if (seen.expiresAt <= now) {
        this.seenMessages.delete(id);
      } else if (id === message.id) {
        return false;
      } else if ((id === relatedId || seen.relatedId === message.id) && seen.signature === signature) {
        synced = true;
      }
    }
    this.seenMessages.set(message.id, { expiresAt: now + this.dedupTtlMs, signature, relatedId });
    return !synced;
  }

  private recordApprovalCardSkip(reason: string): void {
    this.status = {
      ...this.status,
      details: {
        ...this.statusDetails("approval-card-skipped"),
        lastSkipReason: reason,
      },
    };
  }

  private statusDetails(phase: string): Record<string, unknown> {
    const connection = this.wsClient?.getConnectionStatus?.();
    return feishuStatusDetails({
      phase,
      sourceVersion: this.sourceVersion,
      credentials: this.credentials,
      botOpenId: this.botOpenId,
      botName: this.botName,
      groupEnabled: this.groupEnabled,
      connectionState: connection?.state,
      reconnectAttempts: connection?.reconnectAttempts,
      dedupSize: this.seenMessages.size,
    });
  }
}

class DefaultFeishuTransportFactory implements FeishuTransportFactory {
  createClient(credentials: Required<Pick<FeishuCredentials, "appId" | "appSecret">> & FeishuCredentials): FeishuSdkClient {
    return new Client({
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      appType: AppType.SelfBuild,
      domain: resolveSdkDomain(credentials.domain),
      logger: SILENT_FEISHU_SDK_LOGGER,
      loggerLevel: LoggerLevel.error,
    }) as unknown as FeishuSdkClient;
  }

  createDispatcher(credentials: FeishuCredentials): FeishuEventDispatcher {
    return new EventDispatcher({
      verificationToken: credentials.verificationToken ?? "",
      encryptKey: credentials.encryptKey ?? "",
      logger: SILENT_FEISHU_SDK_LOGGER,
      loggerLevel: LoggerLevel.error,
    }) as unknown as FeishuEventDispatcher;
  }

  createWsClient(
    credentials: Required<Pick<FeishuCredentials, "appId" | "appSecret">> & FeishuCredentials,
    callbacks: FeishuWsCallbacks,
  ): FeishuWsClient {
    return new WSClient({
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      domain: resolveSdkDomain(credentials.domain),
      logger: SILENT_FEISHU_SDK_LOGGER,
      loggerLevel: LoggerLevel.error,
      autoReconnect: true,
      source: "codex-wechat-middleware",
      onReady: callbacks.onReady,
      onError: callbacks.onError,
      onReconnecting: callbacks.onReconnecting,
      onReconnected: callbacks.onReconnected,
      handshakeTimeoutMs: 30_000,
      wsConfig: { pingTimeout: 10 },
    }) as unknown as FeishuWsClient;
  }
}

function uncertainSend(error: unknown): boolean {
  return (
    error instanceof Error &&
    /timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up|ECONNABORTED/i.test(
      `${(error as NodeJS.ErrnoException).code ?? ""} ${error.message}`,
    )
  );
}

function resolveSdkDomain(domain: string | undefined): Domain | string {
  const normalized = (domain ?? DEFAULT_FEISHU_DOMAIN).trim().toLowerCase();
  if (normalized === "feishu") return Domain.Feishu;
  if (normalized === "lark") return Domain.Lark;
  return domain ?? DEFAULT_FEISHU_DOMAIN;
}

function stringDetail(details: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = details?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isFeishuGroupMessageWithoutBotMention(message: ChannelMessage): boolean {
  if (message.conversation.kind !== "group") return false;
  const raw = message.raw as {
    chatCodex?: {
      feishu?: {
        group?: {
          mentionedBot?: boolean;
        };
      };
    };
  } | undefined;
  return raw?.chatCodex?.feishu?.group?.mentionedBot !== true;
}
