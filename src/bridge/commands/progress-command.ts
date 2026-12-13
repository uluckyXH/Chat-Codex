import type { ChannelMessage, ChannelTarget } from "../../protocol/channel.js";
import type { ChannelDeliveryPolicy } from "../../protocol/delivery-policy.js";
import type { ProgressDeliveryMode } from "../bridge-types.js";
import type { BridgeDelivery } from "../delivery.js";
import type { BridgeStatusText } from "../status-text.js";
import { parseProgressDeliveryMode } from "../formatters.js";
import { formatProgressModeChoices, isProgressModeAllowedByPolicy } from "../progress-modes.js";

export interface ProgressCommandOptions {
  delivery: BridgeDelivery;
  statusText: BridgeStatusText;
  setProgressMode(routeKey: string, mode: ProgressDeliveryMode | undefined): void;
  deliveryPolicyFor(message: ChannelMessage): ChannelDeliveryPolicy;
}

export async function handleProgressModeCommand(
  options: ProgressCommandOptions,
  message: ChannelMessage,
  target: ChannelTarget,
  rawMode: string | undefined,
): Promise<void> {
  const policy = options.deliveryPolicyFor(message);
  if (!rawMode) {
    await options.delivery.sendText(target, options.statusText.progressModeText(message.routeKey, policy));
    return;
  }
  const action = rawMode.trim().toLowerCase();
  if (action === "test" && message.conversation.kind === "direct" &&
      policy.summariesAsTools && isProgressModeAllowedByPolicy("tools", policy)) {
    await options.delivery.testNativeProgress(target);
    return;
  }
  const reset = policy.summariesAsTools && action === "default";
  const mode = parseProgressDeliveryMode(rawMode);
  if (!reset && (!mode || !isProgressModeAllowedByPolicy(mode, policy))) {
    await options.delivery.sendText(target, progressModeErrorText(policy));
    return;
  }
  try {
    options.setProgressMode(message.routeKey, mode);
  } catch {
    await options.delivery.sendText(target, "进度设置保存失败，仍使用原模式。请检查本机状态目录。");
    return;
  }
  await options.delivery.sendText(target, options.statusText.progressModeText(message.routeKey, policy));
}

function progressModeErrorText(policy: ChannelDeliveryPolicy): string {
  return `未知进度模式。可用值: ${formatProgressModeChoices(policy, ", ")}。`;
}
