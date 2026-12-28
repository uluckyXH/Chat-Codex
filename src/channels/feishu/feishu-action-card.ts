import { randomBytes } from "node:crypto";
import type { ChannelControls, ChannelTarget, ReminderCard, ReminderCardHandler } from "../../protocol/channel.js";
import type { FeishuCardActionTriggerEvent } from "./feishu-types.js";

const plain = (content: string) => ({ tag: "plain_text", content });
const actionType = "chat_codex_control";

export function controlCard(controls: ChannelControls, ref: string, action = actionType) {
  // Only static section names use Markdown. All chat, task and command
  // values remain plain text, including angle brackets and mentions.
  const paragraph = (content: string) => ({ tag: "div", text: plain(content) });
  const content = controls.panel ? [
    paragraph(controls.panel.headline),
    ...controls.panel.sections.flatMap(({ title, lines }) => [
      { tag: "hr" },
      { tag: "markdown", content: `**${title}**` },
      paragraph(lines.join("\n")),
    ]),
  ] : [paragraph(controls.body)];
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: plain(`【Chat-Codex】${controls.title}`), template: controls.tone === "success" ? "green" : "blue" },
    body: {
      elements: [
        ...content,
        ...controls.labels.map((label, index) => ({
          tag: "button",
          type: index === 0 ? "primary" : "default",
          text: plain(label),
          behaviors: [{ type: "callback", value: { action, ref, index } }],
        })),
      ],
    },
  };
}

interface ActiveCard {
  id: string;
  chat: string;
  owner: string;
  group: boolean;
  expires: number;
  controls: ChannelControls;
}

/** Callbacks contain a random handle and a position. Commands and arguments stay local. */
export class FeishuActionCards {
  private readonly active = new Map<string, ActiveCard>();

  constructor(private readonly now: () => number) {}

  async send(target: ChannelTarget, controls: ChannelControls, deliver: (content: string) => Promise<string | undefined>) {
    const ref = randomBytes(12).toString("hex");
    const content = JSON.stringify(controlCard(controls, ref));
    if (Buffer.byteLength(JSON.stringify({ content, receive_id: target.conversation.id })) > 23_800) return false;
    const id = await deliver(content);
    if (!id) return false;
    if (!controls.labels.length) return true;
    this.active.set(ref, {
      id,
      chat: target.conversation.id,
      owner: target.recipient.id,
      group: target.conversation.kind === "group",
      expires: this.now() + 600_000,
      controls,
    });
    for (const [key, item] of this.active) {
      if (item.expires <= this.now() || this.active.size > 128) this.active.delete(key);
    }
    return true;
  }

  handle(event: FeishuCardActionTriggerEvent, appId: string | undefined, groupEnabled: boolean) {
    let value = event.action?.value;
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return;
      }
    }
    if (!value || typeof value !== "object" || !("action" in value) || value.action !== actionType) return;
    const { ref, index } = value as Record<string, unknown>;
    const item = typeof ref === "string" ? this.active.get(ref) : undefined;
    if (
      !item ||
      typeof ref !== "string" ||
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= item.controls.labels.length ||
      (event.app_id && appId && event.app_id !== appId) ||
      item.id !== (event.context?.open_message_id ?? event.open_message_id) ||
      item.chat !== (event.context?.open_chat_id ?? event.open_chat_id) ||
      item.owner !== event.operator?.open_id ||
      (item.group && !groupEnabled) ||
      item.expires <= this.now()
    ) {
      return { toast: { type: "warning", content: "该操作已失效或不属于你。" } };
    }
    this.active.delete(ref);
    const reason = item.controls.invoke(index);
    if (reason) return { toast: { type: "warning", content: reason } };
    return {
      toast: { type: "info", content: "操作已接收。" },
      card: {
        type: "raw",
        data: controlCard({ ...item.controls, title: "已接收 · " + item.controls.labels[index], labels: [] }, ref),
      },
    };
  }

  clear() {
    this.active.clear();
  }
}

const reminderAction = "chat_codex_scheduled";

export function reminderCard(body: string, card: ReminderCard) {
  const labels = ["知道了", "延后 10 分钟"];
  if (card.recurring) labels.push("暂停");
  return controlCard(
    { title: card.title ?? "定时任务", panel: card.panel, body, labels, invoke: () => undefined },
    card.ref,
    reminderAction,
  );
}

export function handleReminderAction(
  event: FeishuCardActionTriggerEvent,
  appId?: string,
  invoke?: ReminderCardHandler,
) {
  let value = event.action?.value;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return;
    }
  }
  if (!value || typeof value !== "object" || !("action" in value) || value.action !== reminderAction) return;
  const { ref, index } = value as Record<string, unknown>;
  const actor = event.operator?.open_id;
  const chat = event.context?.open_chat_id ?? event.open_chat_id;
  const messageId = event.context?.open_message_id ?? event.open_message_id;
  const invalid = { toast: { type: "warning", content: "操作已失效或不属于你，请发 /timer 查看。" } };
  if (
    !actor ||
    !chat ||
    !messageId ||
    (event.app_id && event.app_id !== appId) ||
    typeof ref !== "string" ||
    typeof index !== "number" ||
    ![0, 1, 2].includes(index)
  )
    return invalid;
  const result = invoke?.({ ref, index, actor, chat, messageId });
  if (!result) return invalid;
  return {
    toast: { type: "info", content: result.label },
    card: {
      type: "raw",
      data: controlCard(
        {
          title: result.label,
          body: result.body,
          panel: result.panel,
          tone: "success",
          labels: [],
          invoke: () => undefined,
        },
        ref,
      ),
    },
  };
}
