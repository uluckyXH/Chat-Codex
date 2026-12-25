import type { ChannelQuestion, ChannelTarget } from "../../protocol/channel.js";
import type { FeishuCardActionTriggerEvent } from "./feishu-types.js";

type Element = Record<string, unknown>;
const plain = (content: string) => ({ tag: "plain_text", content });
const paragraph = (text: string): Element => ({ tag: "div", text: plain(text) });
const actionName = "cc_question";
const toast = (content: string, type = "warning") => ({ toast: { type, content } });
const expired = () => toast("问题已失效或已处理。");

function card(title: string, elements: Element[], color: string) {
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: plain(`【Chat-Codex 提示】${title}`), template: color },
    body: { elements },
  };
}

export function questionResult(status: "submitted" | "expired" | "unknown") {
  const label = status === "submitted" ? "已提交" : status === "expired" ? "问题已失效" : "提交结果待核实";
  return card(label, [paragraph("此卡片已关闭。")], status === "submitted" ? "green" : "grey");
}

function quickChoices(sheet: ChannelQuestion) {
  const q = sheet.questions[0];
  return (
    !!q &&
    sheet.questions.length === 1 &&
    q.options.length > 0 &&
    q.options.length <= 4 &&
    q.options.every((o) => !o.description && o.label.length <= 24)
  );
}

export function buildQuestionCard(sheet: ChannelQuestion, group: boolean) {
  const { ref, questions, blocking, replyHint } = sheet;
  const status = blocking ? "任务已暂停，等待回答" : "任务继续执行，可以不答";
  const elements = [paragraph(status)];
  if (sheet.context) elements.push(paragraph(sheet.context));
  const fields: Element[] = [];
  const quick = quickChoices(sheet);
  for (const [index, q] of questions.entries()) {
    if (index) fields.push({ tag: "hr" });
    const title = paragraph(questions.length > 1 ? `问题 ${index + 1}/${questions.length} · ${q.title}` : q.title);
    if (quick) {
      elements.push(title);
      q.options.forEach((option, i) =>
        elements.push({
          tag: "button",
          text: plain(option.label),
          type: "default",
          behaviors: [{ type: "callback", value: { action: actionName, ref, option: i + 1 } }],
        }),
      );
      if (!q.allowText) continue;
    } else {
      fields.push(title);
      if (q.options.length) {
        fields.push(paragraph(q.options.map((o) => [o.label, o.description].filter(Boolean).join(" · ")).join("\n")));
      }
      if (q.options.length || questions.length > 1) {
        fields.push({
          tag: "select_static",
          name: `q${index}`,
          placeholder: plain(q.options.length ? (q.allowText ? "选一项或直接填写" : "请选择") : "可直接填写，或在这里跳过"),
          options: [
            ...q.options.map((option, i) => ({ text: plain(option.label), value: `o${i + 1}` })),
            ...(!q.options.length ? [{ text: plain("填写文字"), value: "text" }] : []),
            { text: plain("跳过本题"), value: "o0" },
          ],
        });
      }
    }
    fields.push({
      tag: "input",
      name: `note${index}`,
      placeholder: plain(q.allowText ? (q.options.length && !quick ? "自填答案或补充说明" : "填写自己的答案") : "补充说明（可选）"),
    });
  }
  if (fields.length) {
    fields.push({
      tag: "button",
      type: "primary",
      name: `cc_submit_${ref}`,
      form_action_type: "submit",
      value: { action: actionName, ref },
      text: plain(quick ? "提交自填答案" : questions.length === 1 ? "提交回答" : `提交 ${questions.length} 题`),
    });
    elements.push({ tag: "form", name: `cc_form_${ref}`, elements: fields });
  }
  if (quick || (questions.length === 1 && !questions[0]!.options.length)) {
    elements.push({
      tag: "button", type: "default", text: plain("跳过本题"),
      behaviors: [{ type: "callback", value: { action: actionName, ref, option: 0 } }],
    });
  }
  elements.push(paragraph(replyHint ?? `改用文字请回复 ${group ? "@机器人 " : ""}/q Q${ref} 查看答题命令。`));
  return card(blocking ? "等待回答" : "可选问答", elements, blocking ? "orange" : "blue");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function answers(sheet: ChannelQuestion, value: Record<string, unknown> | undefined, raw: unknown) {
  if (value?.option !== undefined) {
    const choice = value.option;
    if (
      raw != null ||
      (!quickChoices(sheet) && !(choice === 0 && sheet.questions.length === 1 && !sheet.questions[0]!.options.length)) ||
      typeof choice !== "number" ||
      !Number.isSafeInteger(choice) ||
      choice < 0 ||
      choice > sheet.questions[0]!.options.length
    )
      return;
    return [{ value: choice }];
  }
  const fields = record(raw);
  if (!fields) return;
  const result: Array<{ value: number; note?: string }> = [];
  const allowed = new Set<string>();
  for (const [i, q] of sheet.questions.entries()) {
    const key = `q${i}`;
    const noteKey = `note${i}`;
    const note = fields[noteKey] ?? "";
    if (typeof note !== "string" || note.length > 4096) return `第 ${i + 1} 题请填写 4096 字以内的文字。`;
    allowed.add(noteKey);
    const hasSelect = !quickChoices(sheet) && (q.options.length > 0 || sheet.questions.length > 1);
    if (hasSelect) allowed.add(key);
    const selection = fields[key];
    if (selection == null || selection === "" || selection === "text") {
      if (!q.allowText || !note.trim()) return `第 ${i + 1} 题还没${q.allowText ? "填写" : "选择"}。`;
      result.push({ value: -1, note });
    } else if (hasSelect && typeof selection === "string" && /^o(?:0|[1-9]\d*)$/.test(selection)
      && Number(selection.slice(1)) <= q.options.length) {
      if (selection === "o0" && note.trim()) return `第 ${i + 1} 题已选择跳过，请先清空文字或取消跳过。`;
      result.push({ value: Number(selection.slice(1)), note });
    } else return `第 ${i + 1} 题的选项无效，请重新选择。`;
  }
  return Object.keys(fields).every((key) => allowed.has(key)) ? result : undefined;
}

export class FeishuQuestionCards {
  private readonly cards = new Map<string, { target: ChannelTarget; sheet: ChannelQuestion }>();

  register(id: string, target: ChannelTarget, sheet: ChannelQuestion) {
    this.cards.set(id, { target, sheet });
  }

  remove(ref: string) {
    for (const [id, item] of this.cards) {
      if (item.sheet.ref === ref) {
        this.cards.delete(id);
        return id;
      }
    }
    return undefined;
  }

  clear() {
    this.cards.clear();
  }

  handle(event: FeishuCardActionTriggerEvent, expectedAppId: string | undefined, groupEnabled: boolean) {
    const id = event.context?.open_message_id ?? event.open_message_id;
    const entry = id ? this.cards.get(id) : undefined;
    const action = event.action;
    let raw = action?.value;
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw);
      } catch {
        return entry ? expired() : undefined;
      }
    }
    const value = record(raw);
    const names = [action?.name, action?.form_name].filter((n): n is string => typeof n === "string" && n.length > 0);
    const refs = names.map((name) => /^cc_(?:form|submit)_([a-z0-9]+)$/.exec(name)?.[1]);
    if (!entry) return value?.action === actionName || refs.some(Boolean) ? expired() : undefined;
    const { target, sheet } = entry;
    const actor = event.operator?.open_id;
    const chat = event.context?.open_chat_id ?? event.open_chat_id;
    if (
      !id ||
      !actor ||
      chat !== target.conversation.id ||
      (event.app_id && expectedAppId && event.app_id !== expectedAppId) ||
      (target.conversation.kind === "group" ? !groupEnabled : actor !== target.recipient.id)
    )
      return expired();
    if (
      (!value && !refs.length) ||
      refs.some((ref) => ref !== sheet.ref) ||
      (raw != null && (value?.action !== actionName || value.ref !== sheet.ref))
    )
      return expired();
    const selections = answers(sheet, value, action?.form_value);
    if (typeof selections === "string") return toast(selections);
    if (!selections) return toast("请检查每道题的选项或填写内容。");
    const reason = sheet.submit(
      {
        id,
        channelId: target.channelId,
        accountId: target.accountId,
        routeKey: target.routeKey,
        conversation: target.conversation,
        sender: { id: actor },
        timestamp: new Date().toISOString(),
        ...(target.conversation.kind === "group" ? { groupPolicy: "feishu" as const } : {}),
      },
      selections,
    );
    return reason ? toast(reason) : toast("正在提交回答。", "info");
  }
}
