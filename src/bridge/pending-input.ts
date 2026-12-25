import type { CodexAdapter, CodexAssistantMessage, CodexUserInputRequest, CodexUserInputResponse } from "../codex/types.js";
import { randomBytes } from "node:crypto";
import type { ChannelMessage, ChannelTarget } from "../protocol/channel.js";
import type { BridgeDelivery } from "./delivery.js";
import { asyncAnswerText, assistantQuestionRequest } from "../codex/async-questions.js";
import {
  answerFor,
  choices,
  numberReplyError,
  parseAnswer,
  questionText,
  replyShortcut,
  shortcutHint,
  type ReplyShortcut,
  type QuestionSheet,
  type Selection,
} from "./question-sheet.js";
import { formatAssistantMessage, interactionHeader, numberedOptions, questionContext } from "./assistant-message.js";
import { diagnostic } from "../logging/runtime-events.js";
import { ChannelDeliveryUnknownError, isNumberReply } from "../protocol/channel.js";

export interface BridgePendingInputOptions {
  codex: CodexAdapter;
  delivery: BridgeDelivery;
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
  private readonly closedReceipts = new Map<string, { expiresAt: number; textReply: boolean }>();

  constructor(private readonly options: BridgePendingInputOptions) {
    this.codex = options.codex;
    this.delivery = options.delivery;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  has(routeKey: string): boolean {
    return this.pendingByRoute.has(routeKey);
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

  private async present(state: PendingInputState, all: boolean): Promise<void> {
    const route = state.routeKey;
    let shortcut: ReplyShortcut | undefined;
    if (all && !state.owner && !this.options.hasApproval?.(route)) {
      const unique = this.sheets(route).length === 1 && !this.recentlyResolved(route);
      shortcut = replyShortcut(state, unique ? "direct" : "quote");
    }
    const replyHint = shortcut && shortcutHint(state, shortcut, state.displayed);
    const text = questionText(state, all, replyHint);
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
                options: options.map(({ label, description }, i) => ({ label: labels?.[i] ?? label, description })),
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
    const quoted = quote ? sheets.find((s) => s.receipts.has(quote)) : undefined;
    const respond = async (text: string) => {
      await this.delivery.sendText(target, text);
      return true;
    };
    let command = parseAnswer(input.rawText);
    const text = input.rawText.trim();
    const plain = !!text && !text.startsWith("/") && !input.commandName && !message.attachments?.length;
    const numeric = plain && isNumberReply(text);
    const closed = quote && !quoted ? this.closedReceipts.get(JSON.stringify([route, quote])) : undefined;
    if (closed && closed.expiresAt > Date.now() && (command || numeric || (plain && closed.textReply))) {
      return respond(`${interactionHeader("expired")}\n请用 /q 查看当前待答问题。`);
    }
    if (plain && sheets.length && !this.options.hasApproval?.(route) && this.options.canUseShortcut?.(route) !== false) {
      // An unknown or ID-less quote must never target a different live question.
      const sheet = message.quotedMessage ? quoted : sheets.length === 1 ? sheets[0] : undefined;
      const values = numeric ? text.split(/\s+/).map(Number) : undefined;
      if (
        values && !message.quotedMessage && sheets.length > 1 &&
        sheets.some((s) => s.shortcut?.kind === "numbers" && s.request.questions.length === values.length)
      ) {
        return respond("有多组待答问题，请引用要回答的那条消息再回复数字。用 /q 查看待答问题。");
      }
      if (sheet?.displayed && sheet.shortcut?.kind === "text") {
        // A numeric amount or year is still literal text on an open-ended question.
        if (quoted || (sheet.shortcut.mode === "direct" && !this.recentlyResolved(route))) {
          command = { type: "one", ref: sheet.ref, selection: { value: -1, note: text } };
        }
      } else if (values && sheet?.displayed && sheet.shortcut?.kind === "numbers") {
        const { questions } = sheet.request;
        // Keep unrelated single numbers available for ordinary conversation.
        if (!quoted && values.length === 1 && (questions.length !== 1 || !questions[0]?.options[values[0]! - 1])) {
          return false;
        }
        if (!quoted && (sheet.shortcut.mode === "quote" || this.recentlyResolved(route))) {
          return respond("请引用要回答的那条消息再回复数字，或用 /q 重看。");
        }
        command = { type: "batch", ref: sheet.ref, selections: values.map((value) => ({ value })) };
      }
    }
    if (!command) {
      if (!blocking || input.commandName) return false;
      return respond(
        "Codex 正在等待你的选择。请按上一条提示回复 /a1、/a2，或 /a0 跳过这个问题；如需停止整个任务，请回复 /stop。",
      );
    }
    if (command.type === "invalid") return respond("每题选一项。请按题目中的示例回复，或用 /q 重看。");
    const ref = command.ref;
    if (command.type === "review" && !ref && !quoted && sheets.length > 1) {
      return respond(
        sheets
          .map((s) => `/q Q${s.ref} · ${s.selector ? "可选问答" : "等待回答"} · ${s.request.questions.length} 题`)
          .join("\n"),
      );
    }
    const pending = ref ? sheets.find((s) => s.ref === ref) : (quoted ?? (command.type === "review" ? sheets[0] : blocking));
    if (!pending || (quoted && quoted !== pending)) {
      return respond(
        this.recentlyResolved(route) || ref
          ? `${interactionHeader("expired")}\n这个 Codex 输入请求已处理，当前回复已失效。`
          : "当前没有等待回答的 Codex 问题。",
      );
    }
    if (!this.allowed(pending, message)) return respond("当前用户无法回答该问题，或会话绑定已变更。");
    if (pending.resolving || !pending.displayed) return respond("当前 Codex 输入请求正在处理，请稍候。");
    if (command.type === "review") {
      await this.present(pending, true);
      return true;
    }
    if (command.type === "batch" && !ref && (sheets.length > 1 || target.conversation.kind === "group")) {
      return respond(`请使用 /a@Q${pending.ref} 指定题组。`);
    }
    if (numeric && command.type === "batch") {
      const error = numberReplyError(pending, command.selections);
      if (error) return respond(error);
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
  ): Promise<void> | string {
    const { questions } = pending.request;
    if (index === undefined && selections.length !== questions.length) return `请按顺序回答全部 ${questions.length} 题。`;
    const answers = new Map<string, string[]>();
    for (const [offset, value] of selections.entries()) {
      const i = index ?? offset;
      const answer = answerFor(pending, i, value);
      if (typeof answer === "string") return `第 ${i + 1} 题 · ${answer} 请用 /q Q${pending.ref} 重看。`;
      answers.set(questions[i]!.id, answer);
    }
    pending.owner = message.sender.id;
    for (const [key, answersForKey] of answers) pending.answers[key] = { answers: answersForKey };
    const next = questions.findIndex((q) => !Object.hasOwn(pending.answers, q.id));
    if (next < 0) return this.complete(pending);
    pending.shortcut = undefined;
    pending.currentQuestionIndex = next;
    return this.present(pending, false);
  }

  async handleResolved(routeKey: string, requestId: string): Promise<void> {
    const optional = [...(this.optionalByRoute.get(routeKey)?.values() ?? [])].find(
      (state) => state.request.adapterRequestId === requestId,
    );
    if (optional) {
      this.clearPending(optional);
      this.markRecentlyResolved(routeKey);
      if (optional.resolving) await this.delivery.sendText(optional.target, "已提交 Codex 输入。");
      return;
    }
    const pending = this.pendingByRoute.get(routeKey);
    if (pending?.request.adapterRequestId === requestId) {
      this.clearPending(pending);
      await this.delivery.sendText(
        pending.target,
        pending.resolving ? "已提交 Codex 输入。" : "Codex 已在 app-server 侧解决该输入请求。",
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

  private async complete(pending: PendingInputState): Promise<void> {
    pending.resolving = true;
    diagnostic("interaction.submit", { route: pending.routeKey });
    const routeKey = pending.routeKey;
    const response = responseWithEmptyAnswers(pending.request, pending.answers);
    try {
      if (pending.assistant) {
        const answer = asyncAnswerText(pending.request, response);
        if (answer) await this.codex.steer!(pending.request.sessionId, answer, pending.request.turnId);
      } else {
        await this.codex.resolveUserInput!(pending.request.adapterRequestId, response);
      }
    } catch (error) {
      diagnostic("queue.failed", { route: routeKey, error });
      this.clearPending(pending, "unknown");
      this.markRecentlyResolved(routeKey);
      await this.delivery.sendText(pending.target, "未能确认回答是否已提交，请先查看任务状态。");
      if (!pending.selector) await this.startNextQueued(routeKey);
      return;
    }
    const stillPending =
      pending.selector === undefined
        ? this.pendingByRoute.get(routeKey) === pending
        : this.optionalByRoute.get(routeKey)?.get(pending.selector) === pending;
    if (!stillPending) return;
    this.clearPending(pending, "submitted");
    this.markRecentlyResolved(routeKey);
    await this.delivery.sendText(pending.target, "已提交 Codex 输入。");
    if (pending.selector === undefined) await this.startNextQueued(routeKey);
  }

  private async timeoutRoute(routeKey: string, requestId: string): Promise<void> {
    const pending = this.pendingByRoute.get(routeKey);
    if (!pending || pending.resolving || pending.request.adapterRequestId !== requestId) return;
    const response = responseWithEmptyAnswers(pending.request, pending.answers);
    this.clearPending(pending);
    this.markRecentlyResolved(routeKey);
    await this.codex.resolveUserInput?.(pending.request.adapterRequestId, response);
    await this.delivery.sendText(
      pending.target,
      ["Codex 等待选择已超时，Chat-Codex 已按“未回答”处理。", "不会默认选择推荐项；Codex 会自己决定下一步。"].join("\n"),
    );
    await this.startNextQueued(routeKey);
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
    for (const receipt of pending.receipts) {
      this.closedReceipts.set(JSON.stringify([pending.routeKey, receipt]), {
        expiresAt: Date.now() + DEFAULT_TIMEOUT_MS,
        textReply: pending.shortcut?.kind === "text",
      });
      if (this.closedReceipts.size > 512) this.closedReceipts.delete(this.closedReceipts.keys().next().value!);
    }
    diagnostic("interaction.resolved", {
      route: pending.routeKey,
      session: pending.request.sessionId,
      turn: pending.request.turnId,
    });
    this.delivery.closeQuestion(pending.target, pending.ref, status);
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
