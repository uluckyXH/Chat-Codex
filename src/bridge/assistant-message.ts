import type { CodexAssistantMessage } from "../codex/types.js";

const captions = {
  waiting: "等待回答 · 任务已暂停",
  optional: "可选问答 · 任务继续执行",
  notice: "任务通知 · 无需作答",
  approval: "等待审批 · 此操作尚未执行",
  expired: "问题已失效 · 无法再提交",
} as const;

export function interactionHeader(kind: keyof typeof captions, detail?: string): string {
  return `╭─【Chat-Codex 提示】\n│ ${captions[kind]}${detail ? " · " + detail : ""}\n╰────────────`;
}

const listPrefix = /^([0-9０-９]+)(、|[.．](?![0-9０-９])|[)）])\s*(?=\S)/;

export function optionNumbering(options: string[]): "ordered" | "plain" | "mixed" {
  const matches = options.map((label) => listPrefix.exec(label.trim()));
  if (!matches.some(Boolean)) return "plain";
  return matches.every((m, index) => m && m[1]!.normalize("NFKC") === String(index + 1) && m[2] === matches[0]?.[2]) ? "ordered" : "mixed";
}

export function numberedOptions(options: string[]): string[] {
  const kind = optionNumbering(options);
  return options.map((label, i) =>
    kind === "ordered" ? label : kind === "mixed" ? `选项 ${i + 1} · ${label}` : `${i + 1}. ${label}`,
  );
}

/** Accept the words behind a consistent "1、" list, retaining the original label on submit. */
export function optionNames(options: string[]): string[] {
  const ordered = optionNumbering(options) === "ordered";
  return options.map((value) => ordered ? value.trim().replace(listPrefix, "") : value.trim());
}

/** The CLI mirrors the structured questions as a bullet list in the same item. */
export function questionContext(message: CodexAssistantMessage): string {
  const normalize = (value: string) => value.replace(/\r\n?/g, "\n").trim();
  const mirror = normalize(
    (message.questions ?? [])
      .map(({ title, options }) => [title, ...options.map((label) => `- ${label}`)].join("\n"))
      .join("\n\n"),
  );
  const text = normalize(message.text);
  if (text === mirror) return "";
  if (mirror && text.endsWith(`\n\n${mirror}`)) return text.slice(0, -mirror.length).trimEnd();
  return message.text;
}

export function formatAssistantMessage(message: CodexAssistantMessage, hint?: string): string {
  const questions = message.questions ?? [];
  if (!questions.length)
    return message.delivery === "async" ? [interactionHeader("notice"), message.text].join("\n\n") : message.text;
  const markers = "❶❷❸❹❺❻❼❽❾❿";
  const rows = questions.map((question, index) =>
    [
      questions.length > 1 ? `${markers[index] ?? `第 ${index + 1} 题`} ${question.title}` : question.title,
      ...numberedOptions(question.options),
    ].join("\n"),
  );
  const instruction = questions.some((q) => q.options.length)
    ? "请直接回复选项内容，也可以写自己的答案。"
    : "请直接回复你的答案。";
  return [interactionHeader("optional"), questionContext(message), ...rows, hint ?? instruction]
    .filter(Boolean)
    .join("\n\n");
}
