import type { ApprovalDecision, ApprovalRequest } from "../../approvals/types.js";
import { arrayValue, objectValueOrNull, objectValue, stringValue } from "./value-parsers.js";

const MCP_ELICITATION = "mcpServer/elicitation/request";
const LEGACY_INPUT = "item/tool/requestUserInput";
const SESSION_LABEL = "Allow for this session";

export function isMcpApprovalTransport(method: string): boolean {
  return method === MCP_ELICITATION || method === LEGACY_INPUT;
}

interface ToolCall {
  server: string;
  tool: string;
  session: boolean;
  legacyQuestionId?: string;
  connector?: string;
  destructive?: boolean;
  fieldSummary?: string;
}

// Only render bounded identifiers, never a server's free-form instructions,
// raw arguments, credentials, authorization links or verification challenges.
function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[\p{L}\p{N}_.:-]{1,160}$/u.test(value) ? value : undefined;
}

function displayName(value: unknown): string | undefined {
  return typeof value === "string" && /^[\p{L}\p{N}_ .:()&-]{1,100}$/u.test(value)
    ? value.trim() || undefined
    : undefined;
}

function nativeCall(params: Record<string, unknown>): ToolCall | undefined {
  const meta = objectValue(params._meta);
  const schema = objectValue(params.requestedSchema);
  const properties = objectValueOrNull(schema.properties);
  const server = identifier(params.serverName);
  const tool = identifier(meta.tool_name);
  if (
    params.mode !== "form" ||
    meta.codex_approval_kind !== "mcp_tool_call" ||
    (meta.codex_requires_user_input != null && meta.codex_requires_user_input !== false) ||
    !server ||
    !tool ||
    schema.type !== "object" ||
    !properties ||
    Object.keys(properties).length ||
    (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length)) ||
    Object.keys(schema).some((k) => !["type", "properties", "required", "$schema"].includes(k))
  )
    return;
  const display = arrayValue(meta.tool_params_display);
  const fields = display
    .slice(0, 8)
    .map((field) => identifier(objectValue(field).name))
    .filter((key): key is string => !!key && key.length <= 40);
  return {
    server,
    tool,
    fieldSummary: fields.length ? fields.join("、") + (fields.length < display.length ? "…" : "") : undefined,
    connector: displayName(meta.connector_name),
    destructive: objectValue(meta.tool_annotations).destructiveHint === true,
    session: meta.persist === "session" || arrayValue(meta.persist).includes("session"),
  };
}

// Older Codex versions encode the same approval as a reserved blocking question.
// Unrelated Allow/Cancel choices must remain ordinary questions.
function legacyCall(params: Record<string, unknown>): ToolCall | undefined {
  const questions = arrayValue(params.questions);
  const item = stringValue(params.itemId);
  if (params.isBlocking === false || !item || questions.length !== 1) return;
  const q = objectValue(questions[0]);
  if (
    q.id !== "mcp_tool_call_approval_" + item ||
    q.header !== "Approve app tool call?" ||
    q.isSecret !== false ||
    q.isOther !== false
  )
    return;
  const labels = arrayValue(q.options).map((o) => objectValue(o).label);
  if (
    labels[0] !== "Allow" ||
    labels.at(-1) !== "Cancel" ||
    labels.length !== new Set(labels).size ||
    !labels.every(
      (label) =>
        typeof label === "string" && ["Allow", SESSION_LABEL, "Allow and don't ask me again", "Cancel"].includes(label),
    )
  )
    return;
  const match = /^Allow the (.+) MCP server to run tool "([^"]+)"\?$/.exec(stringValue(q.question) ?? "");
  const server = identifier(match?.[1]);
  const tool = identifier(match?.[2]);
  if (!server || !tool) return;
  return { server, tool, legacyQuestionId: String(q.id), session: labels.includes(SESSION_LABEL) };
}

function toolCall(method: string, params: Record<string, unknown>) {
  if (!stringValue(params.threadId)?.trim() || !stringValue(params.turnId)?.trim()) return;
  if (params.environmentId != null && !identifier(params.environmentId)) return;
  if (method === MCP_ELICITATION) return nativeCall(params);
  if (method === LEGACY_INPUT) return legacyCall(params);
}

export function mcpApproval(
  method: string,
  params: Record<string, unknown>,
  id?: string | number,
): ApprovalRequest | undefined {
  const call = toolCall(method, params);
  if (!call) return;
  const details = [`服务  ${call.server}`, `工具  ${call.tool}`];
  if (call.connector) details.push("应用  " + call.connector);
  if (params.environmentId) details.push("环境  " + params.environmentId);
  if (call.fieldSummary) details.push("参数名（值已隐藏）  " + call.fieldSummary);
  if (call.destructive) details.push("此工具可能修改或删除数据。");
  return {
    kind: "mcp_tool",
    adapterApprovalId: id === undefined ? undefined : String(id),
    sessionId: String(params.threadId),
    turnId: String(params.turnId),
    itemId: stringValue(params.itemId) ?? String(id ?? call.tool),
    reason: call.server + " · " + call.tool,
    accessDetails: details,
    risk: call.destructive ? "high" : "unknown",
    availableDecisions: call.session ? ["approve", "approve-session", "deny", "cancel"] : ["approve", "deny", "cancel"],
  };
}

export function mcpResponse(
  method: string,
  params: Record<string, unknown>,
  decision: ApprovalDecision,
): Record<string, unknown> {
  const call = toolCall(method, params);
  if (!call || (decision === "approve-session" && !call.session)) throw new Error("MCP 请求不支持此审批方式。");
  const session = decision === "approve-session";
  if (call.legacyQuestionId) {
    const answer = session ? SESSION_LABEL : decision === "approve" ? "Allow" : "Cancel";
    return { answers: { [call.legacyQuestionId]: { answers: [answer] } } };
  }
  const action = session || decision === "approve" ? "accept" : decision === "deny" ? "decline" : "cancel";
  return { action, content: action === "accept" ? {} : null, _meta: session ? { persist: "session" } : null };
}
