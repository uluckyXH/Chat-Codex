import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent } from "../../src/codex/types.js";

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
