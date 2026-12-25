import type { ChannelMessage, ChannelTarget } from "../../protocol/channel.js";
import type { PendingMediaManager } from "../inbound-media.js";
import { cancelledPendingMediaText } from "../inbound-media.js";
import type { BridgeDelivery } from "../delivery.js";
import type { BridgeSessionFlow } from "../session-flow.js";

export interface CancelCommandOptions {
  sessionFlow: BridgeSessionFlow;
  pendingMedia: PendingMediaManager;
  delivery: BridgeDelivery;
  waitingHint?(route: string): string | undefined;
  cancelCompactConfirmation?(routeKey: string): boolean;
}

export async function handleCancelCommand(
  options: CancelCommandOptions,
  message: ChannelMessage,
  target: ChannelTarget,
): Promise<void> {
  const kept = options.pendingMedia.count(message.routeKey);
  const reminder = kept ? `\n仍有 ${kept} 个暂存附件。再发 /cancel 可清空。` : "";
  if (options.cancelCompactConfirmation?.(message.routeKey)) {
    await options.delivery.sendText(target, "已取消本次上下文压缩确认。" + reminder);
    return;
  }
  if (options.sessionFlow.cancelSessionSelection(message.routeKey)) {
    await options.delivery.sendText(target, "已退出切换会话。" + reminder);
    return;
  }
  const cancelledMedia = options.pendingMedia.cancel(message.routeKey);
  if (cancelledMedia > 0) {
    await options.delivery.sendText(target, cancelledPendingMediaText(cancelledMedia));
    return;
  }
  await options.delivery.sendText(target, options.waitingHint?.(message.routeKey) ?? "当前没有需要取消的操作。");
}
