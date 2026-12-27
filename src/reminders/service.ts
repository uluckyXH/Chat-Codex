import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TurnScheduler } from "../bridge/turn-scheduler.js";
import type { ChannelRegistry } from "../channels/registry.js";
import type { CodexAdapter, CodexSession, ReminderTurn } from "../codex/types.js";
import type { Logger } from "../logging/logger.js";
import { buildRouteKey, type ChannelMessage, type ReminderCardHandler } from "../protocol/channel.js";
import type { MemoryStateStore } from "../state/memory-state-store.js";
import { requireInput } from "./calendar.js";
import { ReminderCommands, timerHint } from "./commands.js";
import { ReminderEngine, resend } from "./engine.js";
import { isolatedTurn } from "./execute.js";
import { ScheduledInteractions, targetFor } from "./interactions.js";
import { clockContext, type Actor, ReminderManager, requestKey, safeHint, nextLabel, states } from "./manager.js";
import { ownerKey, reference, ReminderStore, type Destination, type Run, type Result } from "./store.js";

export type LocalAction = "pause" | "resume" | "cancel" | "retry";
export interface LocalReminder {
  id: string;
  revision: number;
  title: string;
  channel: string;
  status: string;
  next: string;
  last: string;
  retry?: string;
  project?: string;
}
export interface ReminderPanel {
  list(): LocalReminder[];
  apply(item: LocalReminder, action: LocalAction): string;
}

export interface ReminderConfig {
  file: string;
  zone?: string;
  now?(): number;
  enabled?(destination: Destination): boolean;
}

interface Options extends ReminderConfig {
  channels: ChannelRegistry;
  state: MemoryStateStore;
  scheduler: TurnScheduler;
  cwd: string;
  codex: CodexAdapter;
  logger: Logger;
  admin(routeKey: string, actor: string): boolean;
}

const routingSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    disposition: { type: "string", enum: ["pass", "clarify", "handled"] },
    text: {
      type: "string",
      description:
        "For queries, answer the user's question naturally from the list result. Distinguish upcoming from paused or past tasks. No menu, internal IDs or command list. Empty for pass.",
    },
    remaining: {
      type: "string",
      description:
        "Only the separate ordinary request of a compound message after successful tool use. Otherwise empty.",
    },
  },
  required: ["disposition", "text", "remaining"],
};

export interface Exchange extends ReminderTurn {
  change?: Result;
  error?: string;
  listed?: boolean;
  compound?: boolean;
}

export class ReminderService {
  private readonly store: ReminderStore;
  private readonly manager: ReminderManager;
  private readonly commands: ReminderCommands;
  private readonly interactions: ScheduledInteractions;
  private readonly now: () => number;
  private readonly zone: string;
  private readonly emptyDir: string;
  private readonly lifetime = new AbortController();
  private readonly actors = new WeakMap<ChannelMessage, Actor>();
  private readonly routed = new WeakSet<ChannelMessage>();
  private readonly routing = new Map<string, Promise<void>>();
  private readonly generation = new Map<string, number>();
  readonly engine: ReminderEngine;

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
    this.zone = options.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.emptyDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-task-")));
    this.store = new ReminderStore(options.file);
    this.manager = new ReminderManager(this.store, this.now);
    this.commands = new ReminderCommands(this.manager);
    this.interactions = new ScheduledInteractions(
      (run) =>
        this.authorize(run.job.destination) && this.store.valid(run) && this.store.run(run.id)?.state === "running",
    );
    this.engine = new ReminderEngine({
      now: this.now,
      store: this.store,
      emptyDir: this.emptyDir,
      scheduler: options.scheduler,
      client: (role) => options.codex.reminderClient!(role),
      authorize: (d) => this.authorize(d),
      pages: ({ job: { destination: d } }, text) =>
        options.channels.require(d.channelId).textPages?.(targetFor(d), text) ?? [text],
      send: (run, guard) => this.deliver(run, guard),
      interact: (run, client, event, signal) =>
        this.interactions.offer(options.channels.require(run.job.destination.channelId), run, client, event, signal),
      finish: (run) => this.interactions.clear(run),
      failureNotice: (run) =>
        ["【Chat-Codex · 定时任务未完成】", run.note, "发 /timer 查看记录，确认后可重新安排。"].join("\n"),
      report: (state, run) => {
        const meta = { id: run?.id, channel: run?.job.destination.channelId, state, reason: run?.note };
        if (state === "storage_error" || state === "unknown" || state === "failed")
          options.logger.warn("定时任务需要核对", meta);
        else if (state !== "ready") options.logger.info("定时任务", meta);
      },
    });
    options.codex.enableReminderTool!();
    for (const id of options.channels.ids()) {
      options.channels.get(id)?.onReminderAction?.((action) => this.card(id, action));
    }
  }

  start() {
    this.engine.start();
  }

  async stop() {
    this.lifetime.abort();
    await Promise.allSettled([this.engine.stop(), ...this.routing.values()]);
    this.store.close();
    try {
      fs.rmdirSync(this.emptyDir);
    } catch {
      /* Leave any unexpected files for inspection. */
    }
  }

  private authorize(d: Destination) {
    try {
      const { state, channels, admin, enabled } = this.options;
      const route = state.getTrustedRoute(d.routeKey);
      const channel = channels.get(d.channelId);
      if (
        this.lifetime.signal.aborted ||
        !channel ||
        route?.trustedAt !== d.pairing ||
        route.channelId !== d.channelId ||
        route.accountId !== d.accountId ||
        route.conversationKind !== d.kind ||
        route.conversationId !== d.conversationId ||
        buildRouteKey(route) !== d.routeKey ||
        channel.reminderIdentity?.(d.accountId) !== d.login
      )
        return false;
      if (d.kind === "group") {
        if (channel.groupPolicy !== "feishu" || !channel.getCapabilities().group || !admin(d.routeKey, d.actor))
          return false;
      } else if (channel.groupPolicy !== "feishu" && d.actor !== d.conversationId) return false;
      else if (route.trustMethod === "pairing_code" && route.trustedBySenderId !== d.actor) return false;
      return enabled?.(d) ?? true;
    } catch {
      return false;
    }
  }

  /** Capture identity and the receipt clock before model work or queueing. */
  capture(m: ChannelMessage) {
    const { state, channels, cwd } = this.options;
    if (!m.id || !m.accountId || !m.sender.id || m.conversation.kind === "thread") return;
    const pairing = state.getTrustedRoute(m.routeKey)?.trustedAt;
    const login = channels.get(m.channelId)?.reminderIdentity?.(m.accountId);
    if (!pairing || !login) return;
    const destination: Destination = {
      channelId: m.channelId,
      accountId: m.accountId,
      routeKey: m.routeKey,
      kind: m.conversation.kind,
      conversationId: m.conversation.id,
      actor: m.sender.id,
      pairing,
      login,
      platform: channels.get(m.channelId)?.groupPolicy === "feishu" ? "feishu" : "weixin",
    };
    const binding = state.getBinding(m.routeKey);
    const actor = {
      destination,
      requestId: requestKey(m.id),
      zone: this.zone,
      canManage: this.authorize(destination),
      quoted: !!m.quotedMessage,
      acceptedAt: this.options.now
        ? this.now()
        : this.now() - Math.max(0, Math.round(performance.now() - (m.receivedAt ?? performance.now()))),
      cwd: (binding && state.getSession(binding.sessionId)?.session.cwd) || cwd,
    };
    this.actors.set(m, actor);
    if (!actor.canManage) return;
    // Only explicit rejections qualify. Never automatically replay an uncertain delivery.
    const run = this.store.rejected(ownerKey(destination), this.now());
    if (run && this.store.valid(run)) {
      resend(this.store, run, this.now());
      this.engine.wake();
    }
  }

  private async deliver(run: Run, beforeSend: () => void) {
    const d = run.job.destination;
    const channel = this.options.channels.require(d.channelId);
    beforeSend();
    const uuid = requestKey(`page:${run.id}:${run.page}`).slice(0, 32);
    const card =
      !run.diagnostic && channel.onReminderAction && run.page + 1 === run.pages.length
        ? { ref: requestKey("card:" + uuid).slice(0, 24), recurring: run.job.rule.kind !== "once" }
        : undefined;
    if (card) this.store.action("card:" + card.ref, run.id, this.now() + 7 * 86400_000);
    return channel.sendText(targetFor(d), run.pages[run.page], { scheduled: { uuid, card }, beforeSend });
  }

  private card(channel: string, action: Parameters<ReminderCardHandler>[0]) {
    try {
      const { ref, actor, chat, index, messageId } = action;
      const id = this.store.lookup<string>("card:" + ref, this.now());
      const run = id && this.store.run(id);
      if (
        !run ||
        run.state !== "sent" ||
        run.acknowledged ||
        run.receipts.at(-1) !== messageId ||
        !this.store.valid(run) ||
        this.store.recent(run.job.id, 1)[0]?.id !== run.id
      )
        return;
      const { job } = run;
      const d = job.destination;
      if (d.channelId !== channel || actor !== d.actor || chat !== d.conversationId || !this.authorize(d)) return;
      if (index === 0) {
        this.store.atomic(() => {
          const current = this.store.run(run.id);
          requireInput(current && !current.acknowledged && this.store.valid(current), "卡片已过期。");
          this.store.update({ ...current, acknowledged: true }, "sent");
        });
      } else {
        if (index !== 1 && (index !== 2 || job.rule.kind === "once")) return;
        const result = this.manager.manage(
          {
            destination: d,
            cwd: job.cwd ?? this.options.cwd,
            zone: job.zone,
            acceptedAt: this.now(),
            requestId: "card:" + ref,
            canManage: true,
          },
          { action: index === 1 ? "snooze" : "pause", id: job.id, revision: job.revision, seconds: 600 },
          true,
        );
        if (result.duplicate) return;
        this.engine.wake();
      }
      return { label: ["已知晓", "已延后 10 分钟", "已暂停"][index], body: run.pages.at(-1)! };
    } catch {
      return;
    }
  }

  private exchange(actor: Actor, signal: AbortSignal, valid = () => true): Exchange {
    const d = actor.destination;
    const context =
      d.kind === "group"
        ? "Group chat. Schedule only explicit group requests. For private reminders ask the user to send a direct message."
        : "Direct chat.";
    const exchange: Exchange = {
      clock: clockContext(actor.acceptedAt, actor.zone) + " " + context,
      invoke: (args) => {
        try {
          requireInput(
            !signal.aborted && valid() && actor.canManage && this.authorize(d),
            "会话或授权已变化，请在原聊天中重新设置。私人提醒请在已配对私聊中设置。",
          );
          const result = this.manager.manage(actor, args);
          if ((args as { action: string }).action === "list") exchange.listed = true;
          else {
            exchange.compound ??= (args as { compound?: boolean }).compound === true;
            exchange.change = result;
            this.engine.wake();
          }
          exchange.error = undefined;
          return { success: true, text: result.ref || result.confirmation ? JSON.stringify(result) : result.message };
        } catch (e) {
          exchange.error = safeHint(e);
          return { success: false, text: exchange.error };
        }
      },
    };
    return exchange;
  }

  foreground(m: ChannelMessage, session: CodexSession, signal: AbortSignal) {
    const actor = this.actors.get(m);
    if (!actor || this.routed.has(m) || !this.options.codex.hasReminderTool?.(session.id)) return;
    const generation = this.generation.get(m.routeKey);
    return this.exchange(
      { ...actor, cwd: session.cwd },
      signal,
      () =>
        generation === this.generation.get(m.routeKey) &&
        this.options.state.getBinding(m.routeKey)?.sessionId === session.id,
    );
  }

  steering(routeKey: string) {
    this.generation.set(routeKey, (this.generation.get(routeKey) ?? 0) + 1);
  }

  /** Feishu keeps command arguments server-side. The adapter checks operator, message and chat. */
  async offerReceipt(m: ChannelMessage, text: string) {
    const actor = this.actors.get(m);
    const channel = this.options.channels.get(m.channelId);
    if (!actor || !channel?.sendControls || this.lifetime.signal.aborted) return false;
    const d = actor.destination;
    const result = this.store.receipt(ownerKey(d), actor.requestId);
    if (!result || result.message !== text || (!result.ref && !result.confirmation)) return false;
    const target = targetFor(d);
    const beforeSend = () => requireInput(this.authorize(d), "聊天授权已变化。");
    const draft = result.confirmation;
    try {
      return await channel.sendControls(target, {
        title: draft ? "定时任务 · 请确认" : "定时任务",
        body: text,
        labels: draft ? ["确认", "放弃"] : ["查看我的提醒"],
        beforeSend,
        invoke: (index) => {
          try {
            beforeSend();
            const binding = this.options.state.getBinding(m.routeKey);
            const current = {
              ...actor,
              acceptedAt: this.now(),
              requestId: "button:" + actor.requestId,
              cwd: (binding && this.options.state.getSession(binding.sessionId)?.session.cwd) || this.options.cwd,
            };
            const reply = draft
              ? this.manager.confirm(current, draft, index === 1).message
              : this.commands.list(current);
            this.engine.wake();
            void this.options.channels
              .sendText(target, reply, { beforeSend })
              .catch(() => this.options.logger.warn("定时任务回执未确认，请发 /timer 核对。"));
          } catch (error) {
            return safeHint(error);
          }
        },
      });
    } catch {
      return false;
    }
  }

  async command(m: ChannelMessage, args: string[]): Promise<string> {
    try {
      const actor = this.actors.get(m);
      requireInput(
        actor?.canManage && this.authorize(actor.destination),
        "请在已配对的私聊中设置。群任务需由管理员在原群操作。",
      );
      if (["answer", "ok", "no"].includes(args[0])) {
        const text = m.text?.trim().replace(/^\/timer\s+\S+\s+\S+\s*/i, "") ?? "";
        requireInput(args[0] === "answer" || !text, "请按提示单独回复本次审批命令。");
        await this.interactions.resolve(actor.destination, args[0], args[1], text);
        return "已提交给本次定时任务。";
      }
      const result = this.commands.run(actor, args);
      if (result) {
        this.engine.wake();
        return result.message;
      }
      const reply = await this.route(m, true, args.join(" "));
      return reply?.text ?? "没有更改任务。" + timerHint;
    } catch (e) {
      return safeHint(e);
    }
  }

  /** Never inspect words to decide if a message is about reminders. Serialize clarification per owner. */
  async route(
    m: ChannelMessage,
    separate: boolean,
    text = m.text,
  ): Promise<{ text?: string; remaining?: string } | undefined> {
    const actor = this.actors.get(m);
    if (!actor?.canManage || !text?.trim()) return;
    const owner = ownerKey(actor.destination);
    const seen = this.store.receipt(owner, actor.requestId);
    if (seen) return { text: seen.message };
    if (!separate && !this.routing.has(owner) && !this.store.lookup("ask:" + owner, this.now())) return;
    this.routed.add(m);
    const previous = this.routing.get(owner) ?? Promise.resolve();
    const operation = previous.then(() => this.classify(actor, text, owner));
    const done = operation.then(
      () => {},
      () => {},
    );
    this.routing.set(owner, done);
    try {
      return await operation;
    } finally {
      if (this.routing.get(owner) === done) this.routing.delete(owner);
    }
  }

  private async classify(actor: Actor, text: string, owner: string) {
    const seen = this.store.receipt(owner, actor.requestId);
    if (seen) return { text: seen.message };
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(90_000)]);
    const question = "ask:" + owner;
    const prior = this.store.lookup<{ message: string; question: string; acceptedAt: number }>(question, this.now());
    const turn = this.exchange({ ...actor, priorAt: prior?.acceptedAt }, signal);
    try {
      requireInput(this.authorize(actor.destination), "聊天授权已变化。");
      const output = await isolatedTurn(this.options.codex.reminderClient!("route"), {
        key: "route:" + actor.requestId,
        cwd: this.emptyDir,
        signal,
        reminders: turn,
        outputSchema: routingSchema,
        input: { message: text, prior },
      });
      const route = JSON.parse(output);
      this.store.action(question, null, 0);
      if (turn.change) {
        const remaining = typeof route.remaining === "string" && route.remaining.trim();
        return { text: turn.change.message, remaining: remaining || undefined };
      }
      if (route.disposition === "pass" && !turn.error) return;
      if (route.disposition === "clarify" && typeof route.text === "string" && route.text.trim()) {
        this.store.action(
          question,
          {
            message: [prior?.message, text].filter(Boolean).join("\n").slice(-3000),
            question: route.text.slice(0, 800),
            acceptedAt: prior?.acceptedAt ?? actor.acceptedAt,
          },
          this.now() + 600_000,
        );
        return { text: route.text };
      }
      if (turn.listed && !turn.error && route.disposition === "handled") {
        const answer = typeof route.text === "string" ? route.text.trim() : "";
        return { text: answer || "Codex 没有返回查询说明，发 /timer 可查看任务列表。" };
      }
      return { text: turn.error ?? "未收到定时任务的保存凭据。发 /timer 查看或重新说明。" };
    } catch {
      if (turn.change) return { text: turn.change.message };
      this.options.logger.warn("Codex 未能完成定时任务分流");
      return { text: turn.error ?? "Codex 未能判断这条消息，未转交旧会话。发 /timer 核对或 /new 创建新会话后重试。" };
    }
  }

  status(m: ChannelMessage) {
    const actor = this.actors.get(m);
    if (!actor?.canManage) return;
    const jobs = this.manager.list(actor).filter((j) => j.status === "active");
    return "定时任务  " + jobs.length + " 项生效" + (jobs[0] ? " · 下次 " + nextLabel(jobs[0]) : "") + " · /timer 查看";
  }

  local(item: LocalReminder, action: LocalAction) {
    try {
      const job = this.store.get(item.id);
      requireInput(job && item.revision === job.revision && job.status !== "cancelled", "任务已变化，请重新选择。");
      if (action === "resume" || action === "retry")
        requireInput(this.authorize(job.destination), "账号、配对或管理权限已变化。");
      if (action === "retry") {
        this.store.atomic(() => {
          const run = this.store.recent(job.id, 1)[0];
          requireInput(run && run.id === item.retry, "结果已变化，请重新选择。");
          resend(this.store, run, this.now(), true);
        });
      } else {
        this.manager.manage(
          {
            destination: job.destination,
            zone: job.zone,
            acceptedAt: this.now(),
            requestId: "local:" + reference(),
            cwd: job.cwd ?? this.options.cwd,
            canManage: true,
          },
          { id: job.id, revision: job.revision, action },
          true,
        );
      }
      this.engine.wake();
      return { pause: "已暂停", resume: "已恢复", cancel: "已取消", retry: "已安排补发" }[action];
    } catch (e) {
      return safeHint(e);
    }
  }

  overview(): LocalReminder[] {
    if (this.lifetime.signal.aborted) return [];
    return this.store
      .list()
      .filter((j) => j.status !== "cancelled")
      .map((j) => {
        const run = this.store.recent(j.id, 1)[0];
        const retry =
          run &&
          (run.state === "failed" || run.state === "unknown") &&
          run.page < run.pages.length &&
          this.store.valid(run)
            ? run.id
            : undefined;
        const route = this.options.state.getTrustedRoute(j.destination.routeKey);
        const chat = route?.displayName || j.destination.conversationId;
        return {
          id: j.id,
          revision: j.revision,
          title: j.instruction,
          channel: j.destination.channelId + " · " + chat,
          retry,
          project: j.cwd,
          status: j.status,
          next: nextLabel(j),
          last: run ? [states[run.state], run.note].filter(Boolean).join(" · ") : "",
        };
      });
  }
}
