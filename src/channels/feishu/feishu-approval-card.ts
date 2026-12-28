import type {
  ChannelApprovalActionResult,
  ChannelApprovalDecision,
  ChannelApprovalRequest,
} from "../../protocol/channel.js";
import { formatTerminalInputForDisplay } from "../../approvals/approval-policy.js";
import { isChannelApprovalDecision } from "../../protocol/channel.js";
import type { FeishuCardActionTriggerEvent } from "./feishu-types.js";

export const FEISHU_APPROVAL_CARD_ACTION = "chat_codex_approval";

export interface FeishuApprovalCardAction {
  messageId: string;
  chatId: string;
  operatorId: string;
  operatorName?: string;
  approvalKey: string;
  decision: ChannelApprovalDecision;
}

export interface FeishuApprovalCardCallback {
  toast: {
    type: "success" | "warning" | "error" | "info";
    content: string;
  };
  card?: {
    type: "raw";
    data: Record<string, unknown>;
  };
}

export function buildFeishuApprovalCard(request: ChannelApprovalRequest, group = false): Record<string, unknown> {
  const actions = request.availableDecisions.map((decision) => approvalButton(request, decision));
  if (actions.length === 0) {
    throw new Error("飞书审批卡片没有可用处理方式");
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: approvalCardTitle(request) },
      template: approvalRiskTemplate(request.risk),
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "plain_text",
          content: approvalCardBody(request),
        },
      },
      {
        tag: "action",
        actions,
      },
      {
        tag: "note",
        elements: [{
          tag: "plain_text",
          content: approvalTextCommandHint(request, group),
        }],
      },
    ],
  };
}

export function parseFeishuApprovalCardAction(
  event: FeishuCardActionTriggerEvent,
  expectedAppId?: string,
): FeishuApprovalCardAction | undefined {
  if (expectedAppId && event.app_id && event.app_id !== expectedAppId) return undefined;
  const action = objectValue(event.action);
  const value = actionValue(action?.value);
  if (!value || stringValue(value.action) !== FEISHU_APPROVAL_CARD_ACTION) return undefined;
  const approvalKey = stringValue(value.approvalKey);
  const decision = stringValue(value.decision);
  const messageId = firstString(event.context?.open_message_id, event.open_message_id);
  const chatId = firstString(event.context?.open_chat_id, event.open_chat_id);
  const operatorId = firstString(event.operator?.open_id, event.operator?.user_id);
  if (!approvalKey || !isChannelApprovalDecision(decision) || !messageId || !chatId || !operatorId) return undefined;
  return {
    messageId,
    chatId,
    operatorId,
    operatorName: stringValue(event.operator?.name),
    approvalKey,
    decision,
  };
}

export function feishuApprovalCardCallback(
  request: ChannelApprovalRequest,
  result: ChannelApprovalActionResult,
): FeishuApprovalCardCallback {
  if (result.status === "rejected") {
    return {
      toast: {
        type: "warning",
        content: truncateForToast(result.text),
      },
    };
  }
  return {
    toast: {
      type: "success",
      content: truncateForToast(result.text),
    },
    card: {
      type: "raw",
      data: buildFeishuApprovalResultCard(request, result),
    },
  };
}

export function buildFeishuApprovalResultCard(
  request: ChannelApprovalRequest,
  result: Extract<ChannelApprovalActionResult, { status: "resolved" }>,
): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: approvalResultTitle(request, result.decision) },
      template: approvalDecisionTemplate(result.decision),
    },
    elements: [{
      tag: "div",
      text: {
        tag: "plain_text",
        content: approvalResultBody(request, result),
      },
    }],
  };
}

function approvalButton(request: ChannelApprovalRequest, decision: ChannelApprovalDecision): Record<string, unknown> {
  const presentation = approvalDecisionPresentation(request, decision);
  return {
    tag: "button",
    text: { tag: "plain_text", content: presentation.label },
    type: presentation.type,
    name: FEISHU_APPROVAL_CARD_ACTION,
    value: {
      action: FEISHU_APPROVAL_CARD_ACTION,
      approvalKey: request.approvalKey,
      decision,
    },
  };
}

function approvalCardBody(request: ChannelApprovalRequest): string {
  if (request.kind === "mcp_tool") return (request.accessDetails ?? []).join("\n");
  if (request.kind === "terminal_input") {
    const lines = [
      requiredApprovalLine("类型", approvalKindForCard(request)),
      ...(request.accessDetails ?? []),
      optionalApprovalLine("执行环境", request.environmentId),
      optionalApprovalLine("原因", request.reason),
      optionalApprovalLine("目标终端", request.terminalId),
      optionalApprovalLine("输入", terminalInputForCard(request)),
      ...terminalInputFallbackLine(request),
      optionalApprovalLine("CWD", request.cwd),
      requiredApprovalLine("会话", shortId(request.sessionId)),
      requiredApprovalLine("Turn", shortId(request.turnId)),
      optionalApprovalLine("风险", request.risk),
    ];
    return lines.filter((line): line is string => Boolean(line)).join("\n");
  }
  const lines = [
    requiredApprovalLine("类型", approvalKindForCard(request)),
    ...(request.accessDetails ?? []),
    optionalApprovalLine("执行环境", request.environmentId),
    optionalApprovalLine("原因", request.reason),
    optionalApprovalLine("将执行的命令", request.command),
    optionalApprovalLine("CWD", request.cwd),
    requiredApprovalLine("会话", shortId(request.sessionId)),
    requiredApprovalLine("Turn", shortId(request.turnId)),
    optionalApprovalLine("风险", request.risk),
  ];
  return lines.filter((line): line is string => Boolean(line)).join("\n");
}

function approvalResultBody(
  request: ChannelApprovalRequest,
  result: Extract<ChannelApprovalActionResult, { status: "resolved" }>,
): string {
  return [
    normalizedPlainText(result.text) ?? "审批已处理。",
    requiredApprovalLine("类型", approvalKindForCard(request)),
    ...(request.accessDetails ?? []),
    requiredApprovalLine("会话", shortId(request.sessionId)),
  ].join("\n");
}

function approvalDecisionPresentation(request: ChannelApprovalRequest, decision: ChannelApprovalDecision): {
  label: string;
  type: "primary" | "default" | "danger";
} {
  if (request.kind === "mcp_tool") {
    if (decision === "approve") return { label: "仅允许本次", type: "primary" };
    if (decision === "approve-session") return { label: "本会话允许此工具", type: "default" };
    if (decision === "deny") return { label: "拒绝本次调用", type: "danger" };
  }
  if (request.kind === "network") {
    if (decision === "approve") return { label: "仅本次允许", type: "primary" };
    if (decision === "approve-session") return { label: "本会话允许此主机", type: "default" };
  }
  if (decision === "approve") {
    return { label: request.kind === "terminal_input" ? "本次允许" : "通过一次", type: "primary" };
  }
  if (decision === "approve-session") return { label: "本会话通过", type: "default" };
  if (decision === "cancel") return { label: "取消并中止任务", type: "danger" };
  return { label: request.availableDecisions.includes("cancel") ? "拒绝并继续" : "拒绝", type: "danger" };
}

function approvalResultTitle(request: ChannelApprovalRequest, decision: ChannelApprovalDecision): string {
  if (request.kind === "terminal_input" && decision === "approve") return "Codex 终端输入已允许";
  if (request.kind === "terminal_input" && decision === "cancel") return "Codex 终端输入已取消";
  if (decision === "approve") return "Codex 审批已通过";
  if (decision === "approve-session") return "Codex 审批已本会话通过";
  if (decision === "cancel") return "Codex 审批已取消";
  return "Codex 审批已拒绝";
}

function approvalRiskTemplate(risk: ChannelApprovalRequest["risk"]): string {
  if (risk === "high") return "red";
  if (risk === "medium") return "orange";
  return "blue";
}

function approvalDecisionTemplate(decision: ChannelApprovalDecision): string {
  return decision === "deny" || decision === "cancel" ? "red" : "green";
}

function approvalCardTitle(request: ChannelApprovalRequest): string {
  if (request.kind === "mcp_tool") return "MCP 工具审批";
  if (request.kind === "network") return "Codex 请求网络访问审批";
  if (request.kind === "human_command") return "【Chat-Codex 提示】需本人单次确认";
  return request.kind === "terminal_input" ? "Codex 请求终端输入审批" : "Codex 请求审批";
}

export function approvalTextCommandHint(request: ChannelApprovalRequest, group: boolean): string {
  const allowed = new Set(request.availableDecisions);
  const suffix = group ? ` ${request.approvalKey}` : "";
  const choices: string[] = [];
  if (allowed.has("approve")) choices.push(`/OK${suffix}`);
  if (allowed.has("approve-session") && !group) choices.push(`/P${suffix}`);
  if (allowed.has("deny") || allowed.has("cancel")) {
    let effect = "";
    if (allowed.has("cancel") && request.kind !== "terminal_input") {
      effect = allowed.has("deny") ? "（拒绝并继续）" : "（中止当前任务）";
    }
    choices.push(`/NO${suffix}${effect}`);
  }
  const list = choices.length < 3 ? choices.join(" 或 ") : `${choices[0]}、${choices[1]} 或 ${choices[2]}`;
  if (group) return `请由有权限的群成员操作。文字审批请 @机器人 ${list}。`;
  return request.kind === "human_command" ? `仅本次生效。也可发送 ${list}。` : `也可直接发送 ${list}。`;
}

function approvalKindForCard(request: ChannelApprovalRequest): string {
  if (request.kind === "mcp_tool") return "MCP 工具调用";
  if (request.kind === "network") return "网络访问";
  if (request.kind === "human_command") return "人工确认（仅本次）";
  return request.kind === "terminal_input" ? "终端输入（不会启动新命令）" : request.kind;
}

function terminalInputForCard(request: ChannelApprovalRequest): string | undefined {
  return request.terminalInput === undefined ? undefined : formatTerminalInputForDisplay(request.terminalInput);
}

function terminalInputFallbackLine(request: ChannelApprovalRequest): Array<string | undefined> {
  if (request.terminalId && request.terminalInput !== undefined) return [];
  return [optionalApprovalLine("原始终端输入请求", request.command)];
}

function actionValue(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string" || !value.trim().startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function firstString(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => Boolean(value?.trim()));
}

function requiredApprovalLine(label: string, value: string): string {
  return `${label}：${normalizedPlainText(value) ?? "未提供"}`;
}

function optionalApprovalLine(label: string, value: string | undefined): string | undefined {
  const text = normalizedPlainText(value);
  return text ? `${label}：${text}` : undefined;
}

function normalizedPlainText(value: string | undefined): string | undefined {
  const normalized = value?.replace(/\r?\n/g, " ").trim();
  return normalized || undefined;
}

function shortId(value: string): string {
  return value.length <= 12 ? value : value.slice(0, 12);
}

function truncateForToast(value: string): string {
  return value.length <= 100 ? value : `${value.slice(0, 97)}...`;
}
