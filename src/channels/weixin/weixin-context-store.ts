import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonFileAtomic } from "../../state/state-files.js";
import type { StoredWeixinAccount } from "./weixin-account-store.js";

interface ReplyContext {
  token: string;
  at: number;
  messageId: string;
  sessionId?: string;
}

type Cached = { value: ReplyContext; key: Buffer; version?: string };
const maxRecordBytes = 64 * 1024;

export function weixinContextDirectory(root: string, accountId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(accountId)) throw new Error("Invalid Weixin account ID");
  return path.join(root, "accounts", accountId, "context-tokens");
}

export function weixinContextFile(root: string, accountId: string, channelId: string, routeKey: string): string {
  const name = createHash("sha256").update(JSON.stringify([channelId, routeKey])).digest("hex");
  return path.join(weixinContextDirectory(root, accountId), name + ".json");
}

// Binding the key to the login and pairing prevents reuse after either identity changes.
function contextKey(account: StoredWeixinAccount, channel: string, route: string, pairing: string): Buffer {
  return createHmac("sha256", account.token).update(JSON.stringify([
    "wechat-reply-context-v1", account.accountId, account.userId, account.baseUrl,
    account.savedAt, channel, route, pairing,
  ])).digest();
}

// Another process can refresh a route by atomic replacement while a sender is already running.
function fileVersion(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!stat) return;
  if (!stat.isFile() || stat.size > maxRecordBytes) throw new Error("Invalid Weixin context file");
  return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

function readContext(file: string, key: Buffer): ReplyContext {
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  if (record?.version !== 1) throw new Error("Unknown Weixin context format");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv, "hex"), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(record.tag, "hex"));
  const value = JSON.parse(Buffer.concat([decipher.update(record.data, "base64"), decipher.final()]).toString("utf8"));
  if (typeof value?.token !== "string" || !value.token.trim() || !Number.isFinite(value.at) ||
      typeof value.messageId !== "string" || (value.sessionId !== undefined && typeof value.sessionId !== "string")) {
    throw new Error("Invalid Weixin context data");
  }
  return value;
}

function writeContext(file: string, key: Buffer, value: ReplyContext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]).toString("base64");
  if (data.length + 256 > maxRecordBytes) throw new Error("Weixin context too large");
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid Weixin context directory");
  fs.chmodSync(dir, 0o700);
  writeJsonFileAtomic(file, { version: 1, iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), data });
}

/** Restore on demand. A cache failure must never interrupt an inbound turn or replay a send. */
export class WeixinContextStore {
  private readonly memory = new Map<string, Cached>();
  private trust?: (route: string) => string | undefined;

  constructor(
    private readonly root: string | undefined,
    private readonly channel: string,
    private readonly onError: () => void,
  ) {}

  setTrust(resolve: (route: string) => string | undefined) {
    this.trust = resolve;
    this.clear();
  }

  clear() { this.memory.clear(); }

  get(account: StoredWeixinAccount, route: string): ReplyContext | undefined {
    const pairing = this.trust ? this.trust(route) : "adapter";
    if (!pairing) {
      this.memory.delete(route);
      return;
    }
    return this.lookup(account, route, contextKey(account, this.channel, route, pairing));
  }

  accept(account: StoredWeixinAccount, route: string, value: ReplyContext) {
    const pairing = this.trust ? this.trust(route) : "adapter";
    if (!pairing) return;
    const key = contextKey(account, this.channel, route, pairing);
    const old = this.lookup(account, route, key);
    if (!Number.isFinite(value.at) || (old && (old.at > value.at || old.messageId === value.messageId))) return;
    if (this.root) {
      try {
        writeContext(weixinContextFile(this.root, account.accountId, this.channel, route), key, value);
        this.memory.delete(route);
        return;
      } catch { this.onError(); }
    }
    this.remember(route, { value, key });
  }

  private lookup(account: StoredWeixinAccount, route: string, key: Buffer): ReplyContext | undefined {
    const cached = this.memory.get(route);
    try {
      if (cached?.key.equals(key) && !cached.version) return cached.value;
      if (!this.root) return;
      const file = weixinContextFile(this.root, account.accountId, this.channel, route);
      const version = fileVersion(file);
      if (version && cached?.key.equals(key) && version === cached.version) return cached.value;
      this.memory.delete(route);
      if (!version) return;
      const value = readContext(file, key);
      this.remember(route, { value, key, version });
      return value;
    } catch {
      this.onError();
      return;
    }
  }

  private remember(route: string, cached: Cached) {
    this.memory.delete(route);
    this.memory.set(route, cached);
    if (this.memory.size > 256) this.memory.delete(this.memory.keys().next().value!);
  }
}
