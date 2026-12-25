import type {
  CodexAssistantMessage,
  CodexUserInputQuestion,
  CodexUserInputRequest,
  CodexUserInputResponse,
} from "../codex/types.js";
import type { ChannelTarget } from "../protocol/channel.js";
import { formatAssistantMessage, interactionHeader, numberedOptions, optionNumbering } from "./assistant-message.js";

export interface QuestionSheet {
  ref: string;
  target: ChannelTarget;
  request: CodexUserInputRequest;
  assistant?: CodexAssistantMessage;
  answers: CodexUserInputResponse["answers"];
  currentQuestionIndex: number;
  expiresAt: number;
}

export interface Selection {
  value: number;
  note?: string;
}

export function choices(q: CodexUserInputQuestion) {
  const items = q.options.map(({ label, description }) => ({
    label,
    answer: label,
    description,
    freeform: /^(none of the above|other)$|其他|其它|自定义|补充说明|补充建议|other suggestion/i.test(label.trim()),
  }));
  if (q.isOther && items.length > 0 && !items.some((item) => item.freeform)) {
    items.push({ label: "其他", answer: "None of the above", description: "可以写自己的建议。", freeform: true });
  }
  return items;
}

export function answerFor(sheet: QuestionSheet, index: number, selection: Selection): string[] | string {
  const question = sheet.request.questions[index];
  if (!question) return "题号无效。";
  const { value } = selection;
  const note = selection.note?.trim();
  if (value === 0) return note ? "跳过时请不要附带文字。" : [];
  const options = choices(question);
  if (!options.length || (sheet.assistant && value === -1)) {
    if (value !== 1 && value !== -1) return "这个问题没有预设选项。";
    if (!note) return "这个问题需要文字说明。";
    return [`user_note: ${note}`];
  }
  const selected = options[value - 1];
  if (!selected) return `没有 /a${value} 这个选项。`;
  if (selected.freeform && !note && !sheet.assistant && question.isOther) return "请选择其他时附加你的建议。";
  return [selected.answer, ...(note ? [`user_note: ${note}`] : [])];
}

export interface ReplyShortcut {
  kind: "numbers" | "text";
  mode: "direct" | "quote";
}

export function replyShortcut(sheet: QuestionSheet, mode: ReplyShortcut["mode"]): ReplyShortcut | undefined {
  if (!sheet.assistant || sheet.target.conversation.kind !== "direct") return;
  const { questions } = sheet.request;
  if (questions.length === 1 && !questions[0]!.options.length) return { kind: "text", mode };
  if (
    questions.length > 0 &&
    questions.every(
      ({ options }) =>
        options.length > 0 && options.length <= 9 && optionNumbering(options.map((o) => o.label)) !== "mixed",
    )
  ) return { kind: "numbers", mode };
}

function batchExample(questions: CodexUserInputQuestion[]): string {
  return questions.map((q, i) => Math.min(i + 1, q.options.length)).join(" ");
}

export function shortcutHint(sheet: QuestionSheet, { kind, mode }: ReplyShortcut, review: boolean): string {
  const { questions } = sheet.request;
  const prefix = mode === "quote" ? "引用本条消息，" : "";
  if (kind === "text") {
    const hint = `💡 ${prefix}直接回复文字即可。`;
    return mode === "quote" && review ? `${hint}\n无法引用时可发送 /q Q${sheet.ref} 1 文本 你的回答` : hint;
  }
  const example = batchExample(questions);
  const hint = questions.length === 1
    ? `${prefix}直接回复 ${questions[0]!.options.map((_, i) => i + 1).join("、")} 选择，也可以直接写答案。`
    : `💡 ${prefix}按题序回复数字，例如 ${example}\n也可以直接用文字回答。`;
  if (mode === "quote" && review) {
    // Keep an explicit fallback for clients that cannot supply a quoted message ID.
    return `${hint}\n无法引用时可发送 /a@Q${sheet.ref} ${example}`;
  }
  return hint;
}

export function numberReplyError(sheet: QuestionSheet, selections: Selection[]): string | undefined {
  const { questions } = sheet.request;
  if (selections.length !== questions.length) {
    if (questions.length === 1) return "这道题只能选一项，请回复一个选项数字。";
    return `本组共 ${questions.length} 题，每题选一项，请按题序回复，例如 ${batchExample(questions)}。`;
  }
  // A bare zero must not silently skip a question as the explicit /a0 command does.
  const invalid = selections.findIndex(({ value }, i) => value < 1 || value > questions[i]!.options.length);
  if (invalid >= 0) {
    return `第 ${invalid + 1} 题只有 ${questions[invalid]!.options.length} 个选项，请重新回复${questions.length > 1 ? "整组" : ""}数字。`;
  }
}

export function questionText(sheet: QuestionSheet, all: boolean, replyHint?: string): string {
  const { questions, isBlocking } = sheet.request;
  if (sheet.assistant && all && replyHint) return formatAssistantMessage(sheet.assistant, replyHint);
  const group = sheet.target.conversation.kind === "group";
  const optional = isBlocking === false;
  const suffix = optional || group ? `@Q${sheet.ref}` : "";
  const current = sheet.currentQuestionIndex;
  const n = questions.length;
  const batch =
    n > 1 && questions.every((q) => q.options.length)
      ? `按题序回复 /a${suffix} ${batchExample(questions)}`
      : "";
  const command = `/a1${suffix}`;
  const review = `/q Q${sheet.ref} 重看`;
  if (sheet.assistant && all) {
    const hint = questions[0]!.options.length
      ? `用 ${command} 选择当前题第一项，或回复选项内容。`
      : `用 ${command} 你的回答 补充文字。`;
    return formatAssistantMessage(
      sheet.assistant,
      [group ? "群聊请 @机器人 回复。" : "", batch, hint, review].filter(Boolean).join("\n"),
    );
  }

  const lines = [
    interactionHeader(optional ? "optional" : "waiting"),
    optional ? `问题组 Q${sheet.ref}` : `Codex 暂停了当前任务，需要你确认后继续。Q${sheet.ref}`,
  ];
  if (group) lines.push("群聊中成员先回复者生效；飞书群聊请 @机器人 回复命令。");
  if (n === 1 && questions[0]!.options.length) lines.push("直接回复下面一条命令：");
  for (const [i, q] of questions.entries()) {
    if (!all && i !== current) continue;
    lines.push(
      "",
      `问题 ${i + 1}/${n}${q.header ? ` · ${q.header}` : ""}${Object.hasOwn(sheet.answers, q.id) ? "（已答）" : ""}`,
      q.question,
    );
    const options = choices(q);
    if (!options.length) {
      lines.push(`这个问题没有预设选项。请回复 ${i === current ? command : `/q Q${sheet.ref} ${i + 1} 文本`} 你的回答。`);
    }
    const labels = numberedOptions(options.map((o) => o.label));
    options.forEach((choice, j) => {
      const prefix = n === 1 || !all ? `/a${j + 1}${suffix} ${choice.label}` : labels[j]!;
      lines.push(`${prefix}${choice.freeform ? "：你的建议" : ""}${choice.description ? ` · ${choice.description}` : ""}`);
    });
  }
  lines.push("");
  if (all && batch) lines.push(batch);
  if (n > 1 && questions[current]?.options.length)
    lines.push(`逐题回复 ${command} 选当前第 ${current + 1} 题的第一项，命令后可补充文字。`);
  lines.push(`/a0${suffix} 跳过这个问题`, review);
  if (!optional)
    lines.push(
      `${Math.max(1, Math.ceil((sheet.expiresAt - Date.now()) / 60000))} 分钟内未回复会按 /a0 处理。不会默认选择推荐项，Codex 会自己决定下一步。`,
      "要停止整个任务，请回复 /stop。",
    );
  return lines.join("\n");
}

export type AnswerAction =
  | { type: "review"; ref?: string }
  | { type: "batch"; ref?: string; selections: Selection[] }
  | { type: "one"; ref?: string; index?: number; selection: Selection }
  | { type: "invalid" };

export function parseAnswer(text: string): AnswerAction | undefined {
  const body = text.trim();
  if (/^\/q$/i.test(body)) return { type: "review" };
  const question = body.match(/^\/q\s+q([a-z0-9_-]+)(?:\s+(\d+)\s+(\d+|文本)(?:\s+([\s\S]+))?)?$/i);
  if (question) {
    const ref = question[1]!.toLowerCase();
    if (!question[2]) return { type: "review", ref };
    return {
      type: "one",
      ref,
      index: Number(question[2]) - 1,
      selection: { value: question[3] === "文本" ? -1 : Number(question[3]), note: question[4] },
    };
  }
  const batch = body.match(/^\/a(?:@q([a-z0-9_-]+))?\s+(\d+(?:\s+\d+)*)$/i);
  if (batch)
    return {
      type: "batch",
      ref: batch[1]?.toLowerCase(),
      selections: batch[2]!.split(/\s+/).map((v) => ({ value: Number(v) })),
    };
  const one = body.match(/^\/a(\d+)(?:@q([a-z0-9_-]+))?(?:\s+([\s\S]*))?$/i);
  if (one && !/^(?:[,，]|\d+(?:\s|,|，|$))/.test(one[3] ?? "")) {
    return { type: "one", ref: one[2]?.toLowerCase(), selection: { value: Number(one[1]), note: one[3] } };
  }
  return /^\/(?:a(?:\d|@|\s|$)|q(?:\s|$))/i.test(body) ? { type: "invalid" } : undefined;
}
