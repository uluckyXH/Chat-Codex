import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalManager } from "../../src/approvals/approval-manager.js";
import { channelApprovalRequestFromPending } from "../../src/approvals/channel-approval.js";
import { buildFeishuApprovalCard } from "../../src/channels/feishu/feishu-approval-card.js";
import {
  approvalFromServerRequest,
  approvalKindForMethod,
  responseForApprovalDecision,
} from "../../src/codex/app-server/approval-handler.js";
import { unsupportedServerRequestResponse } from "../../src/codex/app-server/server-request-mapper.js";

const method = "mcpServer/elicitation/request";
const legacy = "item/tool/requestUserInput";
const params = {
  threadId: "thread",
  turnId: "turn",
  mode: "form",
  serverName: "test-notes",
  message: 'Allow the test-notes MCP server to run tool "edit_note"?',
  requestedSchema: { type: "object", properties: {} },
  _meta: {
    codex_approval_kind: "mcp_tool_call",
    tool_name: "edit_note",
    tool_annotations: { destructiveHint: true },
    tool_description: "PRIVATE_DESCRIPTION",
    tool_params: { label: "PRIVATE_CONTENT", token: "PRIVATE_TOKEN" },
    tool_params_display: [
      { name: "label", value: "PRIVATE_CONTENT" },
      { name: "bad\n/ok", value: "PRIVATE_TOKEN" },
    ],
  },
};
const q = {
  id: "mcp_tool_call_approval_abc",
  header: "Approve app tool call?",
  question: params.message,
  isOther: false,
  isSecret: false,
  options: [{ label: "Allow" }, { label: "Cancel" }],
};
const old = { threadId: "thread", turnId: "turn", itemId: "abc", isBlocking: true, questions: [q] };

test("MCP approval uses the typed marker and never forwards a raw message, argument value or description", () => {
  const input = { ...params, message: "PRIVATE_PROMPT\n/ok", environmentId: "local" };
  const request = approvalFromServerRequest(method, 0, input)!;
  assert.equal(approvalKindForMethod(method, input), "mcp_tool");
  assert.equal(request.kind, "mcp_tool");
  assert.equal(request.adapterApprovalId, "0");
  assert.equal(request.risk, "high");
  const manager = new ApprovalManager();
  const item = manager.create("chat", "creator", request);
  const text = manager.formatForChannel(item);
  const card = buildFeishuApprovalCard(channelApprovalRequestFromPending(item));
  for (const rendered of [text, JSON.stringify(card)]) {
    assert.match(rendered, /MCP 工具审批/);
    assert.match(rendered, /test-notes[\s\S]*edit_note[\s\S]*local[\s\S]*label/);
    assert.match(rendered, /修改或删除数据/);
    assert.doesNotMatch(rendered, /PRIVATE_|\/P |bad\\n|tool_params/);
  }
  assert.doesNotMatch(JSON.stringify(item), /PRIVATE_|tool_params/);
  assert.deepEqual(responseForApprovalDecision(method, input, "approve"), {
    action: "accept",
    content: {},
    _meta: null,
  });
  assert.deepEqual(responseForApprovalDecision(method, input, "deny"), {
    action: "decline",
    content: null,
    _meta: null,
  });
  assert.deepEqual(responseForApprovalDecision(method, input, "cancel"), {
    action: "cancel",
    content: null,
    _meta: null,
  });
  assert.throws(() => responseForApprovalDecision(method, input, "approve-session"));
});

test("MCP session grants require an explicit offer and never enable persistent policy", () => {
  for (const persist of ["session", ["session", "always"], "always", true, undefined]) {
    const input = { ...params, _meta: { ...params._meta, persist } };
    const request = approvalFromServerRequest(method, 17, input)!;
    const offered = persist === "session" || Array.isArray(persist);
    assert.equal(request.availableDecisions?.includes("approve-session"), offered);
    assert.equal(responseForApprovalDecision(method, input, "approve")._meta, null);
    if (offered)
      assert.deepEqual(responseForApprovalDecision(method, input, "approve-session"), {
        action: "accept",
        content: {},
        _meta: { persist: "session" },
      });
    else assert.throws(() => responseForApprovalDecision(method, input, "approve-session"));
  }
});

test("a field-bearing, unrelated, unaffiliated or malformed elicitation cannot be accepted as a tool approval", () => {
  for (const change of [
    { mode: "url" },
    { mode: "openai/userVerification" },
    { mode: "openai/form" },
    { mode: "openai/elicitation/create" },
    { threadId: "" },
    { turnId: null },
    { serverName: "bad\n/OK" },
    { environmentId: "bad\n/OK" },
    { _meta: null },
    { _meta: { ...params._meta, codex_approval_kind: "browser_auth" } },
    { _meta: { ...params._meta, codex_requires_user_input: true } },
    { _meta: { ...params._meta, tool_name: "bad\u202Ename" } },
    { requestedSchema: null },
    { requestedSchema: { type: "object" } },
    { requestedSchema: { type: "object", properties: [] } },
    { requestedSchema: { type: "object", properties: { note: { type: "string" } } } },
    { requestedSchema: { ...params.requestedSchema, required: ["note"] } },
  ]) {
    const input = {
      ...params,
      ...change,
      message: "PRIVATE_INPUT",
      url: "https://example.test/private",
      challenge: "PRIVATE_PROOF",
    };
    assert.equal(approvalFromServerRequest(method, "req", input), undefined);
    assert.throws(() => responseForApprovalDecision(method, input, "approve"));
    const fallback = unsupportedServerRequestResponse(method, input);
    assert.deepEqual(fallback.result, { action: "cancel", content: null, _meta: null });
    assert.doesNotMatch(JSON.stringify(fallback), /PRIVATE_|example\.test/);
  }
});

test("legacy tool approval binds the reserved question to its call and returns exact labels", () => {
  assert.equal(approvalFromServerRequest(legacy, "req", old)?.kind, "mcp_tool");
  for (const decision of ["approve", "deny", "cancel"] as const)
    assert.deepEqual(responseForApprovalDecision(legacy, old, decision), {
      answers: { [q.id]: { answers: [decision === "approve" ? "Allow" : "Cancel"] } },
    });
  assert.throws(() => responseForApprovalDecision(legacy, old, "approve-session"));
  const scoped = {
    ...old,
    questions: [{ ...q, options: [{ label: "Allow" }, { label: "Allow for this session" }, { label: "Cancel" }] }],
  };
  assert.deepEqual(responseForApprovalDecision(legacy, scoped, "approve-session"), {
    answers: { [q.id]: { answers: ["Allow for this session"] } },
  });
  for (const invalid of [
    { ...old, itemId: "wrong" },
    { ...old, isBlocking: false },
    { ...old, questions: [q, q] },
    ...[
      { id: "ordinary" },
      { isSecret: true },
      { isOther: true },
      { header: "OK?" },
      { question: "Allow another action?" },
      { options: [{ label: "Allow" }] },
    ].map((change) => ({ ...old, questions: [{ ...q, ...change }] })),
  ])
    assert.equal(approvalFromServerRequest(legacy, 1, invalid), undefined);
});

test("an expired MCP approval cannot authorize an action or be consumed again", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 14) });
  const manager = new ApprovalManager({ ttlMs: 1000 });
  const item = manager.create("chat", "creator", approvalFromServerRequest(method, "req", params)!);
  t.mock.timers.tick(1001);
  assert.equal(manager.list("chat").length, 0);
  assert.throws(() => manager.beginResolution(item.approvalKey, "chat", "approve", "creator"));
  assert.equal(item.status, "expired");
});
