import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent } from "../../src/codex/types.js";
import { approvalFromServerRequest } from "../../src/codex/app-server/approval-handler.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

export class ApprovalStream extends MockCodexAdapter {
  readonly gate = deferred();
  readonly ended = deferred();
  override async *run(sessionId: string): AsyncIterable<CodexEvent> {
    const turn = { sessionId, turnId: "turn" };
    yield { type: "turn.started", ...turn };
    for (const key of ["alpha", "beta", "beta", "gamma"]) {
      yield {
        type: "approval.requested", ...turn,
        approval: { ...turn, kind: "command", itemId: "item", adapterApprovalId: key, command: `run-${key}`,
          availableDecisions: ["approve", "cancel"] },
      };
    }
    this.ended.resolve();
    await this.gate.promise;
    yield { type: "approval.resolved", ...turn, adapterApprovalId: "alpha" };
    yield { type: "approval.resolved", ...turn, adapterApprovalId: "gamma" };
    yield { type: "turn.completed", ...turn };
  }
  async stop() { this.gate.resolve(); }
}

export class McpApprovalStream extends ApprovalStream {
  override async *run(sessionId: string): AsyncIterable<CodexEvent> {
    const turnId = "mcp-turn";
    yield { type: "turn.started", sessionId, turnId };
    for (const tool of ["edit_note", "remove_note"]) {
      const approval = approvalFromServerRequest("mcpServer/elicitation/request", tool, {
        threadId: sessionId,
        turnId,
        mode: "form",
        serverName: "test-notes",
        message: `Allow the test-notes MCP server to run tool "${tool}"?`,
        requestedSchema: { type: "object", properties: {} },
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          tool_name: tool,
          tool_params: { body: "fixture-private-body" },
          ...(tool === "remove_note" ? { persist: "session" } : {}),
        },
      })!;
      yield { type: "approval.requested", sessionId, turnId, approval };
    }
    this.ended.resolve();
    await this.gate.promise;
    yield { type: "turn.completed", sessionId, turnId };
  }
}
