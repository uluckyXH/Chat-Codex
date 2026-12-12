import type { CodexAssistantMessage } from "../types.js";
import { messagePhaseValue } from "./notification-mapper.js";
import { arrayValue, objectValue, stringValue } from "./value-parsers.js";

export function isIntermediateMessage(message: CodexAssistantMessage): boolean {
  return message.phase === "partial_answer" || message.delivery === "async" || Boolean(message.questions?.length);
}

export function canShowAssistantItem(item: Record<string, unknown>): boolean {
  if (item.moderation == null) return true;
  const moderation = objectValue(item.moderation);
  if (moderation.display == null) return moderation.moderated === false;
  const display = objectValue(moderation.display);
  return display.version === 1 && display.mode === "show";
}

export function isFinalAssistantItem(item: Record<string, unknown>): boolean {
  return item.type === "agentMessage"
    && canShowAssistantItem(item)
    && (item.phase == null || item.phase === "final_answer")
    && item.delivery !== "async"
    && arrayValue(item.questions).length === 0;
}

/** Per-turn item identities, independent from presentation and channel policy. */
export class AssistantMessages {
  private readonly items = new Map<string, CodexAssistantMessage>();
  private readonly completed = new Set<string>();
  private readonly restricted = new Set<string>();

  record(item: Record<string, unknown>): CodexAssistantMessage {
    const itemId = stringValue(item.id);
    const key = itemId ?? "__legacy__";
    const previous = this.items.get(key);
    if (!canShowAssistantItem(item)) this.restricted.add(key);
    if (this.restricted.has(key)) {
      const message: CodexAssistantMessage = { itemId, phase: "final_answer", text: "此条回复受显示限制，请在本机 Codex 中查看。" };
      this.items.set(key, message);
      return message;
    }
    if (this.completed.has(key) && previous) return previous;
    const phase = messagePhaseValue(item.phase) ?? previous?.phase;
    let delivery: CodexAssistantMessage["delivery"] = item.delivery === "async" ? "async" : previous?.delivery;
    let questions = previous?.questions;
    if (Array.isArray(item.questions)) {
      questions = [];
      for (const value of item.questions) {
        const q = objectValue(value);
        const title = stringValue(q.title);
        const options = q.options ?? [];
        if (!title?.trim() || !Array.isArray(options) || options.some((label) => typeof label !== "string" || !label.trim())) {
          // Never shift the positional identity of a later question or option.
          questions = undefined;
          delivery = "async";
          break;
        }
        questions.push({title, options});
      }
    }
    const message: CodexAssistantMessage = {
      ...(itemId ? { itemId } : {}),
      text: typeof item.text === "string" ? item.text : previous?.text ?? "",
      ...(phase ? { phase } : {}),
      ...(delivery ? { delivery } : {}),
      ...(questions ? { questions } : {}),
    };
    this.items.set(key, message);
    return message;
  }

  append(itemId: string | undefined, delta: string): CodexAssistantMessage | undefined {
    if (this.restricted.has(itemId ?? "__legacy__")) return undefined;
    if (itemId && this.completed.has(itemId)) return undefined;
    const previous = this.items.get(itemId ?? "__legacy__");
    return this.record({ id: itemId, text: (previous?.text ?? "") + delta });
  }

  complete(item: Record<string, unknown>): CodexAssistantMessage | undefined {
    const id = stringValue(item.id);
    if (id && this.completed.has(id)) return undefined;
    const message = this.record(item);
    if (id) this.completed.add(id);
    return message;
  }

  finalText(): string {
    let text = "";
    for (const message of this.items.values()) {
      if (message.phase !== "commentary" && !isIntermediateMessage(message)) text = message.text;
    }
    return text;
  }
}
