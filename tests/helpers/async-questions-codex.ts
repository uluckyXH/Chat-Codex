import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import { codexInputPlainText } from "../../src/codex/input.js";
import type { CodexEvent, CodexPromptInput } from "../../src/codex/types.js";

export class AsyncQuestionsCodex extends MockCodexAdapter {
  readonly submissions: string[] = [];
  private release?: () => void;

  override async *run(sessionId: string): AsyncIterable<CodexEvent> {
    const turn = { sessionId, turnId: "questions" };
    const answered = new Promise<void>((resolve) => { this.release = resolve; });
    yield { ...turn, type: "turn.started" };
    yield {
      ...turn, type: "assistant.message",
      message: {
        itemId: "sheet", text: "", delivery: "async",
        questions: [
          { title: "范围？", options: ["接口", "文档"] },
          { title: "格式？", options: ["1、短文", "2、表格"] },
          { title: "语言？", options: ["中文", "英文", "双语"] },
        ],
      },
    };
    await answered;
    yield { ...turn, type: "assistant.completed", text: "答题完成" };
    yield { ...turn, type: "turn.completed" };
  }

  async steer(_sessionId: string, prompt: CodexPromptInput) {
    this.submissions.push(codexInputPlainText(prompt));
    this.release?.();
  }

  async stop() {
    this.release?.();
  }
}
