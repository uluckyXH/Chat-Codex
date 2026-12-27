import type { Run } from "./store.js";
import { displayTime, requireInput } from "./calendar.js";

export class LegacyWorkError extends Error {}
export class ReminderInterrupted extends Error {}

/** Null means the active turn accepted a supplement. Its existing owner delivers the reply. */
export type RunInChat = (run: Run, signal: AbortSignal, checkpoint: () => void) => Promise<string | null>;
export interface ScheduledTurn {
  run: Run;
  check(): void;
  checkpoint(): void;
}

export const conditionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["notify", "unchanged", "unknown", "failed"] },
    summary: { type: "string" },
  },
  required: ["status", "summary"],
};

const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function timestamp(at: number, zone: string) {
  const local = displayTime(at, zone);
  return local + " " + weekdays[new Date(local.slice(0, 10) + "T00:00Z").getUTCDay()];
}

export function missedNotice(run: Run) {
  const { zone, instruction } = run.job;
  const gap = run.missed!;
  return [
    "【Chat-Codex · 定时任务错过执行】",
    instruction,
    `原定时间  ${displayTime(run.due, zone)} ${zone}`,
    gap.reason === "restart"
      ? "服务启动时已过期，未投递给 Codex。"
      : "检测到服务中断、休眠或时钟跳变，未投递给 Codex。",
    gap.count && gap.count > 1 ? `共错过 ${gap.count} 次，不再补执行。` : "",
    gap.next === null
      ? "单次任务已结束，如仍需要请重新设置。"
      : "下次执行  " + displayTime(gap.next, zone) + " " + zone,
  ]
    .filter(Boolean)
    .join("\n");
}

export function scheduledPrompt(run: Run, dispatchedAt = run.dispatchedAt ?? run.due) {
  const { instruction, condition } = run.job;
  return [
    "This is a scheduled task.",
    [
      "Scheduled for: " + timestamp(run.due, run.job.zone),
      "Dispatched at: " + timestamp(dispatchedAt, run.job.zone),
      "Timezone: " + run.job.zone,
    ].join("\n"),
    instruction,
    condition,
    condition && run.previous ? "Previous result:\n" + run.previous : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function scheduledResult(run: Run, text: string) {
  const result = text.trim();
  requireInput(result, "Codex 没有生成最终答复。");
  if (!run.job.condition) return result;
  const outcome = JSON.parse(result);
  requireInput(typeof outcome?.summary === "string" && outcome.summary.trim(), "条件检查缺少可核实的结果。");
  if (outcome.status === "unchanged") return undefined;
  requireInput(outcome.status === "notify", "条件检查未能确认结果。");
  return outcome.summary.trim() as string;
}
