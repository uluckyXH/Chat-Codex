import type { CodexAdapter, CodexCollaborationMode, CodexSession } from "../codex/types.js";
import type { ChannelMessage, ChannelTarget } from "../protocol/channel.js";
import { pendingBindingOwnerRouteKey } from "../state/memory-state-store.js";
import type { MemoryStateStore } from "../state/memory-state-store.js";
import type { SessionContextSnapshotObservedBy } from "../state/persistent-state-types.js";
import type {
  BindSessionResult,
  InitialRouteBinding,
  SessionCwdSelectionState,
  SessionListItem,
  SessionSelectionState,
  UnboundRoutePolicy,
} from "./bridge-types.js";
import { ROUTE_BUSY_MUTATION_REJECT_TEXT } from "./bridge-types.js";
import { formatAppConversationTitle } from "./app-conversation.js";
import {
  formatCollaborationModeForStatus,
  isCancelSessionSelectionText,
  ownerConflictError,
  ownerConflictText,
} from "./formatters.js";
import type { BridgeDelivery } from "./delivery.js";
import {
  buildSessionDirectories,
  formatSessionDirectoryPage,
  formatSessionDirectoryScope,
  paginateSessionDirectories,
  sessionDirectoryKey,
} from "./session-directory.js";
import {
  SESSION_LIST_PAGE_SIZE,
  buildSessionList,
  formatSessionListPage,
  pageNumberFromText,
  paginateSessionList,
  sessionListStateExpired,
  sessionPageAction,
} from "./session-list.js";

export interface BridgeSessionFlowOptions {
  onBinding?(routeKey: string, sessionId: string): number;
  codex: CodexAdapter;
  state: MemoryStateStore;
  delivery: BridgeDelivery;
  cwd: string;
  initialRouteBinding?: InitialRouteBinding;
  unboundRoutePolicy: UnboundRoutePolicy;
  isRouteExecutionBusy(routeKey: string): Promise<boolean>;
  applyStoredSessionRunPolicy(sessionId: string): void;
  collaborationModeForRoute(routeKey: string, sessionId?: string): CodexCollaborationMode;
  hasRouteCollaborationMode(routeKey: string): boolean;
  applyRouteCollaborationModeToSession(routeKey: string, sessionId: string): void;
  syncRouteCollaborationModeFromSession(routeKey: string, sessionId: string): CodexCollaborationMode;
  recordSessionContextSnapshot?(sessionId: string, observedBy: SessionContextSnapshotObservedBy): void | Promise<void>;
}

export interface EnsureSessionOptions {
  recordResumeSnapshot?: boolean;
  onFreshResume?(session: CodexSession): void;
  onStaleBindingCleared?(info: StaleCodexSessionBindingInfo): void | Promise<void>;
}

export interface StaleCodexSessionBindingInfo {
  routeKey: string;
  sessionId: string;
}

export class StaleCodexSessionBindingError extends Error {
  readonly routeKey: string;
  readonly sessionId: string;

  constructor(info: StaleCodexSessionBindingInfo) {
    super(`Codex 会话已失效，无法恢复: ${info.sessionId}`);
    this.name = "StaleCodexSessionBindingError";
    this.routeKey = info.routeKey;
    this.sessionId = info.sessionId;
  }
}

export class BridgeSessionFlow {
  private readonly codex: CodexAdapter;
  private readonly state: MemoryStateStore;
  private readonly delivery: BridgeDelivery;
  private readonly cwd: string;
  private readonly unboundRoutePolicy: UnboundRoutePolicy;
  private readonly isRouteExecutionBusy: BridgeSessionFlowOptions["isRouteExecutionBusy"];
  private readonly applyStoredSessionRunPolicy: BridgeSessionFlowOptions["applyStoredSessionRunPolicy"];
  private readonly collaborationModeForRoute: BridgeSessionFlowOptions["collaborationModeForRoute"];
  private readonly hasRouteCollaborationMode: BridgeSessionFlowOptions["hasRouteCollaborationMode"];
  private readonly applyRouteCollaborationModeToSession: BridgeSessionFlowOptions["applyRouteCollaborationModeToSession"];
  private readonly syncRouteCollaborationModeFromSession: BridgeSessionFlowOptions["syncRouteCollaborationModeFromSession"];
  private readonly recordSessionContextSnapshot?: BridgeSessionFlowOptions["recordSessionContextSnapshot"];
  private readonly selections = new Map<string, SessionSelectionState>();
  private readonly displayedPages = new Map<string, {
    actor: string; sessionId?: string; createdAt: number; items: SessionListItem[];
  }>();
  private readonly cwdSelections = new Map<string, SessionCwdSelectionState>();
  private pendingInitialRouteBinding?: InitialRouteBinding;
  private pendingInitialRouteKey?: string;

  constructor(private readonly options: BridgeSessionFlowOptions) {
    this.codex = options.codex;
    this.state = options.state;
    this.delivery = options.delivery;
    this.cwd = options.cwd;
    this.pendingInitialRouteBinding = options.initialRouteBinding;
    this.unboundRoutePolicy = options.unboundRoutePolicy;
    this.isRouteExecutionBusy = options.isRouteExecutionBusy;
    this.applyStoredSessionRunPolicy = options.applyStoredSessionRunPolicy;
    this.collaborationModeForRoute = options.collaborationModeForRoute;
    this.hasRouteCollaborationMode = options.hasRouteCollaborationMode;
    this.applyRouteCollaborationModeToSession = options.applyRouteCollaborationModeToSession;
    this.syncRouteCollaborationModeFromSession = options.syncRouteCollaborationModeFromSession;
    this.recordSessionContextSnapshot = options.recordSessionContextSnapshot;
  }

  hasSessionSelection(routeKey: string): boolean {
    return this.selections.has(routeKey);
  }

  hasSessionCwdSelection(routeKey: string): boolean {
    return this.cwdSelections.has(routeKey);
  }

  pendingInitialBindingForStatus(): InitialRouteBinding | undefined {
    return this.pendingInitialRouteBinding;
  }

  cancelSessionSelection(routeKey: string): boolean {
    this.displayedPages.delete(routeKey);
    const cancelledSelection = this.selections.delete(routeKey);
    const cancelledCwdSelection = this.cwdSelections.delete(routeKey);
    return cancelledSelection || cancelledCwdSelection;
  }

  rememberSessionPage(message: ChannelMessage, items: SessionListItem[], sessionId?: string) {
    this.cancelSessionSelection(message.routeKey);
    if (items.length && sessionId === this.state.getBinding(message.routeKey)?.sessionId) {
      this.displayedPages.set(message.routeKey, { actor: message.sender.id, sessionId, createdAt: Date.now(), items });
    }
  }

  private bindingNotice(routeKey: string, sessionId: string): string {
    this.displayedPages.delete(routeKey);
    const count = this.options.onBinding?.(routeKey, sessionId) ?? 0;
    return count ? `\n已清除旧会话的 ${count} 个暂存附件，未发送到当前会话。` : "";
  }

  async createNewSession(message: ChannelMessage, target: ChannelTarget): Promise<CodexSession> {
    const session = await this.codex.startSession({
      routeKey: message.routeKey,
      cwd: this.cwd,
      title: `channel:${message.routeKey}`,
    });
    this.state.bindSession(message.routeKey, session);
    const notice = this.bindingNotice(message.routeKey, session.id);
    this.applyStoredSessionRunPolicy(session.id);
    this.selections.delete(message.routeKey);
    this.cwdSelections.delete(message.routeKey);
    this.clearPendingInitialRouteBindingIfApplies(message);
    this.applyRouteCollaborationModeToSession(message.routeKey, session.id);
    await this.recordSnapshot(session.id, "bind");
    await this.delivery.sendText(target, [
      "已创建新 Codex 会话",
      `Session: ${session.id}`,
      `Cwd: ${session.cwd}`,
      "Status: idle",
      `Mode: ${this.collaborationModeForRoute(message.routeKey, session.id)}${notice}`,
    ].join("\n"));
    return session;
  }

  async createNewAppChatSession(
    message: ChannelMessage,
    target: ChannelTarget,
    options: { firstPrompt?: string } = {},
  ): Promise<CodexSession> {
    const title = formatAppConversationTitle(message, target);
    const session = await this.codex.startSession({
      routeKey: message.routeKey,
      cwd: this.cwd,
      title,
    });
    this.state.bindSession(message.routeKey, session);
    const notice = this.bindingNotice(message.routeKey, session.id);
    this.applyStoredSessionRunPolicy(session.id);
    this.selections.delete(message.routeKey);
    this.cwdSelections.delete(message.routeKey);
    this.clearPendingInitialRouteBindingIfApplies(message);
    this.applyRouteCollaborationModeToSession(message.routeKey, session.id);
    await this.recordSnapshot(session.id, "bind");
    const titleSync = await this.syncAppConversationTitle(session.id, title);
    const previewSync = await this.syncAppConversationPreview(session.id, options.firstPrompt || title);
    await this.delivery.sendText(target, this.newAppChatSessionText(session, title, titleSync, previewSync, Boolean(options.firstPrompt)) + notice);
    return session;
  }

  async ensureSession(message: ChannelMessage, options: EnsureSessionOptions = {}): Promise<CodexSession> {
    const binding = this.state.getBinding(message.routeKey);
    if (binding) {
      const stored = this.state.getSession(binding.sessionId);
      if (stored) return stored.session;
      let session: CodexSession;
      try {
        session = await this.codex.resumeSession(binding.sessionId, options.onFreshResume);
      } catch (error) {
        if (!isMissingCodexThreadError(error)) throw error;
        this.state.unbindSession(message.routeKey);
        if (this.unboundRoutePolicy === "ask" && !this.shouldConsumePendingInitialRouteBinding(message)) {
          throw new StaleCodexSessionBindingError({
            routeKey: message.routeKey,
            sessionId: binding.sessionId,
          });
        }
        await options.onStaleBindingCleared?.({
          routeKey: message.routeKey,
          sessionId: binding.sessionId,
        });
        if (this.shouldConsumePendingInitialRouteBinding(message)) {
          return await this.consumePendingInitialRouteBinding(message, options);
        }
        return await this.createSessionForRoute(message);
      }
      const activated = this.state.activateOwnedSession(message.routeKey, session);
      if (!activated.ok) {
        throw new Error(`Codex session is owned by another route: ${activated.owner?.ownerRouteKey ?? "unknown"}`);
      }
      this.applyStoredSessionRunPolicy(session.id);
      if (options.recordResumeSnapshot ?? true) {
        await this.recordSnapshot(session.id, "resume");
      }
      return session;
    }
    if (this.shouldConsumePendingInitialRouteBinding(message)) {
      return await this.consumePendingInitialRouteBinding(message, options);
    }
    return await this.createSessionForRoute(message);
  }

  async resumeOrUseSession(
    message: ChannelMessage,
    target: ChannelTarget,
    sessionRef: string | undefined,
  ): Promise<void> {
    if (!sessionRef) {
      await this.beginSessionSelection(message, target);
      return;
    }
    const choiceIndex = pageNumberFromText(sessionRef);
    if (choiceIndex !== undefined) {
      if (this.hasSessionSelection(message.routeKey)) return this.handleSessionSelectionReply(message, target, sessionRef);
      if (this.hasSessionCwdSelection(message.routeKey)) return this.handleSessionCwdSelectionReply(message, target, sessionRef);
      const page = this.displayedPages.get(message.routeKey);
      const choice = page?.items[choiceIndex - 1];
      if (!page || page.actor !== message.sender.id || sessionListStateExpired(page.createdAt) ||
          this.state.getBinding(message.routeKey)?.sessionId !== page.sessionId || !choice?.selectable) {
        await this.beginSessionSelection(message, target, "本页编号无效、已过期或不可切换。当前会话未变，请重新选择。");
        return;
      }
      const result = await this.bindSessionById(message, target, choice.id);
      if (!result.ok) await this.delivery.sendText(target, result.message + "\n当前会话未变，发 /resume 重新选择。");
      return;
    }

    const result = await this.bindSessionById(message, target, sessionRef);
    if (result.ok) return;
    if (result.reason === "owner_conflict") {
      await this.delivery.sendText(target, result.message);
      return;
    }
    await this.beginSessionSelection(message, target, `没有找到 session \`${sessionRef}\`，请从下面选择。`);
  }

  async beginSessionCwdSelection(
    message: ChannelMessage,
    target: ChannelTarget,
  ): Promise<void> {
    let items: SessionListItem[];
    try {
      items = await buildSessionList({
        state: this.state,
        codex: this.codex,
        routeKey: message.routeKey,
        scope: "selectable",
      });
    } catch (error) {
      await this.delivery.sendText(target, `读取 Codex 会话目录失败: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const directories = buildSessionDirectories(items);
    const selection: SessionCwdSelectionState = {
      notice: this.codex.getSessionListStatus?.()?.notice,
      stage: "cwd",
      items,
      directories,
      directoryPage: 1,
      sessions: [],
      sessionPage: 1,
      pageSize: SESSION_LIST_PAGE_SIZE,
      createdAt: Date.now(),
    };
    this.cancelSessionSelection(message.routeKey);
    if (directories.length) this.cwdSelections.set(message.routeKey, selection);
    await this.delivery.sendText(target, this.sessionDirectoryText(selection));
  }

  async handleSessionSelectionReply(
    message: ChannelMessage,
    target: ChannelTarget,
    text: string,
  ): Promise<void> {
    const selection = this.selections.get(message.routeKey);
    if (!selection) return;
    if (isCancelSessionSelectionText(text)) {
      this.selections.delete(message.routeKey);
      await this.delivery.sendText(target, "已退出切换会话。");
      return;
    }
    if (sessionListStateExpired(selection.createdAt)) {
      this.selections.delete(message.routeKey);
      await this.delivery.sendText(target, "会话选择已过期，请重新发送 `/resume` 或 `/use`。");
      return;
    }
    const action = sessionPageAction(text);
    if (action) {
      selection.page += action === "next" ? 1 : -1;
      selection.createdAt = Date.now();
      await this.showSessionSelection(target, selection);
      return;
    }
    const choiceIndex = pageNumberFromText(text);
    if (choiceIndex === undefined) {
      await this.delivery.sendText(target, [
        "正在切换 Codex 会话。",
        "请直接回复当前页列表编号，例如 1；回复 `n` 下一页，`p` 上一页；回复“取消”退出。",
      ].join("\n"));
      return;
    }
    if (await this.isRouteExecutionBusy(message.routeKey)) {
      await this.delivery.sendText(target, ROUTE_BUSY_MUTATION_REJECT_TEXT);
      return;
    }
    const page = paginateSessionList(selection.items, "selectable", selection.page, selection.pageSize);
    const choice = page.items[choiceIndex - 1];
    if (!choice) {
      await this.delivery.sendText(target, this.sessionSelectionText(selection, `没有第 ${choiceIndex} 项，请重新选择。`));
      return;
    }
    const result = await this.bindSessionById(message, target, choice.id);
    if (!result.ok) await this.delivery.sendText(target, result.message);
  }

  async handleSessionCwdSelectionReply(
    message: ChannelMessage,
    target: ChannelTarget,
    text: string,
  ): Promise<void> {
    const selection = this.cwdSelections.get(message.routeKey);
    if (!selection) return;
    if (isCancelSessionSelectionText(text)) {
      this.cwdSelections.delete(message.routeKey);
      await this.delivery.sendText(target, "已退出会话目录浏览。");
      return;
    }
    if (sessionListStateExpired(selection.createdAt)) {
      this.cwdSelections.delete(message.routeKey);
      await this.delivery.sendText(target, "会话目录选择已过期，请重新发送 `/sessions cwd`。");
      return;
    }
    const action = sessionPageAction(text);
    if (action) {
      if (selection.stage === "cwd") {
        selection.directoryPage += action === "next" ? 1 : -1;
        selection.createdAt = Date.now();
        await this.delivery.sendText(target, this.sessionDirectoryText(selection));
        return;
      }
      selection.sessionPage += action === "next" ? 1 : -1;
      selection.createdAt = Date.now();
      await this.delivery.sendText(target, this.cwdSessionSelectionText(selection));
      return;
    }
    const choiceIndex = pageNumberFromText(text);
    if (choiceIndex === undefined) {
      await this.delivery.sendText(target, selection.stage === "cwd"
        ? "正在按工作目录浏览 Codex 会话。请直接回复目录编号，例如 1；回复 `n` 下一页，`p` 上一页；回复“取消”退出。"
        : "正在选择目录下的 Codex 会话。请直接回复当前页 session 编号，例如 1；回复 `n` 下一页，`p` 上一页；回复“取消”退出。");
      return;
    }
    if (selection.stage === "cwd") {
      const page = paginateSessionDirectories(selection.directories, selection.directoryPage, selection.pageSize);
      selection.directoryPage = page.page;
      const directory = page.items[choiceIndex - 1];
      if (!directory) {
        await this.delivery.sendText(target, this.sessionDirectoryText(selection, `没有第 ${choiceIndex} 个目录，请重新选择。`));
        return;
      }
      selection.stage = "session";
      selection.selectedCwd = directory.cwd;
      selection.sessions = selection.items.filter((item) => sessionDirectoryKey(item.cwd) === directory.key);
      selection.sessionPage = 1;
      selection.createdAt = Date.now();
      await this.delivery.sendText(target, this.cwdSessionSelectionText(selection));
      return;
    }
    if (await this.isRouteExecutionBusy(message.routeKey)) {
      await this.delivery.sendText(target, ROUTE_BUSY_MUTATION_REJECT_TEXT);
      return;
    }
    const page = paginateSessionList(selection.sessions, "selectable", selection.sessionPage, selection.pageSize);
    selection.sessionPage = page.page;
    const choice = page.items[choiceIndex - 1];
    if (!choice) {
      await this.delivery.sendText(target, this.cwdSessionSelectionText(selection, `没有第 ${choiceIndex} 项，请重新选择。`));
      return;
    }
    if (!choice.selectable) {
      await this.delivery.sendText(target, this.cwdSessionSelectionText(selection, choice.unavailableReason ?? "该 session 当前不可切换。"));
      return;
    }
    const result = await this.bindSessionById(message, target, choice.id);
    if (!result.ok) await this.delivery.sendText(target, result.message);
  }

  shouldAskBeforeBindingSession(message: ChannelMessage): boolean {
    return this.unboundRoutePolicy === "ask"
      && !this.state.getBinding(message.routeKey)
      && !this.shouldConsumePendingInitialRouteBinding(message);
  }

  unboundRoutePromptText(message: ChannelMessage): string {
    return [
      "当前聊天还没有绑定 Codex 会话。",
      "请先发送 /new 创建新会话，或发送 /resume 进入会话选择。",
      `Route: ${message.routeKey}`,
    ].join("\n");
  }

  shouldConsumePendingInitialRouteBinding(message: ChannelMessage): boolean {
    if (this.state.getPendingBindingForMessage(message)) return true;
    return Boolean(
      this.pendingInitialRouteBinding
      && message.conversation.kind === "direct"
      && (!this.pendingInitialRouteKey || this.pendingInitialRouteKey === message.routeKey),
    );
  }

  claimPendingInitialRouteBindingRoute(message: ChannelMessage): void {
    if (!this.pendingInitialRouteBinding) return;
    if (this.pendingInitialRouteKey) return;
    if (message.conversation.kind !== "direct") return;
    if (this.state.getBinding(message.routeKey)) return;
    this.pendingInitialRouteKey = message.routeKey;
  }

  private async bindSessionById(
    message: ChannelMessage,
    target: ChannelTarget,
    sessionId: string,
  ): Promise<BindSessionResult> {
    const claim = this.state.claimSessionOwner(message.routeKey, sessionId);
    if (!claim.ok) {
      return { ok: false, reason: "owner_conflict", message: ownerConflictText(sessionId, claim.owner.ownerRouteKey) };
    }
    try {
      const session = await this.codex.resumeSession(sessionId);
      const activated = this.state.activateOwnedSession(message.routeKey, session);
      if (!activated.ok) {
        if (claim.newlyClaimed) this.state.rollbackSessionOwnerClaim(message.routeKey, sessionId);
        return { ok: false, reason: "owner_conflict", message: ownerConflictText(sessionId, activated.owner?.ownerRouteKey ?? "unknown") };
      }
      const notice = this.bindingNotice(message.routeKey, session.id);
      const mode = this.syncRouteCollaborationModeFromSession(message.routeKey, session.id);
      this.applyStoredSessionRunPolicy(session.id);
      await this.recordSnapshot(session.id, "bind");
      this.selections.delete(message.routeKey);
      this.cwdSelections.delete(message.routeKey);
      this.clearPendingInitialRouteBindingIfApplies(message);
      await this.delivery.sendText(target, [
        "已绑定 Codex 会话",
        `- 当前会话: \`${session.id}\``,
        `- 工作目录: \`${session.cwd}\``,
        `- 协作模式: ${formatCollaborationModeForStatus(mode)}${notice}`,
      ].join("\n"));
      return { ok: true };
    } catch (error) {
      if (claim.newlyClaimed) this.state.rollbackSessionOwnerClaim(message.routeKey, sessionId);
      return { ok: false, reason: "resume_failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async syncAppConversationTitle(
    sessionId: string,
    title: string,
  ): Promise<{ type: "synced" } | { type: "unsupported" } | { type: "failed"; message: string }> {
    if (!this.codex.setSessionTitle) return { type: "unsupported" };
    try {
      await this.codex.setSessionTitle(sessionId, title);
      return { type: "synced" };
    } catch (error) {
      return { type: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async syncAppConversationPreview(
    sessionId: string,
    preview: string,
  ): Promise<{ type: "synced" } | { type: "unsupported" } | { type: "failed"; message: string }> {
    if (!this.codex.setSessionPreview) return { type: "unsupported" };
    try {
      await this.codex.setSessionPreview(sessionId, preview);
      return { type: "synced" };
    } catch (error) {
      return { type: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async recordSnapshot(sessionId: string, observedBy: SessionContextSnapshotObservedBy): Promise<void> {
    await this.recordSessionContextSnapshot?.(sessionId, observedBy);
  }

  private newAppChatSessionText(
    session: CodexSession,
    title: string,
    titleSync: { type: "synced" } | { type: "unsupported" } | { type: "failed"; message: string },
    previewSync: { type: "synced" } | { type: "unsupported" } | { type: "failed"; message: string },
    hasFirstPrompt: boolean,
  ): string {
    const lines = [
      titleSync.type === "unsupported"
        ? "已创建 Codex session，但当前 Codex adapter 不支持同步 App 对话标题。"
        : "已创建 Codex App 对话",
      "",
      `Session: ${session.id}`,
      `标题: ${title}`,
      `工作目录: ${session.cwd}`,
    ];
    if (titleSync.type === "failed") {
      lines.push("", `标题同步失败: ${titleSync.message}`);
    }
    if (previewSync.type === "failed") {
      lines.push("", `App 列表 preview 同步失败: ${previewSync.message}`);
    }
    if (previewSync.type === "unsupported") {
      lines.push("", "当前 Codex adapter 不支持同步 App 列表 preview，空会话可能不会立刻出现在 Codex App 对话列表中。");
    }
    lines.push(
      "",
      hasFirstPrompt
        ? "正在把后续文本作为这个对话的第一条任务执行。"
        : "已写入 Codex preview，空对话也应能进入 Codex App 对话列表。",
      "如果 Codex App 已添加这个工作目录，会在 App 的对话列表中显示。",
    );
    return lines.join("\n");
  }

  private async consumePendingInitialRouteBinding(
    message: ChannelMessage,
    options: EnsureSessionOptions = {},
  ): Promise<CodexSession> {
    const persisted = this.state.consumePendingBindingForMessage(message);
    const pending = persisted?.binding ?? this.pendingInitialRouteBinding;
    this.pendingInitialRouteBinding = undefined;
    this.pendingInitialRouteKey = undefined;
    if (!pending || pending.type === "new") {
      return await this.createSessionForRoute(message, { recordBindSnapshot: false });
    }

    const sessionId = pending.sessionId;
    const pendingOwnerRouteKey = persisted ? pendingBindingOwnerRouteKey(persisted.id) : undefined;
    const existingOwner = this.state.getSessionOwner(sessionId);
    const claim = persisted && pendingOwnerRouteKey && existingOwner?.ownerRouteKey === pendingOwnerRouteKey
      ? this.state.transferSessionOwner(pendingOwnerRouteKey, message.routeKey, sessionId)
      : this.state.claimSessionOwner(message.routeKey, sessionId);
    if (!claim.ok) throw ownerConflictError(sessionId, claim.owner?.ownerRouteKey ?? "unknown");
    let session: CodexSession;
    try {
      session = await this.codex.resumeSession(sessionId, options.onFreshResume);
    } catch (error) {
      if ("newlyClaimed" in claim && claim.newlyClaimed) this.state.rollbackSessionOwnerClaim(message.routeKey, sessionId);
      if (isMissingCodexThreadError(error)) {
        this.state.rollbackSessionOwnerClaim(message.routeKey, sessionId);
        if (this.unboundRoutePolicy === "ask") {
          throw new StaleCodexSessionBindingError({
            routeKey: message.routeKey,
            sessionId,
          });
        }
        await options.onStaleBindingCleared?.({
          routeKey: message.routeKey,
          sessionId,
        });
        return await this.createSessionForRoute(message);
      }
      throw error;
    }
    const activated = this.state.activateOwnedSession(message.routeKey, session);
    if (!activated.ok) {
      if ("newlyClaimed" in claim && claim.newlyClaimed) this.state.rollbackSessionOwnerClaim(message.routeKey, sessionId);
      throw ownerConflictError(sessionId, activated.owner?.ownerRouteKey ?? "unknown");
    }
    if (this.hasRouteCollaborationMode(message.routeKey)) {
      this.applyRouteCollaborationModeToSession(message.routeKey, session.id);
    } else {
      this.syncRouteCollaborationModeFromSession(message.routeKey, session.id);
    }
    this.applyStoredSessionRunPolicy(session.id);
    return session;
  }

  private async createSessionForRoute(
    message: ChannelMessage,
    options: { recordBindSnapshot?: boolean } = {},
  ): Promise<CodexSession> {
    const session = await this.codex.startSession({
      routeKey: message.routeKey,
      cwd: this.cwd,
      title: `channel:${message.routeKey}`,
    });
    this.state.bindSession(message.routeKey, session);
    this.applyStoredSessionRunPolicy(session.id);
    this.selections.delete(message.routeKey);
    this.cwdSelections.delete(message.routeKey);
    this.applyRouteCollaborationModeToSession(message.routeKey, session.id);
    if (options.recordBindSnapshot ?? true) {
      await this.recordSnapshot(session.id, "bind");
    }
    return session;
  }

  private clearPendingInitialRouteBindingIfApplies(message: ChannelMessage): void {
    this.state.clearPendingBindingForMessage(message);
    if (this.shouldConsumePendingInitialRouteBinding(message)) {
      this.pendingInitialRouteBinding = undefined;
      this.pendingInitialRouteKey = undefined;
    }
  }

  private async beginSessionSelection(
    message: ChannelMessage,
    target: ChannelTarget,
    intro?: string,
  ): Promise<void> {
    let items: SessionListItem[];
    try {
      items = await buildSessionList({
        state: this.state,
        codex: this.codex,
        routeKey: message.routeKey,
        scope: "selectable",
      });
    } catch (error) {
      await this.delivery.sendText(target, `读取 Codex 会话列表失败: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const hiddenUnavailableCount = items.filter((item) => !item.selectable).length;
    const selectableItems = items.filter((item) => item.selectable);
    if (selectableItems.length === 0) {
      this.cancelSessionSelection(message.routeKey);
      await this.delivery.sendText(target, [
        intro,
        "没有可切换的 Codex 会话。",
        "可发送 /new 创建新会话。",
      ].filter(Boolean).join("\n"));
      return;
    }
    const selection: SessionSelectionState = {
      notice: this.codex.getSessionListStatus?.()?.notice,
      items: selectableItems,
      page: 1,
      pageSize: SESSION_LIST_PAGE_SIZE,
      createdAt: Date.now(),
      hiddenUnavailableCount,
    };
    this.cancelSessionSelection(message.routeKey);
    this.selections.set(message.routeKey, selection);
    await this.showSessionSelection(target, selection, intro);
  }

  private async showSessionSelection(target: ChannelTarget, selection: SessionSelectionState, intro?: string) {
    const body = this.sessionSelectionText(selection, intro);
    const page = paginateSessionList(selection.items, "selectable", selection.page, selection.pageSize);
    await this.delivery.sendControls(target, "选择会话", body, [
      ...page.items.map((item, i) => ({
        label: `${i + 1} · ${(item.title || item.id).slice(0, 24)}`,
        command: "resume" as const,
        args: [item.id],
      })),
      ...(page.page > 1 ? [{ label: "上一页", command: "page" as const, args: ["prev"] }] : []),
      ...(page.page < page.totalPages ? [{ label: "下一页", command: "page" as const, args: ["next"] }] : []),
      { label: "取消切换", command: "cancel" },
    ]);
  }

  private sessionSelectionText(selection: SessionSelectionState, intro?: string): string {
    const page = paginateSessionList(selection.items, "selectable", selection.page, selection.pageSize);
    selection.page = page.page;
    return formatSessionListPage(page, {
      notice: selection.notice,
      title: "切换 Codex 会话",
      scopeLabel: "可切换会话",
      emptyText: "没有可切换的 Codex 会话。",
      selectionMode: true,
      hiddenUnavailableCount: selection.hiddenUnavailableCount,
      intro,
    });
  }

  private sessionDirectoryText(selection: SessionCwdSelectionState, intro?: string): string {
    const page = paginateSessionDirectories(selection.directories, selection.directoryPage, selection.pageSize);
    selection.directoryPage = page.page;
    return formatSessionDirectoryPage(page, { intro: [intro, selection.notice].filter(Boolean).join("\n") || undefined });
  }

  private cwdSessionSelectionText(selection: SessionCwdSelectionState, intro?: string): string {
    const page = paginateSessionList(selection.sessions, "selectable", selection.sessionPage, selection.pageSize);
    selection.sessionPage = page.page;
    return formatSessionListPage(page, {
      notice: selection.notice,
      title: "目录下 Codex 会话",
      scopeLabel: formatSessionDirectoryScope(selection.selectedCwd),
      emptyText: "该目录下没有 Codex 会话。",
      selectionMode: true,
      intro,
    });
  }
}

export function isMissingCodexThreadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bno rollout found for (?:thread|conversation) id\b/i.test(message)
    || /\bThreadNotFound\b/.test(message);
}
