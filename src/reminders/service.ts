import { AsyncResource } from "node:async_hooks";
import type { QueuedSteer } from "../bridge/bridge-types.js";
import type { BridgeDelivery } from "../bridge/delivery.js";
import { TimerDiagnostics, timerRef } from "./diagnostics.js";
import type { ChannelRegistry } from "../channels/registry.js";
import type { CodexAdapter, CodexSession, ReminderTurn } from "../codex/types.js";
import type { Logger } from "../logging/logger.js";
import {
  buildRouteKey,
  type ChannelMessage,
  type ChannelTarget,
  type ReminderCardHandler,
} from "../protocol/channel.js";
import type { MemoryStateStore } from "../state/memory-state-store.js";
import { requireInput } from "./calendar.js";
import { ReminderCommands, timerHint } from "./commands.js";
import { ReminderEngine, resend } from "./engine.js";
import { TimerGuide, legacyGuide } from "./legacy.js";
import { type RunInChat } from "./execute.js";
import { targetFor } from "./interactions.js";
import { createdNotice } from "./presentation.js";
import { type Actor, ReminderManager, requestKey, safeHint, nextLabel, states } from "./manager.js";
import { ownerKey, reference, ReminderStore, type Destination, type Result, type Run } from "./store.js";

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
  monotonicNow?(): number;
  enabled?(destination: Destination): boolean;
}

interface Options extends ReminderConfig {
  channels: ChannelRegistry;
  state: MemoryStateStore;
  delivery: BridgeDelivery;
  inChat: RunInChat;
  cwd: string;
  codex: CodexAdapter;
  logger: Logger;
  admin(routeKey: string, actor: string): boolean;
}

export interface Exchange extends ReminderTurn {
  started(): void;
  delivery?: Promise<void>;
  echoes: Set<string>;
  prepareSteer(batch: QueuedSteer[]): () => void;
  beginScheduledInput(): () => void;
}

export class ReminderService {
  private readonly store: ReminderStore;
  private readonly manager: ReminderManager;
  private readonly commands: ReminderCommands;
  private readonly now: () => number;
  private readonly zone: string;
  private readonly lifetime = new AbortController();
  private readonly actors = new WeakMap<ChannelMessage, Actor>();
  private readonly lastInput = new Map<string, { session: string; owner: string; request: string; at: number }>();
  private readonly guide: TimerGuide;
  private readonly notified = new Map<string, string>();
  readonly logs: TimerDiagnostics;
  readonly engine: ReminderEngine;

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
    this.zone = options.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.store = new ReminderStore(options.file);
    this.logs = new TimerDiagnostics(options.logger, this.now);
    this.manager = new ReminderManager(this.store, this.now, (job, action) => this.logs.saved(job, action));
    this.commands = new ReminderCommands(this.manager);
    this.guide = new TimerGuide(this.store, options.codex.reminderScope?.() ?? "default");
    this.engine = new ReminderEngine({
      now: this.now,
      store: this.store,
      monotonicNow: options.monotonicNow,
      inChat: options.inChat,
      authorize: (d) => this.authorize(d),
      pages: (run, text) => {
        const d = run.job.destination;
        const format = run.diagnostic ? "numbered" : "plain";
        return options.channels.require(d.channelId).textPages?.(targetFor(d), text, undefined, format) ?? [text];
      },
      send: (run, guard) => this.deliver(run, guard),
      failureNotice: (run) =>
        [
          run.unconfirmed ? "【Chat-Codex · 定时任务待核实】" : "【Chat-Codex · 定时任务未完成】",
          "任务 T-" + timerRef(run.job),
          run.note,
          run.unconfirmed ? "请先核对原会话，避免重复执行。" : "发 /timer 查看记录，需要时可重新安排。",
        ].join("\n"),
      report: (stage, run) => this.logs.report(stage, run),
    });
    options.codex.enableReminderTool!({
      enrolled: (id) => this.guide.state(id) === "native",
      register: (id) => this.guide.register(id),
      warn: (message) => options.logger.warn(message),
    });
    for (const id of options.channels.ids()) {
      options.channels.get(id)?.onReminderAction?.((action) => this.card(id, action));
    }
  }

  canContinue(run: Run) {
    return this.authorize(run.job.destination) && this.store.valid(run, "running");
  }

  stamp(run: Run, session: string) {
    run.dispatchedAt = this.now();
    this.logs.bound(run, session);
  }

  start() {
    this.engine.start();
  }

  async stop() {
    this.lifetime.abort();
    await this.engine.stop();
    this.store.close();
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
      acceptedAt: this.options.now
        ? this.now()
        : this.now() - Math.max(0, Math.round(performance.now() - (m.receivedAt ?? performance.now()))),
      cwd: (binding && state.getSession(binding.sessionId)?.session.cwd) || cwd,
    };
    this.actors.set(m, actor);
    if (!actor.canManage) return;
    // Only explicit rejections qualify. Never automatically replay an uncertain delivery.
    const run = this.store.rejected(ownerKey(destination), this.now());
    if (run?.state === "failed" && run.retryOnInbound && this.store.valid(run)) {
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
    return this.options.delivery.deliverText(
      targetFor(d),
      run.pages[run.page],
      { scheduled: { uuid, card }, beforeSend },
      run.page + 1,
    );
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
        );
        if (result.duplicate) return;
        this.engine.wake();
      }
      return {
        label: ["已知晓", "已延后 10 分钟", "已暂停"][index],
        body: run.pages.at(-1)!,
      };
    } catch {
      return;
    }
  }

  private exchange(
    initial: Actor,
    target: ChannelTarget,
    session: CodexSession,
    mode: string,
    valid: () => boolean,
  ): Exchange {
    const owner = ownerKey(initial.destination);
    const sent = new Set<string>();
    let ambiguous = false;
    // Keep only trusted timing metadata for the preceding accepted user input.
    // Failed submissions and automatic timer inputs must not shift this clock.
    const route = initial.destination.routeKey;
    const remember = (source: Actor) => {
      if (valid())
        this.lastInput.set(route, { session: session.id, owner, request: source.requestId, at: source.acceptedAt });
    };

    // Share the receipt clock and reply address across calls from this input.
    // Bind the CLI invocation when its command starts, not when its socket connects.
    const bind = (source: Actor, reply: ChannelTarget): ReminderTurn["invoke"] => {
      const prior = this.lastInput.get(route);
      const priorAt =
        prior?.session === session.id &&
        prior.owner === owner &&
        prior.request !== source.requestId &&
        prior.at <= source.acceptedAt
          ? prior.at
          : undefined;
      const actor = { ...source, cwd: session.cwd, inputToken: reference(), priorAt };
      const notify = (text: string, receipt?: Result) => {
        const key = JSON.stringify([actor.requestId, receipt?.ref, receipt?.version, receipt ? null : text]);
        if (sent.has(key)) return;
        sent.add(key);
        exchange.echoes.add(text);
        const send = async () => {
          if (!valid() || !this.authorize(actor.destination)) return;
          if (receipt) {
            if (!(await this.offerReceipt(actor, receipt))) await this.options.delivery.sendFinal(reply, text);
          } else await this.options.delivery.sendFinal(reply, `【Chat-Codex · 定时提示】\n${text}`);
        };
        // Don't delay the tool result or make a successful write depend on the network.
        exchange.delivery = (exchange.delivery ? exchange.delivery.then(send) : send()).catch(() => {
          this.options.logger.warn("定时任务提示未确认，请发 /timer 核对。");
        });
      };
      return AsyncResource.bind((args: unknown, callId?: string) => {
        try {
          requireInput(
            valid() && actor.canManage && this.authorize(actor.destination),
            "会话或授权已变化，请在原聊天中重新设置。",
          );
          requireInput(!ambiguous, "本轮有不同来源的补充消息，无法确认定时操作归属。请单独发送定时请求。");
          const action = (args as { action?: unknown } | null)?.action;
          this.logs.tool(session.id, mode, typeof action === "string" ? action : "");
          const result = this.manager.manage(actor, args, callId);
          if (result.ref && !result.duplicate) {
            notify(result.message, result);
            this.engine.wake();
          }
          // Restored Codex threads may still have an older tool description.
          return {
            success: true,
            text: result.ref ? JSON.stringify({ ...result, moreChangesAllowed: true }) : result.message,
          };
        } catch (e) {
          this.logs.rejected(session.id, e);
          const hint = safeHint(e);
          notify(hint);
          return { success: false, text: hint };
        }
      });
    };

    const exchange: Exchange = {
      started: () => remember(initial),
      echoes: new Set(),
      invoke: bind(initial, target),
      beginScheduledInput: () => {
        // A scheduled input is not a fresh user request. Commands already
        // started keep their original binding. The next human steer binds anew.
        const previous = exchange.invoke;
        const scheduled = () => ({ success: false, text: "定时消息不能代替用户管理定时任务。" });
        exchange.invoke = scheduled;
        return () => {
          if (exchange.invoke === scheduled) exchange.invoke = previous;
        };
      },
      prepareSteer: (batch) => {
        const actors = batch.map((item) => this.actors.get(item.message));
        const latest = batch.at(-1);
        const next = actors.at(-1);
        if (ambiguous || !latest || !next || actors.some((a) => !a?.canManage || ownerKey(a.destination) !== owner)) {
          // A group member must never inherit the original sender's tool authority.
          ambiguous = true;
          return () => {};
        }
        const invoke = bind(next, {
          ...latest.target,
          context: { ...latest.target.context, sessionId: session.id },
        });
        return () => {
          if (!valid()) return;
          remember(next);
          exchange.invoke = invoke;
        };
      },
    };
    return exchange;
  }

  foreground(m: ChannelMessage, target: ChannelTarget, session: CodexSession, signal: AbortSignal) {
    const actor = this.actors.get(m);
    if (!actor || !actor.canManage || this.lifetime.signal.aborted) return;
    const mode =
      this.options.codex.reminderCapability?.(session.id) ??
      (this.options.codex.hasReminderTool?.(session.id) ? "native" : "cli");
    if (this.notified.get(session.id) !== mode) {
      this.notified.set(session.id, mode);
      this.logs.capability(session.id, mode);
    }
    if (mode === "unavailable" || mode === "unknown") return;
    const valid = () =>
      !this.lifetime.signal.aborted &&
      !signal.aborted &&
      this.options.state.getBinding(m.routeKey)?.sessionId === session.id;
    const exchange = this.exchange(actor, target, session, mode, valid);
    if (mode === "cli" && !m.quotedMessage && !m.attachments?.length && !m.text?.trim().startsWith("/")) {
      const update = (fn: () => void) => {
        if (this.lifetime.signal.aborted) return;
        try {
          fn();
        } catch {
          this.options.logger.warn("无法更新旧会话引导状态，普通消息照常发送。");
        }
      };
      exchange.guide = () => {
        let guide: string | undefined;
        update(() => {
          if (valid() && this.guide.reserve(session.id, actor.requestId)) guide = legacyGuide;
        });
        return guide;
      };
      const finish = (accepted: boolean) =>
        update(() => {
          this.guide.resolve(session.id, actor.requestId, accepted);
          this.logs.guide(session.id, accepted);
        });
      exchange.accepted = () => finish(true);
      exchange.rejected = () => finish(false);
    }
    return exchange;
  }

  replay(m: ChannelMessage) {
    const actor = this.actors.get(m);
    if (!actor?.canManage || !this.authorize(actor.destination)) return;
    return this.store.receipt(ownerKey(actor.destination), actor.requestId)?.message;
  }

  async deliverReceipt(m: ChannelMessage, target: ChannelTarget, receipt: string) {
    const actor = this.actors.get(m);
    const result = actor && this.store.receipt(ownerKey(actor.destination), actor.requestId);
    if (actor && result?.message === receipt && (await this.offerReceipt(actor, result))) return;
    await this.options.delivery.sendFinal(target, receipt);
  }

  /** Use this operation's committed receipt even if later calls have already finished. */
  private async offerReceipt(actor: Actor, result: Result) {
    const d = actor.destination;
    const channel = this.options.channels.get(d.channelId);
    if (!result.ref || !channel?.sendControls || this.lifetime.signal.aborted) return false;
    const receipt = result.message;
    const target = targetFor(d);
    const beforeSend = () => requireInput(this.authorize(d), "聊天授权已变化。");
    try {
      // A replay may refer to a task that has already fired or changed.
      // Render the structured version only if it matches the saved receipt.
      const job = result.version === 1 ? this.store.get(result.ref) : undefined;
      const notice = job?.revision === 1 && job.next !== null ? createdNotice(job) : undefined;
      const created = notice?.text === receipt ? notice : undefined;
      return await channel.sendControls(target, {
        title: created?.title ?? "定时任务",
        panel: created?.panel,
        tone: created ? "success" : undefined,
        body: receipt,
        labels: [d.kind === "group" ? "查看我在本群的任务" : "查看我的提醒"],
        beforeSend,
        invoke: () => {
          try {
            beforeSend();
            const reply = this.commands.list(actor);
            void this.options.channels
              .sendText(target, reply, { beforeSend })
              .catch(() => this.options.logger.warn("定时任务列表未送达，请发 /timer 重试。"));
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
      if (args[0] === "guide") {
        const id = this.options.state.getBinding(m.routeKey)?.sessionId;
        requireInput(id, "请先用 /new 或 /resume 绑定会话。");
        if (this.options.codex.hasReminderTool?.(id) || this.guide.state(id) === "native")
          return "当前会话已有定时工具，无需引导。";
        this.guide.reset(id);
        return "已重置旧会话的引导标记。下次发送普通文字时，若命令可用，将附加一次说明。";
      }
      const result = this.commands.run(actor, args);
      if (result) {
        this.engine.wake();
        return result.message;
      }
      return "发 /timer 查看任务。" + timerHint(actor);
    } catch (e) {
      this.logs.rejected(this.options.state.getBinding(m.routeKey)?.sessionId, e);
      return safeHint(e);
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
          resend(this.store, run, this.now());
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
