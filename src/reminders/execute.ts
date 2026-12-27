import type { CodexAdapter, CodexEvent, CodexRunOptions, ReminderClientRole } from "../codex/types.js";
import { requireInput } from "./calendar.js";
import type { Run } from "./store.js";

export type Interaction = Extract<
  CodexEvent,
  {
    type: "approval.requested" | "input.requested" | "approval.resolved" | "input.resolved";
  }
>;

export interface Worker {
  client(role: ReminderClientRole): CodexAdapter;
  emptyDir: string;
  now(): number;
  interact?(run: Run, client: CodexAdapter, event: Interaction, signal: AbortSignal): Promise<void>;
}

const conditionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["notify", "unchanged", "unknown", "failed"] },
    summary: { type: "string" },
  },
  required: ["status", "summary"],
};

interface Turn extends CodexRunOptions {
  cwd: string;
  key: string;
  input: unknown;
  signal: AbortSignal;
  onEvent?(event: CodexEvent): Promise<void> | void;
}

/** Only final output from this exact ephemeral thread and turn can leave the worker. */
export async function isolatedTurn(client: CodexAdapter, turn: Turn): Promise<string> {
  const { signal, cwd, key, input, onEvent, ...options } = turn;
  signal.throwIfAborted();
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= client.stop?.().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const session = await client.startSession({ routeKey: key, cwd });
    signal.throwIfAborted();
    requireInput(session.cwd === cwd, "任务工作目录已变化。");
    let result = "";
    let id: string | undefined;
    for await (const event of client.run(session.id, JSON.stringify(input), { ...options, signal })) {
      signal.throwIfAborted();
      if (event.sessionId !== session.id) continue;
      if (event.type === "turn.started" && !id) id = event.turnId;
      if (!id || event.turnId !== id) continue;
      await onEvent?.(event);
      switch (event.type) {
        case "assistant.completed":
          result = event.text;
          break;
        case "assistant.message":
          if (event.message.phase === "final_answer") result = event.message.text;
          break;
        case "turn.completed":
          requireInput(result.trim(), "Codex 没有生成最终答复。");
          return result.trim();
        case "turn.failed":
        case "turn.interrupted":
          throw new Error("Codex turn did not complete");
      }
    }
    throw new Error("Codex stream ended");
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    await stopping;
  }
}

export async function execute(worker: Worker, run: Run, signal: AbortSignal, checkpoint: () => void) {
  const { job } = run;
  const client = worker.client(job.cwd ? "work" : "reminder");
  const result = await isolatedTurn(client, {
    signal,
    cwd: job.cwd ?? worker.emptyDir,
    key: "scheduled:" + run.id,
    outputSchema: job.condition ? conditionSchema : undefined,
    input: {
      instruction: job.instruction,
      scheduledFor: new Date(run.due).toISOString(),
      startedAt: new Date(worker.now()).toISOString(),
      timeZone: job.zone,
      channel: [job.destination.platform, job.destination.kind].filter(Boolean).join(" "),
      condition: job.condition,
      previousResult: run.previous,
    },
    async onEvent(event) {
      if (event.type === "turn.started") {
        run.thread = event.sessionId;
        run.turn = event.turnId;
        checkpoint();
      }
      if (
        event.type === "approval.requested" ||
        event.type === "input.requested" ||
        event.type === "approval.resolved" ||
        event.type === "input.resolved"
      ) {
        requireInput(job.cwd && worker.interact, "这次提醒无法请求额外权限或输入。");
        await worker.interact(run, client, event, signal);
      }
    },
  });
  if (!job.condition) return result;
  const outcome = JSON.parse(result);
  requireInput(typeof outcome?.summary === "string" && outcome.summary.trim(), "条件检查缺少可核实的结果。");
  if (outcome.status === "unchanged") return undefined;
  requireInput(outcome.status === "notify", "条件检查未能确认结果。");
  return outcome.summary.trim() as string;
}
