import { AsyncResource } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { verbs, type TimerVerb } from "./timer-cli.js";
import type { ReminderTurn } from "../codex/types.js";

const denied = { success: false, text: "本次调用未获授权或已结束。请在原聊天中重新操作。" };
type Grant = { turn: string; command: TimerVerb; invoke: ReminderTurn["invoke"] };
const key = (thread: string, call: string) => JSON.stringify([thread, call]);

/** The name and IPC address live only in the app-server child environment.
 * A CLI client cannot select an actor or use an inactive tool invocation. */
export class TimerHost {
  private readonly grants = new Map<string, Grant>();
  private readonly clients = new Set<net.Socket>();
  private server?: net.Server;
  private directory?: string;
  private pending?: Promise<void>;
  private pipe?: string;

  get available() {
    return !!this.server?.listening;
  }
  environment(): NodeJS.ProcessEnv | undefined {
    if (!this.available || !this.directory) return;
    const env = { ...process.env };
    const variable =
      process.platform === "win32" ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH") : "PATH";
    env[variable] = this.directory + path.delimiter + (env[variable] ?? "");
    env.CHAT_CODEX_TIMER_PIPE = this.pipe;
    return env;
  }

  async start() {
    if (this.available) return;
    if (!this.pending)
      this.pending = this.listen().catch((error) => {
        this.close();
        throw error;
      });
    return this.pending;
  }

  private async listen() {
    const windows = process.platform === "win32";
    const base = !windows && Buffer.byteLength(os.tmpdir()) > 72 ? "/tmp" : os.tmpdir();
    const dir = (this.directory = fs.mkdtempSync(path.join(base, "cc-timer-")));
    const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
    // Resolve this build explicitly, even with an older global npm installation.
    if (windows) {
      const quote = (s: string) => '"' + s.replaceAll("%", "%%") + '"';
      fs.writeFileSync(
        path.join(dir, "chat-codex.cmd"),
        `@echo off\r\n${quote(process.execPath)} ${quote(entry)} %*\r\n`,
        { flag: "wx" },
      );
    } else {
      fs.chmodSync(dir, 0o700);
      const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
      fs.writeFileSync(
        path.join(dir, "chat-codex"),
        `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(entry)} "$@"\n`,
        { mode: 0o700, flag: "wx" },
      );
    }
    this.pipe = windows ? "\\\\.\\pipe\\chat-codex-" + randomBytes(24).toString("hex") : path.join(dir, "timer.sock");
    const server = (this.server = net.createServer((s) => this.accept(s)));
    server.maxConnections = 24;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.pipe!, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", () => this.close());
    if (!windows) fs.chmodSync(this.pipe, 0o600);
    server.unref();
  }

  /** Only admit commands observed on an authorized foreground turn. */
  open(thread: string, turn: string, call: string, command: string, invoke: Grant["invoke"]) {
    const match = /(?:^|[\s/'"\\])chat-codex(?:\.cmd)?['"]?\s+timer\s+([a-z-]+)(?=$|[\s'"])/i.exec(command);
    if (!match || !Object.hasOwn(verbs, match[1]) || !thread || !turn || !call) return;
    this.grants.set(key(thread, call), { turn, command: match[1] as TimerVerb, invoke: AsyncResource.bind(invoke) });
  }
  finishCall(thread: string, call: string) {
    this.grants.delete(key(thread, call));
  }
  finishTurn(turn: string) {
    for (const [id, g] of this.grants) if (g.turn === turn) this.grants.delete(id);
  }
  reset() {
    this.grants.clear();
  }
  close() {
    this.reset();
    for (const socket of this.clients) socket.destroy();
    this.server?.close();
    this.server = undefined;
    this.pending = undefined;
    if (this.directory) {
      for (const name of ["chat-codex", "chat-codex.cmd", "timer.sock"]) {
        try {
          fs.unlinkSync(path.join(this.directory, name));
        } catch {}
      }
      try {
        fs.rmdirSync(this.directory);
      } catch {}
      this.directory = undefined;
    }
    this.pipe = undefined;
  }

  private accept(socket: net.Socket) {
    this.clients.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.clients.delete(socket));
    socket.setTimeout(4000, () => socket.destroy());
    socket.setEncoding("utf8");
    let raw = "";
    socket.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 20000) return socket.destroy();
      if (!raw.includes("\n")) return;
      socket.pause();
      void this.reply(socket, raw).catch(() => socket.destroy());
    });
  }
  private async reply(socket: net.Socket, raw: string) {
    const send = (reply: typeof denied) => socket.end(JSON.stringify(reply));
    let request;
    try {
      request = JSON.parse(raw);
    } catch {
      return send(denied);
    }
    const { thread, call, command, payload } = request ?? {};
    if (
      typeof thread !== "string" ||
      typeof call !== "string" ||
      typeof command !== "string" ||
      !Object.hasOwn(verbs, command) ||
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      "action" in payload
    )
      return send(denied);
    const id = key(thread, call);
    // Notifications and the local socket travel independently.
    for (let i = 0; i < 40 && !socket.destroyed && !this.grants.has(id); i++) await wait(15);
    const grant = this.grants.get(id);
    if (socket.destroyed || !grant || grant.command !== command) return send(denied);
    this.grants.delete(id);
    send(grant.invoke({ ...payload, action: verbs[grant.command] }));
  }
}
