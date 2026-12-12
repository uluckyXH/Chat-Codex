import type { CodexAssistantMessage, CodexUserInputRequest, CodexUserInputResponse } from "./types.js";

export function assistantQuestionRequest(
  sessionId: string,
  turnId: string,
  message: CodexAssistantMessage,
): CodexUserInputRequest | undefined {
  if (!message.itemId || !message.questions?.length) return undefined;
  return {
    adapterRequestId: JSON.stringify(["async", sessionId, turnId, message.itemId]),
    itemId: message.itemId,
    sessionId,
    turnId,
    isBlocking: false,
    questions: message.questions.map((q, index) => ({
      id: JSON.stringify(["request_user_input_async", message.itemId, index]),
      question: q.title,
      options: q.options.map((label) => ({ label })),
      isOther: false,
      isSecret: false,
    })),
  };
}

function boundedTitle(title: string): string {
  let text = "";
  for (const char of title) {
    if (Buffer.byteLength(text + char) > 512) break;
    text += char;
  }
  return text.replace(/[\r\n]/g, " ");
}

/** Async questions are answered with one ordinary, turn-scoped user input, never an RPC response. */
export function asyncAnswerText(request: CodexUserInputRequest, result: CodexUserInputResponse): string | undefined {
  const replies = request.questions.flatMap(({ id, question }) => {
    const parts = result.answers[id]?.answers ?? [];
    if (!parts.length) return [];
    return [
      {
        questionItemId: id,
        question: boundedTitle(question),
        answer: parts.map((part) => part.replace(/^user_note: /, "")).join("\n"),
      },
    ];
  });
  if (!replies.length) return undefined;
  if (replies.some((reply) => Buffer.byteLength(reply.questionItemId) > 512)) {
    return replies.map((r) => `> ${r.question}\n\n${r.answer}`).join("\n\n");
  }
  return `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`;
}
