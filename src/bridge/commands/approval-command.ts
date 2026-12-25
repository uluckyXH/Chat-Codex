import { approvalSummary } from "../approval-target.js";
import type { ApprovalDecision, PendingApproval } from "../../approvals/types.js";
import type { ApprovalManager } from "../../approvals/approval-manager.js";
import type { CodexAdapter } from "../../codex/types.js";
import type { ChannelMessage, ChannelTarget } from "../../protocol/channel.js";
import type { BridgeDelivery } from "../delivery.js";
import { resolveApproval } from "../approval-resolution.js";

export interface ApprovalCommandOptions {
  approvals: ApprovalManager;
  codex: CodexAdapter;
  delivery: BridgeDelivery;
}

export async function handleApprovalCommand(
  options: ApprovalCommandOptions,
  message: ChannelMessage,
  target: ChannelTarget,
  pending: PendingApproval,
  decision: ApprovalDecision,
): Promise<void> {
  const result = await resolveApproval(options, {
    approvalKey: pending.approvalKey,
    routeKey: message.routeKey,
    decision,
  });
  const text = result.ok ? `${result.text} · ${approvalSummary(pending)}` : result.text;
  if (result.ok && pending.presentation?.sequential && await options.delivery.advanceApprovals(message.routeKey, text)) return;
  await options.delivery.sendText(target, text);
}
