import type {
  CodexAssistantMessage,
  CodexUserInputQuestion,
  CodexUserInputRequest,
  CodexUserInputResponse,
} from "../codex/types.js";
import { numberReply, type ChannelTarget } from "../protocol/channel.js";
import { formatAssistantMessage, interactionHeader, numberedOptions, optionNames, optionNumbering } from "./assistant-message.js";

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
  if (selected.freeform && !note && !sheet.assistant && question.isOther)
    return `选「其他」需要补充说明，请在序号后写建议，例如「${value} 改用表格」。`;
  return [selected.answer, ...(note ? [`user_note: ${note}`] : [])];
}

export interface ReplyShortcut {
  kind: "numbers" | "text" | "lines";
  mode: "direct" | "quote";
}

/** Once a draft exists, prompts and plain replies refer only to the next unanswered question. */
export function currentSheet(sheet: QuestionSheet): QuestionSheet {
  if (!Object.keys(sheet.answers).length) return sheet;
  const question = sheet.request.questions[sheet.currentQuestionIndex]!;
  return { ...sheet, request: { ...sheet.request, questions: [question] } };
}

export function replyShortcut(sheet: QuestionSheet, mode: ReplyShortcut["mode"]): ReplyShortcut | undefined {
  if ((!sheet.assistant && sheet.request.isBlocking === false) || sheet.target.conversation.kind !== "direct") return;
  const { questions } = sheet.request;
  if (questions.length === 1 && !questions[0]!.options.length) return { kind: "text", mode };
  if (
    questions.length > 0 &&
    questions.every(({ options }) => (questions.length === 1 || options.length <= 9) && optionNumbering(options.map((o) => o.label)) !== "mixed")
  ) return { kind: questions.every(q => q.options.length) ? "numbers" : "lines", mode };
}

function batchExample(questions: CodexUserInputQuestion[]): string {
  return questions.map((q, i) => Math.min(i + 1, q.options.length)).join(" ");
}

export function shortcutHint(sheet: QuestionSheet, { kind, mode }: ReplyShortcut, review: boolean): string {
  const { questions } = sheet.request;
  const collision = questions.some(q => optionNames(q.options.map(o => o.label)).includes("跳过"));
  const prefix = (collision ? "选名为「跳过」的选项请用序号，直接写「跳过」表示不答。\n" : "") +
    (mode === "quote" ? "引用本条消息，" : "");
  if (kind === "text") {
    const hint = `💡 ${prefix}直接回复文字即可。暂时不答就回「跳过」。`;
    return mode === "quote" && review ? `${hint}\n无法引用时可发送 /q Q${sheet.ref} ${sheet.currentQuestionIndex + 1} 文本 你的回答` : hint;
  }
  if (kind === "lines") {
    const order = questions.map(q => q.options.length ? "选项数字" : "文字");
    const guide = order.includes("选项数字") ? `\n按题序填  ${order.join(" → ")}` : "";
    const hint = `💡 ${prefix}每题一行，写完 ${questions.length} 行一起发送。${guide}\n不答的那行写「跳过」。`;
    const first = questions[0]!.options.length ? `/a1@Q${sheet.ref}` : `/q Q${sheet.ref} 1 文本 你的回答`;
    return mode === "quote" && review ? `${hint}\n无法引用时，先答第一题，例如 ${first}` : hint;
  }
  const example = batchExample(questions);
  const names = optionNames(choices(questions[0]!).map((o) => o.label));
  const range = names.length > 5 ? `1 到 ${names.length}` : names.map((_, i) => i + 1).join("、");
  const unique = new Set(names).size === names.length && names.every(name => !/^\d+$|^\/|[\r\n]/.test(name));
  const hint = questions.length === 1
    ? `${prefix}直接回复 ${range} 选择。${unique && !collision ? "也可回复选项原文。" : ""}${collision ? "" : "回「跳过」可不答。"}`
    : `💡 ${prefix}按题序回复数字，例如 ${example}，也可用逗号或顿号分隔。\n也可每行写一个选项，不答的那行写「跳过」。`;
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
  const invalid = selections.findIndex(({ value }, i) => value < 1 || value > choices(questions[i]!).length);
  if (invalid >= 0) {
    return `第 ${invalid + 1} 题只有 ${choices(questions[invalid]!).length} 个选项，请重新回复${questions.length > 1 ? "整组" : ""}数字。`;
  }
}

/** Undefined leaves ordinary conversation alone. Errors never echo an answer. */
export function shortcutSelections(
  sheet: QuestionSheet, kind: ReplyShortcut["kind"], text: string, quoted: boolean,
): Selection[] | string | undefined {
  const { questions } = sheet.request;
  if (kind === "text") return [text === "跳过" ? { value: 0 } : { value: -1, note: text }];
  const numbers = kind === "numbers" && !/[\r\n]/.test(text) ? numberReply(text) : undefined;
  if (numbers) {
    const values = numbers.map(value => ({ value }));
    // A multi-digit number with no matching option can be ordinary chat. Never split it.
    if (!quoted && values.length === 1 && text.length > 1 &&
        (questions.length !== 1 || !choices(questions[0]!)[values[0]!.value - 1])) return;
    return numberReplyError(sheet, values) ?? values;
  }
  const lines = text.split(/\r\n?|\n/).map(line => line.trim());
  if (lines.length !== questions.length) {
    if (lines.length === 1 && !quoted) return;
    return `共 ${questions.length} 题，收到 ${lines.length} 行。请每题一行，整组一起发送。`;
  }
  const answers: Selection[] = [];
  for (const [index, q] of questions.entries()) {
    const line = lines[index]!;
    if (!line) return `第 ${index + 1} 行为空。请填好后一起发送，暂时不答可写「跳过」。`;
    const options = choices(q);
    const labels = options.map(o => o.label.trim());
    const custom = q.isOther && !sheet.assistant && line.match(/^([0-9０-９]{1,2})\s+(.+)$/);
    if (custom) {
      const value = Number(custom[1]!.normalize("NFKC"));
      if (options[value - 1]?.freeform) {
        answers.push({ value, note: custom[2] });
        continue;
      }
    }
    const digits = numberReply(line);
    const names = optionNames(labels);
    const matches = labels.flatMap((label, i) => label === line || names[i] === line ? [i + 1] : []);
    if (line === "跳过") answers.push({ value: 0 });
    else if (!labels.length) answers.push({ value: -1, note: line });
    else if (digits && digits.length > 1) return `第 ${index + 1} 题只能选一项，请回复一个序号。`;
    else if (matches.length > 1 || (matches.length && /^\d+$/.test(line) && Number(line) !== matches[0])) {
      return questions.length === 1 ? "选项有歧义，请用 /a 加序号选择，例如 /a2。" : `第 ${index + 1} 题的选项有歧义，请改用序号后一起发送。`;
    } else if (matches.length === 1) answers.push({ value: matches[0]! });
    else if (digits?.[0] && digits[0] <= labels.length) answers.push({ value: digits[0] });
    else if (questions.length === 1 && !quoted) return;
    else if (sheet.assistant && questions.length === 1 && quoted && !/^[0-9０-９]+$/.test(line)) answers.push({ value: -1, note: line });
    else return `第 ${index + 1} 题只有 ${labels.length} 个选项。请按选项序号修改后一起发送。`;
  }
  return answers;
}

export function questionText(sheet: QuestionSheet, all: boolean, replyHint?: string, direct = false): string {
  const { questions, isBlocking } = sheet.request;
  const partial = !!Object.keys(sheet.answers).length;
  if (sheet.assistant && all && replyHint && !partial) return formatAssistantMessage(sheet.assistant, replyHint);
  const group = sheet.target.conversation.kind === "group";
  const optional = isBlocking === false;
  const suffix = group || (optional && !(direct && sheet.assistant)) ? `@Q${sheet.ref}` : "";
  const current = sheet.currentQuestionIndex;
  const n = questions.length;
  const batch =
    !partial && n > 1 && questions.every((q) => q.options.length)
      ? `按题序回复 /a${suffix} ${batchExample(questions)}`
      : "";
  const command = `/a1${suffix}`;
  const review = direct ? "/q 重看" : `/q Q${sheet.ref} 重看`;
  if (sheet.assistant && all && !Object.keys(sheet.answers).length) {
    const hint = questions[0]!.options.length
      ? `回复 ${command} 选第 1 项，换数字可选其他项。`
      : `回复 ${command} 后接你的回答。`;
    return formatAssistantMessage(
      sheet.assistant,
      [group ? "群聊请 @机器人 回复。" : "", batch || hint].filter(Boolean).join("\n"),
    );
  }

  const progress = `已答 ${Object.keys(sheet.answers).length}/${n}，当前第 ${current + 1} 题`;
  const lines = [
    interactionHeader(optional ? "optional" : "waiting"),
    optional ? (suffix ? `问题组 Q${sheet.ref} · ${progress}` : progress)
      : `Codex 暂停了当前任务，需要你确认后继续。${direct ? "" : "Q" + sheet.ref}`,
  ];
  if (group) lines.push("群聊中成员先回复者生效；飞书群聊请 @机器人 回复命令。");
  if (partial && !optional) lines.push(progress);
  const simple = !!replyHint;
  if (!simple && n === 1 && questions[0]!.options.length) lines.push("直接回复下面一条命令：");
  for (const [i, q] of questions.entries()) {
    if (!all && i !== current) continue;
    lines.push(
      "",
      `问题 ${i + 1}/${n}${q.header ? ` · ${q.header}` : ""}${Object.hasOwn(sheet.answers, q.id) ? "（已答）" : ""}`,
      q.question,
    );
    const options = choices(q);
    if (!options.length) {
      if (i === current) lines.push(simple ? "这个问题没有预设选项。" : `这个问题没有预设选项。请回复 ${command} 你的回答。`);
      else if (!Object.hasOwn(sheet.answers, q.id)) lines.push("本题填写文字。");
    }
    const labels = numberedOptions(options.map((o) => o.label));
    options.forEach((choice, j) => {
      const prefix = !simple && (n === 1 || !all) ? `/a${j + 1}${suffix} ${choice.label}` : labels[j]!;
      const note = choice.freeform && q.isOther
        ? simple ? ` · 选这项请写「${j + 1} 你的建议」` : " 你的建议"
        : "";
      const description = q.options[j]?.description ?? (!note ? choice.description : undefined);
      lines.push(`${prefix}${note}${description ? ` · ${description}` : ""}`);
    });
  }
  lines.push("");
  if (replyHint) lines.push(replyHint);
  else if (all && batch) lines.push(batch);
  if (!replyHint && n > 1 && questions[current]?.options.length)
    lines.push(`逐题回复 ${command} 选当前第 ${current + 1} 题的第一项，命令后可补充文字。`);
  if (!simple) lines.push(`/a0${suffix} 跳过这个问题`);
  lines.push(review);
  if (!optional)
    lines.push(
      `${Math.max(1, Math.ceil((sheet.expiresAt - Date.now()) / 60000))} 分钟后只提交已答内容。不会默认选择推荐项，Codex 会自己决定下一步。`,
      group ? "停止任务需由管理员 @机器人 发送 /stop。" : "要停止整个任务，请回复 /stop。",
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
  const batch = body.match(/^\/a(?:@q([a-z0-9_-]+))?\s+([\s\S]+)$/i);
  const values = batch && numberReply(batch[2]!);
  if (batch && values)
    return {
      type: "batch",
      ref: batch[1]?.toLowerCase(),
      selections: values.map(value => ({ value })),
    };
  const one = body.match(/^\/a(\d+)(?:@q([a-z0-9_-]+))?(?:\s+([\s\S]*))?$/i);
  if (one) {
    return { type: "one", ref: one[2]?.toLowerCase(), selection: { value: Number(one[1]), note: one[3] } };
  }
  return /^\/(?:a(?:\d|@|\s|$)|q(?:\s|$))/i.test(body) ? { type: "invalid" } : undefined;
}
