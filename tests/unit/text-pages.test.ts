import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { BridgeDelivery } from "../../src/bridge/delivery.js";
import { ApprovalManager } from "../../src/approvals/approval-manager.js";
import type { ChannelRegistry } from "../../src/channels/registry.js";
import { WeixinAdapter } from "../../src/channels/weixin/weixin-adapter.js";
import { FeishuAdapter } from "../../src/channels/feishu/feishu-adapter.js";
import { buildFeishuPostContent } from "../../src/channels/feishu/feishu-message.js";
import { ChannelDeliveryUnknownError, type ChannelTarget, type ChannelMedia } from "../../src/protocol/channel.js";
import { SilentLogger } from "../../src/logging/logger.js";

const target: ChannelTarget = {
  channelId: "test",
  routeKey: "r",
  recipient: { id: "u" },
  conversation: { kind: "direct", id: "u" },
  context: { sessionId: "s" },
};

test("channel pages preserve graphemes, quote escapes and exact text within wire budgets", () => {
  const text = '中文🙂👨‍👩‍👧‍👦e\u0301"\\\n'.repeat(3300);
  const wx = new WeixinAdapter({ pollOnStart: false });
  assert.deepEqual(wx.textPages(target, "short"), ["short"]);
  for (const adapter of [wx, new FeishuAdapter()]) {
    const plain = adapter.textPages(target, text, undefined, "plain");
    assert.ok(plain.length > 1);
    assert.equal(plain.join(""), text);
    assert.ok(plain.every((part) => !part.startsWith("【Chat-Codex")));
    const pages = adapter.textPages(target, text, "Qabc");
    assert.ok(pages.length > 1);
    for (const [i, page] of pages.entries()) {
      assert.ok(page.includes(`Qabc · ${i + 1}/${pages.length}`));
      if (adapter === wx) assert.ok(Buffer.byteLength(page) <= 4000);
      else
        assert.ok(
          Buffer.byteLength(
            JSON.stringify({
              content: buildFeishuPostContent(page),
              msg_type: "post",
              receive_id: "u",
              uuid: "x".repeat(64),
            }),
          ) <= 24000,
        );
      assert.doesNotMatch(page, /^[\u0301\u200d]/);
    }
    assert.equal(pages.map((p) => p.slice(p.indexOf("\n") + 1)).join(""), text);
  }
  for (const page of wx.textPages(target, "👨‍👩‍👧‍👦".repeat(800))) {
    assert.equal(page.slice(page.indexOf("\n") + 1).replaceAll("👨‍👩‍👧‍👦", ""), "");
  }
});

function fixture(uncertain = false) {
  const sent: string[] = [];
  let fail = true;
  const files: string[] = [];
  const cleanup: string[] = [];
  const channels = {
    get: () => ({ textPages: (_: ChannelTarget, s: string) => s.split("|") }),
    getCapabilities: () => ({ media: true }),
    sendText: async (_: ChannelTarget, text: string) => {
      if (text === "b" && fail) {
        fail = false;
        throw uncertain ? new ChannelDeliveryUnknownError(new Error()) : new Error("rejected");
      }
      sent.push(text);
      return { messageId: "receipt", channelId: "test", deliveredAt: "now" };
    },
    sendMedia: async (_: ChannelTarget, media: ChannelMedia) => {
      files.push(fs.readFileSync(media.path!, "utf8"));
      cleanup.push(media.path!);
      return { messageId: "receipt", channelId: "test", deliveredAt: "now" };
    },
  } as unknown as ChannelRegistry;
  const delivery = new BridgeDelivery({
    channels,
    approvals: new ApprovalManager(),
    logger: new SilentLogger(),
    approvalSendRetryDelayMs: 1,
  });
  return { delivery, sent, files, cleanup };
}

for (const uncertain of [true, false]) {
  test(`only the sender can resume failed pages, uncertain=${uncertain}`, async () => {
    const { delivery, sent } = fixture(uncertain);
    await delivery.sendFinal(target, "a|b|c");
    const id = sent[1]!.match(/\/retry ([a-f0-9]+)/)?.[1]!;
    assert.ok(id);
    await delivery.retry({ ...target, recipient: { id: "other" } }, id, true);
    await delivery.retry({ ...target, context: { sessionId: "other" } }, id, true);
    assert.ok(!sent.includes("b"));
    await delivery.retry(target, id, false);
    if (uncertain) {
      assert.match(sent.at(-1)!, /确认/);
      await delivery.retry(target, id, true);
    }
    assert.deepEqual(sent.slice(-2), ["b", "c"]);
    await delivery.retry(target, id, true);
    assert.equal(sent.filter((t) => t === "a" || t === "b" || t === "c").join(""), "abc");
    delivery.clearFailedReplies();
  });
}

test("more than eight final pages produce a single complete file and remove its temporary path", async () => {
  const { delivery, sent, files, cleanup } = fixture();
  const answer = Array(9).fill("page").join("|");
  await delivery.sendFinal(target, answer);
  assert.deepEqual(files, [answer]);
  assert.equal(sent.length, 1);
  assert.equal(fs.existsSync(cleanup[0]!), false);
});
