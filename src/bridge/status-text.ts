import { approvalSummary } from "./approval-target.js";
import type { ApprovalManager } from "../approvals/approval-manager.js";
import type { CodexRunPolicyStatus } from "../codex/codex-cli.js";
import type {
  CodexAdapter,
  CodexCollaborationMode,
  CodexCwdDiagnostic,
  CodexModelOption,
  CodexModelPolicy,
  CodexProgressKind,
  CodexRunPolicy,
  CodexSessionModelInfo,
  CodexSessionStatus,
} from "../codex/types.js";
import type { ChannelRegistry } from "../channels/registry.js";
import type { ChannelMessage, ChannelPanel } from "../protocol/channel.js";
import { contextMeter, panel, section } from "./command-panels.js";
import type { ChannelDeliveryPolicy } from "../protocol/delivery-policy.js";
import type { MemoryStateStore } from "../state/memory-state-store.js";
import type { ContextRefreshEffectivePolicy } from "../context-refresh/types.js";
import { formatContextRefreshEffectivePolicyForUser } from "../context-refresh/types.js";
import { formatElapsedDurationSince } from "../time/display-time.js";
import type { CompactState, InitialRouteBinding, ProgressDeliveryMode, SessionListScope, SessionListState } from "./bridge-types.js";
import {
  formatApprovalSupport,
  formatChannelStateForStatus,
  formatCodexStatus,
  formatCollaborationModeForStatus,
  formatContextUsageLines,
  formatConversationContext,
  formatGoalStatusLines,
  formatModelInfo,
  formatModelInfoForStatus,
  formatModelOptionLine,
  formatModelPolicy,
  formatModelPolicyForStatus,
  formatPeerContext,
  formatPendingApprovalStatus,
  formatProgressLabelForStatus,
  formatProgressModeForStatus,
  formatRunPolicyForStatus,
  truncateForChannel,
  formatUnboundSessionForStatus,
} from "./formatters.js";
import { commentaryCommands, formatProgressModeChoices, isProgressModeAllowedByPolicy } from "./progress-modes.js";
import {
  buildSessionList,
  formatSessionListPage,
  pageNumberFromText,
  paginateSessionList,
  sessionListStateExpired,
  sessionPageAction,
} from "./session-list.js";
import { sessionDetailText as buildSessionDetailText } from "./session-detail.js";

export interface BridgeStatusTextOptions {
  channels: ChannelRegistry;
  codex: CodexAdapter;
  state: MemoryStateStore;
  approvals: ApprovalManager;
  routeQueueLength(routeKey: string): number;
  deliveryPolicyFor(message: ChannelMessage | undefined): ChannelDeliveryPolicy;
  shouldConsumePendingInitialRouteBinding(message: ChannelMessage): boolean;
  pendingInitialRouteBinding(): InitialRouteBinding | undefined;
  isRouteBusy(routeKey: string): boolean;
  routeSteerPendingCount(routeKey: string): number;
  questionOverview?(routeKey: string): string | undefined;
  pendingMediaCount(routeKey: string): number;
  compactStateForRoute(routeKey: string): CompactState;
  collaborationModeForRoute(routeKey: string, sessionId?: string): CodexCollaborationMode;
  progressModeFor(routeKey: string): ProgressDeliveryMode;
  contextRefreshFor(routeKey: string): ContextRefreshEffectivePolicy;
  runPolicyStatus(sessionId?: string): CodexRunPolicyStatus | undefined;
}

export class BridgeStatusText {
  private readonly channels: ChannelRegistry;
  private readonly codex: CodexAdapter;
  private readonly state: MemoryStateStore;
  private readonly approvals: ApprovalManager;
  private readonly routeQueueLength: BridgeStatusTextOptions["routeQueueLength"];
  private readonly deliveryPolicyFor: BridgeStatusTextOptions["deliveryPolicyFor"];
  private readonly shouldConsumePendingInitialRouteBinding: BridgeStatusTextOptions["shouldConsumePendingInitialRouteBinding"];
  private readonly pendingInitialRouteBinding: BridgeStatusTextOptions["pendingInitialRouteBinding"];
  private readonly isRouteBusy: BridgeStatusTextOptions["isRouteBusy"];
  private readonly routeSteerPendingCount: BridgeStatusTextOptions["routeSteerPendingCount"];
  private readonly questionOverview?: BridgeStatusTextOptions["questionOverview"];
  private readonly pendingMediaCount: BridgeStatusTextOptions["pendingMediaCount"];
  private readonly compactStateForRoute: BridgeStatusTextOptions["compactStateForRoute"];
  private readonly collaborationModeForRoute: BridgeStatusTextOptions["collaborationModeForRoute"];
  private readonly progressModeFor: BridgeStatusTextOptions["progressModeFor"];
  private readonly contextRefreshFor: BridgeStatusTextOptions["contextRefreshFor"];
  private readonly runPolicyStatus: BridgeStatusTextOptions["runPolicyStatus"];
  private readonly sessionListStates = new Map<string, SessionListState>();

  constructor(options: BridgeStatusTextOptions) {
    this.channels = options.channels;
    this.codex = options.codex;
    this.state = options.state;
    this.approvals = options.approvals;
    this.routeQueueLength = options.routeQueueLength;
    this.deliveryPolicyFor = options.deliveryPolicyFor;
    this.shouldConsumePendingInitialRouteBinding = options.shouldConsumePendingInitialRouteBinding;
    this.pendingInitialRouteBinding = options.pendingInitialRouteBinding;
    this.isRouteBusy = options.isRouteBusy;
    this.routeSteerPendingCount = options.routeSteerPendingCount;
    this.questionOverview = options.questionOverview;
    this.pendingMediaCount = options.pendingMediaCount;
    this.compactStateForRoute = options.compactStateForRoute;
    this.collaborationModeForRoute = options.collaborationModeForRoute;
    this.progressModeFor = options.progressModeFor;
    this.contextRefreshFor = options.contextRefreshFor;
    this.runPolicyStatus = options.runPolicyStatus;
  }

  private async collectStatus(message: ChannelMessage) {
    const routeKey = message.routeKey;
    const channelStatus = await this.channels.getStatus(message.channelId);
    const binding = this.state.getBinding(routeKey);
    const pendingInitialBinding = !binding
      ? this.state.getPendingBindingForMessage(message)?.binding
        ?? (this.shouldConsumePendingInitialRouteBinding(message) ? this.pendingInitialRouteBinding() : undefined)
      : undefined;
    const localSession = binding ? this.state.getSession(binding.sessionId) : undefined;
    const adapterStatus: CodexSessionStatus = binding
      ? await this.codex.getStatus(binding.sessionId)
      : { type: "unknown", detail: "no active session" };
    const statusFromAdapterOrLocal: CodexSessionStatus = adapterStatus.type === "unknown" && localSession
      ? localSession.status
      : adapterStatus;
    const local = localSession?.status;
    const waiting = local?.type === "waiting_input" || local?.type === "waiting_approval";
    const sessionStatus = withLocalStartedAt(
      waiting && statusFromAdapterOrLocal.type === "running" ? local : statusFromAdapterOrLocal,
      local,
    );
    const environments = sessionStatus.effectiveSettings?.environmentIds;
    const connection = this.codex.getProtocolStatus?.().connection;
    const cwdDiagnostic = sessionStatus.cwdDiagnostic ?? this.codex.getCwdDiagnostic?.(binding?.sessionId);
    const approvals = this.approvals.open(routeKey);
    const compactState = this.compactStateForRoute(routeKey);
    const compactRunning = compactState.type === "running";
    const workerRunning = this.isRouteBusy(routeKey) || compactRunning;
    const queueLength = this.routeQueueLength(routeKey);
    const steerPendingCount = this.routeSteerPendingCount(routeKey);
    const mediaCount = this.pendingMediaCount(routeKey);
    const policyStatus = this.runPolicyStatus(binding?.sessionId);
    const policy = policyStatus?.policy ?? this.codex.getRunPolicy?.(binding?.sessionId);
    const modelPolicy = this.codex.getModelPolicy?.(binding?.sessionId);
    const deliveryPolicy = this.deliveryPolicyFor(message);
    const goal = binding && this.codex.getGoal
      ? await this.codex.getGoal(binding.sessionId).catch(() => undefined)
      : undefined;
    const sessionTitle = formatSessionTitleForStatus(localSession?.session.title);
    const connectionLabel = connection && ({
      idle: "未连接", connecting: "连接中", ready: "就绪", failed: "失败，下一次请求会重新连接",
    })[connection];
    const collaboration = formatCollaborationModeForStatus(this.collaborationModeForRoute(routeKey, binding?.sessionId));
    const refresh = formatContextRefreshEffectivePolicyForUser(this.contextRefreshFor(routeKey));
    const recent = binding ? this.state.listRecentCodexNotifications(binding.sessionId) : [];
    return {
      message,
      routeKey, channelStatus, binding, pendingInitialBinding, localSession, sessionStatus, environments,
      connectionLabel, cwdDiagnostic, approvals, compactState, compactRunning, workerRunning, queueLength,
      steerPendingCount, mediaCount, policyStatus, policy, modelPolicy, deliveryPolicy, goal, sessionTitle,
      collaboration, refresh, recent,
    };
  }

  async statusText(message: ChannelMessage, full = false): Promise<string | ChannelPanel> {
    const snapshot = await this.collectStatus(message);
    return snapshot.deliveryPolicy.commandPanels ? this.statusPanel(snapshot, full) : this.diagnosticText(snapshot);
  }

  private statusPanel(snapshot: StatusSnapshot, full: boolean): ChannelPanel {
    const {
      message,
      routeKey, channelStatus, binding, pendingInitialBinding, localSession, sessionStatus, environments,
      connectionLabel, cwdDiagnostic, approvals, compactState, compactRunning, workerRunning, queueLength,
      steerPendingCount, mediaCount, policyStatus, policy, modelPolicy, deliveryPolicy, goal, sessionTitle,
      collaboration, refresh, recent,
    } = snapshot;
    const headline = statusHeadline(snapshot);
    const active = isActiveCodexStatus(sessionStatus.type);
    const elapsed = active && "startedAt" in sessionStatus && sessionStatus.startedAt
      ? formatElapsedDurationSince(sessionStatus.startedAt) : undefined;
    const group = message.groupPolicy === "feishu";
    const progress = this.progressLabel(routeKey, deliveryPolicy);
    const model = sessionStatus.model;
    const channel = formatChannelStateForStatus(channelStatus.state);
    const goalLines = goal ? formatGoalStatusLines(goal).map(plainStatusLine) : [];
    const currentApproval = approvals[0];
    const serial = currentApproval?.presentation?.sequential;
    const blocked = currentApproval?.status === "uncertain" || currentApproval?.presentation?.phase === "unknown";
    const error = "error" in sessionStatus ? sessionStatus.error : undefined;
    const task = "task" in sessionStatus ? sessionStatus.task : undefined;
    return panel(
      [headline, elapsed, queueLength > 0 && `排队 ${queueLength} 条`].filter(Boolean).join(" · "),
      section("当前任务",
        full && !approvals.length && Boolean(binding) && "detail" in sessionStatus && sessionStatus.detail,
        task && truncateForChannel(task.replace(/\s+/g, " "), 90),
        error && truncateForChannel(error, full ? 600 : 120),
        serial && currentApproval && `当前审批  ${approvalSummary(currentApproval)}`,
        serial && approvals.length > 1 && `后面还有 ${approvals.length - 1} 项，看到下一条提示再回复。`,
        blocked && "审批待核实，请在本机 Codex 查看，暂勿重复操作。",
        !serial && approvals.length > 0 && `待审批  ${approvals.map(item => item.approvalKey).join("、")}`,
        !blocked && approvals.length > 0 && (group ? "请按群内审批消息核对编号和权限。" : "请在原审批消息中核对操作和可选项。"),
        this.questionOverview?.(routeKey) ?? (sessionStatus.type === "waiting_input" && !group && "/q  重看待答问题"),
        !binding && (group ? "请在本机确认群聊绑定。" : pendingInitialBinding
          ? plainStatusLine(formatUnboundSessionForStatus(pendingInitialBinding))
          : "发任务开始，或用 /resume 选择已有会话。"),
        compactState.type === "confirming" && "/compact confirm  开始压缩    /cancel  取消",
        compactRunning && "等待压缩完成，期间不能取消。",
        steerPendingCount > 0 && `待投递补充  ${steerPendingCount} 条`,
        mediaCount > 0 && `待处理附件  ${mediaCount} 个`,
        workerRunning && !compactRunning && Boolean(binding) && "/stop  终止当前任务"),
      section("审批详情", ...(full && !group && !blocked && (serial || approvals.length === 1) && currentApproval?.status === "pending"
        ? formatPendingApprovalStatus(currentApproval, "chat") : [])),
      section("当前会话",
        binding && (sessionTitle || `会话  ${binding.sessionId.slice(0, 8)}`),
        model?.model && `模型  ${model.model}${model.reasoningEffort ? ` · ${model.reasoningEffort}` : ""}`,
        contextMeter(sessionStatus.context),
        ...goalLines.slice(0, 1)),
      section("运行设置",
        `模式  ${collaboration}`,
        `进度  ${progress}`,
        policy && `权限  ${plainStatusLine(formatRunPolicyForStatus(policy))}`,
        `刷新  ${refresh}`),
      section("连接与提醒",
        `${channelStatus.channelId} · ${channel}`,
        connectionLabel && `Codex  ${connectionLabel}`,
        channelStatus.lastError && `最近错误  ${truncateForChannel(channelStatus.lastError, full ? 600 : 120)}`,
        ...recent.slice(full ? 0 : -1).map((item) => `${formatNotificationKindForStatus(item.kind)}  ${truncateForChannel(item.text.split(/\r?\n/)[0] || item.method, 96)}`)),
      section("会话详情",
        full && binding && `会话 ID  ${binding.sessionId}`,
        full && "turnId" in sessionStatus && sessionStatus.turnId && `轮次 ID  ${sessionStatus.turnId}`,
        full && binding && `目录  ${localSession?.session.cwd ?? "未知"}`,
        full && model && `当前模型  ${plainStatusLine(formatModelInfoForStatus(model))}`,
        full && modelPolicy && Boolean(modelPolicy.model || modelPolicy.reasoningEffort || modelPolicy.serviceTier) && `模型覆盖  ${plainStatusLine(formatModelPolicyForStatus(modelPolicy))}`,
        full && environments !== undefined && `执行环境  ${environments === null ? "服务端未提供" : environments.join("、") || "未选择"}`,
        full && policyStatus && !policyStatus.interactiveApprovals && "审批需在本机处理。",
        ...(full ? formatCwdDiagnosticLines(cwdDiagnostic).map(plainStatusLine) : [])),
      section("详细用量", ...(full && binding ? [...formatContextUsageLines(sessionStatus.context).map(plainStatusLine), ...goalLines.slice(1)] : [])),
      section("快捷操作", full ? "/status  返回概览" : "/status full  查看详情和用量", !group && "/help  常用命令"),
    );
  }

  private diagnosticText(snapshot: StatusSnapshot): string {
    const {
      routeKey, channelStatus, binding, pendingInitialBinding, localSession, sessionStatus, environments,
      connectionLabel, cwdDiagnostic, approvals, compactState, compactRunning, workerRunning, queueLength,
      steerPendingCount, mediaCount, policyStatus, policy, modelPolicy, deliveryPolicy, goal, sessionTitle,
      collaboration, refresh, recent,
    } = snapshot;
    const sessionLines = [
      `- 当前会话: ${binding ? `\`${binding.sessionId}\`` : formatUnboundSessionForStatus(pendingInitialBinding)}`,
      binding && sessionTitle ? `- 会话标题: ${sessionTitle}` : undefined,
      `- 运行状态: ${formatCodexStatus(sessionStatus)}`,
      connectionLabel ? `- Codex 连接: ${connectionLabel}` : undefined,
      `- 当前模型: ${formatModelInfoForStatus(sessionStatus.model)}`,
      environments !== undefined ? `- 执行环境: ${environments === null ? "服务端未提供" : environments.length ? environments.join("、") : "未选择"}` : undefined,
      ...formatContextUsageLines(sessionStatus.context),
      binding ? `- 工作目录: \`${localSession?.session.cwd ?? "未知"}\`` : undefined,
      ...formatCwdDiagnosticLines(cwdDiagnostic),
    ];
    const runtimeLines = [
      `- 处理状态: ${workerRunning ? "正在处理" : "空闲"}`,
      formatCurrentTurnDurationLine(sessionStatus),
      queueLength > 0 ? `- 排队消息: \`${queueLength}\`` : undefined,
      steerPendingCount > 0 ? `- 待投递补充消息: \`${steerPendingCount}\`` : undefined,
      mediaCount > 0 ? `- 待处理附件: \`${mediaCount}\`` : undefined,
      ...formatCompactStatusLines(compactState),
      `- 协作模式: ${collaboration}`,
      `- 上下文刷新: ${refresh}`,
      ...formatGoalStatusLines(goal),
      approvals.length > 0 ? `- 待审批: \`${approvals.length}\`` : undefined,
      ...formatPendingApprovalStatus(approvals.length === 1 ? approvals[0] : undefined),
      this.progressStatusLine(routeKey, deliveryPolicy),
      modelPolicy ? `- 模型覆盖: ${formatModelPolicyForStatus(modelPolicy)}` : undefined,
      policy ? `- 权限模式: ${formatRunPolicyForStatus(policy)}` : undefined,
      policyStatus && !policyStatus.interactiveApprovals ? `- 审批入口: ${formatApprovalSupport(policyStatus)}` : undefined,
      ...formatRecentNotificationLines(recent),
      compactRunning ? "- 可用操作: 等待上下文压缩完成；当前不支持中途取消 /compact" : undefined,
      workerRunning && binding && !compactRunning ? "- 可用操作: 发送 `/stop` 终止当前任务" : undefined,
    ];
    const channelLines = [
      `- 渠道: \`${channelStatus.channelId}\``,
      `- 连接状态: ${formatChannelStateForStatus(channelStatus.state)}`,
      channelStatus.lastError ? `- 最近错误: ${channelStatus.lastError}` : undefined,
    ];
    return [
      "**Codex 状态**",
      "",
      ...formatStatusSection("会话", sessionLines),
      ...formatStatusSection("运行", runtimeLines),
      ...formatStatusSection("渠道", channelLines),
    ].join("\n");
  }

  async sessionsText(message: ChannelMessage, args: string[] = [], commandName = "sessions") {
    const request = parseSessionListRequest(commandName, args);
    const stateKey = sessionListStateKey(JSON.stringify([message.routeKey, message.sender.id]), request.scope);
    const existing = this.sessionListStates.get(stateKey);
    const reusableState = request.action && existing?.scope === request.scope && !sessionListStateExpired(existing.createdAt)
      ? existing
      : undefined;
    const items = reusableState
      ? reusableState.items
      : await buildSessionList({
        state: this.state,
        codex: this.codex,
        routeKey: message.routeKey,
        scope: request.scope,
      });
    const basePage = reusableState?.page ?? 1;
    const notice = reusableState ? reusableState.notice : this.codex.getSessionListStatus?.()?.notice;
    const requestedPage = request.action
      ? basePage + (request.action === "next" ? 1 : -1)
      : request.page ?? 1;
    const page = paginateSessionList(items, request.scope, requestedPage);
    const delivered = () => this.sessionListStates.set(stateKey, {
      scope: request.scope,
      page: page.page,
      pageSize: page.pageSize,
      createdAt: Date.now(),
      items,
      notice,
    });
    const text = formatSessionListPage(page, {
      notice,
      title: "Codex 会话",
      scopeLabel: request.scope === "all" ? "全部可发现" : "当前聊天",
      emptyText: request.scope === "all"
        ? "未发现 Codex 历史会话。发送 `/new` 创建新会话。"
        : "当前聊天暂无 Codex 会话。发送 `/new` 创建新会话，或发送 `/resume` 进入会话选择。",
      pageCommand: request.scope === "all" ? "/sessions all" : "/sessions",
    });
    return { text, page, delivered };
  }

  async sessionDetailText(message: ChannelMessage, sessionId: string): Promise<string> {
    return buildSessionDetailText({
      state: this.state,
      codex: this.codex,
      message,
      sessionId,
    });
  }

  whoamiText(message: ChannelMessage): string {
    return [
      "**当前通道身份**",
      `- Route: \`${message.routeKey}\``,
      `- Channel: \`${message.channelId}\``,
      `- Account: \`${message.accountId ?? "default"}\``,
      `- Conversation: \`${formatConversationContext(message.conversation.kind, message.conversation.id, message.conversation.displayName)}\``,
      `- Sender: \`${formatPeerContext(message.sender.id, message.sender.displayName)}\``,
    ].join("\n");
  }

  async debugText(message: ChannelMessage): Promise<string> {
    const status = this.diagnosticText(await this.collectStatus(message));
    const capabilities = this.channels.getCapabilities(message.channelId);
    const sessions = this.state.listSessions(message.routeKey);
    return [
      status,
      "",
      "Capabilities:",
      JSON.stringify(capabilities, null, 2),
      ...(this.codex.getCapabilities ? ["Codex middleware capabilities:", JSON.stringify(this.codex.getCapabilities(), null, 2)] : []),
      ...(this.codex.getProtocolStatus ? ["Codex protocol (handshake is not feature validation):", JSON.stringify(this.codex.getProtocolStatus(), null, 2)] : []),
      "",
      `Local sessions: ${sessions.length}`,
    ].join("\n");
  }

  helpText(message?: ChannelMessage): string {
    const deliveryPolicy = this.deliveryPolicyFor(message);
    const modes = this.runPolicyStatus(message && this.state.getBinding(message.routeKey)?.sessionId)?.supportedPermissionModes;
    const permissions = (modes ?? ["approval", "approve-for-me", "full"]).map(m => m === "approval" ? m : `${m} confirm`);
    const commands: HelpCommand[] = [
      { command: "/help", description: "查看命令。" },
      { command: "/q [问题编号]", description: "重看待答问题。按提示回复数字，如 1 2。任务暂停时可用 /a 2 1 3 或逐题回复 /a1。" },
      { command: "/retry <编号>", description: "补发本聊天未完成的回复，不重跑任务。记录最多保留 30 分钟，重启后失效。" },
      { command: "/new", description: "创建新 Codex 会话。" },
      { command: "/status", description: "查看状态、运行耗时、队列、审批和上下文 token 用量。" },
      {
        command: "/context-refresh [off|detect|reload|inherit]",
        description: "设置当前聊天发送前是否检测本机 Codex session 上下文更新。",
        details: [
          "`/context-refresh`: 查看当前聊天设置。",
          "`/context-refresh off`: 关闭发送前检测。",
          "`/context-refresh detect`: 发现本机 session 外部更新时只提醒，本条消息继续发送。",
          "`/context-refresh reload`: 发现本机 session 外部更新时先重新加载当前 session，再发送。",
          "`/context-refresh inherit`: 清除当前聊天覆盖，跟随全局默认。",
        ],
      },
      ...(isFeishuGroupMessage(message)
        ? [
            {
              command: "/name <名称>",
              description: "登记你在当前飞书群里的展示名；普通群聊消息需要先登记。",
            },
            {
              command: "/name",
              description: "查看你在当前飞书群里的展示名登记状态。",
            },
            {
              command: "/whoami",
              description: "查看当前飞书群员身份、登记状态和群配对状态。",
            },
          ]
        : []),
      { command: "/sessions", description: "列出当前聊天上下文拥有、绑定过或本地记录相关的 Codex 会话。" },
      { command: "/sessions all", description: "列出本机全部可发现的 Codex 历史会话。" },
      { command: "/sessions cwd", description: "按工作目录浏览历史会话并选择切换。" },
      { command: "/session <id>", description: "查看指定 Codex 会话详情，不切换绑定。" },
      { command: "/resume [session|编号]", description: "恢复并绑定已有会话；不带参数时进入编号选择。" },
      { command: "/use [session|编号]", description: "切换到已有会话；不带参数时进入编号选择。" },
      ...(isFeishuGroupMessage(message) ? [] : [{ command: "/whoami", description: "查看当前通道身份。" }]),
      { command: "/debug", description: "查看调试状态。" },
      { command: "/plan [任务]", description: "进入计划模式，或用计划模式处理任务；计划模式默认低频展示 Codex 旁白。" },
      { command: "/code [任务]", description: "切回默认执行模式，或用默认模式处理任务。" },
      {
        command: "/goal [目标]",
        description: "查看或设置当前会话的实验 Goal 长期目标。",
        details: [
          "`/goal pause`: 暂停 Goal，保留目标但暂时不让 Codex 按它持续推进。",
          "`/goal resume`: 恢复 Goal，继续按已暂停的目标推进。",
          "`/goal clear`: 清除 Goal，退出当前会话的 Goal 追踪。",
          "状态可能显示为：进行中、已暂停、已阻塞、已达用量限制、已达预算、已完成。",
        ],
      },
      {
        command: `/progress [${formatProgressModeChoices(deliveryPolicy, "|")}]`,
        description: "查看或设置当前上下文进度投递模式。",
        hideWhenProgressDisabled: true,
        details: [
          isProgressModeAllowedByPolicy("brief", deliveryPolicy) ? "`brief`: 发送 Codex 旁白、计划、搜索和文件变更摘要。" : undefined,
          isProgressModeAllowedByPolicy("detailed", deliveryPolicy) ? "`detailed`: 发送所有可见文本进度，并在渠道支持时发送结构化工具生命周期。" : undefined,
          isProgressModeAllowedByPolicy("realtime", deliveryPolicy)
            ? "`realtime`: 普通文本进度逐条实时投递到聊天渠道，不做 Bridge 层节流、合并、去重、截断和失败冷却。"
            : undefined,
          isProgressModeAllowedByPolicy("tools", deliveryPolicy) ? "`tools`: 只发送结构化工具生命周期，不发送普通文本进度。" : undefined,
          isProgressModeAllowedByPolicy("silent", deliveryPolicy) ? "`silent`: 不发送进度文本和结构化工具生命周期；仍发送审批、错误、安全通知、输入请求、命令回复和最终回复。" : undefined,
        ].filter((line): line is string => Boolean(line)),
      },
      { command: "/sendfile <任务内容>", description: "让 Codex 本轮按内部协议声明最终要发送的文件。" },
      {
        command: "/compact",
        description: "压缩当前 Codex session 的历史上下文。",
        details: ["`/compact confirm`: 确认并开始压缩。", "`/cancel`: 取消等待中的压缩确认。"],
      },
      { command: "/model [模型|编号] [effort]", description: "查看可用模型，或切换当前 Codex session 后续任务的模型和思考程度。" },
      { command: `/permission [${permissions.join("|")}]`, description: "查看或切换当前绑定 Codex session 的权限模式。" },
      { command: "/OK", description: "批准当前审批。" },
      { command: "/P", description: "按当前会话批准审批，后续同类操作尽量不再询问。" },
      { command: "/NO", description: "拒绝当前审批。若提示为取消，会中止当前任务。" },
      { command: "/stop", description: "终止当前正在处理的 Codex 任务。" },
    ];
    const visibleCommands = [
      ...(deliveryPolicy.progressCommand === "disabled"
        ? commands.filter((entry) => !entry.hideWhenProgressDisabled)
        : commands),
      ...deliveryPolicy.refreshCommands.map((command): HelpCommand => ({ command: `/${command.command}`, description: command.description })),
    ];
    return [
      "**可用命令**",
      "",
      ...visibleCommands.flatMap(formatHelpCommandLines),
    ].join("\n").trimEnd();
  }

  progressModeText(routeKey: string, policy?: ChannelDeliveryPolicy): string {
    const mode = this.progressModeFor(routeKey);
    const effectivePolicy = policy ?? {
      taskStart: "send" as const,
      progress: "send" as const,
      realtimeProgress: "suppress" as const,
      allowedProgressModes: ["silent", "brief"] as const,
      progressCommand: "enabled" as const,
      refreshCommands: [],
    };
    if (effectivePolicy.progress === "commentary") {
      return [
        "【Chat-Codex · 进度投递】",
        `当前模式  ${mode}  ·  默认  ${effectivePolicy.defaultProgressMode}`,
        "",
        ...commentaryCommands(effectivePolicy),
        "",
        "旁白是 Codex 主动写出的进展说明。分析、搜索和工具细节只在本机显示。",
        "静默时仍发送警告、报错、审批、问答和最终回复。计划模式保留低频旁白。",
        effectivePolicy.persistProgressMode ? "当前聊天设置重启后保留。" : "当前聊天设置在本次服务运行期间生效。",
      ].join("\n");
    }
    const supportsBriefProgress = isProgressModeAllowedByPolicy("brief", effectivePolicy);
    const supportsDetailedProgress = isProgressModeAllowedByPolicy("detailed", effectivePolicy);
    const supportsRealtimeProgress = isProgressModeAllowedByPolicy("realtime", effectivePolicy);
    const supportsToolProgress = isProgressModeAllowedByPolicy("tools", effectivePolicy);
    const supportsSilentProgress = isProgressModeAllowedByPolicy("silent", effectivePolicy);
    return [
      "**进度投递**",
      `- 当前模式: \`${mode}\``,
      supportsBriefProgress ? "- `brief`: 发送 Codex 旁白、计划、搜索和文件变更摘要，不发送命令/工具细节。" : undefined,
      supportsDetailedProgress ? "- `detailed`: 发送所有可见文本进度，包括命令和工具调用细节；渠道支持时同时发送结构化工具生命周期。" : undefined,
      supportsRealtimeProgress ? "- `realtime`: 普通文本进度逐条实时投递到聊天渠道，不做 Bridge 层节流、合并、去重、截断和失败冷却；渠道支持时同时发送结构化工具生命周期。" : undefined,
      supportsToolProgress ? "- `tools`: 只发送结构化工具生命周期，不发送普通文本进度。" : undefined,
      supportsSilentProgress ? "- `silent`: 不发送进度文本和结构化工具生命周期；仍发送审批、错误、安全通知、输入请求、命令回复和最终回复。" : undefined,
      "- 文件不会由进度模式自动发送；需要本轮允许发文件时使用 `/sendfile <任务内容>`。",
    ].filter((line): line is string => Boolean(line)).join("\n");
  }

  contextRefreshText(routeKey: string): string {
    const effective = this.contextRefreshFor(routeKey);
    return [
      "**上下文刷新**",
      `- 当前模式: ${formatContextRefreshEffectivePolicyForUser(effective)}`,
      "- `off`: 发送前不检测本机 Codex 历史是否被外部更新。",
      "- `detect`: 发送前检测，发现更新时只提醒，不重载。",
      "- `reload`: 发送前检测，发现更新时先重新加载当前 session，再发送。",
      "- `inherit`: 当前聊天跟随全局默认。",
      "",
      "用法: `/context-refresh reload`、`/context-refresh detect`、`/context-refresh off`、`/context-refresh inherit`。",
    ].join("\n");
  }

  modelText(
    models: CodexModelOption[],
    policy: CodexModelPolicy,
    currentModel: CodexSessionModelInfo | undefined,
    sessionId: string | undefined,
    includeHidden: boolean,
  ): string {
    return [
      "**模型设置**",
      `- 作用范围: ${sessionId ? `当前会话 \`${sessionId}\`` : "默认策略（后续新会话）"}`,
      `- 当前模型: ${formatModelInfo(currentModel)}`,
      `- 模型覆盖: ${formatModelPolicy(policy)}`,
      `- 列表来源: \`model/list${includeHidden ? " includeHidden=true" : ""}\``,
      "",
      "**可用模型**",
      ...(models.length > 0 ? models.map(formatModelOptionLine) : ["无可用模型。"]),
      "",
      models.length ? `发送 /model ${includeHidden ? "all " : ""}1 选择第一项（${models[0]!.model}），可在编号后加该模型支持的思考程度。`
        : "发 /model 重新加载列表。",
      "/model default 清除当前模型覆盖。",
      !includeHidden ? "发送 `/model all` 可包含隐藏模型。" : undefined,
    ].join("\n");
  }

  permissionText(sessionId?: string, message?: ChannelMessage, busy = false): string | ChannelPanel {
    const group = message?.groupPolicy === "feishu";
    const policyStatus = this.runPolicyStatus(sessionId);
    const policy = policyStatus?.policy ?? this.codex.getRunPolicy?.(sessionId);
    const modes = policyStatus?.supportedPermissionModes ?? ["approval", "approve-for-me", "full"];
    const prefix = group ? "@机器人 " : "";
    const noninteractive = policyStatus?.interactiveApprovals === false && policy?.permissionMode !== "full";
    if (message && this.deliveryPolicyFor(message).commandPanels) {
      return panel(`当前  ${plainStatusLine(formatPermissionModeCurrent(policy))}`,
        section("作用范围",
          sessionId ? `当前会话 ${sessionId.slice(0, 8)} 的后续任务` : "默认策略，影响后续新会话",
          noninteractive ? "当前接入不支持聊天审批。" : formatPermissionModeDescription(policy)),
        busy ? section("当前任务尚未结束", "处理完待办、任务结束后，再发 /permission 切换。")
          : section("切换权限",
              modes.includes("approval") && `${prefix}/permission approval  ${noninteractive ? "工作区沙箱" : "手动审批"}`,
              modes.includes("approve-for-me") && `${prefix}/permission auto  了解帮我审批`,
              modes.includes("full") && `${prefix}/permission full  查看完全权限风险`,
              (modes.includes("approve-for-me") || modes.includes("full")) && "放宽权限时，请按提示发送完整确认命令。"),
      );
    }
    const choices = [
      modes.includes("approval") && `${prefix}/permission approval`,
      modes.includes("approval") && (noninteractive ? "- 工作区沙箱，当前接入不支持聊天审批。"
        : group ? "- 手动审批，按群内权限逐项确认。" : "- 手动审批：遇到需要授权的操作，由你用 `/OK`、`/P` 或 `/NO` 决定。"),
      modes.includes("approve-for-me") && `${prefix}/permission approve-for-me confirm`,
      modes.includes("approve-for-me") && "- 自动审阅：Codex 自动处理审批请求，仍限制在工作区沙箱内。",
      modes.includes("full") && `${prefix}/permission full confirm`,
      modes.includes("full") && "- 完全权限：跳过审批和沙箱，仅用于完全信任的任务。",
    ];
    return [
      "**权限模式**",
      `- 当前: ${formatPermissionModeCurrent(policy)}`,
      `- 范围: ${sessionId ? `当前会话 \`${sessionId}\`` : "默认策略（后续新会话）"}`,
      `- 说明: ${formatPermissionModeDescription(policy)}`,
      "",
      ...(busy ? ["当前任务尚未结束。请先处理待办或等任务完成，再发送 /permission 切换。"] : choices),
    ].filter(Boolean).join("\n");
  }

  shouldDeliverProgress(routeKey: string, kind: CodexProgressKind | undefined): boolean {
    const mode = this.progressModeFor(routeKey);
    if (mode === "silent") return false;
    if (mode === "tools") return false;
    if (mode === "realtime") return true;
    if (mode === "detailed") return true;
    return kind === "reasoning" || kind === "todo" || kind === "search" || kind === "file_change" || kind === "other";
  }

  private progressLabel(routeKey: string, policy: ChannelDeliveryPolicy): string {
    const mode = this.progressModeFor(routeKey);
    if (policy.progress === "commentary") {
      if (mode === "brief") return "仅旁白（合并）";
      if (mode === "realtime") return "仅旁白（逐条）";
    }
    return formatProgressModeForStatus(mode);
  }

  progressStatusLine(routeKey: string, policy: ChannelDeliveryPolicy): string {
    if (policy.progress === "suppress") {
      const label = policy.statusProgressLabel ?? "disabled";
      const detail = policy.statusProgressDescription ? `（${policy.statusProgressDescription}）` : "";
      return `- 进度投递: ${formatProgressLabelForStatus(label)}${detail}`;
    }
    const suffix = policy.progress === "aggregate" ? "（渠道聚合）" : "";
    return `- 进度投递: ${this.progressLabel(routeKey, policy)}${suffix}`;
  }
}

function isFeishuGroupMessage(message: ChannelMessage | undefined): boolean {
  if (!message || message.conversation.kind !== "group") return false;
  return message.channelId === "feishu"
    || message.channelId.startsWith("feishu-")
    || message.channelId === "lark"
    || message.channelId.startsWith("lark-");
}

function formatPermissionModeCurrent(policy: CodexRunPolicy | undefined): string {
  switch (policy?.permissionMode) {
    case "approval": return "`approval`（手动审批，workspace-write）";
    case "approve-for-me": return "`approve-for-me`（自动审阅，workspace-write）";
    case "full": return "`full`（完全权限）";
    default: return "`unknown`";
  }
}

function formatPermissionModeDescription(policy: CodexRunPolicy | undefined): string {
  switch (policy?.permissionMode) {
    case "approval": return "Codex 可在工作区内执行；越界或高风险操作会请求审批。";
    case "approve-for-me": return "Codex 自动审阅审批请求，仍限制在工作区沙箱内。";
    case "full": return "跳过审批和沙箱，仅用于完全信任的任务。";
    default: return "当前 Codex Adapter 未返回权限策略。";
  }
}

function formatCwdDiagnosticLines(diagnostic: CodexCwdDiagnostic | undefined): string[] {
  if (!diagnostic) return [];
  return [
    `- 最近 cwd 错误: ${diagnostic.error}`,
    `- cwd 诊断: \`${diagnostic.source}\`；请求 cwd ${formatCwdInspection(diagnostic.requestCwd)}`,
    `- app-server 继承 cwd: ${formatCwdInspection(diagnostic.inheritedProcessCwd)}`,
  ];
}

function formatCwdInspection(inspection: CodexCwdDiagnostic["requestCwd"]): string {
  const cwd = inspection.cwd ? `\`${inspection.cwd}\`` : "未提供";
  if (inspection.state === "ok") return `${cwd}（可访问）`;
  if (inspection.state === "missing") return `${cwd}（不存在）`;
  if (inspection.state === "not_directory") return `${cwd}（不是目录）`;
  if (inspection.state === "not_provided") return "未提供";
  return `${cwd}（不可访问${inspection.error ? `: ${truncateForChannel(inspection.error, 120)}` : ""}）`;
}

type StatusSnapshot = Awaited<ReturnType<BridgeStatusText["collectStatus"]>>;

function statusHeadline(data: StatusSnapshot): string {
  const { approvals, sessionStatus, compactState, workerRunning, binding } = data;
  if (approvals.length) return `等待审批 · ${approvals.length} 项`;
  if (sessionStatus.type === "waiting_approval") return "等待审批";
  if (sessionStatus.type === "waiting_input") return "等待回答";
  if (compactState.type === "running") return "正在压缩上下文";
  if (compactState.type === "confirming") return "等待压缩确认";
  if (sessionStatus.type === "failed") return "任务失败";
  if (workerRunning || sessionStatus.type === "running") return "运行中";
  if (sessionStatus.type === "interrupted") return "已中断";
  if (!binding) return "未绑定会话";
  return sessionStatus.type === "unknown" ? "会话状态未知" : "空闲";
}

function plainStatusLine(line: string): string {
  return line.replace(/^- /, "").replace(/`/g, "");
}

interface HelpCommand {
  command: string;
  description: string;
  details?: string[];
  hideWhenProgressDisabled?: boolean;
}

function formatHelpCommandLines(entry: HelpCommand): string[] {
  return [
    `- \`${entry.command}\`: ${entry.description}`,
    ...(entry.details ?? []).map((detail) => `  - ${detail}`),
  ];
}

function formatStatusSection(title: string, lines: Array<string | undefined>): string[] {
  return [
    `- **${title}**`,
    ...lines.filter((line): line is string => Boolean(line)).map(formatStatusChildLine),
  ];
}

function formatStatusChildLine(line: string): string {
  if (line.includes("\n")) return line;
  return line.startsWith("- ") ? `  ${line}` : `  - ${line}`;
}

interface SessionListRequest {
  scope: Exclude<SessionListScope, "selectable">;
  page?: number;
  action?: "next" | "prev";
}

function parseSessionListRequest(commandName: string, args: string[]): SessionListRequest {
  let scope: SessionListRequest["scope"] = commandName === "all-sessions" ? "all" : "route";
  let tokens = args;
  if (commandName !== "all-sessions" && args[0]?.toLowerCase() === "all") {
    scope = "all";
    tokens = args.slice(1);
  }
  const token = tokens[0] ?? "";
  return {
    scope,
    page: pageNumberFromText(token),
    action: sessionPageAction(token),
  };
}

function sessionListStateKey(routeKey: string, scope: SessionListRequest["scope"]): string {
  return `${routeKey}:${scope}`;
}

function formatCurrentTurnDurationLine(status: CodexSessionStatus): string | undefined {
  if (!isActiveCodexStatus(status.type)) return undefined;
  const startedAt = "startedAt" in status ? status.startedAt : undefined;
  if (!startedAt) return undefined;
  return `- 当前任务耗时: \`${formatElapsedDurationSince(startedAt)}\``;
}

function isActiveCodexStatus(status: CodexSessionStatus["type"]): boolean {
  return status === "running" || status === "waiting_approval" || status === "waiting_input";
}

function withLocalStartedAt(status: CodexSessionStatus, localStatus: CodexSessionStatus | undefined): CodexSessionStatus {
  if (!isActiveCodexStatus(status.type) || ("startedAt" in status && status.startedAt)) return status;
  if (!localStatus || !isActiveCodexStatus(localStatus.type) || !("startedAt" in localStatus) || !localStatus.startedAt) return status;
  if (!isSameActiveTurn(status, localStatus)) return status;
  if (status.type === "running") return { ...status, startedAt: localStatus.startedAt };
  if (status.type === "waiting_approval") return { ...status, startedAt: localStatus.startedAt };
  if (status.type === "waiting_input") return { ...status, startedAt: localStatus.startedAt };
  return status;
}

function isSameActiveTurn(left: CodexSessionStatus, right: CodexSessionStatus): boolean {
  const leftTurnId = "turnId" in left ? left.turnId : undefined;
  const rightTurnId = "turnId" in right ? right.turnId : undefined;
  return !leftTurnId || !rightTurnId || leftTurnId === rightTurnId;
}

function formatSessionTitleForStatus(title: string | undefined): string | undefined {
  const normalized = title?.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.startsWith("channel:")) return undefined;
  return truncateForChannel(normalized, 80);
}

function formatCompactStatusLines(state: CompactState): string[] {
  if (state.type === "none") return [];
  if (state.type === "confirming") {
    return [
      "- 上下文压缩: 等待确认",
      `- 压缩会话: \`${state.sessionId}\``,
      "- 可用操作: 发送 `/compact confirm` 开始，或发送 `/cancel` 取消",
    ];
  }
  return [
    "- 上下文压缩: 进行中",
    `- 压缩会话: \`${state.sessionId}\``,
  ];
}

function formatRecentNotificationLines(
  notifications: ReturnType<MemoryStateStore["listRecentCodexNotifications"]>,
): string[] {
  if (notifications.length === 0) return [];
  return [[
    "  - 最近通知:",
    ...notifications.map((notification) => {
      const firstLine = notification.text.split(/\r?\n/, 1)[0]?.trim() || notification.method;
      return `    - ${formatNotificationKindForStatus(notification.kind)}: ${truncateForChannel(firstLine, 96)}（${formatNotificationTime(notification.occurredAt)}）`;
    }),
  ].join("\n")];
}

function formatNotificationKindForStatus(kind: ReturnType<MemoryStateStore["listRecentCodexNotifications"]>[number]["kind"]): string {
  switch (kind) {
    case "security": return "安全";
    case "warning": return "警告";
    case "model": return "模型";
    case "config": return "配置";
    case "lifecycle": return "会话";
    case "deprecation": return "兼容性";
    case "connection": return "连接";
  }
}

function formatNotificationTime(occurredAt: string): string {
  const timestamp = Date.parse(occurredAt);
  if (!Number.isFinite(timestamp)) return "时间未知";
  return new Date(timestamp).toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
