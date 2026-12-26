import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isNumberReply } from "../../protocol/channel.js";
import { writeJsonFileAtomic } from "../../state/state-files.js";
import type { StoredWeixinAccount } from "./weixin-account-store.js";
import { weixinMessageId } from "./weixin-json.js";
import type { WeixinMessage } from "./weixin-types.js";

const retention = 24 * 3600_000;
const maxBytes = 16 * 1024 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function inboxDirectory(root: string, accountId: string) {
  return path.join(root, "inbox", hash(accountId));
}

interface Entry {
  key: string;
  at: number;
  scope?: string;
  raw?: WeixinMessage;
}
interface Snapshot {
  cursor: string;
  pending: Entry[];
  seen: string[];
  dispatched?: string;
}

function isControlMessage(raw: WeixinMessage): boolean {
  const text = raw.item_list?.map((i) => i.text_item?.text ?? i.voice_item?.text).find(Boolean)?.trim() ?? "";
  return text.startsWith("/") || /^[0-9０-９]+$/.test(text) || isNumberReply(text) ||
    text.split(/\r?\n/).some(line => line.trim() === "跳过");
}

export class InboxError extends Error {
  constructor(cause: unknown) {
    super("微信收件记录不可用，已暂停此账号。请检查状态目录和磁盘空间。", { cause });
  }
}

/**
 * The cursor and unclaimed items are one atomic snapshot. A claim removes
 * payload bytes before handing work to the bridge, so a crash cannot replay it.
 */
export class WeixinInbox {
  private state: Snapshot;
  private readonly file: string;
  private readonly key: Buffer;
  readonly interrupted: boolean;

  constructor(
    root: string,
    account: StoredWeixinAccount,
    channelId: string,
    private readonly now = Date.now,
  ) {
    const dir = inboxDirectory(root, account.accountId);
    this.file = path.join(dir, hash(channelId) + ".json");
    this.key = createHmac("sha256", account.token)
      .update(JSON.stringify(["inbox-v1", account.accountId, channelId]))
      .digest();
    this.state = { cursor: account.getUpdatesBuf ?? "", pending: [], seen: [] };
    try {
      if (fs.existsSync(this.file)) {
        const stored = JSON.parse(fs.readFileSync(this.file, "utf8"));
        if (stored.version !== 1) throw new Error("invalid journal version");
        if (stored.owner === hash(this.key.toString("hex"))) {
          const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(stored.iv, "hex"));
          decipher.setAuthTag(Buffer.from(stored.tag, "hex"));
          this.state = JSON.parse(
            Buffer.concat([decipher.update(Buffer.from(stored.data, "base64")), decipher.final()]).toString(),
          );
        }
      }
    } catch (error) {
      throw new InboxError(error);
    }
    this.interrupted = !!this.state.dispatched;
  }

  get cursor(): string {
    return this.state.cursor;
  }

  stage(cursor: string, messages: WeixinMessage[], scope: (msg: WeixinMessage) => string | undefined): void {
    if (this.state.pending.length || messages.length > 100) throw new InboxError(new Error("pending batch limit"));
    if (!messages.length && this.cursor === cursor) return;
    const seen = new Set(this.state.seen);
    const pending: Entry[] = [];
    for (const raw of messages) {
      const id = weixinMessageId(raw.message_id) ?? raw.item_list?.map((i) => weixinMessageId(i.msg_id)).find(Boolean);
      const key = id ? hash(JSON.stringify([raw.from_user_id, raw.group_id, id])) : randomBytes(16).toString("hex");
      if (seen.has(key)) continue;
      if (id) seen.add(key);
      const recoverable = id && raw.from_user_id && !raw.group_id && !isControlMessage(raw);
      pending.push({ key, at: this.now(), raw, scope: recoverable ? scope(raw) : undefined });
    }
    this.save({ cursor, pending, seen: [...seen].slice(-1024) });
  }

  async dispatch(
    recovered: boolean,
    signal: AbortSignal,
    scope: (msg: WeixinMessage) => string | undefined,
    handle: (raw: WeixinMessage, claim: () => void) => Promise<void>,
  ): Promise<void> {
    while (this.state.pending.length && !signal.aborted) {
      const entry = this.state.pending[0]!;
      const raw = entry.raw;
      // A journal from an older version may contain a newly recognized answer.
      const valid = raw && (!recovered || (
        entry.scope && this.now() - entry.at < retention && !isControlMessage(raw) && scope(raw) === entry.scope
      ));
      const claim = () => {
        if (signal.aborted || this.state.pending[0] !== entry) throw new Error("inbound dispatch was cancelled");
        this.save({ ...this.state, pending: this.state.pending.slice(1), dispatched: valid ? entry.key : undefined });
      };
      if (!valid) {
        claim();
        continue;
      }
      await handle(raw, claim);
      if (signal.aborted) return;
      if (this.state.pending[0] === entry) throw new InboxError(new Error("missing inbound handler"));
      this.save({ ...this.state, dispatched: undefined });
    }
  }

  private save(next: Snapshot) {
    try {
      // Never persist control messages (including approval, pairing and answer commands).
      const payload = JSON.stringify({
        ...next,
        pending: next.pending.map((p) => (p.scope ? p : { key: p.key, at: p.at })),
      });
      if (Buffer.byteLength(payload) > maxBytes) throw new Error("inbox size limit");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key, iv);
      const data = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
      writeJsonFileAtomic(this.file, {
        version: 1,
        owner: hash(this.key.toString("hex")),
        iv: iv.toString("hex"),
        tag: cipher.getAuthTag().toString("hex"),
        data: data.toString("base64"),
      });
      this.state = next;
    } catch (error) {
      throw new InboxError(error);
    }
  }
}
