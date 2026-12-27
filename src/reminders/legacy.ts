import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import type { ReminderStore } from "./store.js";
import { requestKey, reminderTool } from "./manager.js";

export const legacyGuide =
  "You can manage scheduled tasks in this chat with the chat-codex timer CLI. Run chat-codex timer --help when needed.";

/** Only inspect the declaration, never read chat contents or change Codex state. */
export function savedTool(home: string, threadId: string): "native" | "cli" | "unknown" {
  const file = path.join(home, "state_5.sqlite");
  let db: DatabaseSync | undefined;
  try {
    if (!fs.existsSync(file)) return "unknown";
    const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    if (!db.prepare("SELECT 1 FROM threads WHERE id=?").get(threadId)) return "unknown";
    const record = db
      .prepare(
        "SELECT input_schema FROM thread_dynamic_tools WHERE thread_id=? AND name=? AND (namespace IS NULL OR namespace='')",
      )
      .get(threadId, reminderTool.name);
    if (!record) return "cli";
    const schema = JSON.parse(String(record.input_schema));
    const actions = schema?.properties?.action?.enum;
    if (
      Array.isArray(actions) &&
      ["list", "create", "cancel"].every((a) => actions.includes(a)) &&
      schema.properties.instruction?.type === "string"
    )
      return "native";
  } catch {
    /* Fail closed on unfamiliar databases and conflicting definitions. */
  } finally {
    db?.close();
  }
  return "unknown";
}

/** All state is owned by the bridge. Never key the first-use marker by the connection generation. */
export class TimerGuide {
  constructor(
    private readonly store: ReminderStore,
    private readonly scope: string,
  ) {}
  private key(thread: string) {
    return "timer-tool:" + requestKey(JSON.stringify([this.scope, thread]));
  }
  state(thread: string) {
    return this.store.lookup<string>(this.key(thread), 0);
  }
  register(thread: string) {
    this.store.action(this.key(thread), "native", Number.MAX_SAFE_INTEGER);
  }
  reserve(thread: string, request: string) {
    return this.store.atomic(() => {
      if (this.state(thread)) return false;
      this.store.action(this.key(thread), request, Number.MAX_SAFE_INTEGER);
      return true;
    });
  }
  resolve(thread: string, request: string, accepted: boolean) {
    this.store.atomic(() => {
      if (this.state(thread) === request)
        this.store.action(this.key(thread), "guided", accepted ? Number.MAX_SAFE_INTEGER : 0);
    });
  }
  reset(thread: string) {
    this.store.atomic(() => {
      if (this.state(thread) !== "native") this.store.action(this.key(thread), null, 0);
    });
  }
}
