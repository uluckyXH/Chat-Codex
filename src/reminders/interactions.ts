import type { ChannelMessage, ChannelTarget } from "../protocol/channel.js";
import type { Destination, Run } from "./store.js";

export function targetFor(d: Destination): ChannelTarget {
  return {
    channelId: d.channelId,
    accountId: d.accountId,
    routeKey: d.routeKey,
    conversation: { kind: d.kind, id: d.conversationId },
    recipient: { id: d.actor },
  };
}

/** Only for the existing progress and interaction handlers. Never inject this as a channel inbound. */
export function scheduledContext(run: Run): ChannelMessage {
  const d = run.job.destination;
  return {
    id: "scheduled-" + run.id,
    routeKey: d.routeKey,
    channelId: d.channelId,
    accountId: d.accountId,
    sender: { id: d.actor },
    conversation: { id: d.conversationId, kind: d.kind },
    ...(d.kind === "group" && d.platform === "feishu" ? { groupPolicy: "feishu" as const } : {}),
    timestamp: new Date(run.due).toISOString(),
  };
}
