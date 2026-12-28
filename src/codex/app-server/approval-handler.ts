import type { ApprovalDecision, ApprovalKind, ApprovalRequest } from "../../approvals/types.js";
import { terminalInputApprovalDetailsFromCommand } from "./terminal-input-approval.js";
import { arrayValue, stringValue } from "./value-parsers.js";
import { supportedPermissionProfile } from "./permission-profile.js";
import { commandApprovalAccess } from "./approval-access.js";
import { isMcpApprovalTransport, mcpApproval, mcpResponse } from "./mcp-approval.js";

export function approvalKindForMethod(method: string, params: Record<string, unknown> = {}): ApprovalKind | undefined {
  if (isMcpApprovalTransport(method)) return mcpApproval(method, params)?.kind;
  if (method === "item/commandExecution/requestApproval") {
    if (params.kind === "humanCommand") return "human_command";
    if (params.kind === "writeStdin") return "terminal_input";
    if (params.kind != null && params.kind !== "command") return undefined;
    return params.networkApprovalContext != null ? "network" : "command";
  }
  if (method === "execCommandApproval") return "command";
  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") return "file_change";
  if (method === "item/permissions/requestApproval") return "permissions";
  return undefined;
}

export function responseForApprovalDecision(method: string, params: Record<string, unknown>, decision: ApprovalDecision): Record<string, unknown> {
  if (isMcpApprovalTransport(method)) return mcpResponse(method, params, decision);
  if (params.kind === "humanCommand" && decision === "approve-session") {
    throw new Error("本次操作必须由用户单独确认。");
  }
  if (method === "item/permissions/requestApproval") {
    const scope = decision === "approve-session" ? "session" : "turn";
    const permissions = decision === "approve" || decision === "approve-session" ? grantedPermissionsFromRequest(params) : {};
    return { permissions, scope };
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    return { decision: legacyReviewDecision(decision) };
  }
  return { decision: appServerDecision(decision) };
}

export function riskyCommand(command: string): boolean {
  return /\b(rm|sudo|chmod|chown|mv|dd|mkfs|diskutil)\b/.test(command);
}

export function approvalFromServerRequest(
  method: string,
  requestId: string | number,
  params: Record<string, unknown>,
): ApprovalRequest | undefined {
  if (isMcpApprovalTransport(method)) return mcpApproval(method, params, requestId);
  const kind = approvalKindForMethod(method, params);
  if (!kind) return undefined;
  const threadId = stringValue(params.threadId) ?? stringValue(params.conversationId) ?? "unknown-thread";
  const turnId = stringValue(params.turnId) ?? stringValue(params.callId) ?? "unknown-turn";
  const itemId = stringValue(params.itemId) ?? stringValue(params.callId) ?? String(requestId);
  const command = commandFromParams(params);
  const terminalInput = kind === "terminal_input"
    ? terminalInputApprovalDetailsFromCommand(params.command)
    : undefined;
  const environmentId = stringValue(params.environmentId);
  const cwd = stringValue(params.cwd) ?? stringValue(params.grantRoot);
  const access = method === "item/commandExecution/requestApproval" ? commandApprovalAccess(params) : undefined;
  const permissionSupported = kind !== "permissions" || supportedPermissionProfile(params.permissions);
  const decisions = availableDecisionsFromParams(params, kind);
  const reason = kind === "permissions"
    ? [
        stringValue(params.reason),
        permissionSupported ? "请求权限范围：" : "无法识别的权限结构，仅允许拒绝：",
        JSON.stringify(params.permissions),
      ].filter(Boolean).join("\n")
    : stringValue(params.reason);
  return {
    kind,
    adapterApprovalId: String(requestId),
    sessionId: threadId,
    turnId,
    itemId,
    command,
    ...(environmentId ? { environmentId } : {}),
    cwd,
    reason,
    ...(access?.lines.length ? { accessDetails: access.lines } : {}),
    ...(terminalInput ? {
      terminalId: terminalInput.terminalId,
      terminalInput: terminalInput.input,
    } : {}),
    risk: command && riskyCommand(command) ? "high" : undefined,
    availableDecisions: permissionSupported && access?.complete !== false
      ? decisions
      : decisions.filter((decision) => decision === "deny" || decision === "cancel"),
    ...(method === "item/commandExecution/requestApproval" && params.availableDecisions != null &&
        decisions.includes("deny") && decisions.includes("cancel")
      ? { distinctCancel: true } : {}),
    raw: params,
  };
}

function commandFromParams(params: Record<string, unknown>): string | undefined {
  const command = stringValue(params.command) ?? arrayValue(params.command)
    .filter((part): part is string => typeof part === "string")
    .join(" ");
  return command.trim() ? command : undefined;
}

function availableDecisionsFromParams(
  params: Record<string, unknown>,
  kind: ApprovalKind,
): ApprovalDecision[] {
  const fromServer = arrayValue(params.availableDecisions)
    .map(approvalDecisionFromServer)
    .filter((decision): decision is ApprovalDecision => Boolean(decision));
  if (kind === "human_command") {
    const allowed: ApprovalDecision[] = ["approve", "deny", "cancel"];
    return params.availableDecisions == null ? allowed : allowed.filter((d) => fromServer.includes(d));
  }
  if (params.availableDecisions != null) return [...new Set(fromServer)];
  if (kind === "network") return ["approve", "approve-session", "cancel"];
  if (kind === "terminal_input" || (kind === "command" && params.additionalPermissions != null)) return ["approve", "cancel"];
  return ["approve", "approve-session", "deny", "cancel"];
}

function approvalDecisionFromServer(value: unknown): ApprovalDecision | undefined {
  if (value === "accept") return "approve";
  if (value === "acceptForSession") return "approve-session";
  if (value === "decline") return "deny";
  if (value === "cancel") return "cancel";
  return undefined;
}

function appServerDecision(decision: ApprovalDecision): "accept" | "acceptForSession" | "decline" | "cancel" {
  if (decision === "approve") return "accept";
  if (decision === "approve-session") return "acceptForSession";
  if (decision === "deny") return "decline";
  return "cancel";
}

function legacyReviewDecision(decision: ApprovalDecision): "approved" | "approved_for_session" | "denied" | "abort" {
  if (decision === "approve") return "approved";
  if (decision === "approve-session") return "approved_for_session";
  if (decision === "deny") return "denied";
  return "abort";
}

function grantedPermissionsFromRequest(params: Record<string, unknown>): Record<string, unknown> {
  if (!supportedPermissionProfile(params.permissions)) throw new Error("unsupported permission profile");
  const requested = params.permissions;
  const granted: Record<string, unknown> = {};
  if (requested.network !== undefined && requested.network !== null) granted.network = requested.network;
  if (requested.fileSystem !== undefined && requested.fileSystem !== null) granted.fileSystem = requested.fileSystem;
  return granted;
}
