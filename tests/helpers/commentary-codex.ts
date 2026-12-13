import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent } from "../../src/codex/types.js";

/** Same event stream for Weixin, Feishu DMs and group chats. */
export class MixedCommentaryCodex extends MockCodexAdapter {
  constructor(private readonly fail = false) {
    super();
  }

  override async *run(sessionId: string): AsyncIterable<CodexEvent> {
    const key = { sessionId, turnId: "mixed-turn" };
    yield { ...key, type: "turn.started" };
    for (const kind of ["reasoning", "todo", "search", "file_change", "command", "tool", "other"] as const) {
      yield { ...key, type: "assistant.progress", kind, text: `local-only-${kind}` };
    }
    for (const phase of ["start", "end"] as const) {
      yield { ...key, type: "tool.progress", progress: { phase, itemId: "tool-id", toolName: "local-only-invocation" } };
    }
    yield { ...key, type: "assistant.commentary", itemId: "comment", text: "我在核对测试结果。" };
    for (const visibility of ["local", "channel"] as const) {
      yield { ...key, type: "codex.notification", notification: {
        method: "warning", kind: "warning", visibility, dedupeKey: visibility, dedupeWindowMs: 0,
        text: visibility === "local" ? "local-only-warning" : "服务警告",
      } };
    }
    if (this.fail) {
      yield { ...key, type: "turn.failed", error: "验证失败" };
      return;
    }
    yield { ...key, type: "assistant.completed", text: "任务最终结果" };
    yield { ...key, type: "turn.completed" };
  }
}
