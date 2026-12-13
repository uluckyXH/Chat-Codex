import { stripVTControlCharacters } from "node:util";
import type { CodexProgressKind } from "../codex/types.js";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Only user-facing Codex summaries. A shell invocation, a tool result, a
// transport error or a synthetic activity indicator is not a summary.
export function isSummary(kind: CodexProgressKind | undefined, text: string): boolean {
  return (kind === "reasoning" || kind === "todo") && !/^正在(?:分析|规划)[.…。]*$/.test(text.trim());
}

/** Weixin tool items have a name and status, but no separate message body. */
export function summaryToolName(text: string): string {
  const line = stripVTControlCharacters(text)
    .replace(/```[\s\S]*?(?:```|$)/g, " [代码] ")
    .replace(/(?:https?:\/\/|file:\/\/)\S+/gi, "[链接]")
    .replace(/\b(?:bearer\s+\S+|sk-[a-z0-9_-]{8,}|(?:[\w-]*(?:token|password|secret|api[_-]?key|authorization))\s*[:=]\s*(?:bearer\s+)?\S+)/gi, "[已隐藏]")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim();
  if (!line) return "";
  const name = "Agent " + line;
  // A local field budget, not a server quota. Keep one pair per summary.
  if (Buffer.byteLength(name) <= 1200) return name;
  let bytes = 0;
  for (const { segment, index } of graphemes.segment(name)) {
    bytes += Buffer.byteLength(segment);
    if (bytes > 1197) return name.slice(0, index) + "…";
  }
  return name;
}

// A fixed, literal tool name for the opt-in protocol check. Never use
// arguments, chat content or the current summary as the test payload.
export const PROGRESS_TEST_NAME = "read";

export const progressReceiptLabels = {
  withId: "接口已返回消息 ID",
  noId: "收到回执，无消息 ID",
  empty: "空响应，送达未知",
  unknown: "送达未知",
  failed: "发送失败",
  skipped: "未发送",
} as const;

export type ProgressReceipt = keyof typeof progressReceiptLabels;

export function hasProgressReceipt(receipt: ProgressReceipt): boolean {
  return receipt === "withId" || receipt === "noId";
}
