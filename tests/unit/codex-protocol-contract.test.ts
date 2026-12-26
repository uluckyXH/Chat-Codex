import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { APP_SERVER_PROTOCOL_CAPABILITIES } from "../../src/codex/app-server/protocol-capabilities.js";
import { approvalFromServerRequest } from "../../src/codex/app-server/approval-handler.js";
import { ApprovalManager } from "../../src/approvals/approval-manager.js";

const fixtures = path.join(process.cwd(), "tests/fixtures/codex-protocol");
const latest = ["0.180.0-default", "0.180.0-experimental", "main-f8cc658d"];
const current = ["0.177.3-default", "0.177.3-experimental", "main-640a5d9e", ...latest];
for (const name of ["0.162.1-default", "0.162.1-experimental", "main-bb64b894", ...current]) {
  test(`protocol inventory covers pinned ${name} without a reference checkout`, () => {
    const snapshot = JSON.parse(fs.readFileSync(path.join(fixtures, `${name}.json`), "utf8"));
    const keys = APP_SERVER_PROTOCOL_CAPABILITIES.map((entry) => `${entry.direction}:${entry.method}`);
    assert.equal(new Set(keys).size, keys.length, "no duplicate classifications");
    for (const [direction, methods] of Object.entries(snapshot.methods) as Array<[string, string[]]>) {
      assert.ok(methods.length >= 10);
      assert.deepEqual(methods.filter((method) => !keys.includes(`${direction}:${method}`)), []);
    }
    assert.match(snapshot.contracts.MessagePhase, /partial_answer/);
    assert.match(snapshot.contracts["v2/ThreadItem.agentMessage"], /questions:/);
    assert.match(snapshot.contracts["v2/ToolRequestUserInputParams"], /isBlocking: boolean/);
    assert.match(snapshot.contracts["v2/ThreadGoalSetParams"], /origin\??:/);
    assert.ok(!snapshot.methods.client_request.includes("thread/rollback"));
    if (latest.includes(name)) {
      assert.match(snapshot.contracts["v2/ThreadResumeResponse"], /itemsRevision\?:/);
      assert.match(snapshot.contracts["v2/ThreadItem.agentMessage"], /fileEnvironment:/);
      assert.match(snapshot.contracts["v2/CommandExecutionRequestApprovalParams"], /approvalId\?:/);
    }
    if (name === "0.180.0-experimental") {
      assert.match(snapshot.contracts["v2/ThreadItemsReadParams"], /deferImages\?:.*deferOutput\?:/);
      assert.match(snapshot.contracts["v2/ThreadItemsReadResponse"], /ThreadListEntry/);
      assert.match(snapshot.contracts["v2/ThreadListEntry"], /outputDeferred\?:/);
    }
    if (name === "main-f8cc658d") {
      assert.match(snapshot.contracts["v2/ModelListChangedNotification"], /modelProvider:/);
      assert.match(snapshot.contracts["v2/ThreadItem.imageGeneration"], /savedPathUri\?:.*savedPathDisplay\?:/);
    }
    if (current.includes(name)) {
      assert.match(snapshot.contracts["v2/ThreadItem.agentMessage"], /moderation:/);
      assert.match(snapshot.contracts["v2/ThreadItem.imageGeneration"], /fileId:/);
      assert.match(snapshot.contracts["v2/ThreadItem.imageGeneration"], /result:/);
      assert.match(snapshot.contracts["v2/Turn"], /clientTurnId:/);
      assert.match(snapshot.contracts["v2/CommandExecutionApprovalKind"], /humanCommand/);
    }
  });
}

test("a sandbox retry keeps its item but has an independent RPC approval", () => {
  const approvals = new ApprovalManager();
  const create = (id: string) => approvals.create("route", "sender", approvalFromServerRequest(
    "item/commandExecution/requestApproval", id,
    { threadId: "s", turnId: "t", itemId: "same", approvalId: "opaque-" + id, command: "pwd" },
  )!);
  const first = create("one");
  const retry = create("two");
  assert.notEqual(first.approvalKey, retry.approvalKey);
  assert.equal(create("two"), retry);
  assert.deepEqual(approvals.list().map(p => p.adapterApprovalId), ["one", "two"]);
});

test("protocol audit detects added and removed methods and changed fields", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-contract-"));
  try {
    for (const name of ["ClientRequest", "ServerRequest", "ServerNotification"]) {
      fs.writeFileSync(path.join(root, `${name}.ts`), `export type ${name} = { method: "before"; params: unknown };`);
    }
    fs.writeFileSync(path.join(root, "MessagePhase.ts"), 'export type MessagePhase = "final_answer";');
    fs.mkdirSync(path.join(root, "v2"));
    const variant = path.join(root, "v2/ThreadItem.ts");
    fs.writeFileSync(variant, 'import type { Payload } from "./Payload"; export type ThreadItem = { at?: number } & ({ type: "agentMessage"; text: string } | { type: "imageGeneration" } & Payload);');
    const payload = path.join(root, "v2/Payload.ts");
    fs.writeFileSync(payload, 'export type Payload = { result: string } | { fileId: string }');
    const args = ["scripts/audit-codex-protocol.mjs", "--schema", root, "--baseline", path.join(root, "baseline.json")];
    assert.equal(spawnSync(process.execPath, [...args, "--write"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, args, { encoding: "utf8" }).status, 0);
    fs.writeFileSync(path.join(root, "ClientRequest.ts"), 'export type ClientRequest = { "method": "after"; params: unknown };');
    fs.writeFileSync(path.join(root, "MessagePhase.ts"), 'export type MessagePhase = "final_answer" | "partial_answer";');
    fs.writeFileSync(payload, 'export type Payload = { result: string }');
    const result = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /added client_request: after/);
    assert.match(result.stdout, /removed client_request: before/);
    assert.match(result.stdout, /changed contract: MessagePhase/);
    assert.match(result.stdout, /changed contract: v2\/ThreadItem.imageGeneration/);
    fs.writeFileSync(variant, 'export type ThreadItem = { type: "agentMessage" };');
    assert.match(spawnSync(process.execPath, [...args, "--write"], { encoding: "utf8" }).stderr, /Missing required variant/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
