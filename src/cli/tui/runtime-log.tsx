import type { ChannelMedia, ChannelMessage, ChannelTarget } from "../../protocol/channel.js";
import {
  transcriptChannelLabel,
  transcriptInboundDetail,
  transcriptInboundSubject,
  transcriptTargetConversation,
  type TranscriptSink,
} from "../../logging/transcript.js";
import type { Logger } from "../../logging/logger.js";
import { inboundContextLines, receiptContextLines, type TranscriptReceipt } from "../../logging/message-context.js";
import type { CodexCliStatus, CodexRunPolicy } from "../../codex/codex-cli.js";

export type RuntimeLogKind = "timer" | "system" | "inbound" | "quote" | "outbound" | "progress" | "commentary" | "media" | "warn" | "error";

export interface RuntimeLogEntry {
  id: number;
  time: Date;
  kind: RuntimeLogKind;
  source: string;
  message: string;
}

export interface RuntimeLogSummary {
  reminders?: import("../../reminders/service.js").ReminderPanel;
  title: string;
  channels: string[];
  cwd: string;
  policy: CodexRunPolicy;
  routePolicy: string;
  codexStatus?: CodexCliStatus;
}

export class RuntimeLogStore {
  private readonly listeners = new Set<() => void>();
  private readonly entries: RuntimeLogEntry[] = [];
  private nextId = 1;

  add(kind: RuntimeLogKind, source: string, message: string): void {
    this.entries.push({
      id: this.nextId,
      time: new Date(),
      kind,
      source,
      message,
    });
    this.nextId += 1;
    if (this.entries.length > 300) this.entries.splice(0, this.entries.length - 300);
    for (const listener of this.listeners) listener();
  }

  clear(): void {
    this.entries.splice(0, this.entries.length);
    for (const listener of this.listeners) listener();
  }

  get latestId(): number {
    return this.nextId - 1;
  }

  /** Stable between writes. A clear changes the snapshot even though IDs never rewind. */
  get snapshotId(): number {
    return this.entries.at(-1)?.id ?? 0;
  }

  snapshot(): RuntimeLogEntry[] {
    return [...this.entries];
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export class RuntimeTuiTranscriptSink implements TranscriptSink {
  constructor(private readonly store: RuntimeLogStore) {}

  inbound(message: ChannelMessage, text: string): void {
    this.store.add("inbound", `${transcriptChannelLabel(message.channelId)} <= ${transcriptInboundSubject(message)} | ${transcriptInboundDetail(message)}`, [...inboundContextLines(message), text].join("\n"));
  }

  quotedMessage(message: ChannelMessage): void {
    this.store.add("quote", `${transcriptChannelLabel(message.channelId)} -- ${transcriptInboundSubject(message)} | 引用恢复`, inboundContextLines(message).join("\n"));
  }

  outbound(target: ChannelTarget, text: string, receipt?: TranscriptReceipt): void {
    this.store.add("outbound", `${transcriptChannelLabel(target.channelId)} => ${transcriptTargetConversation(target)}`, [...receiptContextLines(receipt), text].join("\n"));
  }

  outboundProgress(target: ChannelTarget, text: string, receipt?: TranscriptReceipt): void {
    this.store.add("progress", `${transcriptChannelLabel(target.channelId)} => ${transcriptTargetConversation(target)}`, [...receiptContextLines(receipt), text].join("\n"));
  }

  outboundCommentary(target: ChannelTarget, text: string, receipt?: TranscriptReceipt): void {
    this.store.add("commentary", `${transcriptChannelLabel(target.channelId)} => ${transcriptTargetConversation(target)}`, [...receiptContextLines(receipt), text].join("\n"));
  }

  observedCommentary(target: ChannelTarget, text: string): void {
    this.store.add("commentary", `${transcriptChannelLabel(target.channelId)} -- ${transcriptTargetConversation(target)} | 本地旁白`, text);
  }

  localCommentary(target: ChannelTarget, text: string): void {
    this.store.add("commentary", `${transcriptChannelLabel(target.channelId)} -- ${transcriptTargetConversation(target)}`, text);
  }

  observedProgress(target: ChannelTarget, text: string): void {
    this.store.add("progress", `${transcriptChannelLabel(target.channelId)} -- ${transcriptTargetConversation(target)} | 本地进度`, text);
  }

  localProgress(target: ChannelTarget, text: string): void {
    this.store.add("progress", `${transcriptChannelLabel(target.channelId)} -- ${transcriptTargetConversation(target)}`, text);
  }

  outboundMedia(target: ChannelTarget, media: ChannelMedia, receipt?: TranscriptReceipt): void {
    const mediaName = media.name ?? media.path ?? media.url ?? "未命名媒体";
    this.store.add("media", `${transcriptChannelLabel(target.channelId)} => ${transcriptTargetConversation(target)}`, [...receiptContextLines(receipt), `${media.type}: ${mediaName}`].join("\n"));
  }
}

export class RuntimeTuiLogger implements Logger {
  constructor(private readonly store: RuntimeLogStore) {}

  timer(subject:string, message:string) {
    this.store.add("timer",subject,message);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.store.add("system", "INFO", formatLogMessage(message, meta));
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.store.add("warn", "WARN", formatLogMessage(message, meta));
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.store.add("error", "ERROR", formatLogMessage(message, meta));
  }

  debug(): void {}
}

function formatLogMessage(message: string, meta?: Record<string, unknown>): string {
  if (!meta) return message;
  return `${message} ${Object.entries(redact(meta)).map(([key, value]) => `${key}=${formatMetaValue(value)}`).join(" ")}`;
}

function redact(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = /token|cookie|secret|password|authorization/i.test(key) ? "[redacted]" : item;
  }
  return result;
}

function formatMetaValue(value: unknown): string {
  if (typeof value === "string") return value.includes(" ") ? JSON.stringify(value) : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  return JSON.stringify(value);
}
