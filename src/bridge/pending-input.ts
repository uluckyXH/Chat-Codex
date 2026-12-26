import type { CodexAdapter, CodexAssistantMessage, CodexUserInputRequest, CodexUserInputResponse } from "../codex/types.js";
import { randomBytes } from "node:crypto";
import type { ChannelMessage, ChannelTarget } from "../protocol/channel.js";
import type { BridgeDelivery } from "./delivery.js";
import { asyncAnswerText, assistantQuestionRequest } from "../codex/async-questions.js";
import { withCodexInputText, type CodexTurnInput } from "../codex/input.js";
import {
  answerFor,
  choices,
  currentSheet,
  shortcutSelections,
  parseAnswer,
  questionText,
  replyShortcut,
  shortcutHint,
  type ReplyShortcut,
  type QuestionSheet,
  type Selection,
} from "./question-sheet.js";
import { formatAssistantMessage, interactionHeader, numberedOptions, optionNames, questionContext } from "./assistant-message.js";
import { diagnostic } from "../logging/runtime-events.js";
import { ChannelDeliveryUnknownError, isNumberReply } from "../protocol/channel.js";
import { classifyInboundAttachments, codexInputFromTextAndAttachments, PENDING_MEDIA_MAX_ATTACHMENTS, type PendingMediaManager } from "./inbound-media.js";

export interface BridgePendingInputOptions {
  codex: CodexAdapter;
  delivery: BridgeDelivery;
  media?: PendingMediaManager;
  timeoutMs?: number;
  canAnswer?(message: ChannelMessage, sessionId: string): boolean;
  hasApproval?(routeKey: string): boolean;
  /** A pending attachment or another chat interaction takes priority over implicit replies. */
  canUseShortcut?(routeKey: string): boolean;
}

export interface StartPendingInputOptions {
  assistant?: CodexAssistantMessage;
  routeKey: string;
  target: ChannelTarget;
  message: ChannelMessage;
  request: CodexUserInputRequest;
}

export interface HandlePendingInputMessageOptions {
  message: ChannelMessage;
  target: ChannelTarget;
  rawText: string;
  commandName?: string;
}

interface PendingInputState extends QuestionSheet {
  selector?: string;
  routeKey: string;
  owner?: string;
  displayed: boolean;
  shortcut?: ReplyShortcut;
  receipts: Set<string>;
  seen: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  resolving: boolean;
  discarded?: number;
  readyAt?: number;
  uncertain?: boolean;
  timedOut?: boolean;
}

interface RecentlyResolvedInput {
  expiresAt: number;
}

interface QueuedPendingInput {
  target: ChannelTarget;
  message: ChannelMessage;
  request: CodexUserInputRequest;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const MAX_ANSWER_OPTIONS = 64;

const RECENTLY_RESOLVED_TTL_MS = 60_000;

export class BridgePendingInputManager {
  private readonly codex: CodexAdapter;
  private readonly delivery: BridgeDelivery;
  private readonly timeoutMs: number;
  private readonly pendingByRoute = new Map<string, PendingInputState>();
  private readonly queuedByRoute = new Map<string, QueuedPendingInput[]>();
  private readonly optionalByRoute = new Map<string, Map<string, PendingInputState>>();

  private readonly recentlyResolvedByRoute = new Map<string, RecentlyResolvedInput>();
  private readonly closedReceipts = new Map<string, { expiresAt: number; textReply: boolean; labels: Set<string> }>();

  constructor(private readonly options: BridgePendingInputOptions) {
    this.codex = options.codex;
    this.delivery = options.delivery;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  has(routeKey: string): boolean {
    return this.pendingByRoute.has(routeKey);
  }

  hasQuestions(routeKey: string): boolean {
    return this.has(routeKey) || !!this.optionalByRoute.get(routeKey)?.size;
  }

  overview(route: string): string | undefined {
    const groups = this.sheets(route);
    if (!groups.length) return;
    if (groups.some(item => item.uncertain)) return "回答状态待核实，请在本机 Codex 查看，暂勿重复作答。";
    const required = this.pendingByRoute.has(route);
    const optional = groups.length - Number(required);
    const counts = [required && "有问题等待回答", optional && `可选问答 ${optional} 组`].filter(Boolean);
    return `${counts.join(" · ")}  /q 重看`;
  }

  waitingHint(route: string): string | undefined {
    const item = this.pendingByRoute.get(route);
    if (item) {
      if (item.uncertain) return "回答状态待核实，请在本机 Codex 查看，暂勿重复作答。";
      const selection = item.request.questions[item.currentQuestionIndex]?.options.length;
      if (item.target.conversation.kind === "group") return "请点击原卡片，或 @机器人 发 /q 重看当前问题。";
      return `Codex 正在等待你的${selection ? "选择" : "回答"}。发 /q 重看答法，/a0 跳过本题，/stop 停止任务。`;
    }
    if (this.optionalByRoute.get(route)?.size) return "当前有可选问答，任务仍在继续。发 /q 重看，按提示跳过。";
  }

  async presentAssistant(
    target: ChannelTarget,
    message: ChannelMessage,
    sessionId: string,
    turnId: string,
    assistant: CodexAssistantMessage,
  ) {
    const request = assistantQuestionRequest(sessionId, turnId, assistant);
    if (!request || !this.codex.steer) return this.delivery.sendText(target, formatAssistantMessage(assistant));
    await this.start({ target, routeKey: target.routeKey, message, request, assistant });
  }

  async start(input: StartPendingInputOptions): Promise<void> {
    if (!input.assistant && !this.codex.resolveUserInput) {
      await this.delivery.sendText(input.target, "当前 Codex 接入不支持这类中途选择，本次选择无法处理。");
      return;
    }
    if (
      [this.pendingByRoute.get(input.routeKey), ...(this.optionalByRoute.get(input.routeKey)?.values() ?? [])].some(
        (state) => state?.request.adapterRequestId === input.request.adapterRequestId,
      ) ||
      this.queuedByRoute
        .get(input.routeKey)
        ?.some((entry) => entry.request.adapterRequestId === input.request.adapterRequestId)
    )
      return;
    const existing = input.request.isBlocking === false ? undefined : this.pendingByRoute.get(input.routeKey);
    if (existing) {
      if (existing.request.sessionId === input.request.sessionId && existing.request.turnId === input.request.turnId) {
        const queued = this.queuedByRoute.get(input.routeKey) ?? [];
        queued.push({ target: input.target, message: input.message, request: input.request });
        this.queuedByRoute.set(input.routeKey, queued);
        return;
      }
      if (!input.assistant) await this.resolveAsUnanswered(input.request);
      await this.delivery.sendText(input.target, "Codex 发起了另一个并发输入请求，Chat-Codex 已按未回答处理后来的请求。");
      return;
    }
    if (!input.assistant && mcpApprovalCompatibilityRequest(input.request)) {
      await this.resolveAsUnanswered(input.request);
      await this.delivery.sendText(
        input.target,
        [
          "Codex 请求 MCP/app tool 授权确认。",
          "Chat-Codex 当前不支持 MCP/app tool 授权；本次请求已按未回答处理，不会授权外部工具。",
        ].join("\n"),
      );
      return;
    }
    if (input.request.questions.some((question) => question.isSecret)) {
      if (!input.assistant) await this.resolveAsUnanswered(input.request);
      await this.delivery.sendText(
        input.target,
        [
          "Codex 请求保密输入，但聊天渠道不适合传递 secret。",
          "Chat-Codex 已按未回答处理这次输入请求。请在本机 Codex 中完成需要 secret 的操作。",
        ].join("\n"),
      );
      return;
    }
    if (input.request.questions.some((question) => choices(question).length > MAX_ANSWER_OPTIONS)) {
      if (!input.assistant) await this.resolveAsUnanswered(input.request);
      await this.delivery.sendText(
        input.target,
        `Codex 输入请求包含超过 ${MAX_ANSWER_OPTIONS} 个选项，Chat-Codex 当前无法安全展示；本次请求已按未回答处理。`,
      );
      return;
    }
    const ref = randomBytes(5).toString("hex");
    const state: PendingInputState = {
      ref,
      assistant: input.assistant,
      displayed: false,
      receipts: new Set(),
      seen: new Set(),
      ...(input.request.isBlocking === false ? { selector: ref } : {}),
      routeKey: input.routeKey,
      target: input.target,
      request: input.request,
      currentQuestionIndex: 0,
      answers: Object.create(null),
      expiresAt: Date.now() + this.timeoutMs,
      resolving: false,
    };
    if (state.selector !== undefined) {
      const optional = this.optionalByRoute.get(input.routeKey) ?? new Map<string, PendingInputState>();
      optional.set(state.selector, state);
      this.optionalByRoute.set(input.routeKey, optional);
    } else {
      this.pendingByRoute.set(input.routeKey, state);
    }
    diagnostic("interaction.open", {
      count: state.request.questions.length,
      blocking: state.selector === undefined,
      route: input.routeKey,
    });
    await this.present(state, true);
  }

  private sheets(route: string): PendingInputState[] {
    const blocking = this.pendingByRoute.get(route);
    return [...(blocking ? [blocking] : []), ...(this.optionalByRoute.get(route)?.values() ?? [])];
  }

  /** Staging an image does not answer anything. The caption must still target the same question. */
  mediaQuestion(message: ChannelMessage): string | undefined {
    const route = message.routeKey;
    if (this.options.hasApproval?.(route) || message.quotedMessage?.conflictingIds) return;
    const items = this.sheets(route);
    const quote = message.quotedMessage;
    const item = quote ? items.find(s => quote.messageId && s.receipts.has(quote.messageId))
      : items.length === 1 && !this.recentlyResolved(route) ? items[0] : undefined;
    if (item?.displayed && !item.resolving && item.assistant && item.target.conversation.kind === "direct" &&
        item.request.questions.length === 1 && !item.request.questions[0]!.options.length &&
        this.allowed(item, message)) return item.ref;
  }

  /** Decide whether to skip before consuming any media. Never fall through to a different task. */
  private mediaAnswer(message: ChannelMessage, text: string, command: ReturnType<typeof parseAnswer>): Promise<void> | string | undefined {
    const media = this.options.media;
    const route = message.routeKey;
    if (!media || !text || message.conversation.kind !== "direct") return;
    const staged = media.questionRef(route);
    const inline = message.attachments?.length ?? 0;
    if (text === "跳过" && !staged && media.count(route))
      return "暂存附件没有关联到这道题，未发送。请先用 /cancel 清空，再发 /q 重看题目。";
    if (!staged && !inline) return;
    if (text.startsWith("/") && (!command || command.type === "review" || command.type === "invalid")) return;
    const ref = this.mediaQuestion(message);
    if (staged && staged !== ref) return "暂存附件仍属于原题，未发送。请用 /q 核对原题，或用 /cancel 清空附件。";
    if (!ref) return command || text === "跳过"
      ? "无法确认附件对应的题目，附件和答案均未发送。请用 /q 核对后单独回答。" : undefined;
    if (!staged && media.count(route)) return "已有其他暂存附件，未合并到本题。请先用 /cancel 清空，再发图和说明。";
    const item = this.optionalByRoute.get(route)?.get(ref);
    if (!item || (item.readyAt !== undefined && message.receivedAt !== undefined && message.receivedAt < item.readyAt))
      return "这条回复没有对应当前题目，附件未发送。请用 /q 重看。";
    if (command && ("ref" in command && command.ref && command.ref !== ref || command.type === "one" && (command.index ?? 0) !== 0))
      return "指定的题目和附件不匹配，未发送。请用 /q 核对。";
    const selection = command?.type === "one" ? command.selection
      : command?.type === "batch" ? command.selections.length === 1 ? command.selections[0] : undefined
      : text === "跳过" ? { value: 0 } : { value: -1, note: text };
    if (!selection) return "本题只收一条说明。请回文字，或回「跳过」不发附件。";
    const checked = answerFor(item, 0, selection);
    if (typeof checked === "string") return checked;
    if (!selection.value) {
      item.discarded = inline + media.cancel(route);
      return this.select(item, message, [selection], 0);
    }
    const attachments = classifyInboundAttachments(message.attachments);
    if (inline !== attachments.usable.length || inline + media.count(route) > PENDING_MEDIA_MAX_ATTACHMENTS)
      return `附件未全部就绪或超过 ${PENDING_MEDIA_MAX_ATTACHMENTS} 个，本题未提交。请检查附件后重试。`;
    const files = [...media.consume(route), ...attachments.usable];
    return this.select(item, message, [selection], 0, codexInputFromTextAndAttachments(selection.note!, files));
  }

  private async present(state: PendingInputState, all: boolean): Promise<void> {
    const route = state.routeKey;
    let shortcut: ReplyShortcut | undefined;
    const unique = this.sheets(route).length === 1 && !this.recentlyResolved(route);
    const active = currentSheet(state);
    if (!this.options.hasApproval?.(route) && this.options.canUseShortcut?.(route) !== false) {
      shortcut = replyShortcut(active, unique ? "direct" : "quote");
    }
    const replyHint = shortcut && shortcutHint(active, shortcut, state.displayed);
    const text = questionText(state, all, replyHint, unique && state.target.conversation.kind === "direct");
    try {
      const card = !state.displayed
        ? await this.delivery.sendQuestion(state.target, {
            ref: state.ref,
            blocking: !state.selector,
            replyHint,
            context: state.assistant ? questionContext(state.assistant) : undefined,
            questions: state.request.questions.map((q) => {
              const options = choices(q);
              const labels = shortcut?.kind === "numbers" ? numberedOptions(options.map((o) => o.label)) : undefined;
              return {
                title: q.header ? `${q.header} · ${q.question}` : q.question,
                options: options.map(({ label, description, freeform }, i) => ({
                  label: labels?.[i] ?? label, description,
                  requiresNote: !!q.isOther && freeform && !state.assistant,
                })),
                allowText: !!state.assistant || !q.options.length,
              };
            }),
            submit: (message, answers) => {
              if (!this.sheets(route).includes(state) || !state.displayed || state.resolving)
                return "问题已失效或正在提交。";
              if (!this.allowed(state, message)) return "无权提交这组问题。";
              if (Object.keys(state.answers).length) return "这组问题已开始文字作答，请用 /q 查看并继续。";
              const result = this.select(state, message, answers);
              if (typeof result === "string") return result;
              void result.catch((error) => diagnostic("queue.failed", { route, error }));
              return undefined;
            },
          })
        : undefined;
      if (!this.sheets(route).includes(state)) {
        this.delivery.closeQuestion(state.target, state.ref, "expired");
        return;
      }
      if (card) state.receipts.add(card.serverMessageId ?? card.messageId);
      else {
        const pages = this.delivery.pages(state.target, text, `Q${state.ref}`);
        if (pages.length > 32) throw new RangeError("问题超出展示预算");
        for (const page of pages) {
          if (!this.sheets(route).includes(state)) return;
          const receipt = await this.delivery.deliverText(state.target, page);
          state.receipts.add(receipt.serverMessageId ?? receipt.messageId);
        }
      }
    } catch (error) {
      // A failed follow-up must not invalidate the already delivered full sheet.
      if (state.displayed || !this.sheets(route).includes(state)) return;
      if (!(error instanceof ChannelDeliveryUnknownError)) {
        this.clearPending(state);
        if (!state.assistant) await this.resolveAsUnanswered(state.request);
        await this.delivery.sendText(state.target, "问题投递失败，已按未回答处理。");
        if (!state.selector) await this.startNextQueued(route);
        return;
      }
      shortcut = undefined;
      await this.delivery.sendText(state.target, `问题送达情况未知，请用 /q Q${state.ref} 重看。`);
    }
    if (!this.sheets(route).includes(state)) return;
    state.readyAt = performance.now();
    state.shortcut = shortcut;
    state.displayed = true;
    if (!state.selector && !state.timer) {
      state.expiresAt = Date.now() + this.timeoutMs;
      state.timer = setTimeout(() => {
        void this.timeoutRoute(route, state.request.adapterRequestId).catch((error) =>
          diagnostic("queue.failed", { route, error }),
        );
      }, this.timeoutMs);
      state.timer.unref?.();
    }
  }

  async handleMessage(input: HandlePendingInputMessageOptions): Promise<boolean> {
    const { message, target } = input;
    const route = message.routeKey;
    const sheets = this.sheets(route);
    const blocking = this.pendingByRoute.get(route);
    const quote = message.quotedMessage?.messageId;
    const matches = quote ? sheets.filter((s) => s.receipts.has(quote)) : [];
    const quoted = matches.length === 1 ? matches[0] : undefined;
    const respond = async (text: string) => {
      await this.delivery.sendText(target, text);
      return true;
    };
    let command = parseAnswer(input.rawText);
    const text = input.rawText.trim();
    const plain = !!text && !text.startsWith("/") && !input.commandName && !message.attachments?.length;
    const numeric = plain && isNumberReply(text);
    const closed = quote && !quoted ? this.closedReceipts.get(JSON.stringify([route, quote])) : undefined;
    if (closed && closed.expiresAt > Date.now() && (command || numeric || message.attachments?.length ||
        (plain && (closed.textReply || text === "跳过" || closed.labels.has(text))))) {
      return respond(`${interactionHeader("expired")}\n请用 /q 查看当前待答问题。`);
    }
    if (message.quotedMessage && command && command.type !== "review" && (!quoted || message.quotedMessage.conflictingIds)) {
      return respond("引用无法对应当前问题，本次未提交。请用 /q 重看后再回答。");
    }
    if (command && message.attachments?.length && (command.type === "review" || target.conversation.kind === "group"))
      return respond("附件未发送。请单独发 /q 重看问题，或使用原卡片回答。");
    const mediaResult = this.mediaAnswer(message, text, command);
    if (typeof mediaResult === "string") return respond(mediaResult);
    if (mediaResult) { await mediaResult; return true; }
    const approving = sheets.length > 0 && this.options.hasApproval?.(route);
    if (plain && approving && target.conversation.kind === "direct" && (numeric || text === "跳过"))
      return respond("仍有待审批的操作。这条回复未提交，也没有批准任何操作。请核对原审批，发 /q 重看问题。");
    if (plain && sheets.length && !approving && this.options.canUseShortcut?.(route) !== false) {
      const sheet = message.quotedMessage ? quoted : sheets.length === 1 ? sheets[0] : undefined;
      if (!sheet && !message.quotedMessage && sheets.length > 1 && sheets.some(s => s.shortcut) &&
          (numeric || text === "跳过" || text.includes("\n"))) {
        return respond("有多组待答问题，请引用要回答的那条消息再回复。用 /q 查看待答问题。");
      }
      if (sheet?.displayed && sheet.shortcut && !message.quotedMessage?.conflictingIds) {
        const selections = shortcutSelections(currentSheet(sheet), sheet.shortcut.kind, text, !!quoted);
        if (selections && !quoted && this.recentlyResolved(route)) {
          return respond("请引用要回答的那条消息再回复，或用 /q 重看。");
        }
        if (typeof selections === "string") return respond(selections);
        if (selections) command = sheet.owner
          ? { type: "one", ref: sheet.ref, index: sheet.currentQuestionIndex, selection: selections[0]! }
          : { type: "batch", ref: sheet.ref, selections };
      }
    }
    if (!command) {
      if (sheets.length && /^\/[^/\s]+\/\S+/.test(text))
        return respond("路径以斜杠开头，未当作命令或答案发送。回答文字题请在原文前加 /a1 和空格。");
      if (!blocking || input.commandName) return false;
      return respond(this.waitingHint(route)!);
    }
    if (command.type === "invalid") return respond(/^\/q/i.test(text)
      ? "发 /q 重看待答问题。有多组时，复制对应题目下的完整命令。"
      : "每题选一项。请按题目中的示例回复，或用 /q 重看。");
    if (command.type === "review" && !command.ref && !sheets.length) return respond("当前没有待答问题。");
    const ref = command.ref;
    if (command.type === "review" && !ref && !quoted && sheets.length > 1) {
      return respond(
        sheets
          .map((s) => {
            const title = s.request.questions[s.currentQuestionIndex]!.question.replace(/\s+/g, " ").slice(0, 48);
            return `${s.selector ? "可选" : "等待"} · 已答 ${Object.keys(s.answers).length}/${s.request.questions.length} · 第 ${s.currentQuestionIndex + 1} 题  ${title}\n/q Q${s.ref}`;
          })
          .join("\n"),
      );
    }
    if (!ref && !quoted && sheets.length > 1) return respond("有多组问题，请引用原题，或用 /q 选择要回答的题组。");
    const sole = sheets.length === 1 ? sheets[0] : undefined;
    const implicit = command.type === "review" || (sole?.assistant && target.conversation.kind === "direct");
    const pending = ref ? sheets.find((s) => s.ref === ref) : quoted ?? (implicit ? sole : blocking);
    if (!pending || (quoted && quoted !== pending)) {
      return respond(
        this.recentlyResolved(route) || ref
          ? `${interactionHeader("expired")}\n这个 Codex 输入请求已处理，当前回复已失效。`
          : "当前没有等待回答的 Codex 问题。",
      );
    }
    if (!this.allowed(pending, message)) return respond("当前用户无法回答该问题，或会话绑定已变更。");
    if (pending.uncertain) return respond("回答状态待核实，请在本机 Codex 查看，暂勿重复作答。");
    if (pending.resolving || !pending.displayed) return respond("当前 Codex 输入请求正在处理，请稍候。");
    if (command.type === "review") {
      await this.present(pending, true);
      return true;
    }
    if (!ref && !quoted && target.conversation.kind === "group" && (message.groupPolicy === "feishu" || command.type === "batch")) {
      return respond(`请点击原卡片，或 @机器人 引用原题回复。发 /q Q${pending.ref} 查看答题命令。`);
    }
    if (pending.readyAt !== undefined && message.receivedAt !== undefined && message.receivedAt < pending.readyAt) {
      return respond("这条回复早于当前题目，未提交。请用 /q 核对后再答。");
    }
    if (command.type === "batch" && pending.owner) {
      return respond(`已保留之前的答案。请只回答第 ${pending.currentQuestionIndex + 1} 题，发 /q 可重看。`);
    }
    if (command.type === "one" && command.index === undefined && pending.request.questions[pending.currentQuestionIndex]?.options.length &&
        /^(?:[,，]|\d+(?:\s|,|，|$))/.test(command.selection.note ?? "")) {
      return respond("每题选一项。多题请在 /a 后加空格，按题序写数字。");
    }
    if (message.id && pending.seen.has(message.id)) return true;
    const result = this.select(
      pending,
      message,
      command.type === "batch" ? command.selections : [command.selection],
      command.type === "one" ? (command.index ?? pending.currentQuestionIndex) : undefined,
    );
    if (typeof result === "string") return respond(result);
    if (message.id) pending.seen.add(message.id);
    await result;
    return true;
  }

  private allowed(pending: PendingInputState, message: ChannelMessage): boolean {
    const target = pending.target;
    return (
      message.routeKey === pending.routeKey &&
      message.channelId === target.channelId &&
      message.accountId === target.accountId &&
      message.conversation.id === target.conversation.id &&
      (target.conversation.kind === "group" || target.recipient.id === message.sender.id) &&
      (!pending.owner || pending.owner === message.sender.id) &&
      (this.options.canAnswer?.(message, pending.request.sessionId) ?? true)
    );
  }

  private select(
    pending: PendingInputState,
    message: ChannelMessage,
    selections: Selection[],
    index?: number,
    media?: CodexTurnInput,
  ): Promise<void> | string {
    const { questions } = pending.request;
    if (index === undefined && selections.length !== questions.length) return `请按顺序回答全部 ${questions.length} 题。`;
    const answers = new Map<string, string[]>();
    for (const [offset, value] of selections.entries()) {
      const i = index ?? offset;
      const answer = answerFor(pending, i, value);
      if (typeof answer === "string") return `第 ${i + 1} 题 · ${answer} 请用 /q 重看。`;
      answers.set(questions[i]!.id, answer);
    }
    pending.owner = message.sender.id;
    for (const [key, answersForKey] of answers) pending.answers[key] = { answers: answersForKey };
    const next = questions.findIndex((q) => !Object.hasOwn(pending.answers, q.id));
    if (next < 0) return this.complete(pending, media);
    pending.shortcut = undefined;
    pending.currentQuestionIndex = next;
    this.delivery.closeQuestion(pending.target, pending.ref, "draft");
    return this.present(pending, false);
  }

  async handleResolved(routeKey: string, requestId: string): Promise<void> {
    const optional = [...(this.optionalByRoute.get(routeKey)?.values() ?? [])].find(
      (state) => state.request.adapterRequestId === requestId,
    );
    if (optional) {
      this.clearPending(optional);
      this.markRecentlyResolved(routeKey);
      if (optional.resolving) await this.delivery.sendText(optional.target, submissionText(optional));
      return;
    }
    const pending = this.pendingByRoute.get(routeKey);
    if (pending?.request.adapterRequestId === requestId) {
      this.clearPending(pending);
      await this.delivery.sendText(
        pending.target,
        pending.resolving && !pending.uncertain ? submissionText(pending) : "本题已由 Codex 处理，无需再次回复。",
      );
      await this.startNextQueued(routeKey);
      return;
    }
    const queued = this.queuedByRoute.get(routeKey);
    if (!queued) return;
    const next = queued.filter((item) => item.request.adapterRequestId !== requestId);
    if (next.length === 0) {
      this.queuedByRoute.delete(routeKey);
    } else if (next.length !== queued.length) {
      this.queuedByRoute.set(routeKey, next);
    }
  }

  clearRoute(routeKey: string): number {
    let cleared = 0;
    for (const optional of this.optionalByRoute.get(routeKey)?.values() ?? []) {
      this.clearPending(optional);
      cleared++;
    }
    const pending = this.pendingByRoute.get(routeKey);
    if (pending) {
      this.clearPending(pending);
      cleared += 1;
    }
    const queued = this.queuedByRoute.get(routeKey);
    if (queued) {
      cleared += queued.length;
      this.queuedByRoute.delete(routeKey);
    }
    this.recentlyResolvedByRoute.delete(routeKey);
    return cleared;
  }

  clearTurn(routeKey: string, sessionId: string, turnId: string): number {
    let cleared = 0;
    for (const optional of this.optionalByRoute.get(routeKey)?.values() ?? []) {
      if (optional.request.sessionId === sessionId && optional.request.turnId === turnId) {
        this.clearPending(optional);
        cleared += 1;
      }
    }
    const pending = this.pendingByRoute.get(routeKey);
    if (pending && pending.request.sessionId === sessionId && pending.request.turnId === turnId) {
      this.clearPending(pending);
      cleared += 1;
    }
    const queued = this.queuedByRoute.get(routeKey);
    if (!queued) return cleared;
    const remaining = queued.filter((item) => item.request.sessionId !== sessionId || item.request.turnId !== turnId);
    cleared += queued.length - remaining.length;
    if (remaining.length === 0) {
      this.queuedByRoute.delete(routeKey);
    } else if (remaining.length !== queued.length) {
      this.queuedByRoute.set(routeKey, remaining);
    }
    return cleared;
  }

  clearAll(): void {
    for (const key of new Set([...this.pendingByRoute.keys(), ...this.optionalByRoute.keys()])) this.clearRoute(key);
    this.pendingByRoute.clear();
    this.optionalByRoute.clear();
    this.queuedByRoute.clear();
    this.recentlyResolvedByRoute.clear();
    this.closedReceipts.clear();
  }

  private async complete(pending: PendingInputState, media?: CodexTurnInput): Promise<void> {
    pending.resolving = true;
    diagnostic("interaction.submit", { route: pending.routeKey });
    const routeKey = pending.routeKey;
    const response = responseWithEmptyAnswers(pending.request, pending.answers);
    try {
      if (pending.assistant) {
        const answer = asyncAnswerText(pending.request, response);
        if (answer) await this.codex.steer!(pending.request.sessionId, media ? withCodexInputText(media, answer) : answer, pending.request.turnId);
      } else {
        await this.codex.resolveUserInput!(pending.request.adapterRequestId, response);
      }
    } catch (error) {
      diagnostic("queue.failed", { route: routeKey, error });
      if (!this.sheets(routeKey).includes(pending)) return;
      if (!pending.selector) {
        // A failed RPC write may still have reached the server. Wait for resolution or turn cleanup.
        pending.uncertain = true;
        this.delivery.closeQuestion(pending.target, pending.ref, "unknown");
        await this.delivery.sendText(pending.target, "回答状态待核实，请在本机 Codex 查看。暂勿重复提交，后续问题将等待本题处理。");
        return;
      }
      this.clearPending(pending, "unknown");
      this.markRecentlyResolved(routeKey);
      await this.delivery.sendText(pending.target, "未能确认回答是否已提交，请先查看任务状态。");
      return;
    }
    const stillPending =
      pending.selector === undefined
        ? this.pendingByRoute.get(routeKey) === pending
        : this.optionalByRoute.get(routeKey)?.get(pending.selector) === pending;
    if (!stillPending) return;
    this.clearPending(pending, "submitted");
    this.markRecentlyResolved(routeKey);
    await this.delivery.sendText(pending.target, submissionText(pending));
    if (pending.selector === undefined) await this.startNextQueued(routeKey);
  }

  private async timeoutRoute(routeKey: string, requestId: string): Promise<void> {
    const pending = this.pendingByRoute.get(routeKey);
    if (!pending || pending.resolving || pending.request.adapterRequestId !== requestId) return;
    pending.timedOut = true;
    await this.complete(pending);
  }

  private async startNextQueued(routeKey: string): Promise<void> {
    const queued = this.queuedByRoute.get(routeKey);
    const next = queued?.shift();
    if (!queued || !next) {
      this.queuedByRoute.delete(routeKey);
      return;
    }
    if (queued.length === 0) this.queuedByRoute.delete(routeKey);
    await this.start({
      routeKey,
      target: next.target,
      message: next.message,
      request: next.request,
    });
  }

  private async resolveAsUnanswered(request: CodexUserInputRequest): Promise<void> {
    await this.codex.resolveUserInput?.(request.adapterRequestId, responseWithEmptyAnswers(request, {}));
  }

  private clearPending(
    pending: PendingInputState,
    status: "submitted" | "expired" | "unknown" = pending.resolving ? "submitted" : "expired",
  ): void {
    const media = this.options.media;
    if (media?.questionRef(pending.routeKey) === pending.ref)
      pending.discarded = media.cancel(pending.routeKey);
    const labels = new Set<string>();
    for (const q of pending.request.questions) {
      const raw = q.options.map(o => o.label.trim());
      for (const name of [...raw, ...optionNames(raw)]) labels.add(name);
    }
    for (const receipt of pending.receipts) {
      this.closedReceipts.set(JSON.stringify([pending.routeKey, receipt]), {
        expiresAt: Date.now() + DEFAULT_TIMEOUT_MS,
        textReply: !pending.request.questions[pending.currentQuestionIndex]?.options.length,
        labels,
      });
      if (this.closedReceipts.size > 512) this.closedReceipts.delete(this.closedReceipts.keys().next().value!);
    }
    diagnostic("interaction.resolved", {
      route: pending.routeKey,
      session: pending.request.sessionId,
      turn: pending.request.turnId,
    });
    const answered = Object.values(pending.answers).filter(answer => answer.answers.length).length;
    this.delivery.closeQuestion(pending.target, pending.ref, status !== "submitted" ? status :
      answered === 0 ? "skipped" : answered < pending.request.questions.length ? "partial" : "submitted");
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.selector !== undefined) {
      const optional = this.optionalByRoute.get(pending.routeKey);
      optional?.delete(pending.selector);
      if (!optional?.size) this.optionalByRoute.delete(pending.routeKey);
    } else if (this.pendingByRoute.get(pending.routeKey) === pending) {
      this.pendingByRoute.delete(pending.routeKey);
    }
  }

  private markRecentlyResolved(routeKey: string): void {
    this.recentlyResolvedByRoute.set(routeKey, { expiresAt: Date.now() + RECENTLY_RESOLVED_TTL_MS });
  }

  private recentlyResolved(routeKey: string): boolean {
    const resolved = this.recentlyResolvedByRoute.get(routeKey);
    if (!resolved) return false;
    if (resolved.expiresAt > Date.now()) return true;
    this.recentlyResolvedByRoute.delete(routeKey);
    return false;
  }
}

function submissionText(sheet: PendingInputState): string {
  const total = sheet.request.questions.length;
  const answered = Object.values(sheet.answers).filter(answer => answer.answers.length).length;
  if (sheet.timedOut) return `等待选择已超时。已提交 ${answered} 题，剩余 ${total - answered} 题按未回答处理。不会默认选择推荐项。`;
  const media = sheet.discarded ? `本题的 ${sheet.discarded} 个附件未发送，已清空暂存。` : "";
  if (!answered) return (sheet.request.isBlocking === false ? "已跳过，任务继续执行。" : "已跳过，Codex 将继续处理。") + media;
  return `已提交 ${answered} 题${answered < total ? `，跳过 ${total - answered} 题` : ""}。` + media;
}

function responseWithEmptyAnswers(
  request: CodexUserInputRequest,
  answers: CodexUserInputResponse["answers"],
): CodexUserInputResponse {
  return {
    answers: Object.fromEntries(
      request.questions.map((question) => [
        question.id,
        Object.hasOwn(answers, question.id) ? answers[question.id]! : { answers: [] },
      ]),
    ),
  };
}

function mcpApprovalCompatibilityRequest(request: CodexUserInputRequest): boolean {
  return request.questions.some((question) => {
    const id = question.id.toLowerCase();
    const header = (question.header ?? "").toLowerCase();
    const prompt = question.question.toLowerCase();
    const text = `${id} ${header} ${prompt}`;
    const labels = question.options.map((option) => option.label.toLowerCase());
    const approvalLabels =
      labels.some(
        (label) => label === "allow" || label.includes("allow for this session") || label.includes("don't ask me again"),
      ) && labels.some((label) => label === "cancel");
    const appToolContext =
      text.includes("mcp") || text.includes("app tool") || text.includes("tool call") || text.includes("tool approval");
    return (
      id.startsWith("mcp_tool_call_approval_") ||
      header.includes("approve app tool call") ||
      (approvalLabels && appToolContext)
    );
  });
}
