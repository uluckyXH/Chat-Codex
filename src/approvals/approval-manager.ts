import { randomBytes } from "node:crypto";
import type { ApprovalDecision, ApprovalRequest, PendingApproval } from "./types.js";
import {
  availableApprovalDecisions,
  formatApprovalCommandForDisplay,
  formatTerminalInputForDisplay,
} from "./approval-policy.js";

export interface ApprovalManagerOptions {
  ttlMs?: number | null;
}

export class ApprovalManager {
  private readonly approvals = new Map<string, PendingApproval>();
  private readonly ttlMs?: number;

  constructor(options: ApprovalManagerOptions = {}) {
    this.ttlMs = typeof options.ttlMs === "number" ? options.ttlMs : undefined;
  }

  create(routeKey: string, requestedBy: string, request: ApprovalRequest, scoped = false): PendingApproval {
    const now = new Date();
    if (request.adapterApprovalId) {
      for (const previous of this.approvals.values()) {
        if (previous.routeKey === routeKey && previous.sessionId === request.sessionId &&
            previous.turnId === request.turnId && previous.adapterApprovalId === request.adapterApprovalId) return previous;
      }
    }
    const approvalKey = `${scoped ? "g" : "a"}${randomBytes(6).toString("hex")}`;
    const pending: PendingApproval = {
      ...request,
      approvalKey,
      routeKey,
      requestedBy,
      requestedAt: now.toISOString(),
      ...(this.ttlMs !== undefined ? { expiresAt: new Date(now.getTime() + this.ttlMs).toISOString() } : {}),
      status: "pending",
    };
    this.approvals.set(approvalKey, pending);
    return pending;
  }

  list(routeKey?: string): PendingApproval[] {
    return this.open(routeKey).filter((approval) => approval.status === "pending");
  }

  /** A response in flight or with unknown outcome must hold its place in the queue. */
  open(routeKey?: string): PendingApproval[] {
    this.expireOld();
    const open: PendingApproval[] = [];
    for (const approval of this.approvals.values()) {
      if (approval.status === "resolved" || approval.status === "expired") continue;
      if (!routeKey || approval.routeKey === routeKey) open.push(approval);
    }
    return open;
  }

  get(approvalKey: string): PendingApproval | undefined {
    this.expireOld();
    return this.approvals.get(approvalKey);
  }

  latest(routeKey: string): PendingApproval | undefined {
    return this.list(routeKey).at(-1);
  }

  private selectDecision(approvalKey: string, routeKey: string, decision: ApprovalDecision): PendingApproval {
    this.expireOld();
    const pending = this.approvals.get(approvalKey);
    if (!pending) {
      throw new Error(`未找到审批请求: ${approvalKey}`);
    }
    if (pending.routeKey !== routeKey) {
      throw new Error(`审批请求 ${approvalKey} 不属于当前会话`);
    }
    if (pending.status !== "pending") {
      throw new Error(`审批请求 ${approvalKey} 已处理`);
    }
    if (!availableApprovalDecisions(pending).includes(decision)) {
      throw new Error("该审批不支持此处理方式。");
    }
    pending.decision = decision;
    return pending;
  }

  decide(approvalKey: string, routeKey: string, decision: ApprovalDecision): PendingApproval {
    const pending = this.selectDecision(approvalKey, routeKey, decision);
    pending.status = "resolved";
    this.closeCard(pending, decision);
    this.retainResult(pending);
    return pending;
  }

  beginResolution(key: string, routeKey: string, decision: ApprovalDecision, actor: string): PendingApproval {
    const pending = this.selectDecision(key, routeKey, decision);
    pending.status = "resolving";
    pending.resolvedBy = actor;
    return pending;
  }

  finishResolution(key: string, outcome: "resolved" | "uncertain" | "pending"): void {
    const pending = this.approvals.get(key);
    if (!pending || pending.status === "resolved" || pending.status === "expired") return;
    pending.status = outcome;
    if (outcome === "resolved") {
      pending.resolvedAt = new Date().toISOString();
      this.closeCard(pending, pending.decision ?? "ended");
      if (pending.decision === "cancel") this.cancelTurn(pending.routeKey, pending.sessionId, pending.turnId, "本轮已取消");
      this.retainResult(pending);
    }
    if (outcome === "uncertain") this.closeCard(pending, "unknown");
    if (outcome === "pending") { pending.decision = undefined; pending.resolvedBy = undefined; }
  }

  // Keep the identity used by create() and late callbacks, without keeping the
  // command, raw RPC, terminal input or channel target alive for the entire run.
  // Replace only the index entry: a sender finishing an await may still hold it.
  private retainResult(item: PendingApproval): void {
    if (item.status !== "resolved" && item.status !== "expired") return;
    const { approvalKey, routeKey, requestedBy, requestedAt, kind, adapterApprovalId, sessionId, turnId,
      itemId, status, decision, decisionReason, resolvedAt, resolvedBy, expiresAt } = item;
    this.approvals.set(approvalKey, {
      approvalKey, routeKey, requestedBy, requestedAt, kind, adapterApprovalId, sessionId, turnId,
      itemId, status, decision, decisionReason, resolvedAt, resolvedBy, expiresAt,
    });
  }

  private closeCard(pending: PendingApproval, result: ApprovalDecision | "unknown" | "ended") {
    const close = pending.presentation?.closeCard;
    if (pending.presentation) delete pending.presentation.closeCard;
    close?.(result);
  }

  formatForGroup(pending: PendingApproval): string {
    return [`审批编号: ${pending.approvalKey}`, ...this.formatForChannel(pending).split("\n")
      .filter((line) => !line.startsWith("/P "))
      .map((line) => line.replace(/^\/(OK|NO) /, `/$1 ${pending.approvalKey} `))].join("\n");
  }

  cancelRoute(routeKey: string, reason?: string): PendingApproval[] {
    this.expireOld();
    return this.cancelPending((pending) => pending.routeKey === routeKey, reason);
  }

  cancelTurn(routeKey: string, sessionId: string, turnId: string, reason?: string): PendingApproval[] {
    this.expireOld();
    return this.cancelPending(
      (pending) => pending.routeKey === routeKey && pending.sessionId === sessionId && pending.turnId === turnId,
      reason,
    );
  }

  private cancelPending(predicate: (pending: PendingApproval) => boolean, reason?: string): PendingApproval[] {
    const cancelled: PendingApproval[] = [];
    for (const pending of this.approvals.values()) {
      if (!predicate(pending) || pending.status === "resolved" || pending.status === "expired") continue;
      if (pending.presentation) delete pending.presentation.queuedTarget;
      pending.status = "resolved";
      pending.decision = "cancel";
      this.closeCard(pending, "ended");
      pending.decisionReason = reason?.trim() || undefined;
      this.retainResult(pending);
      cancelled.push(pending);
    }
    return cancelled;
  }

  resolveAdapterApproval(routeKey: string, adapterApprovalId: string, reason?: string): PendingApproval | undefined {
    this.expireOld();
    for (const pending of this.approvals.values()) {
      if (pending.routeKey !== routeKey) continue;
      if (!["pending", "resolving", "uncertain"].includes(pending.status)) continue;
      if (pending.adapterApprovalId !== adapterApprovalId) continue;
      this.closeCard(pending, "ended");
      if (pending.presentation) delete pending.presentation.queuedTarget;
      pending.status = "resolved";
      if (pending.decision === "cancel") this.cancelTurn(routeKey, pending.sessionId, pending.turnId, "本轮已取消");
      pending.decisionReason = reason?.trim() || undefined;
      this.retainResult(pending);
      return pending;
    }
    return undefined;
  }

  formatForChannel(pending: PendingApproval): string {
    const command = formatApprovalCommandForDisplay(pending);
    const decisions = availableApprovalDecisions(pending);
    if (pending.kind === "mcp_tool") {
      return [
        "MCP 工具审批",
        ...(pending.accessDetails ?? []),
        "",
        ...(decisions.includes("approve") ? ["/OK 仅允许本次"] : []),
        ...(decisions.includes("approve-session") ? ["/P 本会话允许此工具"] : []),
        "/NO 拒绝本次调用",
      ].join("\n");
    }
    if (pending.kind === "terminal_input") {
      const lines = [
        "Codex 请求终端输入审批",
        "类型: 终端输入（不会启动新命令）",
        ...(pending.accessDetails ?? []),
      ];
      if (pending.environmentId) lines.push(`执行环境: ${pending.environmentId}`);
      if (pending.reason) lines.push(`原因: ${pending.reason}`);
      if (pending.terminalId && pending.terminalInput !== undefined) {
        lines.push(`目标终端: ${pending.terminalId}`);
        lines.push(`输入: ${formatTerminalInputForDisplay(pending.terminalInput)}`);
      } else if (command) {
        lines.push("原始终端输入请求:", command);
      }
      if (pending.cwd) lines.push(`CWD: ${pending.cwd}`);
      lines.push(`Session: ${shortId(pending.sessionId)}`);
      lines.push(`Turn: ${shortId(pending.turnId)}`);
      if (pending.risk) lines.push(`风险: ${pending.risk}`);
      lines.push("", "快捷回复:");
      if (decisions.includes("approve")) lines.push("/OK 本次允许向终端输入");
      if (decisions.includes("cancel")) lines.push("/NO 取消输入并中止当前任务");
      return lines.join("\n");
    }
    const network = pending.kind === "network";
    const lines = [network ? "Codex 请求网络访问审批" : "Codex 请求审批"];
    if (pending.kind === "human_command") lines.push("本次操作必须由你单独确认，仅本次生效。");
    else if (!network) lines.push(`类型: ${pending.kind}`);
    lines.push(...(pending.accessDetails ?? []));
    if (pending.environmentId) lines.push(`执行环境: ${pending.environmentId}`);
    if (pending.reason) lines.push(`原因: ${pending.reason}`);
    if (command) lines.push("将执行的命令:", command);
    if (pending.cwd) lines.push(`CWD: ${pending.cwd}`);
    lines.push(`Session: ${shortId(pending.sessionId)}`);
    lines.push(`Turn: ${shortId(pending.turnId)}`);
    if (pending.risk) lines.push(`风险: ${pending.risk}`);
    lines.push("", "快捷回复:");
    if (decisions.includes("approve")) lines.push(network ? "/OK 仅允许本次访问" : "/OK 通过当前审批");
    if (decisions.includes("approve-session")) {
      lines.push(network ? "/P 本会话允许访问该主机" : "/P 本会话通过，后续同类操作尽量不再询问");
    }
    if (decisions.includes("deny")) lines.push(pending.distinctCancel ? "/NO 拒绝当前审批，继续任务" : "/NO 拒绝当前审批");
    else if (decisions.includes("cancel")) lines.push("/NO 取消并中止当前任务");
    return lines.join("\n");
  }

  private expireOld(): void {
    if (this.ttlMs === undefined) return;
    const now = Date.now();
    for (const approval of this.approvals.values()) {
      if (approval.status === "pending" && approval.expiresAt && Date.parse(approval.expiresAt) <= now) {
        if (approval.presentation) delete approval.presentation.queuedTarget;
        approval.status = "expired";
        this.closeCard(approval, "ended");
        this.retainResult(approval);
      }
    }
  }

  clear(): void {
    for (const item of this.approvals.values()) this.closeCard(item, "ended");
    this.approvals.clear();
  }
}

function shortId(id: string): string {
  return id.length <= 12 ? id : id.slice(0, 12);
}
