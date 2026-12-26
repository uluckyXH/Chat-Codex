import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { Bridge } from "../../src/bridge/bridge.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { WeixinAdapter } from "../../src/channels/weixin/weixin-adapter.js";
import { FeishuAdapter } from "../../src/channels/feishu/feishu-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import type { CodexEvent, CodexPromptInput } from "../../src/codex/types.js";
import { AsyncQuestionsCodex } from "../helpers/async-questions-codex.js";

class OneQuestion extends AsyncQuestionsCodex {
  private asked = false;
  override async *run(sessionId: string, prompt?: CodexPromptInput): AsyncIterable<CodexEvent> {
    if (this.asked) yield* MockCodexAdapter.prototype.run.call(this, sessionId, prompt!);
    else {
      this.asked = true;
      yield* super.run(sessionId);
    }
  }
}
const picture = [{ type: "image" as const, id: "screenshot", localPath: "/tmp/screenshot.png" }];
for (const id of ["weixin", "feishu"] as const) {
  for (const [caption, inline, expected] of [
    ["跳过", false, "skip"], ["跳过", true, "skip"], ["/a0", false, "skip"],
    ["/a1 见图", false, "answer"], ["/a1 见图", true, "answer"], ["见图", false, "answer"],
    ["/cancel", false, "cancel"], ["", false, "expired"],
  ] as const) {
    test(`${id} question attachment: ${expected} ${caption} (inline=${inline}) never leaks to the next task`, async t => {
      const channel = new MockChannelAdapter({ id, media: true });
      channel.getDeliveryPolicy = () => id === "weixin" ? WeixinAdapter.prototype.getDeliveryPolicy() : FeishuAdapter.prototype.getDeliveryPolicy();
      const codex = new OneQuestion([{ title: "说明？", options: [] }]);
      const bridge = new Bridge({ codex, channel, cwd: process.cwd(), steerDebounceMs: 1 });
      await bridge.start();
      t.after(async () => { await codex.stop(); await bridge.stop(); });
      await channel.emitText("提问");
      const texts = () => channel.sentMessages.map(s => s.text).join("\n");
      for (let i = 0; i < 100 && !texts().includes("说明？"); i++) await wait(5);
      assert.match(texts(), /说明？/);
      if (inline) await channel.emitAttachment(picture, { text: caption });
      else {
        await channel.emitAttachment(picture);
        assert.match(texts(), /本题|回答/);
        if (caption) await channel.emitText(caption);
      }
      if (expected === "cancel") {
        assert.match(texts(), /已取消 1 个待处理附件/);
        await channel.emitText("/q");
        assert.match(channel.sentMessages.at(-1)!.text, /说明？/);
        await channel.emitText("跳过");
      }
      if (expected === "skip") assert.match(texts(), /已跳过.*附件.*未发送/);
      await codex.stop();
      await bridge.waitForIdle();
      assert.equal(codex.submissions.length, expected === "answer" ? 1 : 0);
      if (expected === "answer") {
        assert.match(codex.submissions[0]!, /"answer":"见图"/);
        assert.equal(codex.submissions[0]!.match(/screenshot\.png/g)?.length, 1);
      }
      await channel.emitText("下一条");
      await bridge.waitForIdle();
      assert.equal(codex.runs.at(-1)?.prompt, "下一条");
    });
  }
}

test("unrelated media cannot ride a skip, review or retry, even before a question is associated", async t => {
  const channel = new MockChannelAdapter({ id: "weixin", media: true });
  channel.getDeliveryPolicy = () => WeixinAdapter.prototype.getDeliveryPolicy();
  const codex = new MockCodexAdapter();
  const bridge = new Bridge({ codex, channel, cwd: process.cwd() });
  await bridge.start();
  t.after(() => bridge.stop());
  await channel.emitAttachment(picture);
  await channel.emitText("跳过");
  assert.match(channel.sentMessages.at(-1)!.text, /未发送.*cancel/);
  await channel.emitText("/cancel");
  for (const text of ["跳过", "/q", "/retry demo"]) {
    await channel.emitAttachment(picture, { text });
    assert.match(channel.sentMessages.at(-1)!.text, /未发送|没有发送/);
  }
  await bridge.waitForIdle();
  assert.equal(codex.runs.length, 0);
});
