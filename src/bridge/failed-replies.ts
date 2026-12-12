import { randomBytes } from "node:crypto";
import type { ChannelTarget } from "../protocol/channel.js";

export interface FailedReply {
  id: string;
  route: string;
  session: string;
  actor: string;
  remaining: string[];
  file?: string;
  uncertain: boolean;
  expires: number;
  bytes: number;
}

const limit = 16 * 1024 * 1024;
const lifetime = 30 * 60_000;

/** Keep text in memory only. Never retain tokens, raw targets or executable requests. */
export class FailedReplies {
  private readonly entries = new Map<string, FailedReply>();
  private timer?: NodeJS.Timeout;

  remember(
    target: ChannelTarget,
    remaining: string[],
    file: string | undefined,
    uncertain: boolean,
    previous?: FailedReply,
  ) {
    const session = target.context?.sessionId;
    const bytes = remaining.reduce((n, text) => n + Buffer.byteLength(text), file ? Buffer.byteLength(file) : 0);
    if (typeof session !== "string" || !session || bytes > limit) return undefined;
    const id = previous?.id ?? randomBytes(5).toString("hex");
    const row: FailedReply = {
      id,
      route: target.routeKey,
      session,
      actor: target.recipient.id,
      remaining,
      file,
      bytes,
      uncertain,
      expires: previous?.expires ?? Date.now() + lifetime,
    };
    const peers = [...this.entries.values()].filter((e) => e.route === row.route);
    if (peers.length >= 3) this.entries.delete(peers[0]!.id);
    let total = [...this.entries.values()].reduce((n, e) => n + e.bytes, bytes);
    for (const entry of this.entries.values()) {
      if (total <= limit) break;
      total -= entry.bytes;
      this.entries.delete(entry.id);
    }
    this.entries.set(id, row);
    this.timer ??= setInterval(() => {
      for (const entry of this.entries.values()) if (entry.expires <= Date.now()) this.entries.delete(entry.id);
      if (!this.entries.size) this.clear();
    }, 30_000).unref();
    return id;
  }

  take(target: ChannelTarget, id: string, confirm: boolean): FailedReply | string {
    const row = this.entries.get(id);
    if (
      !row ||
      row.expires <= Date.now() ||
      row.route !== target.routeKey ||
      row.session !== target.context?.sessionId ||
      row.actor !== target.recipient.id
    )
      return "当前会话没有这条可补发的回复，或记录已过期。";
    if (row.uncertain && !confirm) return `该片段可能已送达。确认允许重复发送时请回复 /retry ${id} 确认`;
    this.entries.delete(id);
    return row;
  }

  clear() {
    this.entries.clear();
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
