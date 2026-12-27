import { displayTime, requireInput } from "./calendar.js";
import { resend } from "./engine.js";
import { type Actor, ReminderManager, nextLabel, states, summary } from "./manager.js";
import { ownerKey, type Job, type Result, type Run } from "./store.js";

export function timerHint(actor: Actor) {
  const example =
    actor.destination.kind === "group"
      ? "直接说「三分钟后提醒全群开会」或「每周二九点检查项目变更并在本群汇报」。私人提醒请发私聊。"
      : "直接说「三分钟后提醒我喝水」或「每周二上午九点提醒我交周报」。";
  return example + "到点会再调用 Codex，需保持服务运行。";
}
const menuKey = (a: Actor) => "menu:" + ownerKey(a.destination);

function history(run: Run) {
  const retry = (run.state === "failed" || run.state === "unknown") && run.page < run.pages.length;
  return [displayTime(run.due, run.job.zone), states[run.state], run.note, retry ? "补发 /timer retry " + run.id : ""]
    .filter(Boolean)
    .join(" · ");
}

export class ReminderCommands {
  constructor(private readonly manager: ReminderManager) {}

  list(actor: Actor, page = 1) {
    const { store, now } = this.manager;
    const jobs = this.manager.list(actor);
    const pages = Math.max(1, Math.ceil(jobs.length / 8));
    requireInput(Number.isSafeInteger(page) && page > 0 && page <= pages, "页码无效。发 /timer 查看。");
    const shown = jobs.slice((page - 1) * 8, page * 8);
    const drafts = store.drafts(ownerKey(actor.destination), now());
    store.action(
      menuKey(actor),
      shown.map(({ id, revision }) => ({ id, revision })),
      now() + 600_000,
    );
    return [
      "【Chat-Codex · 我的定时任务】" + (pages > 1 ? " " + page + "/" + pages : ""),
      ...drafts.map(
        (d) =>
          "待确认  " +
          d.change.job.instruction.slice(0, 80) +
          "\n/timer confirm " +
          d.id +
          "  或  /timer discard " +
          d.id,
      ),
      ...shown.map((j, i) => {
        const last = store.recent(j.id, 1)[0];
        return [`${i + 1}. ${j.instruction.slice(0, 90)}`, nextLabel(j), last ? history(last) : ""]
          .filter(Boolean)
          .join("\n");
      }),
      page < pages ? "下一页 /timer list " + (page + 1) : "",
      shown.length
        ? "用上面的序号操作，10 分钟内有效。\n/timer show 1  详情和记录\n/timer pause 1  暂停    /timer resume 1  恢复\n/timer skip 1  跳过一次    /timer cancel 1  取消"
        : "还没有生效的提醒。",
      timerHint(actor),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  run(actor: Actor, args: string[]): Result | undefined {
    const { store, now } = this.manager;
    const [action, ref, extra] = args;
    const owner = ownerKey(actor.destination);
    requireInput(actor.canManage, "请由管理员设置群提醒。私人提醒请在已配对私聊中设置。");
    const prior = store.receipt(owner, actor.requestId);
    if (prior) return prior;
    if (!action || action === "list") return { message: this.list(actor, Number(ref ?? 1)) };
    if (action === "confirm" || action === "discard") {
      const drafts = store.drafts(owner, now());
      const id = ref ?? (drafts.length === 1 ? drafts[0].id : undefined);
      requireInput(id && !extra, "发 /timer 查看待确认的任务和编号。");
      return this.manager.confirm(actor, id, action === "discard");
    }
    if (action === "retry") {
      return store.writeOnce(owner, actor.requestId, now(), () => {
        const run = ref ? store.run(ref) : undefined;
        requireInput(run && ownerKey(run.job.destination) === owner, "没有可补发的结果。");
        resend(store, run, now(), extra === "confirm" || extra === "确认");
        return { message: "已安排补发未确认的内容，不会重新执行任务。" };
      });
    }
    if (!["show", "history", "snooze", "resume", "pause", "cancel", "undo", "skip"].includes(action)) return;
    requireInput(
      ref && (action === "snooze" ? args.length <= 3 : args.length === 2),
      "请先发 /timer 查看序号和操作说明。",
    );
    const selection = /^[1-8]$/.test(ref)
      ? store.lookup<Pick<Job, "id" | "revision">[]>(menuKey(actor), now())?.[Number(ref) - 1]
      : undefined;
    const job = store.get(selection?.id ?? ref);
    requireInput(
      job && ownerKey(job.destination) === owner && (!selection || job.revision === selection.revision),
      "序号过期或任务已变化，发 /timer 重新查看。",
    );
    if (action === "show" || action === "history") {
      return {
        message: [summary(job), ...store.recent(job.id, 8).map(history), "发 /timer 查看全部任务。"].join("\n\n"),
      };
    }
    return this.manager.manage(actor, {
      action,
      id: job.id,
      revision: job.revision,
      ...(action === "snooze" ? { seconds: Number(extra ?? "10") * 60 } : {}),
    });
  }
}
