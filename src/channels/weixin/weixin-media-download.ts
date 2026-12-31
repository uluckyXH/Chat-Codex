import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import type { FetchLike } from "./weixin-api.js";
import { WeixinNetworkError } from "./weixin-network-error.js";

const maxRedirects = 5;
const redirects = new Set([301, 302, 303, 307, 308]);
const reserved = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) reserved.addSubnet(network, bits);
// Only global unicast IPv6. Exclude special assignments, documentation and 6to4.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) reserved.addSubnet(network, bits, "ipv6");

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address);
  return family === 6 && globalV6.check(address, "ipv6") && !reserved.check(address, "ipv6");
}

class MediaAddressError extends Error {
  constructor() { super("微信媒体下载仅支持不含登录凭证的公网 HTTP 或 HTTPS 地址。"); }
}

function mediaUrl(value: string, base?: URL): URL {
  let url: URL;
  try { url = new URL(value, base); } catch { throw new MediaAddressError(); }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
      /(^|\.)(localhost|local|internal)$/.test(host) || (isIP(host) && !isPublicAddress(host))) {
    throw new MediaAddressError();
  }
  return url;
}

// Validate the actual socket lookup, not a preflight lookup that can change on connect.
const publicLookup: LookupFunction = (host, options, done) => {
  dns.lookup(host, { all: true }, (error, records) => {
    if (error) return done(error, "");
    if (!records.length || records.some(({ address }) => !isPublicAddress(address))) {
      return done(new MediaAddressError(), "");
    }
    if (options.all) return done(null, records);
    done(null, records[0].address, records[0].family);
  });
};

interface MediaResponse {
  status: number;
  headers: Headers;
  body: Pick<ReadableStream<Uint8Array>, "getReader" | "cancel"> | null;
}

function getMedia(url: URL, signal: AbortSignal): Promise<MediaResponse> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    // No credentials, automatic redirects or shared sockets. Keep TLS and Host on the original hostname.
    const request = transport.get(url, {
      signal, agent: false, lookup: publicLookup, headers: { "Accept-Encoding": "identity" },
    }, (response) => {
      const headers = new Headers();
      for (const name of ["content-length", "content-type", "location"]) {
        const value = response.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      resolve({ status: response.statusCode ?? 0, headers, body: Readable.toWeb(response) });
    });
    request.on("error", reject);
  });
}

interface DownloadOptions {
  url: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  idleMs: number;
  maxBytes: number;
  transport?: FetchLike;
}

async function openMedia(options: DownloadOptions, signal: AbortSignal): Promise<MediaResponse> {
  let url = mediaUrl(options.url);
  for (let hop = 0; ; hop++) {
    let response: MediaResponse;
    try {
      response = options.transport
        ? await options.transport(url.href, { method: "GET", redirect: "manual", signal })
        : await getMedia(url, signal);
    } catch (error) {
      if (error instanceof MediaAddressError || signal.aborted) throw error;
      throw new WeixinNetworkError(error);
    }
    if (!signal.aborted && response.status >= 200 && response.status < 300) return response;
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    const location = response.headers.get("location");
    if (!redirects.has(response.status) || !location) throw new Error(`fetch binary ${response.status}`);
    if (hop >= maxRedirects) throw new Error("微信媒体下载重定向次数过多。");
    url = mediaUrl(location, url);
  }
}

export async function downloadWeixinMedia(options: DownloadOptions): Promise<{ body: Buffer; contentType?: string }> {
  const { idleMs, maxBytes, timeoutMs } = options;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const deadline = timeoutMs && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const idle = idleMs > 0 ? setTimeout(() => controller.abort(new Error("微信媒体下载长时间没有收到数据。")), idleMs) : undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const run = async () => {
    const response = await openMedia(options, signal);
    reader = response.body?.getReader();
    signal.throwIfAborted();
    idle?.refresh();
    const oversized = () => new Error(`微信媒体下载超过 ${maxBytes} 字节的大小上限。`);
    if (Number(response.headers.get("content-length")) > maxBytes) throw oversized();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (reader) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) throw oversized();
      chunks.push(value);
      idle?.refresh();
    }
    return { body: Buffer.concat(chunks, total), contentType: response.headers.get("content-type") ?? undefined };
  };
  try {
    return await Promise.race([run(), aborted]);
  } finally {
    clearTimeout(idle);
    clearTimeout(deadline);
    signal.removeEventListener("abort", onAbort);
    void reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}
