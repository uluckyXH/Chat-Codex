import type { ApprovalManager } from "../approvals/approval-manager.js";
import type { ApprovalDecision, PendingApproval } from "../approvals/types.js";
import type { ChannelMessage } from "../protocol/channel.js";
import { formatApprovalCommandForDisplay, normalizeApprovalDecision } from "../approvals/approval-policy.js";

export function approvalSummary(pending: PendingApproval): string {
  if (pending.kind === "terminal_input") return "向当前终端输入内容";
  const subject = pending.accessDetails?.find((line) => line.startsWith("目标主机"))
    ?? formatApprovalCommandForDisplay(pending) ?? pending.reason ?? pending.kind;
  const line = subject.replace(/\s+/g, " ").trim();
  return line.length > 72 ? line.slice(0, 71) + "…" : line;
}

function chooseExplicitly(items: PendingApproval[], decision: ApprovalDecision, group: boolean): string {
  const command = decision === "approve" ? "/ok" : decision === "approve-session" ? "/p" : "/no";
  const lines = items.filter((p) => p.status === "pending" && p.presentation?.phase === "ready"
    && normalizeApprovalDecision(p, decision)).map((p) =>
      `${approvalSummary(p)}\n${group ? "@机器人 " : ""}${command} ${p.approvalKey}`);
  if (!lines.length) return "当前没有可执行该操作的审批，请查看 /status。";
  const hint = items[0]?.presentation?.sequential
    ? "无法确认这条回复的发送时间。本次未提交，请核对当前审批后复制下方命令。"
    : "请核对原审批消息，点击对应卡片或复制对应命令。本次未提交。";
  return [hint, ...lines].join("\n\n");
}

/** All command aliases, including group replies, resolve against the same displayed prompts. */
export class ApprovalTarget {
  private readonly seen = new Set<string>();

  select(
    approvals: ApprovalManager,
    message: ChannelMessage,
    args: string[],
    decision: ApprovalDecision,
    sessionId?: string,
  ): PendingApproval | string | undefined {
    const { routeKey, quotedMessage: quote } = message;
    const group = message.groupPolicy === "feishu";
    if (message.id) {
      const key = JSON.stringify([routeKey, message.id]);
      if (this.seen.has(key)) return;
      this.seen.add(key);
      if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!);
    }
    const all = approvals.open(routeKey).filter((p) =>
      p.sessionId === sessionId && (group || p.requestedBy === message.sender.id));
    const serial = all[0]?.presentation?.sequential;
    const visible = serial ? all.slice(0, 1) : all;
    if (!visible.length) return "当前没有待处理审批。";
    if (args.length > 1 || message.attachments?.length) return "审批命令请单独发送。本次未提交。";
    const [key] = args;
    const byKey = key ? visible.find((p) => p.approvalKey === key) : undefined;
    if (key && !byKey) return "审批编号无效或已过期，本次未提交。请查看 /status。";
    const matches = quote?.messageId && !quote.conflictingIds
      ? visible.filter((p) => p.presentation?.receipts.has(quote.messageId!)) : [];
    if (quote && (matches.length !== 1 || (byKey && matches[0] !== byKey))) {
      return "引用无法对应当前审批，本次未提交。请核对原提示后重新回复。";
    }
    const pending = byKey ?? matches[0] ?? (visible.length === 1 && !visible[0]?.presentation?.requiresTarget ? visible[0] : undefined);
    if (!pending) return chooseExplicitly(visible, decision, group);
    const display = pending.presentation;
    if (pending.status === "uncertain" || display?.phase === "unknown") return "审批结果或送达状态未知，请先在本机 Codex 核实。";
    if (pending.status !== "pending" || display?.phase !== "ready" ||
        display.readyAt === undefined || display.readyWallTime === undefined) {
      return "当前审批正在处理，本条回复不会用于下一项。";
    }
    // A second command in the same poll must never act on the next item.
    if (message.receivedAt === undefined || message.receivedAt < display.readyAt) {
      return "这条回复早于当前提示，本次未提交。请核对新提示后再回复。";
    }
    const dated = Date.parse(message.timestamp);
    if (!quote && !key && (!Number.isFinite(dated) || dated < display.readyWallTime)) {
      return chooseExplicitly([pending], decision, group);
    }
    return pending;
  }
}
