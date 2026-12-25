import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ApprovalManager } from "../../src/approvals/approval-manager.js";
import { Bridge } from "../../src/bridge/bridge.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { WeixinAdapter } from "../../src/channels/weixin/weixin-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent } from "../../src/codex/types.js";
import type { ChannelMessage, ChannelTarget } from "../../src/protocol/channel.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

class ApprovalStream extends MockCodexAdapter {
  readonly gate = deferred();
  readonly ended = deferred();
  override async *run(sessionId: string): AsyncIterable<CodexEvent> {
    const turn = { sessionId, turnId: "turn" };
    yield { type: "turn.started", ...turn };
    for (const key of ["alpha", "beta", "beta", "gamma"]) {
      yield {
        type: "approval.requested", ...turn,
        approval: { ...turn, kind: "command", itemId: "item", adapterApprovalId: key, command: `run-${key}`,
          availableDecisions: ["approve", "cancel"] },
      };
    }
    this.ended.resolve();
    await this.gate.promise;
    yield { type: "approval.resolved", ...turn, adapterApprovalId: "alpha" };
    yield { type: "approval.resolved", ...turn, adapterApprovalId: "gamma" };
    yield { type: "turn.completed", ...turn };
  }
  async stop() { this.gate.resolve(); }
}

async function approvalsFixture(t: TestContext, serial = true) {
  const channel = new MockChannelAdapter();
  if (serial) channel.getDeliveryPolicy = () => WeixinAdapter.prototype.getDeliveryPolicy();
  const sendText = channel.sendText.bind(channel);
  channel.sendText = async (target: ChannelTarget, text: string) => {
    const result = await sendText(target, text);
    return { ...result, serverMessageId: result.messageId };
  };
  const approvals = new ApprovalManager();
  const codex = new ApprovalStream();
  const bridge = new Bridge({ channel, codex, approvals, cwd: process.cwd() });
  await bridge.start();
  t.after(async () => { codex.gate.resolve(); await bridge.waitForIdle(); await bridge.stop(); });
  await channel.emitText("test");
  await codex.ended.promise;
  const target = channel.sentMessages[0]!.target;
  let counter = 0;
  const send = (text: string, overrides: Partial<ChannelMessage> = {}) =>
    bridge.handleMessage({ ...target, sender: target.recipient, text, timestamp: new Date().toISOString(),
      id: `reply-${++counter}`, ...overrides });
  const prompts = () => channel.sentMessages.filter((s) => s.text.includes("Codex 请求审批"));
  const quote = (i: number) => ({ quotedMessage: { messageId: prompts()[i]!.result.messageId, text: "quoted" } });
  return { channel, bridge, approvals, codex, send, prompts, quote };
}

test("Weixin serial approvals bind /ok to the displayed item and never reuse poll replies", async t => {
  const { channel, approvals, codex, send, prompts, quote } = await approvalsFixture(t);
  assert.equal(approvals.list().length, 3);
  assert.equal(prompts().length, 1);
  await send("/status full");
  const status = channel.sentMessages.at(-1)!.text;
  assert.match(status, /run-alpha.*\n.*后面还有 2 项/);
  assert.doesNotMatch(status, /run-gamma|run-beta/);
  await send(`/ok ${approvals.list()[1]!.approvalKey}`);
  await send("/ok", { quotedMessage: { text: "no ID" } });
  await send("/ok", { ...quote(0), sender: { id: "another" } });
  assert.equal(codex.resolvedApprovals.length, 0);
  const receivedAt = performance.now();
  await send("/ok", { id: "dup", receivedAt });
  assert.equal(prompts().length, 2);
  assert.match(prompts()[1]!.text, /已通过.*run-alpha[\s\S]*run-beta/);
  await send("/ok", { id: "dup" });
  await send("/ok", { receivedAt });
  await send("/yes", { timestamp: new Date(0).toISOString() });
  await send("/no", quote(0));
  assert.equal(codex.resolvedApprovals.length, 1);
  await send("/OK");
  assert.match(prompts()[2]!.text, /run-gamma/);
  await send("/no");
  assert.deepEqual(codex.resolvedApprovals, [
    { approvalKey: "alpha", decision: "approve" },
    { approvalKey: "beta", decision: "approve" },
    { approvalKey: "gamma", decision: "cancel" },
  ]);
});

test("concurrent Feishu-style prompts require an exact quote or a matching explicit key", async t => {
  const { approvals, codex, send, prompts, quote } = await approvalsFixture(t, false);
  assert.equal(prompts().length, 3);
  const [a,b] = approvals.list();
  await send("/ok");
  await send(`/ok ${b!.approvalKey}`, quote(0));
  await send("/no unknown");
  await send("/approve", { quotedMessage: { ...quote(0).quotedMessage, conflictingIds: true } });
  assert.equal(codex.resolvedApprovals.length, 0);
  await send("/ok", quote(0));
  await send(`/OK ${b!.approvalKey}`);
  await send("/ok");
  await send(`/ok ${a!.approvalKey}`);
  assert.deepEqual(codex.resolvedApprovals.map(r => r.approvalKey), ["alpha","beta"]);
  await send("/approve", quote(2));
  assert.equal(codex.resolvedApprovals.length, 3);
});

test("Weixin uncertain result freezes the queue; external resolutions release only the next live request", async t => {
  const { bridge, approvals, codex, send, prompts } = await approvalsFixture(t);
  codex.resolveApproval = async () => { throw new Error("disconnected"); };
  await send("/ok");
  await send("/ok");
  assert.equal(approvals.open()[0]?.status, "uncertain");
  assert.equal(prompts().length, 1);
  codex.gate.resolve();
  await bridge.waitForIdle();
  assert.equal(prompts().length, 2);
  assert.match(prompts()[1]!.text, /run-beta/);
});

test("Weixin cancel stops the whole turn and leaves no next prompt", async t => {
  const { approvals, codex, send, prompts } = await approvalsFixture(t);
  await send("/no");
  await send("/ok");
  assert.equal(approvals.open().length, 0);
  assert.equal(prompts().length, 1);
  assert.deepEqual(codex.resolvedApprovals, [{ approvalKey: "alpha", decision: "cancel" }]);
});
