import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../../src/bridge/bridge.js";
import { MockChannelAdapter } from "../../src/channels/mock/mock-channel-adapter.js";
import { MockCodexAdapter } from "../../src/codex/mock-codex-adapter.js";
import { WeixinAdapter } from "../../src/channels/weixin/weixin-adapter.js";
import { FeishuAdapter } from "../../src/channels/feishu/feishu-adapter.js";

async function fixture(t: TestContext, channelId: "weixin" | "feishu" = "weixin") {
  const channel = new MockChannelAdapter({ id: channelId, media: true });
  channel.getDeliveryPolicy = () => channelId === "weixin"
    ? WeixinAdapter.prototype.getDeliveryPolicy() : FeishuAdapter.prototype.getDeliveryPolicy();
  const codex = new MockCodexAdapter();
  const bridge = new Bridge({ codex, channel, cwd: process.cwd() });
  await bridge.start();
  t.after(() => bridge.stop());
  const last = () => channel.sentMessages.at(-1)?.text ?? "";
  const send = async (text: string) => {
    await channel.emitText(text);
    await bridge.waitForIdle();
    return last();
  };
  const image = () => channel.emitAttachment([{ type: "image", id: "image", localPath: "/tmp/staged.png" }]);
  return { channel, codex, send, last, image };
}

for (const channelId of ["weixin", "feishu"] as const) {
  test(`${channelId} discards staged attachments on a successful session change only`, async (t) => {
    const { send, image, codex } = await fixture(t, channelId);
    await send("/new");
    for (const cmd of ["/new", "/resume mock-codex-1", "/new chat"]) {
      await image();
      assert.match(await send(cmd), /已清除旧会话的 1 个暂存附件/);
      await send("新任务");
      assert.doesNotMatch(codex.runs.at(-1)!.prompt, /staged.png/);
    }
    await image();
    await send("/resume does-not-exist");
    await send("/cancel");
    await send("保留原会话图片");
    assert.match(codex.runs.at(-1)!.prompt, /staged.png/);
  });

  test(`${channelId} task commands consume one staged image once and preserve inline images`, async (t) => {
    const { send, image, codex, channel } = await fixture(t, channelId);
    await send("/new");
    for (const cmd of ["/plan", "/code", "/sendfile"]) {
      await image();
      await send(`${cmd} 分析图片`);
      assert.equal(codex.runs.at(-1)!.prompt.match(/staged\.png/g)?.length, 1);
      if (cmd === "/sendfile") assert.match(codex.runs.at(-1)!.prompt, /Bridge internal instruction/);
      await send("下一条");
      assert.doesNotMatch(codex.runs.at(-1)!.prompt, /staged.png/);
    }
    await channel.emitAttachment([{ type: "image", id: "file2", localPath: "/tmp/inline.png" }], { text: "/plan 看图" });
    await send("/status");
    assert.match(codex.runs.at(-1)!.prompt, /inline.png/);
  });
}

test("an image received during session selection exits the menu and /cancel clears the image", async (t) => {
  const { send, image, codex, last } = await fixture(t);
  await send("/new");
  await send("/resume");
  await image();
  assert.match(last(), /已退出会话选择[\s\S]*尚未发送/);
  assert.match(await send("/cancel"), /已取消 1 个待处理附件/);
  await send("下一条");
  assert.equal(codex.runs.at(-1)!.prompt, "下一条");
  await image();
  await send("/compact");
  assert.match(await send("/cancel"), /压缩确认[\s\S]*仍有 1 个暂存附件/);
  assert.match(await send("/cancel"), /已取消 1 个待处理附件/);
});

test("an empty cwd listing never captures the next ordinary message", async (t) => {
  const { send, codex } = await fixture(t);
  assert.doesNotMatch(await send("/sessions cwd"), /直接回复编号/);
  await send("普通任务");
  assert.equal(codex.runs[0]?.prompt, "普通任务");
});

test("progress errors list reset only where supported, and permission changes stay scoped", async (t) => {
  for (const id of ["weixin", "feishu"] as const) {
    const { send, codex } = await fixture(t, id);
    assert.equal((await send("/progress typo")).includes("/progress default"), id === "weixin");
    await send("/new");
    assert.match(await send("/permission auto"), /当前会话 mock-codex-1/);
    assert.equal(codex.getRunPolicy("mock-codex-1").permissionMode, "approval");
    await send("/permission auto confirm");
    assert.equal(codex.getRunPolicy("mock-codex-1").permissionMode, "approve-for-me");
    assert.equal(codex.getRunPolicy().permissionMode, "approval");
    codex.getStatus = async () => ({ type: "waiting_approval" });
    const busy = await send("/permission");
    assert.match(busy, /当前任务尚未结束/);
    assert.doesNotMatch(busy, /full confirm/);
    await send("/permission full confirm");
    assert.equal(codex.getRunPolicy("mock-codex-1").permissionMode, "approve-for-me");
  }
});

for (const answer of ["1", "/use 1", "/resume 1"]) {
  test(`${answer} uses the visible second page even if history changed`, async (t) => {
    const { send, codex } = await fixture(t);
    const routeKey = "weixin:mock-account:direct:mock-user";
    for (let n = 0; n < 12; n++) await codex.startSession({ routeKey, cwd: process.cwd() });
    await send("/resume");
    const page = await send("n");
    const expected = page.match(/1\. Session: .(mock-codex-\d+)/)?.[1];
    assert.ok(expected);
    await codex.startSession({ routeKey, cwd: process.cwd() });
    await send(answer);
    await send("看当前会话");
    assert.equal(codex.runs[0]?.sessionId, expected);
  });
}

for (const id of ["weixin", "feishu"] as const) {
  test(`${id} new chat sends only the inline picture and rejects incomplete or ambiguous commands`, async t => {
    const { send, image, codex, channel, last } = await fixture(t, id);
    await send("/new");
    await image();
    assert.match(await send("/new 说明"), /未新建.*new chat/);
    const photo = [{ id: "pic", type: "image" as const, localPath: "/tmp/inline.png" }];
    await channel.emitAttachment(photo, {text: "/new chat"});
    assert.match(last(), /未新建.*附件未发送/);
    await channel.emitAttachment(photo, {text: "/new chat 看图"});
    await send("/status");
    assert.equal(codex.runs[0]!.sessionId, "mock-codex-2");
    assert.match(codex.runs[0]!.prompt, /看图[\s\S]*inline\.png/);
    assert.doesNotMatch(codex.runs[0]!.prompt, /staged/);
    for (const text of ["/plan", "/code", "/sendfile", "/status"]) {
      await channel.emitAttachment(photo, { text });
      assert.match(last(), /附件均未处理/);
    }
    await send("/resume");
    await channel.emitAttachment(photo, {text: "1"});
    assert.match(last(), /图文未发送.*取消|图文未发送.*cancel/);
    await send("/cancel");
    await send("下一个");
    assert.equal(codex.runs.at(-1)!.prompt, "下一个");
    assert.equal(codex.runs.at(-1)!.sessionId, "mock-codex-2");
  });
}

for (const id of ["weixin", "feishu"] as const) {
  test(`${id} read-only history numbers use the last delivered page and don't take ordinary messages`, async t => {
    const { send, codex } = await fixture(t, id);
    const routeKey = id + ":mock-account:direct:mock-user";
    for (let i = 0; i < 12; i++) await codex.startSession({ routeKey, cwd: process.cwd() });
    const page = await send("/sessions all 2");
    const expected = page.match(/1\. Session: .(mock-codex-\d+)/)?.[1];
    assert.ok(expected);
    await codex.startSession({ routeKey, cwd: process.cwd() });
    await send("/use 1");
    await send("普通任务");
    assert.equal(codex.runs.at(-1)?.sessionId, expected);
    await send("/sessions all");
    await send("1");
    assert.equal(codex.runs.at(-1)?.prompt, "1");
    await send("/new");
    assert.match(await send("/use 1"), /编号无效|重新选择/);
  });

  test(`${id} opening a new prompt retires old menus without dropping attachments`, async t => {
    const { send, image, codex } = await fixture(t, id);
    await send("/new");
    await image();
    await send("/compact");
    await send("/resume");
    assert.match(await send("/status"), /正在选择.*cancel/);
    assert.match(await send("/cancel"), /已退出切换会话.*\n仍有 1 个/);
    assert.match(await send("/cancel"), /已取消 1 个/);
    await send("/resume");
    await send("/plan 计划");
    await send("新任务");
    assert.deepEqual(codex.runs.map(x => x.prompt), ["计划", "新任务"]);
    await send("/compact");
    await send("/new");
    assert.doesNotMatch(await send("/status"), /compact confirm/);
  });

  test(`${id} permission previews don't transfer to a new session and extra parameters cannot mutate settings`, async t => {
    const { send, codex } = await fixture(t, id);
    await send("/new");
    await send("/permission auto");
    await send("/new");
    assert.match(await send("/permission auto confirm"), /确认对象已变化.*\n[\s\S]*尚未切换/);
    assert.equal(codex.getRunPolicy("mock-codex-2").permissionMode, "approval");
    await send("/permission auto confirm");
    assert.equal(codex.getRunPolicy("mock-codex-2").permissionMode, "approve-for-me");
    for (const cmd of ["/use 1 2","/model 2 high 其他","/progress silent 其他","/cancel 附件","/context-refresh off 其他"])
      assert.match(await send(cmd), /参数过多/);
    assert.match(await send("/retry"), /原失败提示/);
    assert.match(await send("/q 1"), /重看待答问题/);
  });
}

test("model numbers follow the displayed identity, not the refreshed order or hidden list", async t => {
  const { send, codex } = await fixture(t);
  let revision = 0;
  Object.assign(codex, { getModelListRevision: () => revision });
  const list = codex.listModels.bind(codex);
  let reverse = false;
  codex.listModels = async request => reverse ? (await list(request)).reverse() : list(request);
  assert.match(await send("/model 1"), /未变.*新列表/);
  assert.deepEqual(codex.getModelPolicy(), {});
  await send("/model");
  reverse = true;
  await send("/model 1");
  assert.equal(codex.getModelPolicy().model, "gpt-test");
  await send("/model all");
  assert.match(await send("/model 1"), /未变.*新列表/);
  revision++;
  assert.match(await send("/model 1"), /未变.*新列表/);
  assert.equal(codex.getModelPolicy().model, "gpt-test");
  codex.listModels = async () => (await list()).slice(0, 1);
  assert.match(await send("/model 1"), /未变.*新列表/);
  const page = await send("/model");
  assert.doesNotMatch(page, /\/model 2/);
  assert.match(page, /\/model 1 .*gpt-test/);
  await send("/new");
  assert.match(await send("/model 1"), /未变.*新列表/);
});

test("Weixin groups burst reminders but preserves attachment order, errors, cancellation and independent batches", async t => {
  const { channel, send, last, codex } = await fixture(t);
  const add = (i: number) => channel.emitAttachment([{type:"image", id:String(i), localPath:"/tmp/photo-"+i+".png"}]);
  const prompts = () => channel.sentMessages.filter(msg => msg.text.includes("附件暂存")).length;
  await send("/new");
  for (const n of [1,2,3]) await add(n);
  assert.equal(prompts(), 1);
  assert.match(last(), /可继续发图.*status/);
  assert.match(await send("/status"), /待处理附件  3 个/);
  await send("依次读图");
  assert.match(codex.runs[0]!.prompt, /photo-1.*\n.*photo-2.*\n.*photo-3/);
  for (const n of [4,5,6,7,8,9]) await add(n);
  assert.equal(prompts(), 2);
  assert.match(last(), /1 个未加入/);
  assert.match(await send("/cancel"), /已取消 5 个/);
  await add(10);
  assert.equal(prompts(), 3);
});
