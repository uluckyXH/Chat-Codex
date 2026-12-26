export type ChannelTaskStartDelivery = "send" | "suppress";
/** "commentary" permits assistant.commentary only, never assistant.progress or tool events. */
export type ChannelProgressDelivery = "send" | "suppress" | "aggregate" | "commentary";
export type ChannelProgressCommandMode = "enabled" | "disabled";
export type ChannelToolProgressDelivery = "send" | "suppress";
export type ChannelRealtimeProgressDelivery = "send" | "suppress";
export type ChannelDefaultProgressMode = "brief" | "detailed" | "realtime" | "tools" | "silent";

export interface ChannelRefreshCommandPolicy {
  command: string;
  description: string;
  silent: boolean;
  replyText?: string;
}

export interface ChannelDeliveryPolicy {
  /** Present and resolve at most one approval at a time in this chat. */
  sequentialApprovals?: boolean;
  /** Acknowledge the first file immediately and group further reminders in this window. */
  mediaReminderWindowMs?: number;
  taskStart: ChannelTaskStartDelivery;
  progress: ChannelProgressDelivery;
  toolProgress?: ChannelToolProgressDelivery;
  /** Store an explicit mode on the chat, independent of its current session. */
  persistProgressMode?: boolean;
  /** Correlate outbound messages in a turn with a fresh UUID. */
  turnRunId?: boolean;
  /** Render short, sectioned command replies on mobile channels. */
  commandPanels?: boolean;
  realtimeProgress?: ChannelRealtimeProgressDelivery;
  allowedProgressModes?: readonly ChannelDefaultProgressMode[];
  progressCommand: ChannelProgressCommandMode;
  defaultProgressMode?: ChannelDefaultProgressMode;
  progressDisabledMessage?: string;
  statusProgressLabel?: string;
  statusProgressDescription?: string;
  refreshCommands: readonly ChannelRefreshCommandPolicy[];
}

export const DEFAULT_CHANNEL_DELIVERY_POLICY: ChannelDeliveryPolicy = {
  taskStart: "send",
  progress: "send",
  toolProgress: "suppress",
  realtimeProgress: "suppress",
  allowedProgressModes: ["silent", "brief"],
  progressCommand: "enabled",
  defaultProgressMode: "brief",
  refreshCommands: [],
};

export function normalizeDeliveryCommandName(command: string): string {
  return command.trim().replace(/^\/+/, "").toLowerCase();
}

export function normalizeChannelDeliveryPolicy(policy: ChannelDeliveryPolicy | undefined): ChannelDeliveryPolicy {
  if (!policy) return DEFAULT_CHANNEL_DELIVERY_POLICY;
  return {
    ...DEFAULT_CHANNEL_DELIVERY_POLICY,
    ...policy,
    refreshCommands: policy.refreshCommands.map((command) => ({
      ...command,
      command: normalizeDeliveryCommandName(command.command),
    })),
  };
}
