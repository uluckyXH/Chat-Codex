import type { PendingApproval } from "./types.js";
import { availableApprovalDecisions, formatApprovalCommandForDisplay } from "./approval-policy.js";
import type { ChannelApprovalRequest } from "../protocol/channel.js";

export function channelApprovalRequestFromPending(pending: PendingApproval): ChannelApprovalRequest {
  const allowed = availableApprovalDecisions(pending);
  // A legacy internal cancel is not a button. Never hide the only negative choice.
  const availableDecisions = allowed.filter((decision) => {
    if (pending.kind === "terminal_input") return decision === "approve" || decision === "cancel";
    return decision !== "cancel" || !allowed.includes("deny") || pending.distinctCancel || pending.kind === "human_command";
  });
  return {
    approvalKey: pending.approvalKey,
    routeKey: pending.routeKey,
    requestedBy: pending.requestedBy,
    kind: pending.kind,
    sessionId: pending.sessionId,
    turnId: pending.turnId,
    itemId: pending.itemId,
    command: formatApprovalCommandForDisplay(pending),
    environmentId: pending.environmentId,
    cwd: pending.cwd,
    reason: pending.reason,
    accessDetails: pending.accessDetails,
    terminalId: pending.terminalId,
    terminalInput: pending.terminalInput,
    risk: pending.risk,
    availableDecisions,
  };
}
