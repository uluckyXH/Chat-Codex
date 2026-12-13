import test from "node:test";
import assert from "node:assert/strict";
import { isSummary, summaryToolName } from "../../src/bridge/tool-summary.js";

test("only Codex progress summaries are eligible for native progress", () => {
  for (const kind of ["command", "tool", "search", "file_change", "other", undefined] as const) {
    assert.equal(isSummary(kind, "raw result"), false);
  }
  assert.equal(isSummary("reasoning", "正在分析..."), false);
  assert.equal(isSummary("todo", "正在规划..."), false);
  assert.equal(isSummary("reasoning", "这次我会检查两处调用。"), true);
  assert.equal(isSummary("todo", "计划更新: 验证界面"), true);
});

test("native progress labels handle multiline text and avoid embedding code, links and credential values", () => {
  const name = summaryToolName("\u001b[33m检查\n版本 1.2.3\n```sh\nsecret command\n```\nhttps://example.invalid/private\nAuthorization: Bearer secret-value\napi_key=test-value");
  assert.match(name, /^Agent 检查 版本 1\.2\.3/);
  assert.doesNotMatch(name, /secret|private|test-value|\\x1b|\n/);
  const long = summaryToolName("👩🏽‍💻".repeat(250));
  assert.ok(Buffer.byteLength(long) <= 1200);
  assert.ok(long.endsWith("👩🏽‍💻…"));
});
