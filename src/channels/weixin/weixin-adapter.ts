import { createHash } from "node:crypto";
import type {
  ChannelAdapter,
  ChannelAttachment,
  ChannelCapabilities,
  ChannelLoginResult,
  ChannelMedia,
  ChannelMessage,
  ChannelMessageHandler,
  ChannelQuoteDiagnostics,
  ChannelStatus,
  ChannelTarget,
  ChannelToolProgress,
  SendOptions,
  SendResult,
  TextPageFormat,
} from "../../protocol/channel.js";
import type { ChannelDeliveryPolicy } from "../../protocol/delivery-policy.js";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { diagnostic } from "../../logging/runtime-events.js";
import { saveInboundMedia } from "../../bridge/inbound-media-store.js";
import { buildRouteKey, ChannelDeliveryUnknownError } from "../../protocol/channel.js";
import { FileWeixinAccountStore, normalizeWeixinAccountId, type StoredWeixinAccount, type WeixinAccountStore } from "./weixin-account-store.js";
import { WeixinContextStore } from "./weixin-context-store.js";
import { WeixinApiClient, type WeixinApiClientOptions } from "./weixin-api.js";
import { weixinMessageId } from "./weixin-json.js";
import { resolveWeixinQuote, unavailableWeixinQuoteText, weixinInlineQuoteText, weixinItemText, weixinQuoteDiagnostics, weixinReference } from "./weixin-quotes.js";
import { WeixinQuoteStore, type WeixinQuoteCachePolicy } from "./weixin-quote-store.js";
import { InboxError, WeixinInbox } from "./weixin-inbox.js";
import { textPages } from "../text-pages.js";
import { WeixinNetworkError } from "./weixin-network-error.js";
import {
  WeixinMessageItemType,
  WEIXIN_PROTOCOL_VERSION,
  WeixinMessageState,
  WeixinMessageType,
  type WeixinMessageItem,
  type WeixinMessage,
  type WeixinQrStatusResponse,
  type WeixinSendMessageRequest,
  type WeixinSendMessageResponse,
} from "./weixin-types.js";
import {
  DEFAULT_WEIXIN_CDN_BASE_URL,
  buildWeixinFileItem,
  buildWeixinImageItem,
  downloadWeixinCdnMedia,
  materializeChannelMedia,
  mediaTypeForPath,
  uploadLocalMediaToWeixin,
} from "./weixin-media.js";

export interface WeixinAdapterOptions {
  id?: string;
  sourceVersion?: string;
  accountId?: string;
  baseUrl?: string;
  botType?: string;
  stateDir?: string;
  api?: WeixinApiClient;
  apiOptions?: WeixinApiClientOptions;
  store?: WeixinAccountStore;
  cdnBaseUrl?: string;
  verifyCodeProvider?: (prompt: string) => Promise<string>;
  pollOnStart?: boolean;
  longPollTimeoutMs?: number;
  loginTimeoutMs?: number;
  loginPollIntervalMs?: number;
  outboundMinIntervalMs?: number;
  outboundMaxRetries?: number;
  outboundRetryBaseDelayMs?: number;
  outboundRequestTimeoutMs?: number;
  mediaRequestTimeoutMs?: number;
  inboundMediaRootDir?: string;
  quoteCache?: Partial<WeixinQuoteCachePolicy>;
  now?: () => number;
}

export interface WeixinLoginStartResult extends ChannelLoginResult {
  sessionKey: string;
}

interface ActiveLogin {
  sessionKey: string;
  qrcode: string;
  qrcodeUrl: string;
  currentBaseUrl: string;
  startedAt: number;
  pendingVerifyCode?: string;
}

interface CachedTypingTicket {
  ticket: string;
  expiresAt: number;
  fetchedAt: number;
}

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_BOT_TYPE = "3";
const STALE_TOKEN_ERRCODE = -14;
const TYPING_TICKET_TTL_MS = 20 * 60 * 1000;
const GETCONFIG_PROBE_INTERVAL_MS = 30_000;
const DEFAULT_OUTBOUND_MIN_INTERVAL_MS = 1200;
const DEFAULT_OUTBOUND_MAX_RETRIES = 2;
const DEFAULT_OUTBOUND_RETRY_BASE_DELAY_MS = 1500;
const DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MEDIA_REQUEST_TIMEOUT_MS = 60_000;
const WEIXIN_DELIVERY_POLICY: ChannelDeliveryPolicy = {
  sequentialApprovals: true,
  mediaReminderWindowMs: 2_000,
  taskStart: "suppress",
  progress: "commentary",
  toolProgress: "suppress",
  commandPanels: true,
  realtimeProgress: "suppress",
  persistProgressMode: true,
  turnRunId: true,
  allowedProgressModes: ["silent", "brief"],
  progressCommand: "enabled",
  defaultProgressMode: "silent",
  refreshCommands: [
    {
      command: "fff",
      description: "微信专用静默刷新命令，不发送回复",
      silent: true,
    },
  ],
};

export class WeixinAdapter implements ChannelAdapter {
  readonly retriesTextInternally = true;
  readonly id: string;
  readonly label = "Weixin Adapter";
  private readonly sourceVersion: string;
  private readonly botType: string;
  private readonly baseUrl: string;
  private readonly cdnBaseUrl: string;
  private readonly accountId?: string;
  private readonly api: WeixinApiClient;
  private readonly store: WeixinAccountStore;
  private readonly verifyCodeProvider?: (prompt: string) => Promise<string>;
  private readonly pollOnStart: boolean;
  private readonly longPollTimeoutMs: number;
  private readonly loginTimeoutMs: number;
  private readonly loginPollIntervalMs: number;
  private readonly outboundMinIntervalMs: number;
  private readonly outboundMaxRetries: number;
  private readonly outboundRetryBaseDelayMs: number;
  private readonly outboundRequestTimeoutMs: number;
  private readonly mediaRequestTimeoutMs: number;
  private readonly inboundMediaRootDir?: string;
  private readonly now: () => number;
  private handler?: ChannelMessageHandler;
  private recoveryScope?: (message: ChannelMessage) => string | undefined;

  setRecoveryScope(scope: (message: ChannelMessage) => string | undefined) {
    this.recoveryScope = scope;
  }
  private status: ChannelStatus;
  private activeLogin?: ActiveLogin;
  private abortController = new AbortController();
  private readonly progressFailures = new Map<string, number>();
  private readonly contexts: WeixinContextStore;
  private pollTask?: Promise<void>;
  private outboundQueue: Promise<void> = Promise.resolve();
  private typingQueue: Promise<void> = Promise.resolve();
  private lastOutboundSentAt = 0;
  private readonly typingTickets = new Map<string, CachedTypingTicket>();
  private readonly quoteStore?: WeixinQuoteStore;

  constructor(private readonly options: WeixinAdapterOptions = {}) {
    this.id = options.id ?? "weixin";
    this.sourceVersion = options.sourceVersion ?? WEIXIN_PROTOCOL_VERSION;
    this.botType = options.botType ?? DEFAULT_BOT_TYPE;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.cdnBaseUrl = options.cdnBaseUrl ?? DEFAULT_WEIXIN_CDN_BASE_URL;
    this.accountId = options.accountId;
    this.store = options.store ?? new FileWeixinAccountStore(options.stateDir);
    this.verifyCodeProvider = options.verifyCodeProvider;
    this.api = options.api ?? new WeixinApiClient({
      baseUrl: this.baseUrl,
      channelVersion: this.sourceVersion,
      ...options.apiOptions,
    });
    this.pollOnStart = options.pollOnStart ?? true;
    this.longPollTimeoutMs = options.longPollTimeoutMs ?? 35_000;
    this.loginTimeoutMs = options.loginTimeoutMs ?? 480_000;
    this.loginPollIntervalMs = options.loginPollIntervalMs ?? 1000;
    this.outboundMinIntervalMs = options.outboundMinIntervalMs ?? DEFAULT_OUTBOUND_MIN_INTERVAL_MS;
    this.outboundMaxRetries = options.outboundMaxRetries ?? DEFAULT_OUTBOUND_MAX_RETRIES;
    this.outboundRetryBaseDelayMs = options.outboundRetryBaseDelayMs ?? DEFAULT_OUTBOUND_RETRY_BASE_DELAY_MS;
    this.outboundRequestTimeoutMs = options.outboundRequestTimeoutMs ?? DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS;
    this.mediaRequestTimeoutMs = options.mediaRequestTimeoutMs ?? DEFAULT_MEDIA_REQUEST_TIMEOUT_MS;
    this.inboundMediaRootDir = options.inboundMediaRootDir;
    this.now = options.now ?? (() => Date.now());
    const stateDir = options.stateDir ?? (this.store instanceof FileWeixinAccountStore ? this.store.getStateDir() : undefined);
    this.contexts = new WeixinContextStore(stateDir, this.id, () => {
      this.status = { ...this.status, details: { ...this.status.details, contextCache: "unavailable" } };
      diagnostic("weixin.context_cache_failed", { channelId: this.id });
    });
    if (stateDir) this.quoteStore = new WeixinQuoteStore({
      rootDir: stateDir,
      channelId: this.id,
      policy: options.quoteCache,
      now: this.now,
      onError: () => { this.status = { ...this.status, details: { ...this.status.details, quoteCache: "unavailable" } }; },
    });
    this.status = {
      channelId: this.id,
      state: "login_required",
      details: this.statusDetails("adapter-ready"),
    };
  }

  async start(): Promise<void> {
    if (this.abortController.signal.aborted) this.abortController = new AbortController();
    const account = this.resolveAccount();
    if (!account) {
      this.status = {
        ...this.status,
        state: "login_required",
        details: this.statusDetails("missing-account"),
      };
      return;
    }
    this.status = {
      ...this.status,
      state: "connected",
      account: account.accountId,
      lastError: undefined,
      details: this.statusDetails("account-loaded"),
    };
    if (this.pollOnStart) {
      this.startPollLoop(account);
    }
  }

  async stop(): Promise<void> {
    this.abortController.abort();
    this.progressFailures.clear();
    this.contexts.clear();
    this.typingTickets.clear();
    await this.outboundQueue.catch(() => undefined);
    await this.typingQueue.catch(() => undefined);
    const account = this.resolveAccount();
    if (account) {
      try {
        await this.api.notifyStop({ token: account.token, baseUrl: account.baseUrl, timeoutMs: 10_000 });
      } catch {
        // stopping should be best effort
      }
    }
    await this.pollTask?.catch(() => undefined);
    await this.quoteStore?.close();
    this.status = { ...this.status, state: "stopped" };
  }

  async login(): Promise<ChannelLoginResult> {
    return this.startLogin();
  }

  async startLogin(): Promise<WeixinLoginStartResult> {
    const localTokenList = this.store.listAccountIds()
      .map((id) => this.store.loadAccount(id)?.token)
      .filter((token): token is string => Boolean(token))
      .slice(-10)
      .reverse();
    const qr = await this.api.startQrLogin({ botType: this.botType, localTokenList });
    const sessionKey = this.accountId ?? `login-${Date.now()}`;
    this.activeLogin = {
      sessionKey,
      qrcode: qr.qrcode,
      qrcodeUrl: qr.qrcode_img_content,
      currentBaseUrl: this.baseUrl,
      startedAt: Date.now(),
    };
    this.status = {
      ...this.status,
      state: "login_required",
      details: this.statusDetails("qr-issued"),
    };
    return {
      state: "login_required",
      message: "请用手机微信扫描二维码完成登录。",
      qrCodeText: qr.qrcode_img_content,
      sessionKey,
      details: { sessionKey },
    };
  }

  async waitLogin(sessionKey: string, timeoutMs = this.loginTimeoutMs): Promise<ChannelLoginResult> {
    if (!this.activeLogin || this.activeLogin.sessionKey !== sessionKey) {
      return { state: "login_required", message: "当前没有进行中的登录，请先执行 weixin login。" };
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let result: ChannelLoginResult | undefined;
      try {
        result = await this.pollLoginOnce(this.activeLogin, Math.max(1, Math.min(35_000, deadline - Date.now())));
      } catch (error) {
        if (!isAbortError(error)) throw error;
      }
      if (result) return result;
      await sleep(this.loginPollIntervalMs);
    }
    this.status = { ...this.status, state: "login_required", lastError: "login timeout" };
    return { state: "login_required", message: "登录超时，请重试。" };
  }

  async getStatus(): Promise<ChannelStatus> {
    return this.status;
  }

  getCapabilities(): ChannelCapabilities {
    return {
      text: true,
      media: true,
      receiveMedia: true,
      typing: true,
      direct: true,
      group: false,
      thread: false,
      login: "qr",
      messageUpdate: false,
      streamingHint: true,
    };
  }

  getDeliveryPolicy(): ChannelDeliveryPolicy {
    const mode = process.env.CHAT_CODEX_WEIXIN_PROGRESS?.trim().toLowerCase();
    return mode === "brief"
      ? { ...WEIXIN_DELIVERY_POLICY, defaultProgressMode: mode }
      : WEIXIN_DELIVERY_POLICY;
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handler = handler;
  }

  setContextTrustScope(resolve: (route: string) => string | undefined): void {
    this.contexts.setTrust(resolve);
  }

  private matchesDirectRoute(accountId: string, routeKey: string, peer: string): boolean {
    return !!peer && peer !== "unknown" && routeKey === buildRouteKey({
      channelId: this.id, accountId, conversationKind: "direct", conversationId: peer,
    });
  }

  acceptContext(message: ChannelMessage, sessionId?: string): void {
    const raw = message.raw as WeixinMessage | undefined;
    if (
      message.channelId !== this.id ||
      !message.accountId ||
      (this.accountId && this.accountId !== message.accountId) ||
      typeof raw?.context_token !== "string" || !raw.context_token.trim() ||
      raw.group_id || (raw.from_user_id && raw.from_user_id !== message.sender.id) ||
      message.conversation.kind !== "direct" ||
      message.sender.id !== message.conversation.id ||
      !this.matchesDirectRoute(message.accountId, message.routeKey, message.sender.id)
    )
      return;
    const account = this.resolveAccount(message.accountId);
    if (!account || account.accountId !== message.accountId) return;
    this.contexts.accept(account, message.routeKey, {
      token: raw.context_token, at: Date.parse(message.timestamp), messageId: message.id, sessionId,
    });
  }

  reminderIdentity(id: string) {
    if (this.accountId && this.accountId !== id) return;
    const account = this.resolveAccount(id);
    if (account?.accountId !== id || !account.token) return;
    return createHash("sha256").update(JSON.stringify([
      id, account.userId, account.baseUrl, account.savedAt, account.token,
    ])).digest("hex");
  }

  textPages(_target: ChannelTarget, text: string, ref?: string, format?: TextPageFormat) {
    return textPages(text, (s) => s.length <= 4000 && Buffer.byteLength(s) <= 4000, 4000, ref, format);
  }

  async sendText(target: ChannelTarget, text: string, options?: SendOptions): Promise<SendResult> {
    const account = this.resolveAccount(target.accountId);
    if (!account) {
      throw new Error("WeixinAdapter 未登录：请先运行 weixin login");
    }
    if (options?.scheduled) {
      if (target.accountId !== account.accountId || target.recipient.id !== target.conversation.id ||
          target.conversation.kind !== "direct" || target.channelId !== this.id ||
          !this.matchesDirectRoute(account.accountId, target.routeKey, target.recipient.id)) {
        throw new Error("定时提醒的微信账号或收件人不匹配。");
      }
      target = { ...target, context: undefined };
      options = { scheduled: options.scheduled, beforeSend: options.beforeSend };
    }
    const clientId = `codex-weixin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const body: WeixinSendMessageRequest = {
      msg: {
        from_user_id: "",
        to_user_id: target.recipient.id || target.conversation.id,
        client_id: clientId,
        message_type: WeixinMessageType.BOT,
        message_state: WeixinMessageState.FINISH,
        ...weixinMessageContext(target, options),
        item_list: text ? [{ type: WeixinMessageItemType.TEXT, text_item: { text } }] : undefined,
      },
    };
    const response = await this.sendRawMessage(account, body, target, options);
    if (response.message_id && text) await this.quoteStore?.put(account.accountId, target.conversation.id, response.message_id, text);
    const deliveredAt = new Date().toISOString();
    this.status = {
      ...this.status,
      state: "connected",
      account: account.accountId,
      lastOutboundAt: deliveredAt,
      lastError: undefined,
      details: { ...this.status.details, networkFailure: undefined },
    };
    return {
      channelId: this.id,
      messageId: clientId,
      serverMessageId: weixinMessageId(response.message_id),
      deliveredAt,
      raw: body,
    };
  }

  async sendMedia(target: ChannelTarget, media: ChannelMedia, options?: SendOptions): Promise<SendResult> {
    if (media.type !== "image" && media.type !== "file") {
      throw new Error(`WeixinAdapter 当前只支持图片和文件媒体发送: ${media.type}`);
    }
    const account = this.resolveAccount(target.accountId);
    if (!account) {
      throw new Error("WeixinAdapter 未登录：请先运行 weixin login");
    }
    const file = await materializeChannelMedia({ media, api: this.api, timeoutMs: this.mediaRequestTimeoutMs, signal: this.abortController.signal });
    try {
      return await this.sendMediaFile(target, media, file.filePath, account, options);
    } finally {
      await file.cleanup?.();
    }
  }

  private async sendMediaFile(
    target: ChannelTarget, media: ChannelMedia, filePath: string, account: StoredWeixinAccount, options?: SendOptions,
  ): Promise<SendResult> {
    const uploadMediaType = media.type === "file" ? "FILE" : mediaTypeForPath(filePath);
    if (uploadMediaType === "VIDEO") throw new Error(`WeixinAdapter 当前不支持视频媒体发送: ${filePath}`);
    const toUserId = target.recipient.id || target.conversation.id;
    const uploaded = await uploadLocalMediaToWeixin({
      api: this.api,
      token: account.token,
      filePath,
      baseUrl: account.baseUrl,
      toUserId,
      cdnBaseUrl: account.cdnBaseUrl ?? this.cdnBaseUrl,
      mediaType: uploadMediaType,
      timeoutMs: this.mediaRequestTimeoutMs,
      signal: this.abortController.signal,
    });
    const items: WeixinMessageItem[] = [];
    const caption = media.caption?.trim();
    if (caption) items.push({ type: WeixinMessageItemType.TEXT, text_item: { text: caption } });
    items.push(uploadMediaType === "IMAGE"
      ? buildWeixinImageItem(uploaded)
      : buildWeixinFileItem(uploaded, media.name ?? pathBasename(filePath)));

    const result = await this.sendItems(target, account, items, options, {
      id: "media", type: uploadMediaType === "IMAGE" ? "image" : "file",
      localPath: filePath, name: media.name ?? pathBasename(filePath), mimeType: media.mimeType,
      sizeBytes: uploaded.fileSize, downloadState: "available",
    });
    return {
      ...result,
      raw: { media, uploaded: { filekey: uploaded.filekey, fileSize: uploaded.fileSize } },
    };
  }

  async sendToolProgress(target: ChannelTarget, progress: ChannelToolProgress, options?: SendOptions): Promise<SendResult> {
    const account = this.resolveAccount(target.accountId);
    if (!account) {
      throw new Error("WeixinAdapter 未登录：请先运行 weixin login");
    }
    const now = Date.now();
    const item: WeixinMessageItem = progress.phase === "start"
      ? {
          type: WeixinMessageItemType.TOOL_CALL_START,
          create_time_ms: now,
          update_time_ms: now,
          is_completed: false,
          tool_call_start_item: {
            tool_name: progress.toolName,
            tool_call_id: progress.toolCallId,
          },
        }
      : {
          type: WeixinMessageItemType.TOOL_CALL_RESULT,
          create_time_ms: now,
          update_time_ms: now,
          is_completed: true,
          tool_call_result_item: {
            tool_name: progress.toolName,
            tool_call_id: progress.toolCallId,
            status: progress.status ?? "unknown",
          },
        };
    return this.sendItems(target, account, [item], options);
  }

  async sendTyping(target: ChannelTarget, typing: boolean, _options?: SendOptions): Promise<void> {
    const account = this.resolveAccount(target.accountId);
    if (!account) {
      throw new Error("WeixinAdapter 未登录：请先运行 weixin login");
    }
    const toUserId = target.recipient.id || target.conversation.id;
    if (!toUserId) {
      throw new Error("WeixinAdapter 无法发送 typing：缺少接收方");
    }
    this.enqueueTyping(account, target, toUserId, typing);
  }

  private enqueueTyping(account: StoredWeixinAccount, target: ChannelTarget, toUserId: string, typing: boolean): void {
    this.typingQueue = this.typingQueue
      .then(() => this.sendTypingNow(account, target, toUserId, typing))
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.status = {
          ...this.status,
          state: "degraded",
          account: account.accountId,
          lastError: message,
          details: this.statusDetails("typing-failed"),
        };
      });
  }

  private async sendTypingNow(
    account: StoredWeixinAccount,
    target: ChannelTarget,
    toUserId: string,
    typing: boolean,
  ): Promise<void> {
    const ticket = typing
      ? await this.typingTicket(account, target, toUserId, { probe: true })
      : this.cachedTypingTicket(account, target, toUserId);
    if (!ticket) return;
    await this.api.sendTyping({
      signal: this.abortController.signal,
      token: account.token,
      baseUrl: account.baseUrl,
      timeoutMs: 10_000,
      body: {
        ilink_user_id: toUserId,
        typing_ticket: ticket,
        status: typing ? 1 : 2,
      },
    });
  }

  hasMessageHandler(): boolean {
    return Boolean(this.handler);
  }

  private async pollLoginOnce(login: ActiveLogin, timeoutMs = 35_000): Promise<ChannelLoginResult | undefined> {
    const response = await this.api.getQrStatus({
      qrcode: login.qrcode,
      baseUrl: login.currentBaseUrl,
      verifyCode: login.pendingVerifyCode,
      timeoutMs,
    });
    switch (response.status) {
      case "confirmed":
        return this.finishConfirmedLogin(response);
      case "binded_redirect":
        this.activeLogin = undefined;
        this.status = { ...this.status, state: "connected", details: this.statusDetails("already-connected") };
        return { state: "connected", message: "该微信账号已经连接过，无需重复登录。" };
      case "scaned_but_redirect":
        if (response.redirect_host) {
          login.currentBaseUrl = `https://${response.redirect_host}`;
        }
        return undefined;
      case "need_verifycode":
        if (!this.verifyCodeProvider) {
          return { state: "login_required", message: "微信要求输入手机上显示的配对数字，请在支持交互的 CLI 中重新登录。" };
        }
        login.pendingVerifyCode = await this.verifyCodeProvider(
          login.pendingVerifyCode ? "配对数字不匹配，请重新输入：" : "请输入手机微信显示的配对数字：",
        );
        return undefined;
      case "expired":
      case "verify_code_blocked":
        this.activeLogin = undefined;
        this.status = { ...this.status, state: "login_required", lastError: response.status };
        return { state: "login_required", message: `登录未完成: ${response.status}` };
      default:
        return undefined;
    }
  }

  private finishConfirmedLogin(response: WeixinQrStatusResponse): ChannelLoginResult {
    if (!response.bot_token || !response.ilink_bot_id) {
      this.status = { ...this.status, state: "failed", lastError: "confirmed login missing token or account id" };
      return { state: "failed", message: "登录失败：服务端未返回 bot_token 或 ilink_bot_id。" };
    }
    const accountId = normalizeWeixinAccountId(response.ilink_bot_id);
    const account: StoredWeixinAccount = {
      accountId,
      token: response.bot_token,
      baseUrl: response.baseurl || this.baseUrl,
      cdnBaseUrl: this.cdnBaseUrl,
      userId: response.ilink_user_id,
      savedAt: new Date().toISOString(),
    };
    this.store.saveAccount(account);
    this.activeLogin = undefined;
    this.status = {
      ...this.status,
      state: "connected",
      account: account.accountId,
      lastError: undefined,
      details: this.statusDetails("login-confirmed"),
    };
    return { state: "connected", message: `微信登录完成，账号 ${account.accountId} 已保存。` };
  }

  private startPollLoop(account: StoredWeixinAccount): void {
    if (this.pollTask) return;
    this.pollTask = this.pollLoop(account, this.abortController.signal).finally(() => {
      this.pollTask = undefined;
    });
  }

  private async pollLoop(account: StoredWeixinAccount, signal: AbortSignal): Promise<void> {
    try {
      await this.api.notifyStart({ token: account.token, baseUrl: account.baseUrl, timeoutMs: 10_000 });
    } catch {
      // notifyStart is useful but not required to begin polling
    }
    const scope = (raw: WeixinMessage) => this.recoveryScope?.(weixinMessageToChannelMessage(this.id, account.accountId, raw));
    let receivedAt = performance.now();
    const consume = (raw: WeixinMessage, claim: () => void) => this.handleInbound(account, raw, claim, receivedAt);
    let inbox: WeixinInbox | undefined;
    try {
      if (this.store instanceof FileWeixinAccountStore) {
        inbox = new WeixinInbox(this.store.getStateDir(), account, this.id, this.now);
        if (inbox.interrupted) diagnostic("queue.failed", {channelId:this.id});
        await inbox.dispatch(true, signal, scope, consume);
      }
    } catch (error) {
      this.pauseInbox(error);
      return;
    }
    let getUpdatesBuf = inbox?.cursor ?? account.getUpdatesBuf ?? "";
    let longPollTimeoutMs = this.longPollTimeoutMs;
    while (!signal.aborted) {
      try {
        const response = await this.api.getUpdates({
          token: account.token,
          baseUrl: account.baseUrl,
          getUpdatesBuf,
          timeoutMs: longPollTimeoutMs,
          signal,
        });
        longPollTimeoutMs = nextLongPollTimeoutMs(longPollTimeoutMs, response.longpolling_timeout_ms);
        if (response.ret === STALE_TOKEN_ERRCODE || response.errcode === STALE_TOKEN_ERRCODE) {
          this.status = {
            ...this.status,
            state: "login_required",
            account: account.accountId,
            lastError: "weixin bot token is stale, login required",
          };
          return;
        }
        if ((response.ret ?? 0) !== 0 || (response.errcode ?? 0) !== 0) {
          throw new Error(`getupdates failed: ret=${response.ret ?? 0} errcode=${response.errcode ?? 0} ${response.errmsg ?? ""}`);
        }
        if (signal.aborted) return;
        receivedAt = performance.now();
        const next = response.get_updates_buf || getUpdatesBuf;
        if (inbox) {
          inbox.stage(next, response.msgs ?? [], scope);
          try { await inbox.dispatch(false, signal, scope, consume); }
          catch (error) { throw new InboxError(error); }
        } else {
          for (const raw of response.msgs ?? []) {
            if (signal.aborted) return;
            await this.handleInbound(account, raw, undefined, receivedAt);
          }
          if (next !== getUpdatesBuf) this.store.saveGetUpdatesBuf(account.accountId, next);
        }
        getUpdatesBuf = next;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof InboxError) { this.pauseInbox(error); return; }
        const message = error instanceof Error ? error.message : String(error);
        this.status = { ...this.status, state: "degraded", lastError: message,
          details: { ...this.status.details, ...(error instanceof WeixinNetworkError ? { networkFailure: error.failure } : {}) } };
        await delay(2000, undefined, {signal}).catch(() => undefined);
      }
    }
  }

  private pauseInbox(error: unknown) {
    diagnostic("queue.failed", { channelId: this.id, error });
    this.status = {
      ...this.status,
      state: "degraded",
      details: this.statusDetails("inbox-paused"),
      lastError: error instanceof InboxError ? error.message : "微信收件恢复中断，请核实上次任务状态。",
    };
  }

  private async handleInbound(account: StoredWeixinAccount, raw: WeixinMessage, claim?: () => void, receivedAt = performance.now()): Promise<void> {
    if (!this.handler) return;
    const message = weixinMessageToChannelMessage(this.id, account.accountId, raw);
    message.receivedAt = receivedAt;
    await this.downloadInboundAttachments(message, account);
    const serverId = weixinMessageId(raw.message_id) ?? raw.item_list?.map((item) => weixinMessageId(item.msg_id)).find(Boolean);
    if (serverId) await this.quoteStore?.put(account.accountId, message.conversation.id, serverId,
      message.text ?? (raw.item_list ?? []).map(weixinItemText).filter(Boolean).join("\n"),
      message.attachments?.filter((attachment) => attachment.caption !== "引用附件"));
    const ref = weixinReference(raw);
    const referenceId = weixinMessageId(ref?.svr_id) ?? weixinMessageId(ref?.message_item?.msg_id);
    let quoteCache: ChannelQuoteDiagnostics["cache"] = "not-needed";
    let cachedQuoteText: string | undefined;
    let missingQuoteMedia = false;
    if (ref && !weixinInlineQuoteText(ref)) {
      const lookup = referenceId ? await this.quoteStore?.lookup(account.accountId, message.conversation.id, referenceId) : undefined;
      quoteCache = !referenceId ? "missing-id" : lookup?.status ?? "not-configured";
      const cached = lookup?.status === "hit" ? lookup.record : undefined;
      cachedQuoteText = cached?.text;
      message.quotedMessage = resolveWeixinQuote(raw, cached?.text);
      if (!cached?.text && message.quotedMessage) message.quotedMessage.text = unavailableWeixinQuoteText(quoteCache);
      missingQuoteMedia = cached?.mediaExpired ?? false;
      if (cached?.mediaExpired && message.quotedMessage) message.quotedMessage.text += "\n[引用附件已过期或未保留，请重新发送附件]";
      for (const attachment of cached?.attachments ?? []) {
        try {
          // Give the active turn its own upload; quote-cache GC cannot remove it mid-task.
          const saved = await saveInboundMedia({ message, attachment, data: await fs.readFile(attachment.localPath!), owned: true, rootDir: this.inboundMediaRootDir });
          (message.attachments ??= []).push({ ...attachment, localPath: saved.localPath, mimeType: saved.mimeType ?? attachment.mimeType });
        } catch {
          missingQuoteMedia = true;
          if (message.quotedMessage) message.quotedMessage.text += "\n[引用附件无法恢复，请重新发送附件]";
        }
      }
    }
    if (ref && message.quotedMessage) {
      const attachments = message.attachments?.filter((attachment) => attachment.caption === "引用附件") ?? [];
      const media = missingQuoteMedia || attachments.some((attachment) => attachment.downloadState !== "available")
        ? "unavailable" : attachments.length ? "available" : "none";
      message.quoteDiagnostics = weixinQuoteDiagnostics(raw, message.quotedMessage, quoteCache, media, cachedQuoteText);
    }
    this.status = {
      ...this.status,
      state: "connected",
      account: account.accountId,
      lastInboundAt: message.timestamp,
      lastError: undefined,
      details: { ...this.status.details, networkFailure: undefined },
    };
    if (this.abortController.signal.aborted) return;
    claim?.();
    await this.handler(message);
  }

  private async sendItems(
    target: ChannelTarget,
    account: StoredWeixinAccount,
    items: WeixinMessageItem[],
    options?: SendOptions,
    sourceMedia?: ChannelAttachment,
  ): Promise<SendResult> {
    let lastClientId = "";
    let serverMessageId: string | undefined;
    let lastBody: WeixinSendMessageRequest | undefined;
    for (const item of items) {
      lastClientId = `codex-weixin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const body: WeixinSendMessageRequest = {
        msg: {
          from_user_id: "",
          to_user_id: target.recipient.id || target.conversation.id,
          client_id: lastClientId,
          message_type: WeixinMessageType.BOT,
          message_state: WeixinMessageState.FINISH,
          ...weixinMessageContext(target, options),
          item_list: [item],
        },
      };
      const response = await this.sendRawMessage(account, body, target, options);
      serverMessageId = weixinMessageId(response.message_id);
      const itemText = weixinItemText(item);
      if (serverMessageId && itemText) await this.quoteStore?.put(account.accountId, target.conversation.id, serverMessageId, itemText,
        item.type !== WeixinMessageItemType.TEXT && sourceMedia ? [sourceMedia] : []);
      lastBody = body;
    }
    const deliveredAt = new Date().toISOString();
    this.status = {
      ...this.status,
      state: "connected",
      account: account.accountId,
      lastOutboundAt: deliveredAt,
      lastError: undefined,
      details: { ...this.status.details, networkFailure: undefined },
    };
    return {
      channelId: this.id,
      messageId: lastClientId,
      serverMessageId,
      deliveredAt,
      raw: lastBody,
    };
  }

  private resolveAccount(accountId = this.accountId): StoredWeixinAccount | undefined {
    if (accountId) return this.store.loadAccount(normalizeWeixinAccountId(accountId));
    return this.store.getDefaultAccount();
  }

  private async typingTicket(
    account: StoredWeixinAccount,
    target: ChannelTarget,
    toUserId: string,
    options: { probe?: boolean } = {},
  ): Promise<string> {
    const contextToken = typeof target.context?.contextToken === "string" ? target.context.contextToken : undefined;
    const cacheKey = [account.accountId, toUserId, contextToken ?? ""].join(":");
    const cached = this.typingTickets.get(cacheKey);
    const now = this.now();
    if (cached && cached.expiresAt > now) {
      if (!options.probe || now - cached.fetchedAt < GETCONFIG_PROBE_INTERVAL_MS) {
        return cached.ticket;
      }
    }
    const config = await this.api.getConfig({
      signal: this.abortController.signal,
      token: account.token,
      baseUrl: account.baseUrl,
      timeoutMs: 10_000,
      body: {
        ilink_user_id: toUserId,
        context_token: contextToken,
      },
    });
    const ticket = config.typing_ticket?.trim();
    if (!ticket) {
      throw new Error("getconfig response missing typing_ticket");
    }
    const fetchedAt = this.now();
    this.typingTickets.set(cacheKey, {
      ticket,
      fetchedAt,
      expiresAt: fetchedAt + TYPING_TICKET_TTL_MS,
    });
    return ticket;
  }

  private cachedTypingTicket(account: StoredWeixinAccount, target: ChannelTarget, toUserId: string): string | undefined {
    const contextToken = typeof target.context?.contextToken === "string" ? target.context.contextToken : undefined;
    const cacheKey = [account.accountId, toUserId, contextToken ?? ""].join(":");
    const cached = this.typingTickets.get(cacheKey);
    if (cached && cached.expiresAt > this.now()) return cached.ticket;
    return undefined;
  }

  private async sendRawMessage(
    account: StoredWeixinAccount,
    body: WeixinSendMessageRequest,
    target: ChannelTarget,
    options?: SendOptions,
  ): Promise<WeixinSendMessageResponse> {
    const signal = this.abortController.signal;
    const msg = body.msg;
    const kind = msg?.item_list?.[0]?.type;
    const progress = kind === WeixinMessageItemType.TOOL_CALL_START || kind === WeixinMessageItemType.TOOL_CALL_RESULT;
    const key = progress && msg?.run_id ? JSON.stringify([account.accountId, target.routeKey, msg.run_id]) : undefined;
    try {
      return await this.enqueueOutbound(async () => {
        signal.throwIfAborted();
        if (key && (this.progressFailures.get(key) ?? 0) >= 3) {
          diagnostic("progress.suppressed", { channelId: this.id, route: target.routeKey });
          throw new Error("当前任务已停止发送工具进度");
        }
        try {
          const result = await this.sendMessageWithRetry(account, body, target, signal, progress, options);
          if (key) this.progressFailures.delete(key);
          return result;
        } catch (error) {
          if (key && !signal.aborted) {
            this.progressFailures.set(key, (this.progressFailures.get(key) ?? 0) + 1);
            if (this.progressFailures.size > 256) this.progressFailures.delete(this.progressFailures.keys().next().value!);
          }
          throw error;
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status = {
        ...this.status,
        state: "degraded",
        account: account.accountId,
        lastError: message,
        details: {
          ...this.status.details,
          ...(error instanceof WeixinNetworkError
            ? { networkFailure: error.failure }
            : error instanceof ChannelDeliveryUnknownError && error.cause instanceof WeixinNetworkError
              ? { networkFailure: error.cause.failure }
              : {}),
        },
      };
      throw error;
    }
  }

  private async sendMessageWithRetry(
    account: StoredWeixinAccount,
    body: WeixinSendMessageRequest,
    target: ChannelTarget,
    signal: AbortSignal,
    progress: boolean,
    options?: SendOptions,
  ): Promise<WeixinSendMessageResponse> {
    const lookupContext = target.channelId === this.id && target.conversation.kind === "direct" &&
      target.recipient.id === target.conversation.id &&
      this.matchesDirectRoute(account.accountId, target.routeKey, target.recipient.id);
    // Best-effort progress must not hold approvals or the final reply behind retries.
    const retries = progress || options?.scheduled ? 0 : Math.max(0, Math.min(2, this.outboundMaxRetries));
    let previousContext: string | undefined;
    let contextRejected = false;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const waitMs = this.outboundMinIntervalMs - (Date.now() - this.lastOutboundSentAt);
      if (waitMs > 0) await delay(waitMs, undefined, { signal });
      options?.beforeSend?.();
      const fresh = lookupContext ? this.contexts.get(account, target.routeKey) : undefined;
      const boundSession = stringContextValue(target, "sessionId");
      const usable = fresh && (!fresh.sessionId || !boundSession || fresh.sessionId === boundSession);
      const token = usable ? fresh.token : body.msg?.context_token;
      const omit = attempt === retries && contextRejected && previousContext === token;
      const request = body.msg ? { ...body, msg: { ...body.msg, context_token: omit ? undefined : token } } : body;
      try {
        if (!options?.scheduled) diagnostic("delivery.attempt", { channelId: this.id, route: target.routeKey, attempt: attempt + 1 });
        return await this.api.sendMessage({
          token: account.token,
          baseUrl: account.baseUrl,
          body: request,
          timeoutMs: progress ? Math.min(4000, this.outboundRequestTimeoutMs) : this.outboundRequestTimeoutMs,
          signal,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          isAbortError(error) ||
          error instanceof SyntaxError ||
          error instanceof WeixinNetworkError ||
          message.includes("empty response body")
        ) {
          if (!options?.scheduled) diagnostic("delivery.unknown", { channelId: this.id, route: target.routeKey, error });
          throw new ChannelDeliveryUnknownError(error);
        }
        if (signal.aborted || attempt >= retries || !isRetryableSendMessageError(error)) throw error;
        contextRejected = !!token && isContextTokenFallbackSendError(error);
        previousContext = token;
        const delayMs = retryDelayMs(this.outboundRetryBaseDelayMs, attempt);
        if (delayMs > 0) await delay(delayMs, undefined, { signal });
      } finally {
        this.lastOutboundSentAt = Date.now();
      }
    }
  }

  private enqueueOutbound<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.outboundQueue.then(operation);
    this.outboundQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private statusDetails(phase: string): Record<string, unknown> {
    return {
      source: "@tencent-weixin/openclaw-weixin",
      sourceVersion: this.sourceVersion,
      phase,
      runtime: "codex-wechat-middleware",
      outboundMinIntervalMs: this.outboundMinIntervalMs,
      outboundMaxRetries: this.outboundMaxRetries,
      outboundRequestTimeoutMs: this.outboundRequestTimeoutMs,
      mediaRequestTimeoutMs: this.mediaRequestTimeoutMs,
    };
  }

  private async downloadInboundAttachments(message: ChannelMessage, account: StoredWeixinAccount): Promise<void> {
    if (!message.attachments || message.attachments.length === 0) return;
    const nextAttachments: ChannelAttachment[] = [];
    for (const attachment of message.attachments) {
      nextAttachments.push(await this.downloadInboundAttachment(message, attachment, account));
    }
    message.attachments = nextAttachments;
  }

  private async downloadInboundAttachment(
    message: ChannelMessage,
    attachment: ChannelAttachment,
    account: StoredWeixinAccount,
  ): Promise<ChannelAttachment> {
    const raw = attachment.raw && typeof attachment.raw === "object" ? attachment.raw as WeixinInboundAttachmentRaw : undefined;
    if (!raw?.media && !raw?.fallbackUrl) {
      return {
        ...attachment,
        downloadState: "unsupported",
        error: "weixin media missing download metadata",
      };
    }
    try {
      const downloaded = await downloadWeixinCdnMedia({
        api: this.api,
        media: raw.media,
        aesKey: raw.aesKey,
        fallbackUrl: raw.fallbackUrl,
        cdnBaseUrl: account.cdnBaseUrl ?? this.cdnBaseUrl,
        timeoutMs: this.mediaRequestTimeoutMs,
        signal: this.abortController.signal,
      });
      this.abortController.signal.throwIfAborted();
      const saved = await saveInboundMedia({
        message,
        attachment: {
          ...attachment,
          mimeType: attachment.mimeType ?? downloaded.contentType,
        },
        data: downloaded.body,
        owned: true,
        rootDir: this.inboundMediaRootDir,
      });
      return {
        ...attachment,
        mimeType: saved.mimeType ?? attachment.mimeType ?? downloaded.contentType,
        sizeBytes: attachment.sizeBytes ?? saved.sizeBytes,
        localPath: saved.localPath,
        url: downloaded.url,
        downloadState: "available",
        error: undefined,
      };
    } catch (error) {
      if (this.abortController.signal.aborted) throw error;
      return {
        ...attachment,
        downloadState: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function isRetryableSendMessageError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bret=(-1|-2)\b/.test(message)
    || /errcode=(45009|45011|45047|45048)\b/.test(message)
    || /\b(429|500|502|503|504)\b/.test(message)
    || /rate.?limit|too many/i.test(message);
}

function isContextTokenFallbackSendError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bret=-2\b/.test(message);
}

function weixinMessageContext(target: ChannelTarget, options?: SendOptions): Pick<WeixinMessage, "context_token" | "run_id"> {
  const contextToken = stringContextValue(target, "contextToken");
  const runId = options?.correlationId ?? stringContextValue(target, "runId");
  return {
    ...(contextToken ? { context_token: contextToken } : {}),
    ...(runId ? { run_id: runId } : {}),
  };
}

function stringContextValue(target: ChannelTarget, key: string): string | undefined {
  const value = target.context?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function retryDelayMs(baseDelayMs: number, attempt: number): number {
  if (baseDelayMs <= 0) return 0;
  return baseDelayMs * (2 ** attempt);
}

function nextLongPollTimeoutMs(currentTimeoutMs: number, serverTimeoutMs: number | undefined): number {
  return typeof serverTimeoutMs === "number" && Number.isFinite(serverTimeoutMs) && serverTimeoutMs > 0
    ? serverTimeoutMs
    : currentTimeoutMs;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function weixinMessageToChannelMessage(channelId: string, accountId: string, raw: WeixinMessage): ChannelMessage {
  const senderId = raw.from_user_id || "unknown";
  const conversationKind = raw.group_id ? "group" : "direct";
  const conversationId = raw.group_id || senderId;
  return {
    id: weixinMessageId(raw.message_id) ?? raw.item_list?.map((item) => weixinMessageId(item.msg_id)).find(Boolean)
      ?? raw.client_id ?? String(raw.seq ?? `weixin-${Date.now()}`),
    routeKey: buildRouteKey({
      channelId,
      accountId,
      conversationKind,
      conversationId,
    }),
    channelId,
    accountId,
    sender: { id: senderId },
    conversation: { id: conversationId, kind: conversationKind },
    text: textFromWeixinMessage(raw),
    quotedMessage: resolveWeixinQuote(raw),
    attachments: attachmentsFromWeixinMessage(raw),
    timestamp: new Date(raw.create_time_ms ?? Date.now()).toISOString(),
    raw,
  };
}

function textFromWeixinMessage(raw: WeixinMessage): string | undefined {
  for (const item of raw.item_list ?? []) {
    if (item.type === WeixinMessageItemType.TEXT && item.text_item?.text) {
      return item.text_item.text;
    }
    if (item.type === WeixinMessageItemType.VOICE && item.voice_item?.text) {
      return item.voice_item.text;
    }
  }
  return undefined;
}

interface WeixinInboundAttachmentRaw {
  media?: NonNullable<WeixinMessageItem["image_item"]>["media"] | NonNullable<WeixinMessageItem["file_item"]>["media"];
  aesKey?: string;
  fallbackUrl?: string;
}

function attachmentsFromWeixinMessage(raw: WeixinMessage): ChannelAttachment[] | undefined {
  const attachments: ChannelAttachment[] = [];
  const items = (raw.item_list ?? []).flatMap((item) => [
    { item, quoted: false },
    ...(item.ref_msg?.message_item ? [{ item: item.ref_msg.message_item, quoted: true }] : []),
  ]);
  for (const [index, { item, quoted }] of items.entries()) {
    const prefix = quoted ? "quote-" : "";
    const caption = quoted ? "引用附件" : undefined;
    if (item.type === WeixinMessageItemType.IMAGE && item.image_item) {
      const attachmentId = prefix + String(item.msg_id ?? `image-${index}`);
      attachments.push({
        id: attachmentId,
        type: "image",
        caption,
        name: `weixin-image-${attachmentId}`,
        sizeBytes: firstPositiveNumber(item.image_item.hd_size, item.image_item.mid_size, item.image_item.thumb_size),
        url: item.image_item.media?.full_url ?? item.image_item.url,
        raw: {
          media: item.image_item.media,
          aesKey: item.image_item.aeskey ? Buffer.from(item.image_item.aeskey, "hex").toString("base64") : item.image_item.media?.aes_key,
          fallbackUrl: item.image_item.url,
        } satisfies WeixinInboundAttachmentRaw,
      });
    } else if (item.type === WeixinMessageItemType.FILE && item.file_item) {
      const attachmentId = prefix + String(item.msg_id ?? item.file_item.file_name ?? `file-${index}`);
      attachments.push({
        id: attachmentId,
        type: "file",
        caption,
        name: item.file_item.file_name ?? `weixin-file-${attachmentId}`,
        sizeBytes: parseOptionalInteger(item.file_item.len),
        url: item.file_item.media?.full_url,
        raw: {
          media: item.file_item.media,
          aesKey: item.file_item.media?.aes_key,
        } satisfies WeixinInboundAttachmentRaw,
      });
    } else if (item.type === WeixinMessageItemType.VIDEO && item.video_item?.media) {
      attachments.push({
        id: `${prefix}${item.msg_id ?? `video-${index}`}`, type: "file", caption,
        name: "weixin-video.mp4", mimeType: "video/mp4", sizeBytes: item.video_item.video_size,
        raw: { media: item.video_item.media, aesKey: item.video_item.media.aes_key } satisfies WeixinInboundAttachmentRaw,
      });
    } else if (item.type === WeixinMessageItemType.VOICE && item.voice_item?.media && !item.voice_item.text) {
      attachments.push({
        id: `${prefix}${item.msg_id ?? `voice-${index}`}`, type: "file", caption,
        name: "weixin-voice.silk", mimeType: "audio/silk",
        raw: { media: item.voice_item.media, aesKey: item.voice_item.media.aes_key } satisfies WeixinInboundAttachmentRaw,
      });
    }
  }
  return attachments.length > 0 ? attachments : undefined;
}

function firstPositiveNumber(...values: Array<number | undefined>): number | undefined {
  return values.find((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
}

function parseOptionalInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pathBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts.at(-1) || "file";
}
