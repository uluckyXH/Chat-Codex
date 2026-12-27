import {
  formatApprovalCommandForDisplay,
  formatTerminalInputForDisplay,
  normalizeApprovalDecision,
} from "../approvals/approval-policy.js";
import {
  answerFor,
  choices,
  shortcutSelections,
  type QuestionSheet,
  type Selection,
} from "../bridge/question-sheet.js";
import type { CodexAdapter, CodexUserInputResponse } from "../codex/types.js";
import type { ChannelAdapter, ChannelTarget } from "../protocol/channel.js";
import { requireInput, TimerInputError } from "./calendar.js";
import type { Interaction } from "./execute.js";
import { ownerKey, reference, type Destination, type Run } from "./store.js";

export function targetFor(d: Destination): ChannelTarget {
  return {
    channelId: d.channelId,
    accountId: d.accountId,
    routeKey: d.routeKey,
    conversation: { kind: d.kind, id: d.conversationId },
    recipient: { id: d.actor },
  };
}

interface Pending {
  run: Run;
  id: string;
  guard(): void;
  prepare(command: string, text: string, answers?: Selection[]): () => Promise<void>;
  close?(submitted: boolean): void;
}

/** No implicit numeric answers or unqualified approvals can cross from a foreground turn. */
export class ScheduledInteractions {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly active: (run: Run) => boolean) {}

  clear(run: Run, id?: string) {
    for (const [ref, p] of this.pending) {
      if (p.run.id !== run.id || (id && p.id !== id)) continue;
      this.pending.delete(ref);
      p.close?.(false);
    }
  }

  resolve(d: Destination, command: string, ref: string, text: string, answers?: Selection[]) {
    const item = this.pending.get(ref);
    requireInput(item && ownerKey(item.run.job.destination) === ownerKey(d), "定时任务的请求已结束或不属于你。");
    item.guard();
    const resolve = item.prepare(command, text, answers);
    this.pending.delete(ref);
    return resolve().then(
      () => item.close?.(true),
      () => {
        item.close?.(false);
        throw new TimerInputError("提交结果不明，请用 /timer 核实任务状态。");
      },
    );
  }

  async offer(channel: ChannelAdapter, run: Run, client: CodexAdapter, event: Interaction, signal: AbortSignal) {
    if (event.type === "approval.resolved") return this.clear(run, event.adapterApprovalId);
    if (event.type === "input.resolved") return this.clear(run, event.adapterRequestId);
    const d = run.job.destination;
    const target = targetFor(d);
    const ref = reference().slice(0, 10);
    const guard = () => requireInput(!signal.aborted && this.active(run), "定时任务已失效。");
    guard();
    const submit = (actor: string, action: string, answers?: Selection[]) => {
      if (actor !== d.actor) return "请由创建者处理。";
      try {
        void this.resolve(d, action, ref, "", answers).catch(() => {});
      } catch {
        return "提交失败，请核对提示或发 /timer 查看。";
      }
    };
    let body: string;
    if (event.type === "approval.requested") {
      const a = event.approval;
      const id = a.adapterApprovalId;
      requireInput(
        id && a.sessionId === run.thread && a.turnId === run.turn && client.resolveApproval,
        "无法核对审批来源。",
      );
      // No writes, persistent grants or interactive terminal access in a read-only worker.
      const allowed =
        ["network", "command", "human_command", "legacy_exec"].includes(a.kind) &&
        normalizeApprovalDecision(a, "approve") &&
        (a.command || a.accessDetails?.length);
      if (!allowed) {
        const decline = normalizeApprovalDecision(a, "deny");
        requireInput(decline, "当前任务不允许扩展权限。");
        await client.resolveApproval(id, decline);
        return;
      }
      body = [
        run.job.instruction,
        a.reason,
        formatApprovalCommandForDisplay(a),
        a.cwd,
        a.terminalInput && formatTerminalInputForDisplay(a.terminalInput),
        ...(a.accessDetails ?? []),
        "仅本次允许 /timer ok " + ref,
        "拒绝 /timer no " + ref,
      ]
        .filter(Boolean)
        .join("\n");
      this.pending.set(ref, {
        run,
        id,
        guard,
        prepare(command) {
          const decision =
            command === "ok" ? "approve" : command === "no" ? normalizeApprovalDecision(a, "deny") : undefined;
          requireInput(decision, "请按审批提示回复。");
          return () => client.resolveApproval!(id, decision);
        },
      });
      if (
        await channel.sendControls?.(target, {
          title: "定时任务 · 请求审批",
          body,
          beforeSend: guard,
          labels: ["仅本次允许", "拒绝"],
          invoke: (i) => submit(d.actor, i === 0 ? "ok" : "no"),
        })
      )
        return;
    } else {
      const q = event.request;
      const id = q.adapterRequestId;
      requireInput(
        client.resolveUserInput &&
          q.sessionId === run.thread &&
          q.turnId === run.turn &&
          q.questions.length &&
          !q.questions.some((question) => question.isSecret),
        "无法安全地收集本次输入。",
      );
      const sheet: QuestionSheet = {
        ref,
        target,
        request: q,
        answers: {},
        currentQuestionIndex: 0,
        expiresAt: Infinity,
      };
      const kind = q.questions.every((i) => i.options.length) ? "numbers" : q.questions.length === 1 ? "text" : "lines";
      const hint =
        "/timer answer " +
        ref +
        " " +
        (kind === "numbers" ? q.questions.map(() => "1").join(" ") : "你的回答") +
        (kind === "lines" ? "（每题一行）" : "");
      const questions = q.questions.map((i) => ({
        title: i.question,
        allowText: !i.options.length || i.isOther,
        options: choices(i).map((o) => ({ ...o, requiresNote: o.freeform && i.isOther })),
      }));
      body = [
        run.job.instruction,
        ...questions.map((i) => [i.title, ...i.options.map((o, n) => `${n + 1}. ${o.label}`)].join("\n")),
        hint,
      ].join("\n\n");
      this.pending.set(ref, {
        run,
        id,
        guard,
        close: (ok) => channel.closeQuestion?.(ref, ok ? "submitted" : "expired"),
        prepare(command, text, answers) {
          const selections = answers ?? shortcutSelections(sheet, kind, text, true);
          requireInput(
            command === "answer" && Array.isArray(selections) && selections.length === questions.length,
            hint,
          );
          const response: CodexUserInputResponse = { answers: Object.create(null) };
          selections.forEach((s, i) => {
            const value = answerFor(sheet, i, s);
            requireInput(Array.isArray(value), typeof value === "string" ? value : hint);
            response.answers[q.questions[i].id] = { answers: value };
          });
          return () => client.resolveUserInput!(id, response);
        },
      });
      if (
        await channel.sendQuestion?.(target, {
          ref,
          questions,
          blocking: q.isBlocking !== false,
          beforeSend: guard,
          context: run.job.instruction,
          replyHint: hint,
          submit: (m, a) => submit(m.sender.id, "answer", a),
        })
      )
        return;
    }
    const text = "【Chat-Codex · 定时任务待处理】\n" + body;
    const pages = channel.textPages?.(target, text) ?? [text];
    for (const [i, page] of pages.entries()) {
      guard();
      await channel.sendText(target, page, { beforeSend: guard, scheduled: { uuid: ref + "-" + i } });
    }
  }
}
