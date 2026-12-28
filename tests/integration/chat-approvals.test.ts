import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ApprovalManager } from "../../src/approvals/approval-manager.js";
import { Bridge } from "../../src/bridge/bridge.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { WeixinAdapter } from "../../src/channels/weixin/weixin-adapter.js";
import { ApprovalStream, McpApprovalStream } from "../helpers/approval-stream.js";
import type { ChannelMessage, ChannelTarget } from "../../src/protocol/channel.js";

async function approvalsFixture(t: TestContext, serial = true, codex = new ApprovalStream()) {
  const channel = new MockChannelAdapter();
  if (serial) channel.getDeliveryPolicy = () => WeixinAdapter.prototype.getDeliveryPolicy();
  const sendText = channel.sendText.bind(channel);
  channel.sendText = async (target: ChannelTarget, text: string) => {
    const result = await sendText(target, text);
    return { ...result, serverMessageId: result.messageId };
  };
  const approvals = new ApprovalManager();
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
  const prompts = () => channel.sentMessages.filter((s) => /Codex 请求审批|MCP 工具审批/.test(s.text));
  const quote = (i: number) => ({ quotedMessage: { messageId: prompts()[i]!.result.messageId, text: "quoted" } });
  return { channel, bridge, approvals, codex, send, prompts, quote };
}

test("Weixin MCP approvals cannot reuse an older quote, poll reply or session grant", async (t) => {
  const { channel, codex, send, prompts, quote } = await approvalsFixture(t, true, new McpApprovalStream());
  assert.equal(prompts().length, 1);
  assert.match(prompts()[0].text, /MCP 工具审批[\s\S]*edit_note[\s\S]*\/OK[\s\S]*\/NO/);
  assert.doesNotMatch(prompts()[0].text, /remove_note|fixture-private-body|\/P /);
  await send("/p");
  await send("/ok", { sender: { id: "other" } });
  assert.equal(codex.resolvedApprovals.length, 0);
  const prior = performance.now();
  await send("/no");
  assert.equal(prompts().length, 2);
  assert.match(prompts()[1].text, /remove_note[\s\S]*\/P 本会话允许此工具/);
  await send("/ok", quote(0));
  await send("/ok", { receivedAt: prior });
  assert.equal(codex.resolvedApprovals.length, 1);
  await send("/p", quote(1));
  assert.deepEqual(codex.resolvedApprovals, [
    { approvalKey: "edit_note", decision: "deny" },
    { approvalKey: "remove_note", decision: "approve-session" },
  ]);
  assert.ok(!channel.sentMessages.some((m) => m.text.includes("fixture-private-body")));
});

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
  const { channel, approvals, codex, send, prompts, quote } = await approvalsFixture(t, false);
  assert.equal(prompts().length, 3);
  const [a,b] = approvals.list();
  await send("/ok");
  await send(`/ok ${b!.approvalKey}`, quote(0));
  await send("/no unknown");
  await send("/approve", { quotedMessage: { ...quote(0).quotedMessage, conflictingIds: true } });
  assert.equal(codex.resolvedApprovals.length, 0);
  await send("/ok", quote(0));
  await send(`/OK ${b!.approvalKey}`);
  await send("/status full");
  assert.ok(channel.sentMessages.at(-1)?.text.includes(`/OK ${approvals.list()[0]!.approvalKey}`));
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

test("a pending approval survives /cancel but /stop invalidates all its queued siblings", async t => {
  const { approvals, codex, send, channel, prompts } = await approvalsFixture(t);
  await send("/cancel");
  assert.match(channel.sentMessages.at(-1)!.text, /按原提示处理/);
  assert.equal(approvals.open().length, 3);
  await send("/stop");
  await send("/ok");
  assert.equal(approvals.open().length, 0);
  assert.equal(prompts().length, 1);
  assert.equal(codex.resolvedApprovals.length, 0);
});
