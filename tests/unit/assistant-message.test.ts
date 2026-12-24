import test from "node:test";
import assert from "node:assert/strict";
import { formatAssistantMessage } from "../../src/bridge/assistant-message.js";

test("async fruit question is displayed once with one layer of numbering and a status frame", () => {
  const title = "你选择哪一种水果？";
  const options = ["1、苹果", "2、香蕉", "3、橙子"];
  const text = formatAssistantMessage({
    text: title + "\r\n- 1、苹果\r\n- 2、香蕉\r\n- 3、橙子",
    delivery: "async",
    phase: "final_answer",
    questions: [{ title, options }],
  });
  assert.match(text, /^╭─【Chat-Codex 提示】\n│ 可选问答 · 任务继续执行/);
  for (const row of [title, ...options]) assert.equal(text.split(row).length, 2);
  assert.doesNotMatch(text, /1\. 1、|2\. 2、|3\. 3、/);
});

test("async formatting preserves separate context and numeric quantities, even with repeated titles", () => {
  const questions = [
    { title: "数量", options: ["1.5 升", "2 天后"] },
    { title: "数量", options: [] },
  ];
  const text = formatAssistantMessage({ text: "请确认单位\n\n数量\n- 1.5 升\n- 2 天后\n\n数量", questions });
  assert.match(text, /请确认单位/);
  assert.equal(text.split("数量").length, 3);
  assert.match(text, /1\. 1\.5 升\n2\. 2 天后/);
  assert.match(text, /❶ 数量\n1\. 1\.5 升\n2\. 2 天后\n\n❷ 数量/);
  assert.equal(formatAssistantMessage({ text: "1、示例\n2、示例" }), "1、示例\n2、示例");
  assert.match(formatAssistantMessage({ delivery: "async", text: "开始检查" }), /任务通知.*无需作答/);
});
