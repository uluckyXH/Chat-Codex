// Run after npm run build. Isolated SQLite files, simulated time, no model or channel connections.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ReminderEngine } from "../../dist/src/reminders/engine.js";
import { ReminderStore } from "../../dist/src/reminders/store.js";

const destination = {
  channelId: "mock",
  accountId: "bot",
  routeKey: "mock:bot:direct:peer",
  kind: "direct",
  conversationId: "peer",
  actor: "peer",
  pairing: "fixture",
  login: "fixture",
};
const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-timer-bench-"));

class MeasuredStore extends ReminderStore {
  transactions = 0;
  atomic(fn) {
    this.transactions++;
    return super.atomic(fn);
  }
}

async function sample(jobs, burst) {
  const store = new MeasuredStore(burst ? ":memory:" : path.join(root, "idle.sqlite"));
  let now = Date.UTC(2026, 11, 14, 1);
  const at = now + (burst ? 1000 : 86400_000);
  const inputs = [];
  const outputs = [];
  let errors = 0;
  const engine = new ReminderEngine({
    store,
    now: () => now,
    authorize: () => true,
    pages: (_, text) => [text],
    async inChat(run, signal, checkpoint) {
      signal.throwIfAborted();
      inputs.push(run.job.id);
      run.turn = "t" + inputs.length;
      checkpoint();
      return run.job.id;
    },
    async send(run, guard) {
      guard();
      outputs.push(run.pages[run.page]);
      return { channelId: "mock", messageId: run.id, serverMessageId: run.id, deliveredAt: "" };
    },
    report(stage) {
      if (stage === "storage_error") errors++;
    },
  });
  try {
    const ids = Array.from({ length: jobs }, (_, i) => "test-" + i);
    store.atomic(() => {
      for (const id of ids) {
        store.save({
          id,
          revision: 1,
          status: "active",
          destination,
          zone: "Asia/Shanghai",
          instruction: "测试 " + id,
          rule: { kind: "once", at },
          next: at,
          updated: now,
        });
      }
    });
    engine.start();
    if (!burst) for (let i = 0; i < 50; i++) engine.wake();
    store.transactions = 0;
    const cpu = process.cpuUsage();
    const started = performance.now();
    const steps = burst ? 1 : 1000;
    for (let step = 0; step < steps; step++) {
      now += burst ? 1000 : 5000;
      engine.wake();
    }
    await engine.drain();
    const elapsed = performance.now() - started;
    const used = process.cpuUsage(cpu);
    assert.equal(errors, 0);
    assert.deepEqual(inputs, burst ? ids : []);
    assert.deepEqual(outputs, inputs);
    return { wallMs: elapsed, cpuMs: (used.user + used.system) / 1000, transactions: store.transactions };
  } finally {
    await engine.stop();
    store.close();
  }
}

try {
  for (const [label, jobs, burst] of [
    ["idle-file", 10000, false],
    ["burst-memory", 200, true],
  ]) {
    const results = [];
    for (let round = 0; round < 5; round++) results.push(await sample(jobs, burst));
    const median = (key) => results.map((r) => r[key]).sort((a, b) => a - b)[2];
    console.log(label, {
      jobs,
      steps: burst ? 1 : 1000,
      wallMs: +median("wallMs").toFixed(2),
      cpuMs: +median("cpuMs").toFixed(2),
      transactions: median("transactions"),
    });
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
