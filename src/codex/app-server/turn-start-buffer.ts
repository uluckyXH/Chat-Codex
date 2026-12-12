import type { JsonRpcNotification, JsonRpcRequest } from "./types.js";
import { objectValue, stringValue } from "./value-parsers.js";

type Incoming = JsonRpcRequest | JsonRpcNotification;
interface Window {
  frames: Incoming[];
  bytes: number;
}

/** Only defer unknown turns of a thread whose turn/start has not yet returned. */
export class TurnStartBuffer {
  private readonly windows = new Map<string, Window>();

  get busy(): boolean {
    return this.windows.size > 0;
  }

  begin(threadId: string): () => Incoming[] {
    if (this.windows.has(threadId)) throw new Error("此会话已有任务正在启动。");
    const pending: Window = { frames: [], bytes: 0 };
    this.windows.set(threadId, pending);
    return () => {
      if (this.windows.get(threadId) !== pending) return [];
      this.windows.delete(threadId);
      return pending.frames;
    };
  }

  hold(frame: Incoming, known: (turnId: string) => boolean): boolean {
    if (!this.windows.size) return false;
    const params = objectValue(frame.params);
    const threadId = stringValue(params.threadId) ?? stringValue(params.conversationId);
    const pending = threadId && this.windows.get(threadId);
    if (!pending) return false;
    const turnId = stringValue(params.turnId) ?? stringValue(objectValue(params.turn).id);
    if (turnId ? known(turnId) : frame.method !== "serverRequest/resolved") return false;
    pending.bytes += Buffer.byteLength(JSON.stringify(frame));
    if (pending.frames.length >= 256 || pending.bytes > 1024 * 1024) {
      throw new Error("Codex 启动期间收到过多提前事件，任务可能已执行，请先核实状态。");
    }
    pending.frames.push(frame);
    return true;
  }

  clear() {
    this.windows.clear();
  }
}
