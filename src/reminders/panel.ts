import { buildRouteKey, type ChannelAdapter } from "../protocol/channel.js";
import type { TrustedRouteRecord } from "../state/persistent-state-types.js";
import { displayTime, requireInput, ruleLabel } from "./calendar.js";
import { timerRef } from "./diagnostics.js";
import { resend } from "./engine.js";
import { nextLabel, type ReminderManager, safeHint, states } from "./manager.js";
import { reference, type Destination, type Job, type RunSummary } from "./store.js";

export type LocalAction = "pause" | "resume" | "cancel" | "skip" | "retry" | "undo";
export interface LocalReminder {
  id: string;
  ref: string;
  revision: number;
  title: string;
  channel: string;
  routeKey: string;
  platform: "weixin" | "feishu";
  chat: string;
  kind: Destination["kind"];
  status: Job["status"];
  rule: string;
  zone: string;
  condition?: string;
  next: string;
  skipDue?: number;
  last: string;
  retry?: string;
  undo?: boolean;
  project?: string;
}

export interface ReminderHistory {
  rows: { due: string; dispatched?: string; result: string }[];
  more: boolean;
}

export interface ReminderPanel {
  list(includeCancelled?: boolean): LocalReminder[];
  history(id: string, page: number): ReminderHistory;
  apply(item: LocalReminder, action: LocalAction): string;
}

// The launcher and the running bridge must agree on who owns a destination.
// The launcher constructs the adapter for its local identity only, without starting it.
export function matchesReminderOwner(
  d: Destination,
  route: TrustedRouteRecord | undefined,
  channel: ChannelAdapter | undefined,
  admin: (route: string, actor: string) => boolean,
): boolean {
  if (!channel || route?.trustedAt !== d.pairing || route.channelId !== d.channelId ||
      route.accountId !== d.accountId || route.conversationKind !== d.kind ||
      route.conversationId !== d.conversationId || buildRouteKey(route) !== d.routeKey ||
      channel.reminderIdentity?.(d.accountId) !== d.login) return false;
  if (d.kind === "group") {
    return channel.groupPolicy === "feishu" && channel.getCapabilities().group && admin(d.routeKey, d.actor);
  }
  if (channel.groupPolicy !== "feishu" && d.actor !== d.conversationId) return false;
  return route.trustMethod !== "pairing_code" || route.trustedBySenderId === d.actor;
}

const historySize = 10;
const resultText = (run: RunSummary) => [states[run.state], run.note].filter(Boolean).join(" · ");

export function localReminderPanel(options: {
  manager: ReminderManager;
  cwd: string;
  chatName(d: Destination): string | undefined;
  authorize(d: Destination): boolean;
  wake?(): void;
  stopped?(): boolean;
}): ReminderPanel {
  const { manager } = options;
  const { store, now } = manager;
  return {
    list(includeCancelled = false) {
      if (options.stopped?.()) return [];
      return store.overview(includeCancelled).map(({ job, last }) => {
        const d = job.destination;
        const chat = options.chatName(d) || d.conversationId;
        const retry = last && (last.state === "failed" || last.state === "unknown") &&
          last.remaining > 0 && last.revision === job.revision && job.status !== "cancelled" &&
          (job.status !== "paused" || last.pauseNotice) ? last.id : undefined;
        const skipDue = job.status === "active" && job.rule.kind !== "once" && job.next !== null
          ? Math.min(job.next, job.extra ?? Infinity) : undefined;
        return {
          id: job.id, ref: "T-" + timerRef(job), revision: job.revision, title: job.instruction,
          platform: d.platform ?? (/^(feishu|lark)/.test(d.channelId) ? "feishu" : "weixin"),
          channel: d.channelId, routeKey: d.routeKey, chat, kind: d.kind, project: job.cwd,
          condition: job.condition, status: job.status, zone: job.zone,
          rule: job.rule.kind === "once" ? "单次 · " + displayTime(job.rule.at, job.zone) : ruleLabel(job.rule),
          next: nextLabel(job), skipDue, last: last ? resultText(last) : "", retry,
          undo: job.status === "cancelled" && now() - job.updated < 300_000,
        };
      });
    },
    history(id, page) {
      if (options.stopped?.()) return { rows: [], more: false };
      const runs = store.history(id, historySize + 1, page * historySize);
      return {
        more: runs.length > historySize,
        rows: runs.slice(0, historySize).map(run => ({
          due: displayTime(run.due, run.zone) + " " + run.zone,
          dispatched: run.dispatchedAt !== null ? displayTime(run.dispatchedAt, run.zone) : undefined,
          result: resultText(run),
        })),
      };
    },
    apply(item, action) {
      try {
        const job = store.get(item.id);
        requireInput(!options.stopped?.() && job && item.revision === job.revision &&
          (action === "undo" ? job.status === "cancelled" : job.status !== "cancelled"), "任务已变化，请重新选择。");
        if (action === "resume" || action === "retry" || action === "undo" || action === "skip") {
          requireInput(options.authorize(job.destination), "渠道、账号、配对或管理权限已变化。");
        }
        if (action === "retry") {
          store.atomic(() => {
            const run = store.recent(job.id, 1)[0];
            requireInput(run && run.id === item.retry, "结果已变化，请重新选择。");
            resend(store, run, now());
          });
        } else {
          if (action === "skip") requireInput(item.skipDue !== undefined, "只能跳过已启用的循环任务。");
          manager.manage({
            destination: job.destination, zone: job.zone, acceptedAt: now(), requestId: "local:" + reference(),
            cwd: job.cwd ?? options.cwd, canManage: true, expectedDue: item.skipDue,
          }, { id: job.id, revision: job.revision, action });
        }
        options.wake?.();
        return {
          pause: "已暂停", resume: "已恢复", cancel: "已取消", skip: "已跳过一次", undo: "已撤销取消",
          retry: options.wake ? "已安排补发" : "补发已排队，服务运行时投递",
        }[action];
      } catch (error) {
        return safeHint(error);
      }
    },
  };
}
