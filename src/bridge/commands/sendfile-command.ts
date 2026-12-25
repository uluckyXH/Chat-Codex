import type { ChannelMessage, ChannelTarget } from "../../protocol/channel.js";
import type { BridgeDelivery } from "../delivery.js";
import type { BridgeRouteQueue } from "../route-queue.js";
import { commandBody } from "../formatters.js";
import type { CodexPromptInput } from "../../codex/types.js";

export interface SendFileCommandOptions {
  delivery: BridgeDelivery;
  routeQueue: BridgeRouteQueue;
  prepareTask(text: string): Promise<CodexPromptInput | undefined>;
}

export async function handleSendFileCommand(
  options: SendFileCommandOptions,
  message: ChannelMessage,
  target: ChannelTarget,
  rawText: string,
): Promise<void> {
  const prompt = commandBody(rawText, "sendfile");
  if (!prompt) {
    await options.delivery.sendText(target, [
      "缺少任务内容。",
      "用法: `/sendfile <你要 Codex 做什么，并在最终结果里发文件>`",
    ].join("\n"));
    return;
  }
  const input = await options.prepareTask(prompt);
  if (input) await options.routeQueue.enqueuePrompt(message, target, input, { sendFile: true });
}
