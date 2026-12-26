import test from "node:test";
import assert from "node:assert/strict";
import { buildQuestionCard, FeishuQuestionCards, questionResult } from "../../src/channels/feishu/feishu-question-card.js";
import type { ChannelQuestion } from "../../src/protocol/channel.js";
import { sampleFeishuCardActionEvent } from "../helpers/feishu-fakes.js";

test("a required other answer has an input, preserves form errors and counts Unicode characters", () => {
  const cards = new FeishuQuestionCards();
  let count = 0;
  const q: ChannelQuestion = {
    ref:"abc", blocking:true, questions:[{
      title:"去哪里？", options:[{label:"北京"},{label:"其他", requiresNote:true}], allowText:false,
    }], submit: () => { count++; return undefined; },
  };
  const card = JSON.stringify(buildQuestionCard(q, false));
  assert.match(card, /select_static/);
  assert.match(card, /必填/);
  cards.register("om_reply", {
    channelId:"feishu", routeKey:"r", conversation:{id:"oc_direct",kind:"direct"}, recipient:{id:"ou_user"},
  }, q);
  const click = (note0: string) => cards.handle(sampleFeishuCardActionEvent({
    action:{value:{action:"cc_question",ref:"abc"},name:"cc_submit_abc",form_value:{q0:"o2",note0}},
  }), undefined, false)?.toast.content;
  assert.match(click("")!, /填写说明/);
  assert.match(click("文".repeat(4097))!, /4096/);
  assert.equal(count, 0);
  assert.match(click("🙂".repeat(2050))!, /正在提交/);
  assert.equal(count, 1);
  assert.match(JSON.stringify(questionResult("skipped")), /本组已跳过/);
  assert.match(JSON.stringify(questionResult("draft",true)), /@机器人/);
});
