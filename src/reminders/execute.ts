import type { Run } from "./store.js";
import { requireInput } from "./calendar.js";

export class LegacyWorkError extends Error {}
export class ReminderBusyError extends Error {}
export class ReminderInterrupted extends Error {}

/** The route queue owns the single Codex turn. The engine only checkpoints its identity and final result. */
export type RunInChat = (run: Run, signal: AbortSignal, checkpoint: () => void) => Promise<string>;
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

export function scheduledPrompt(run: Run) {
  const { instruction, condition } = run.job;
  return [
    "This is a scheduled task.",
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
