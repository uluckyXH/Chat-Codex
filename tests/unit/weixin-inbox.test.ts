import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InboxError, WeixinInbox, inboxDirectory } from "../../src/channels/weixin/weixin-inbox.js";
import type { WeixinMessage } from "../../src/channels/weixin/weixin-types.js";

const account = {
  accountId: "bot",
  baseUrl: "https://example.invalid",
  savedAt: "now",
  token: "test-token",
  getUpdatesBuf: "old",
};
const scope = () => "thread-A";
const msg = (id: string, text = "test-message"): WeixinMessage => ({
  message_id: id,
  from_user_id: "user",
  context_token: "private-ctx",
  item_list: [{ type: 1, text_item: { text } }],
});

function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-codex-inbox-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const open = (now = 1) => new WeixinInbox(root, account, "wx", () => now);
  return { root, open };
}

test("Weixin recovers only unclaimed messages, with the original cursor, and no raw plaintext", async (t) => {
  const { root, open } = fixture(t);
  const first = open();
  first.stage("cursor-1", [msg("1"), msg("2"), msg("2"), msg("3", "/OK"), msg("4", "3"),
    msg("6", "２，１"), msg("7", "跳过"), msg("8", "1、2"), msg("9", "１\n２")], scope);
  const signal = new AbortController().signal;
  await assert.rejects(
    first.dispatch(false, signal, scope, async (raw, claim) => {
      assert.equal(raw.message_id, "1");
      claim();
      throw new Error("stopped");
    }),
    /stopped/,
  );
  const dir = inboxDirectory(root, "bot");
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /test-message|private-ctx|test-token|cursor-1/);
  const second = open();
  assert.equal(second.cursor, "cursor-1");
  assert.equal(second.interrupted, true);
  const delivered: (string | number | undefined)[] = [];
  const handle = async (raw: WeixinMessage, claim: () => void) => {
    claim();
    delivered.push(raw.message_id);
  };
  await second.dispatch(true, signal, scope, handle);
  second.stage("cursor-2", [msg("1"), msg("2"), msg("5")], scope);
  await second.dispatch(false, signal, scope, handle);
  assert.deepEqual(delivered, ["2", "5"]);
  assert.equal(open().cursor, "cursor-2");
  assert.equal(new WeixinInbox(root, account, "other").cursor, "old");
  assert.equal(new WeixinInbox(root, { ...account, token: "rotated" }, "wx").cursor, "old");
  fs.writeFileSync(file, "bad-json");
  assert.throws(() => open(), InboxError);
});

test("Weixin cannot recover across a rebind, an expired entry or a missing message ID", async (t) => {
  const { open } = fixture(t);
  const signal = new AbortController().signal;
  open().stage("a", [msg("1"), msg("")], scope);
  const next = open();
  await next.dispatch(
    true,
    signal,
    () => "thread-B",
    async () => assert.fail("stale binding"),
  );
  next.stage("b", [msg("2")], scope);
  await open(86_400_002).dispatch(true, signal, scope, async () => assert.fail("expired"));
});

test("Weixin inbox cannot advance its cursor when the atomic save fails", (t) => {
  const { root, open } = fixture(t);
  const inbox = open();
  fs.writeFileSync(path.join(root, "inbox"), "blocked");
  assert.throws(() => inbox.stage("new", [msg("1")], scope), InboxError);
  assert.equal(inbox.cursor, "old");
});
