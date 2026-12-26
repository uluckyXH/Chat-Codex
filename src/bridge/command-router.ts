import type { ApprovalDecision } from "../approvals/types.js";
import type { Logger } from "../logging/logger.js";
import type { ChannelMessage, ChannelPanel, ChannelTarget } from "../protocol/channel.js";
import type { ChannelDeliveryPolicy, ChannelRefreshCommandPolicy } from "../protocol/delivery-policy.js";
import { normalizeDeliveryCommandName } from "../protocol/delivery-policy.js";
import type { CodexCollaborationMode } from "../codex/types.js";
import { ROUTE_BUSY_MUTATION_REJECT_TEXT } from "./bridge-types.js";
import { isRouteBusyMutationCommand } from "./formatters.js";
import type { BridgeDelivery } from "./delivery.js";

export interface BridgeCommandHandlers {
  help(message: ChannelMessage): string | ChannelPanel;
  createNewSession(message: ChannelMessage, target: ChannelTarget, args: string[], rawText: string): Promise<unknown>;
  status(message: ChannelMessage, full: boolean): Promise<string | ChannelPanel>;
  sessions(message: ChannelMessage, args: string[], commandName: string): Promise<string | { text: string; delivered(): void }>;
  sessionDetail(message: ChannelMessage, sessionId: string): Promise<string>;
  sessionsCwd(message: ChannelMessage, target: ChannelTarget): Promise<void>;
  resumeOrUseSession(message: ChannelMessage, target: ChannelTarget, sessionRef: string | undefined): Promise<void>;
  cancel(message: ChannelMessage, target: ChannelTarget): Promise<void>;
  whoami(message: ChannelMessage): string;
  debug(message: ChannelMessage): Promise<string>;
  collaborationMode(
    message: ChannelMessage,
    target: ChannelTarget,
    mode: CodexCollaborationMode,
    rawText: string,
    commandName: string,
  ): Promise<void>;
  goal(message: ChannelMessage, target: ChannelTarget, rawText: string): Promise<void>;
  progressMode(message: ChannelMessage, target: ChannelTarget, rawMode: string | undefined): Promise<void>;
  contextRefresh(message: ChannelMessage, target: ChannelTarget, rawMode: string | undefined): Promise<void>;
  groupReceive(message: ChannelMessage, target: ChannelTarget, args: string[], commandName: string): Promise<void>;
  groupName(message: ChannelMessage, target: ChannelTarget, args: string[]): Promise<void>;
  sendFile(message: ChannelMessage, target: ChannelTarget, rawText: string): Promise<void>;
  model(message: ChannelMessage, target: ChannelTarget, args: string[]): Promise<void>;
  permission(message: ChannelMessage, target: ChannelTarget, args: string[]): Promise<void>;
  approval(message: ChannelMessage, target: ChannelTarget, args: string[], decision: ApprovalDecision): Promise<void>;
  stop(message: ChannelMessage, target: ChannelTarget): Promise<void>;
  compact(message: ChannelMessage, target: ChannelTarget, args: string[]): Promise<void>;
}

export interface BridgeCommandRouterOptions {
  authorizeCommand?(message: ChannelMessage, name: string): { allowed: boolean; text?: string };
  logger: Logger;
  delivery: BridgeDelivery;
  deliveryPolicyFor(message: ChannelMessage | undefined): ChannelDeliveryPolicy;
  isRouteExecutionBusy(routeKey: string): Promise<boolean>;
  handlers: BridgeCommandHandlers;
}

export class BridgeCommandRouter {
  private readonly logger: Logger;
  private readonly delivery: BridgeDelivery;
  private readonly deliveryPolicyFor: BridgeCommandRouterOptions["deliveryPolicyFor"];
  private readonly isRouteExecutionBusy: BridgeCommandRouterOptions["isRouteExecutionBusy"];
  private readonly handlers: BridgeCommandHandlers;
  private readonly authorizeCommand?: BridgeCommandRouterOptions["authorizeCommand"];

  constructor(options: BridgeCommandRouterOptions) {
    this.logger = options.logger;
    this.delivery = options.delivery;
    this.deliveryPolicyFor = options.deliveryPolicyFor;
    this.isRouteExecutionBusy = options.isRouteExecutionBusy;
    this.handlers = options.handlers;
    this.authorizeCommand = options.authorizeCommand;
  }

  async handle(
    message: ChannelMessage,
    target: ChannelTarget,
    name: string,
    args: string[],
    rawText: string,
  ): Promise<void> {
    const deliveryPolicy = this.deliveryPolicyFor(message);
    const fixedArgs: Record<string, number> = {
      use: 1, resume: 1, progress: 1, mode: 1, "context-refresh": 1, "ctx-refresh": 1,
      context: 1, ctx: 1, cancel: 0, stop: 0, permission: 2, permissions: 2, perm: 2, policy: 2,
    };
    if (Object.hasOwn(fixedArgs, name) && args.length > fixedArgs[name]!) {
      await this.delivery.sendText(target, `/${name} 参数过多，未执行。请发 /help 查看用法。`);
      return;
    }
    const refreshCommand = refreshCommandFor(deliveryPolicy, name);
    if (refreshCommand) {
      this.logger.info("channel refresh command received", {
        channel: message.channelId,
        command: refreshCommand.command,
        routeKey: message.routeKey,
      });
      if (!refreshCommand.silent) {
        await this.delivery.sendText(target, refreshCommand.replyText ?? "已刷新。");
      }
      return;
    }
    if (isRouteBusyMutationCommand(name, args, rawText) && await this.isRouteExecutionBusy(message.routeKey)) {
      await this.delivery.sendText(target, ROUTE_BUSY_MUTATION_REJECT_TEXT);
      return;
    }
    // Busy/status lookups above may await; check current authorization at dispatch.
    const authorization = this.authorizeCommand?.(message, name);
    if (authorization && !authorization.allowed) {
      if (authorization.text) await this.delivery.sendText(target, authorization.text);
      return;
    }
    switch (name) {
      case "help": {
        const body = this.handlers.help(message);
        if (typeof body === "string") await this.delivery.sendText(target, body);
        else {
          const group = message.groupPolicy === "feishu";
          await this.delivery.sendControls(target, group ? "群聊帮助" : "命令帮助", body, group ? [] : [
            { label: "查看状态", command: "status" },
            ...(deliveryPolicy.progressCommand === "enabled" ? [{ label: "查看进度设置", command: "progress" as const }] : []),
          ]);
        }
        return;
      }
      case "new":
        await this.handlers.createNewSession(message, target, args, rawText);
        return;
      case "status": {
        const busy = await this.isRouteExecutionBusy(message.routeKey);
        const full = args[0]?.toLowerCase() === "full";
        const body = await this.handlers.status(message, full);
        // The model and goal lookups may have outlived a group permission change.
        const current = this.authorizeCommand?.(message, name);
        if (current && !current.allowed) {
          if (current.text) await this.delivery.sendText(target, current.text);
          return;
        }
        await this.delivery.sendControls(target, "任务状态", body, [
          { label: "刷新状态", command: "status", args: full ? ["full"] : [] },
          ...(typeof body === "string" ? [] : [{
            label: full ? "返回概览" : "查看详情", command: "status" as const, args: full ? [] : ["full"],
          }]),
          ...(busy ? [{ label: "停止当前任务", command: "stop" as const }] : []),
        ]);
        return;
      }
      case "session":
      case "sessions":
        if (args[0]?.toLowerCase() === "cwd") {
          await this.handlers.sessionsCwd(message, target);
          return;
        }
        if (name === "session") {
          const detailSessionId = sessionDetailIdFromArgs(args);
          if (detailSessionId) {
            await this.delivery.sendText(target, await this.handlers.sessionDetail(message, detailSessionId));
            return;
          }
        }
      case "all-sessions":
        {
          const listing = await this.handlers.sessions(message, args, name);
          if (typeof listing === "string") await this.delivery.sendText(target, listing);
          else await this.delivery.sendText(target, listing.text, listing.delivered);
        }
        return;
      case "use":
      case "resume":
        await this.handlers.resumeOrUseSession(message, target, args[0]);
        return;
      case "cancel":
        await this.handlers.cancel(message, target);
        return;
      case "whoami":
        await this.delivery.sendText(target, this.handlers.whoami(message));
        return;
      case "debug":
        await this.delivery.sendText(target, await this.handlers.debug(message));
        return;
      case "plan":
        await this.handlers.collaborationMode(message, target, "plan", rawText, name);
        return;
      case "code":
      case "default":
        await this.handlers.collaborationMode(message, target, "default", rawText, name);
        return;
      case "goal":
        await this.handlers.goal(message, target, rawText);
        return;
      case "progress":
      case "mode":
        if (deliveryPolicy.progressCommand === "disabled") {
          await this.delivery.sendText(
            target,
            deliveryPolicy.progressDisabledMessage ?? "当前渠道已禁用进度投递，/progress 不可用。",
          );
          return;
        }
        await this.handlers.progressMode(message, target, args[0]);
        return;
      case "context-refresh":
      case "ctx-refresh":
      case "context":
      case "ctx":
        await this.handlers.contextRefresh(message, target, args[0]);
        return;
      case "group":
      case "grop":
        await this.handlers.groupReceive(message, target, args, name);
        return;
      case "name":
        await this.handlers.groupName(message, target, args);
        return;
      case "sendfile":
        await this.handlers.sendFile(message, target, rawText);
        return;
      case "model":
        await this.handlers.model(message, target, args);
        return;
      case "permission":
      case "permissions":
      case "perm":
      case "policy":
        await this.handlers.permission(message, target, args);
        return;
      case "ok":
      case "yes":
        await this.handlers.approval(message, target, args, "approve");
        return;
      case "p":
      case "yes-session":
      case "ok-session":
      case "approve-session":
        await this.handlers.approval(message, target, args, "approve-session");
        return;
      case "no":
        await this.handlers.approval(message, target, args, "deny");
        return;
      case "approve":
        await this.handlers.approval(message, target, args, "approve");
        return;
      case "deny":
      case "reject":
        await this.handlers.approval(message, target, args, "deny");
        return;
      case "stop":
        await this.handlers.stop(message, target);
        return;
      case "compact":
        await this.handlers.compact(message, target, args);
        return;
      default:
        await this.delivery.sendText(target, `未知命令: /${name}\n发送 /help 查看可用命令。`);
    }
  }
}

function refreshCommandFor(
  policy: ChannelDeliveryPolicy,
  commandName: string,
): ChannelRefreshCommandPolicy | undefined {
  const normalized = normalizeDeliveryCommandName(commandName);
  return policy.refreshCommands.find((command) => normalizeDeliveryCommandName(command.command) === normalized);
}

function sessionDetailIdFromArgs(args: string[]): string | undefined {
  const [first, second, ...rest] = args;
  if (!first || rest.length > 0) return undefined;
  const normalized = first.toLowerCase();
  if (normalized === "detail") return second && !isSessionListControlArg(second) ? second : undefined;
  if (second) return undefined;
  return isSessionListControlArg(first) ? undefined : first;
}

function isSessionListControlArg(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  return normalized === "all"
    || normalized === "next"
    || normalized === "prev"
    || normalized === "previous"
    || normalized === "n"
    || normalized === "p"
    || /^\d+$/.test(normalized);
}
