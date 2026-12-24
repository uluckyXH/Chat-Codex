import { approvalFromServerRequest } from "../../src/codex/app-server/approval-handler.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent } from "../../src/codex/types.js";

export class NetworkApprovalCodex extends MockCodexAdapter {
  constructor(private readonly decisions = ["accept", "cancel"]) {
    super();
  }

  override async *run(sessionId: string): AsyncIterable<CodexEvent> {
    const turnId = "network-turn";
    const approval = approvalFromServerRequest("item/commandExecution/requestApproval", "network-request", {
      kind: "command", threadId: sessionId, turnId, itemId: "network-item", reason: "下载依赖",
      networkApprovalContext: { host: "packages.example", protocol: "https", port: 8443 },
      additionalPermissions: { network: { enabled: true }, fileSystem: { write: ["/cache"] } },
      availableDecisions: this.decisions,
    })!;
    yield { type: "turn.started", sessionId, turnId };
    yield { type: "approval.requested", sessionId, turnId, approval };
    yield { type: "turn.completed", sessionId, turnId };
  }
}
