import type { ChannelMessage, ChannelTarget } from "../../protocol/channel.js";
import {
  extractNewAppChatPrompt,
  isNewAppChatCommand,
} from "../app-conversation.js";
import type { BridgeRouteQueue } from "../route-queue.js";
import type { BridgeRouteSteering } from "../route-steering.js";
import type { BridgeSessionFlow } from "../session-flow.js";
import type { BridgeDelivery } from "../delivery.js";
import { classifyInboundAttachments, codexInputFromTextAndAttachments, PENDING_MEDIA_MAX_ATTACHMENTS } from "../inbound-media.js";

export interface NewSessionCommandOptions {
  delivery: BridgeDelivery;
  sessionFlow: BridgeSessionFlow;
  routeQueue: BridgeRouteQueue;
  routeSteering: BridgeRouteSteering;
}

export async function handleNewSessionCommand(
  options: NewSessionCommandOptions,
  message: ChannelMessage,
  target: ChannelTarget,
  args: string[],
  rawText: string,
): Promise<void> {
  if (!isNewAppChatCommand(args)) {
    if (args.length || message.attachments?.length) {
      await options.delivery.sendText(target, "未新建会话，任务和附件均未发送。只新建请发 /new，带任务请发 /new chat 任务内容。");
      return;
    }
    await options.sessionFlow.createNewSession(message, target);
    return;
  }

  const firstPrompt = extractNewAppChatPrompt(rawText);
  const { usable, failed, unsupported } = classifyInboundAttachments(message.attachments);
  if (failed.length || unsupported.length || usable.length > PENDING_MEDIA_MAX_ATTACHMENTS || (usable.length && !firstPrompt)) {
    await options.delivery.sendText(target, `未新建会话，附件未发送。请用 /new chat 加上任务说明，并随附最多 ${PENDING_MEDIA_MAX_ATTACHMENTS} 个可用附件。`);
    return;
  }
  const session = await options.sessionFlow.createNewAppChatSession(message, target, {
    firstPrompt: firstPrompt || undefined,
  });
  if (!firstPrompt) return;

  // The old session's staged files must never be consumed by this command.
  const input = usable.length ? codexInputFromTextAndAttachments(firstPrompt, usable) : firstPrompt;
  if (usable.length) target.context = { ...target.context, mediaSessionId: session.id };
  if (await options.routeSteering.tryEnqueue(message, target, input)) return;
  await options.routeQueue.enqueuePrompt(message, target, input);
}
