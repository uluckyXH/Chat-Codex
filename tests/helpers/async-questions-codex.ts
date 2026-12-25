import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import { codexInputPlainText } from "../../src/codex/input.js";
import type { CodexEvent, CodexPromptInput, CodexSessionStatus } from "../../src/codex/types.js";

export class AsyncQuestionsCodex extends MockCodexAdapter {
  readonly submissions: string[] = [];
  private release?: () => void;

  constructor(private readonly questions = [
    { title: "范围？", options: ["接口", "文档"] },
    { title: "格式？", options: ["1、短文", "2、表格"] },
    { title: "语言？", options: ["中文", "英文", "双语"] },
  ]) {
    super();
  }

  override async getStatus(sessionId: string): Promise<CodexSessionStatus> {
    return this.release ? { type: "running", turnId: "questions" } : super.getStatus(sessionId);
  }

  override async *run(sessionId: string): AsyncIterable<CodexEvent> {
    const turn = { sessionId, turnId: "questions" };
    const answered = new Promise<void>((resolve) => { this.release = resolve; });
    yield { ...turn, type: "turn.started" };
    yield {
      ...turn, type: "assistant.message",
      message: {
        itemId: "sheet", text: "", delivery: "async",
        questions: this.questions,
      },
    };
    await answered;
    this.release = undefined;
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
