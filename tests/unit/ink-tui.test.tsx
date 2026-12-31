import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import React from "react";
import stringWidth from "string-width";
import { render, setWindowSize } from "../helpers/tui.js";
import { displayWidth, dropLastCharacter, truncate, wrapCells } from "../../src/cli/tui/cells.js";
import { tuiTheme } from "../../src/cli/tui/ui-components.js";
import { ChatCodexTui } from "../../src/cli/tui/app.js";
import { RuntimeLogStore, RuntimeTuiLogger, RuntimeTuiTranscriptSink } from "../../src/cli/tui/runtime-log.js";
import { RuntimeLogView } from "../../src/cli/tui/runtime-view.js";
import { runRuntimeLogTui } from "../../src/cli/tui/run-runtime-log.js";
import type { LauncherActions, LauncherDashboard } from "../../src/cli/actions/launcher-actions.js";
import type { ContextRefreshEffectivePolicy, ContextRefreshPolicy } from "../../src/context-refresh/types.js";

const ANSI_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const WEIXIN_LOGIN_LINK = "https://login.example/qr?token=abcdefghijklmnopqrstuvwxyz0123456789-full-link-tail";

function cleanFrame(view: { lastFrame(): string | undefined }): string {
  return (view.lastFrame() ?? "").replace(ANSI_PATTERN, "");
}

test("Ink TUI renders dashboard and navigates to core pages", async () => {
  const actions = mockActions(dashboardFixture());
  const view = render(<ChatCodexTui actions={actions} onDone={() => undefined} />);
  await waitForInk();

  assert.match(cleanFrame(view), new RegExp(escapeRegExp(expectedChatCodexTitle())));
  assert.match(cleanFrame(view), /启动服务/);
  assert.match(cleanFrame(view), /按 Enter 核对启动配置，确认后进入运行日志/);
  assert.match(cleanFrame(view), /渠道概览/);
  assert.match(cleanFrame(view), /codex-cli 0\.130\.0/);
  assert.match(cleanFrame(view), /darwin arm64/);
  assert.match(cleanFrame(view), /渠道/);
  assert.match(cleanFrame(view), /聊天绑定/);
  assert.match(cleanFrame(view), /配对信任/);
  assert.match(cleanFrame(view), /权限/);
  assert.match(cleanFrame(view), /默认上下文刷新/);
  assert.match(cleanFrame(view), /刷新\s+关闭/);
  assert.match(cleanFrame(view), /工作目录/);
  assert.match(cleanFrame(view), /\/repo/);

  view.stdin.write("c");
  await waitForInk();
  assert.match(cleanFrame(view), /管理渠道/);
  assert.match(cleanFrame(view), /2\. 添加微信账号/);
  assert.match(cleanFrame(view), /3\. 添加飞书机器人/);
  assert.match(cleanFrame(view), /w 微信/);
  assert.match(cleanFrame(view), /f 飞书/);

  view.stdin.write("\u001B");
  await waitForInk();
  view.stdin.write("b");
  await waitForInk();
  assert.match(cleanFrame(view), /聊天绑定/);
  assert.match(cleanFrame(view), /飞书 \/ default \/ oc_abc/);
  assert.match(cleanFrame(view), /微信 \/ wx-main \/ 主聊天/);
  assert.match(cleanFrame(view), /待生效/);

  view.stdin.write("\u001B");
  await waitForInk();
  view.stdin.write("t");
  await waitForInk();
  assert.match(cleanFrame(view), /配对管理/);
  assert.match(cleanFrame(view), /待配对/);
  assert.match(cleanFrame(view), /已信任/);

  view.stdin.write("\u001B");
  await waitForInk();
  view.stdin.write("p");
  await waitForInk();
  assert.match(cleanFrame(view), /默认权限设置/);
  assert.match(cleanFrame(view), /审批模式/);
  assert.match(cleanFrame(view), /Approve for me/);

  view.stdin.write("\u001B");
  await waitForInk();
  view.stdin.write("x");
  await waitForInk();
  assert.match(cleanFrame(view), /默认上下文刷新/);
  assert.match(cleanFrame(view), /没有单独设置上下文刷新规则的聊天/);
  assert.match(cleanFrame(view), /不会在启动服务时/);
  assert.match(cleanFrame(view), /刷新全部 session/);

  view.stdin.write("\u001B");
  await waitForInk();
  view.stdin.write("d");
  await waitForInk();
  assert.match(cleanFrame(view), /工作目录/);
  assert.match(cleanFrame(view), /当前终端目录/);

  view.unmount();
});

test("Ink TUI handles help, Feishu form back, and start confirmation", async () => {
  let result: { start: boolean } | undefined;
  const view = render(<ChatCodexTui actions={mockActions(dashboardFixture())} onDone={(next) => { result = next; }} />);
  await waitForInk();

  view.stdin.write("?");
  await waitForInk();
  assert.match(cleanFrame(view), /快捷键/);

  view.stdin.write("\r");
  await waitForInk();
  view.stdin.write("f");
  await waitForInk();
  assert.match(cleanFrame(view), /添加飞书机器人/);
  view.stdin.write("\u001B");
  await waitForInk();
  assert.match(cleanFrame(view), /管理渠道/);

  view.unmount();

  const startView = render(<ChatCodexTui actions={mockActions(dashboardFixture())} onDone={(next) => { result = next; }} />);
  await waitForInk();
  startView.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(startView), /启动服务/);
  assert.match(cleanFrame(startView), /确认配置/);
  assert.match(cleanFrame(startView), /启动后进入运行日志，按 Ctrl\+C 停止服务/);
  assert.match(cleanFrame(startView), /聊天绑定 \/ 新聊天策略\s+首条消息自动创建新 session/);
  assert.match(cleanFrame(startView), /上下文刷新 \/ 默认策略\s+关闭/);
  startView.stdin.write("\r");
  await waitForInk();
  assert.deepEqual(result, { start: true });
  startView.unmount();
});

test("Ink TUI exposes add channel actions when channels already exist", async () => {
  const view = render(<ChatCodexTui actions={mockActions(dashboardFixture())} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("c");
  await waitForInk();
  assert.match(cleanFrame(view), /已配置渠道/);
  assert.match(cleanFrame(view), /2\. 添加微信账号/);
  assert.match(cleanFrame(view), /3\. 添加飞书机器人/);
  assert.match(cleanFrame(view), /4\. 修改选中渠道备注/);
  assert.match(cleanFrame(view), /6\. 删除选中渠道/);

  view.stdin.write("\u001B[B");
  view.stdin.write("\u001B[B");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(view), /添加飞书机器人/);

  view.unmount();
});

test("Ink TUI enables Feishu group receive only after confirmation", async () => {
  const dashboard = dashboardFixture();
  const toggles: Array<{ channelId: string; enabled: boolean }> = [];
  const view = render(<ChatCodexTui actions={mockActions(dashboard, {
    setChannelGroupEnabled: async (channelId, enabled) => {
      toggles.push({ channelId, enabled });
      const channel = dashboard.channels.find((item) => item.record.id === channelId);
      if (!channel) return undefined;
      channel.record.capabilityOverrides = {
        ...channel.record.capabilityOverrides,
        group: enabled,
      };
      channel.capabilities.group = enabled;
      return channel;
    },
  })} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("c");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(view), /渠道详情/);
  assert.doesNotMatch(cleanFrame(view), /群聊接收\s+关闭/);
  assert.match(cleanFrame(view), /开启群聊接收/);

  view.stdin.write("6");
  await waitForInk();
  assert.match(cleanFrame(view), /确认开启/);
  assert.deepEqual(toggles, []);
  view.stdin.write("y");
  await waitForInk();
  assert.deepEqual(toggles, [{ channelId: dashboard.channels[0].record.id, enabled: true }]);
  assert.match(cleanFrame(view), /关闭群聊接收/);

  view.unmount();
});

test("Ink TUI requires Feishu account label and submits with default domain", async () => {
  const submitted: unknown[] = [];
  const view = render(<ChatCodexTui actions={mockActions(emptyDashboardFixture(), {
    addFeishuBot: async (input) => {
      submitted.push(input);
      return {
        ok: true,
        record: {
          id: "feishu-dalongxia",
          type: "feishu",
          enabled: true,
          stateDir: "state/channels/feishu/feishu-dalongxia",
          defaultAccountId: "dalongxia",
          credentialSource: "interactive",
          createdAt: "2026-05-16T00:00:00.000Z",
          updatedAt: "2026-05-16T00:00:00.000Z",
        },
        message: "飞书机器人已添加。",
      };
    },
  })} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("2");
  await waitForInk();
  assert.match(cleanFrame(view), /FEISHU_APP_ID/);
  view.stdin.write("cli_test");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(view), /FEISHU_APP_SECRET/);
  view.stdin.write("secret");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(view), /账号标识/);

  view.stdin.write("\r");
  await waitForInk();
  assert.equal(submitted.length, 0);
  assert.match(cleanFrame(view), /这里不能为空/);

  view.stdin.write("dalongxia");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0], {
    appId: "cli_test",
    appSecret: "secret",
    accountId: "dalongxia",
    domain: "feishu",
  });

  view.unmount();
});

test("Ink TUI first run guides user to add channels with Enter and number shortcuts", async () => {
  const view = render(<ChatCodexTui actions={mockActions(emptyDashboardFixture())} onDone={() => undefined} />);
  await waitForInk();

  assert.match(cleanFrame(view), /首次配置/);
  assert.match(cleanFrame(view), /开始使用/);
  assert.match(cleanFrame(view), /1\. 添加微信账号/);
  assert.match(cleanFrame(view), /2\. 添加飞书机器人/);
  assert.match(cleanFrame(view), /4\. 默认上下文刷新/);
  assert.match(cleanFrame(view), /刷新\s+关闭/);
  assert.match(cleanFrame(view), /5\. 工作目录/);
  assert.match(cleanFrame(view), /↑↓ 选择/);
  assert.match(cleanFrame(view), /0\/q 退出/);

  view.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(view), /添加微信账号/);
  assert.match(cleanFrame(view), /请使用微信扫码/);
  assert.match(cleanFrame(view), /QR-CODE/);
  assert.match(cleanFrame(view), /full-link-tail/);

  view.stdin.write("\u001B");
  await waitForInk();
  view.stdin.write("2");
  await waitForInk();
  assert.match(cleanFrame(view), /添加飞书机器人/);

  view.unmount();
});

test("Ink TUI copies full Weixin login fallback link", async () => {
  const copied: string[] = [];
  const view = render(<ChatCodexTui
    actions={mockActions(emptyDashboardFixture())}
    copyToClipboard={async (text) => {
      copied.push(text);
      return { ok: true, message: "copied" };
    }}
    onDone={() => undefined}
  />);
  await waitForInk();

  view.stdin.write("1");
  await waitForInk();

  const frame = cleanFrame(view);
  assert.match(frame, /完整备用链接/);
  assert.match(frame, /full-link-tail/);
  assert.match(frame, /按 c 可复制完整链接/);

  view.stdin.write("c");
  await waitForInk();

  assert.deepEqual(copied, [WEIXIN_LOGIN_LINK]);
  assert.match(cleanFrame(view), /已复制微信登录备用链接/);

  view.unmount();
});

test("Ink TUI first run exit action is selectable", async () => {
  let result: { start: boolean } | undefined;
  const view = render(<ChatCodexTui actions={mockActions(emptyDashboardFixture())} onDone={(next) => { result = next; }} />);
  await waitForInk();

  view.stdin.write("\u001b[F");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();

  assert.deepEqual(result, { start: false });
  view.unmount();
});

test("Ink TUI auto-checks Weixin login after QR is shown", async () => {
  const previous = process.env.CHAT_CODEX_TUI_WEIXIN_LOGIN_CHECK_INTERVAL_MS;
  process.env.CHAT_CODEX_TUI_WEIXIN_LOGIN_CHECK_INTERVAL_MS = "20";
  let checks = 0;
  try {
    const view = render(<ChatCodexTui actions={mockActions(emptyDashboardFixture(), {
      checkWeixinLogin: async () => {
        checks += 1;
        return { state: "pending", message: "还没有检测到扫码确认。" };
      },
    })} onDone={() => undefined} />);
    await waitForInk();

    view.stdin.write("1");
    await waitForInk();
    assert.match(cleanFrame(view), /TUI 会每 5 秒自动检查登录结果/);

    await new Promise((resolve) => setTimeout(resolve, 80));
    await waitForInk();
    assert.ok(checks >= 1);

    view.unmount();
  } finally {
    if (previous === undefined) delete process.env.CHAT_CODEX_TUI_WEIXIN_LOGIN_CHECK_INTERVAL_MS;
    else process.env.CHAT_CODEX_TUI_WEIXIN_LOGIN_CHECK_INTERVAL_MS = previous;
  }
});

test("Ink TUI shows Weixin primary new-session action as an Enter-selectable row", async () => {
  const dashboard = dashboardFixture();
  dashboard.channels[0].record.id = "weixin-wx-main";
  dashboard.channels[0].record.type = "weixin";
  dashboard.channels[0].record.defaultAccountId = "wx-main";
  dashboard.channels[0].status.channelId = "weixin-wx-main";
  dashboard.channels[0].status.account = "wx-main";
  let created = false;
  const view = render(<ChatCodexTui actions={mockActions(dashboard, {
    setWeixinPrimaryNew: () => {
      created = true;
      return { ok: true, message: "已设置：收到第一条微信私聊后创建新 session。" };
    },
  })} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("c");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();

  assert.match(cleanFrame(view), /微信主聊天绑定/);
  assert.match(cleanFrame(view), /直接操作/);
  assert.match(cleanFrame(view), /新建 Codex session/);

  view.stdin.write("\r");
  await waitForInk();
  assert.equal(created, true);

  view.unmount();
});

test("Ink TUI keeps Weixin primary session list at the newest page when action row is selected", async () => {
  const dashboard = dashboardFixture();
  dashboard.channels[0].record.id = "weixin-wx-main";
  dashboard.channels[0].record.type = "weixin";
  dashboard.channels[0].record.defaultAccountId = "wx-main";
  dashboard.channels[0].status.channelId = "weixin-wx-main";
  dashboard.channels[0].status.account = "wx-main";
  const selectable = Array.from({ length: 120 }, (_, index) => ({
    id: `session-${String(index + 1).padStart(3, "0")}`,
    shortId: `s${String(index + 1).padStart(3, "0")}`,
    title: index === 0 ? "S001-newest" : index === 119 ? "S120-oldest" : `S${String(index + 1).padStart(3, "0")}`,
    updatedAt: `2026-05-${String(Math.max(1, 28 - (index % 28))).padStart(2, "0")}T00:00:00.000Z`,
    current: false,
  }));
  const view = render(<ChatCodexTui actions={mockActions(dashboard, {
    listWeixinPrimaryChoices: () => ({ selectable, unavailable: [] }),
  })} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("c");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();

  const frame = cleanFrame(view);
  assert.match(frame, /微信主聊天绑定/);
  assert.match(frame, /第 1\/12 页/);
  assert.match(frame, /S001-newest/);
  assert.doesNotMatch(frame, /S120-oldest/);

  view.stdin.write("\u001B[C");
  await waitForInk();
  assert.match(cleanFrame(view), /第 2\/12 页/);
  assert.match(cleanFrame(view), /S011/);

  view.unmount();
});

test("Ink TUI pages route session selection and numeric picks the current page", async () => {
  const dashboard = dashboardFixture();
  const selectable = Array.from({ length: 25 }, (_, index) => ({
    id: `session-${String(index + 1).padStart(3, "0")}`,
    shortId: `s${String(index + 1).padStart(3, "0")}`,
    title: `S${String(index + 1).padStart(3, "0")}`,
    updatedAt: "2026-05-18T00:00:00.000Z",
    current: false,
  }));
  let boundSessionId: string | undefined;
  const view = render(<ChatCodexTui actions={mockActions(dashboard, {
    listSessionChoices: () => ({ selectable, unavailable: [] }),
    bindExistingSession: (_routeKey, sessionId) => {
      boundSessionId = sessionId;
      const session = selectable.find((item) => item.id === sessionId) ?? selectable[0];
      return { ok: true, binding: dashboard.bindings[0], session };
    },
  })} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("b");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();

  assert.match(cleanFrame(view), /选择 Codex session/);
  assert.match(cleanFrame(view), /第 1\/3 页/);
  assert.match(cleanFrame(view), /S001/);
  assert.doesNotMatch(cleanFrame(view), /S011/);

  view.stdin.write("\u001B[C");
  await waitForInk();
  assert.match(cleanFrame(view), /第 2\/3 页/);
  assert.match(cleanFrame(view), /1\. 可用\s+S011/);

  view.stdin.write("1");
  await waitForInk();
  assert.equal(boundSessionId, "session-011");

  view.unmount();
});

test("Ink TUI updates new session workdir from current directory and manual input", async () => {
  const dashboard = dashboardFixture();
  const view = render(<ChatCodexTui actions={mockActions(dashboard)} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("d");
  await waitForInk();
  assert.match(cleanFrame(view), /当前新 session\s+\/repo/);
  assert.match(cleanFrame(view), /当前终端目录\s+\/terminal\/repo/);

  view.stdin.write("\r");
  await waitForInk();
  assert.equal(dashboard.startup.cwd, "/terminal/repo");
  assert.match(cleanFrame(view), /\/terminal\/repo/);

  view.stdin.write("m");
  await waitForInk();
  assert.match(cleanFrame(view), /输入工作目录/);

  view.stdin.write("/tmp/manual-repo");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  assert.equal(dashboard.startup.cwd, "/tmp/manual-repo");
  assert.match(cleanFrame(view), /\/tmp\/manual-repo/);

  view.unmount();
});

test("Ink TUI empty channel page exposes actionable add menu", async () => {
  const view = render(<ChatCodexTui actions={mockActions(emptyDashboardFixture())} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("c");
  await waitForInk();
  assert.match(cleanFrame(view), /管理渠道/);
  assert.match(cleanFrame(view), /1\. 添加微信账号/);
  assert.match(cleanFrame(view), /2\. 添加飞书机器人/);

  view.stdin.write("\u001B[B");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(view), /添加飞书机器人/);

  view.unmount();
});

test("Runtime TUI renders startup summary and transcript logs", async () => {
  const store = new RuntimeLogStore();
  const sink = new RuntimeTuiTranscriptSink(store);
  sink.inbound({
    id: "message-1",
    channelId: "feishu-default",
    routeKey: "feishu-default:default:direct:oc_abc",
    accountId: "default",
    conversation: { kind: "direct", id: "oc_abc" },
    sender: { id: "ou_abc", displayName: "张三" },
    text: "你好",
    timestamp: "2026-05-16T00:00:00.000Z",
  }, "你好");
  sink.inbound({
    id: "message-2",
    channelId: "feishu-default",
    routeKey: "feishu-default:default:group:oc_group",
    accountId: "default",
    conversation: { kind: "group", id: "oc_group", displayName: "研发群" },
    sender: { id: "ou_group", displayName: "李四" },
    text: "群消息",
    timestamp: "2026-05-16T00:00:01.000Z",
  }, "群消息");
  sink.outbound({
    channelId: "feishu-default",
    routeKey: "feishu-default:default:direct:oc_abc",
    accountId: "default",
    conversation: { kind: "direct", id: "oc_abc" },
    recipient: { id: "ou_abc", displayName: "张三" },
  }, "收到");
  sink.observedProgress({
    channelId: "feishu-default",
    routeKey: "feishu-default:default:direct:oc_abc",
    accountId: "default",
    conversation: { kind: "direct", id: "oc_abc" },
    recipient: { id: "ou_abc", displayName: "张三" },
  }, "正在分析。");
  assert.deepEqual(store.snapshot().map((entry) => entry.source), [
    "飞书 <= 私聊:张三 | 张三",
    "飞书 <= 群聊:研发群 | 李四",
    "飞书 => 私聊:oc_abc",
    "飞书 -- 私聊:oc_abc | 本地进度",
  ]);
  assert.deepEqual(store.snapshot().map((entry) => entry.message), ["消息 ID: message-1\n你好", "消息 ID: message-2\n群消息", "收到", "正在分析。"]);

  const view = render(<RuntimeLogView summary={{
    title: `${expectedChatCodexTitle()} 运行中`,
    channels: ["feishu-default"],
    cwd: "/repo",
    policy: { permissionMode: "approval", sandbox: "workspace-write" },
    routePolicy: "首条消息自动创建新 session",
    codexStatus: codexStatusFixture(),
  }} store={store} />);
  await waitForInk();

  assert.match(cleanFrame(view), new RegExp(`${escapeRegExp(expectedChatCodexTitle())} 运行中`));
  assert.match(cleanFrame(view), /● 实时/);
  assert.match(cleanFrame(view), /4 条日志/);
  assert.match(cleanFrame(view), /codex-cli 0\.130\.0/);
  assert.match(cleanFrame(view), /feishu-default/);
  assert.match(cleanFrame(view), /收到/);
  assert.match(cleanFrame(view), /发送/);
  assert.match(cleanFrame(view), /本地进度/);
  assert.match(cleanFrame(view), /正在分析。/);
  assert.match(cleanFrame(view), /Ctrl\+C 停止服务/);
  assert.doesNotMatch(cleanFrame(view), /q\/Esc 停止/);

  view.unmount();
});

test("Runtime TUI renders commentary transcript logs", async () => {
  const store = new RuntimeLogStore();
  const sink = new RuntimeTuiTranscriptSink(store);
  sink.observedCommentary({
    channelId: "feishu-default",
    routeKey: "feishu-default:default:direct:oc_abc",
    accountId: "default",
    conversation: { kind: "direct", id: "oc_abc" },
    recipient: { id: "ou_abc", displayName: "张三" },
  }, "我先说明方案。");

  assert.deepEqual(store.snapshot().map((entry) => entry.source), [
    "飞书 -- 私聊:oc_abc | 本地旁白",
  ]);
  assert.deepEqual(store.snapshot().map((entry) => entry.message), ["我先说明方案。"]);

  const view = render(<RuntimeLogView summary={{
    title: `${expectedChatCodexTitle()} 运行中`,
    channels: ["feishu-default"],
    cwd: "/repo",
    policy: { permissionMode: "approval", sandbox: "workspace-write" },
    routePolicy: "首条消息自动创建新 session",
    codexStatus: codexStatusFixture(),
  }} store={store} />);
  await waitForInk();

  assert.match(cleanFrame(view), /旁白/);
  assert.match(cleanFrame(view), /本地旁白/);
  assert.match(cleanFrame(view), /我先说明方案。/);

  view.unmount();
});

test("Runtime TUI renders quote identifiers and cache misses beside the current message", async () => {
  const store = new RuntimeLogStore();
  new RuntimeTuiTranscriptSink(store).inbound({
    id: "18446744073709551614", channelId: "weixin", routeKey: "weixin:bot:direct:user",
    sender: { id: "user" }, conversation: { id: "user", kind: "direct" }, timestamp: "now",
    quotedMessage: { messageId: "18446744073709551615", text: "private-history" },
    quoteDiagnostics: { source: "unavailable", cache: "miss", selection: "none", media: "none" },
  }, "解释这个");
  const view = render(<RuntimeLogView summary={{
    title: "引用诊断", channels: ["weixin"], cwd: "/repo", policy: { permissionMode: "full" }, routePolicy: "自动绑定",
  }} store={store} />);
  await waitForInk();
  const frame = cleanFrame(view);
  assert.match(frame, /18446744073709551614/);
  assert.match(frame, /18446744073709551615/);
  assert.match(frame, /缓存未命中/);
  assert.match(frame, /解释这个/);
  assert.doesNotMatch(frame, /private-history/);
  view.unmount();
});

test("Runtime TUI renders warning logs as warnings", async () => {
  const store = new RuntimeLogStore();
  const logger = new RuntimeTuiLogger(store);
  logger.warn("channel text send failed", {
    channel: "weixin",
    routeKey: "weixin:abc:direct:user",
    error: "sendmessage failed: ret=-2 errcode=0",
  });

  const view = render(<RuntimeLogView summary={{
    title: `${expectedChatCodexTitle()} 运行中`,
    channels: ["weixin"],
    cwd: "/repo",
    policy: { permissionMode: "approval", sandbox: "workspace-write" },
    routePolicy: "首条消息自动创建新 session",
    codexStatus: codexStatusFixture(),
  }} store={store} />);
  await waitForInk();

  const frame = cleanFrame(view);
  assert.match(frame, /警告\s+WARN/);
  assert.match(frame, /channel text send failed/);
  assert.match(frame, /routeKey=weixin:abc:direct:user/);

  view.unmount();
});

function expectedChatCodexTitle(): string {
  const packageJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
    version?: string;
  };
  return `Chat-Codex v${packageJson.version ?? "0.0.0"}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("Ink TUI shows session last active time in binding views", async () => {
  const dashboard = dashboardFixture();
  dashboard.routes.bound = 1;
  dashboard.bindings[0].activeSession = {
    id: "session-active",
    shortId: "session-a",
    title: "活跃会话",
    cwd: "/repo",
    updatedAt: "2026-05-16T00:00:00.000Z",
  };
  const view = render(<ChatCodexTui actions={mockActions(dashboard)} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("b");
  await waitForInk();
  assert.match(cleanFrame(view), /最近 05-16/);

  view.stdin.write("\r");
  await waitForInk();
  assert.match(cleanFrame(view), /最近活跃/);
  assert.match(cleanFrame(view), /活跃会话/);

  view.unmount();
});

test("Ink TUI shows bound session details in pairing detail", async () => {
  const dashboard = dashboardFixture();
  const activeSession = {
    id: "session-pairing-full-id",
    shortId: "session-",
    title: "配对绑定会话",
    cwd: "/repo/pairing",
    updatedAt: "2026-05-18T00:00:00.000Z",
  };
  dashboard.routes.bound = 1;
  dashboard.bindings[0].activeSession = activeSession;
  const trustedPairing = dashboard.pairing.routes.find((route) => route.route.routeKey === dashboard.bindings[0].route.routeKey);
  assert.ok(trustedPairing);
  trustedPairing.activeSession = activeSession;

  const view = render(<ChatCodexTui actions={mockActions(dashboard)} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("t");
  await waitForInk();
  view.stdin.write("\u001B[B");
  await waitForInk();
  view.stdin.write("\r");
  await waitForInk();

  assert.match(cleanFrame(view), /配对详情/);
  assert.match(cleanFrame(view), /当前绑定\s+已绑定 Codex session/);
  assert.match(cleanFrame(view), /当前 session\s+配对绑定会话 \/ session-/);
  assert.match(cleanFrame(view), /Session ID\s+session-pairing-full-id/);
  assert.match(cleanFrame(view), /Session 活跃\s+2026-05-18/);
  assert.match(cleanFrame(view), /Session 目录\s+\/repo\/pairing/);

  view.unmount();
});

test("Ink TUI manages route pairing trust and blocks untrusted binding actions", async () => {
  const dashboard = dashboardFixture();
  let manuallyTrusted = "";
  let revoked: { routeKey: string; unbindSession: boolean | undefined } | undefined;
  const view = render(<ChatCodexTui actions={mockActions(dashboard, {
    trustRouteManually: (routeKey) => {
      manuallyTrusted = routeKey;
      const route = dashboard.pairing.routes.find((item) => item.route.routeKey === routeKey);
      assert.ok(route);
      route.trusted = true;
      route.trustedRecord = {
        routeKey,
        channelId: route.route.channelId,
        accountId: route.route.accountId,
        conversationKind: route.route.conversationKind,
        conversationId: route.route.conversationId,
        displayName: route.route.displayName,
        trustedAt: "2026-05-18T00:00:00.000Z",
        trustedBySenderId: "local-tui",
        trustedBySenderDisplayName: "本机 TUI",
        trustMethod: "manual",
        lastSeenAt: route.route.lastSeenAt,
        createdAt: "2026-05-18T00:00:00.000Z",
        updatedAt: "2026-05-18T00:00:00.000Z",
      };
      dashboard.pairing.pending -= 1;
      dashboard.pairing.trusted += 1;
      const binding = dashboard.bindings.find((item) => item.route.routeKey === routeKey);
      if (binding) binding.trusted = true;
      return { ok: true, route, message: `已手动信任：${route.label}` };
    },
    revokeRouteTrust: (routeKey, options) => {
      revoked = { routeKey, unbindSession: options?.unbindSession };
      const route = dashboard.pairing.routes.find((item) => item.route.routeKey === routeKey);
      assert.ok(route);
      route.trusted = false;
      route.trustedRecord = undefined;
      dashboard.pairing.pending += 1;
      dashboard.pairing.trusted -= 1;
      const binding = dashboard.bindings.find((item) => item.route.routeKey === routeKey);
      if (binding) binding.trusted = false;
      return { ok: true, route, message: `已撤销信任：${route.label}` };
    },
  })} onDone={() => undefined} />);
  await waitForInk();

  view.stdin.write("b");
  await waitForInk();
  assert.match(cleanFrame(view), /待配对，暂不能绑定/);

  view.stdin.write("\u001B[B");
  await waitForInk();
  view.stdin.write("n");
  await waitForInk();
  assert.match(cleanFrame(view), /还没有完成配对/);

  view.stdin.write("\u001B");
  await waitForInk();
  view.stdin.write("t");
  await waitForInk();
  assert.match(cleanFrame(view), /配对管理/);
  assert.match(cleanFrame(view), /飞书 \/ default \/ oc_pending/);

  view.stdin.write("m");
  await waitForInk();
  assert.match(cleanFrame(view), /确认手动信任/);
  view.stdin.write("y");
  await waitForInk();
  assert.equal(manuallyTrusted, "feishu-default:default:direct:oc_pending");
  assert.match(cleanFrame(view), /本机手动信任/);

  view.stdin.write("r");
  await waitForInk();
  assert.match(cleanFrame(view), /确认撤销/);
  view.stdin.write("y");
  await waitForInk();
  assert.deepEqual(revoked, { routeKey: "feishu-default:default:direct:oc_pending", unbindSession: false });

  view.unmount();
});

test("Runtime TUI keeps full log messages and caps store at 300 entries", async () => {
  const store = new RuntimeLogStore();
  const longMessage = "这是一条很长的运行日志，用于确认运行期 TUI 不再把正文截断成省略号，而是完整交给终端自动换行展示。full-log-message-tail";
  store.add("system", "INFO", longMessage);
  for (let index = 0; index < 305; index += 1) {
    store.add("progress", "TEST", `log-${index}`);
  }

  assert.equal(store.snapshot().length, 300);
  assert.equal(store.snapshot()[0]?.message, "log-5");

  const displayStore = new RuntimeLogStore();
  displayStore.add("system", "INFO", longMessage);
  const view = render(<RuntimeLogView summary={{
    title: `${expectedChatCodexTitle()} 运行中`,
    channels: ["feishu-default"],
    cwd: "/repo",
    policy: { permissionMode: "approval", sandbox: "workspace-write" },
    routePolicy: "首条消息自动创建新 session",
    codexStatus: codexStatusFixture(),
  }} store={displayStore} />);
  await waitForInk();

  assert.match(cleanFrame(view), /full-log-message-tail/);
  assert.doesNotMatch(cleanFrame(view), /full-log-message-tai…/);

  view.stdin.write("c");
  await waitForInk();
  assert.equal(displayStore.snapshot().length, 0);

  view.unmount();
});

test("Runtime TUI scrolls log content by rendered lines", async (t) => {
  const store = new RuntimeLogStore();
  for (let index = 0; index < 24; index += 1) {
    store.add("progress", "TEST", `log-${index}`);
  }
  const view = renderRuntime(store);
  t.after(() => view.unmount());
  await resize(view, 100, 24);

  assert.match(cleanFrame(view), /log-23/);
  assert.doesNotMatch(cleanFrame(view), /log-0/);
  assert.match(cleanFrame(view), /↑ 还有 9 行/);

  for (let index = 0; index < 80; index += 1) view.stdin.write("k");
  await waitForInk();
  assert.match(cleanFrame(view), /log-0/);
  assert.match(cleanFrame(view), /↓ 还有 9 行/);
  assert.doesNotMatch(cleanFrame(view), /log-23/);

  for (let index = 0; index < 80; index += 1) view.stdin.write("j");
  await waitForInk();
  assert.match(cleanFrame(view), /log-23/);
  assert.doesNotMatch(cleanFrame(view), /log-0/);
});

test("Runtime TUI shows all 24 single-line entries when the viewport fits them", async (t) => {
  const store = new RuntimeLogStore();
  for (let i = 0; i < 24; i++) store.add("progress", "TEST", `log-${i}`);
  const view = renderRuntime(store);
  t.after(() => view.unmount());
  for (const rows of [33, 50, 32, 33]) {
    await resize(view, 100, rows);
    assertFits(view, 100, rows);
    const frame = cleanFrame(view);
    assert.match(frame, /log-23/);
    if (rows === 32) {
      assert.doesNotMatch(frame, /log-0/);
      assert.match(frame, /↑ 还有 1 行/);
    } else {
      assert.equal(frame.match(/log-\d+/g)?.length, 24);
      assert.match(frame, /log-0/);
      assert.doesNotMatch(frame, /还有 \d+ 行/);
    }
  }
});

test("Runtime TUI exits on Ctrl+C signal so Bridge can stop", async () => {
  const store = new RuntimeLogStore();
  const stdout = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  }) as NodeJS.WriteStream;
  stdout.columns = 100;
  stdout.rows = 30;

  const done = runRuntimeLogTui({
    title: `${expectedChatCodexTitle()} 运行中`,
    channels: ["feishu-default"],
    cwd: "/repo",
    policy: { permissionMode: "approval", sandbox: "workspace-write" },
    routePolicy: "首条消息自动创建新 session",
  }, store, { stdout, interactive: false });
  await waitForInk();

  process.emit("SIGINT");
  await done;
});

function mockActions(
  dashboard: LauncherDashboard,
  overrides: {
    addFeishuBot?: (input: { appId?: string; appSecret?: string; domain?: string; accountId?: string }) => Promise<unknown>;
    checkWeixinLogin?: () => Promise<unknown>;
    listSessionChoices?: () => { selectable: unknown[]; unavailable: unknown[] };
    listWeixinPrimaryChoices?: () => { selectable: unknown[]; unavailable: unknown[] };
    bindExistingSession?: (routeKey: string, sessionId: string) => unknown;
    setChannelGroupEnabled?: (channelId: string, enabled: boolean) => Promise<unknown>;
    setWeixinPrimaryNew?: (channel: unknown) => unknown;
    trustRouteManually?: (routeKey: string) => unknown;
    revokeRouteTrust?: (routeKey: string, options?: { unbindSession?: boolean }) => unknown;
  } = {},
): LauncherActions {
  return {
    getDashboard: async () => cloneDashboardForRender(dashboard),
    getStartup: () => dashboard.startup,
    getPlan: () => ({ unboundRoutePolicy: "auto_new" }),
    getBinding: (routeKey: string) => dashboard.bindings.find((binding) => binding.route.routeKey === routeKey),
    getPairingRoute: (routeKey: string) => dashboard.pairing.routes.find((route) => route.route.routeKey === routeKey),
    trustRouteManually: overrides.trustRouteManually ?? ((routeKey: string) => {
      const route = dashboard.pairing.routes.find((item) => item.route.routeKey === routeKey);
      return route ? { ok: true, route, message: `已手动信任：${route.label}` } : { ok: false, reason: "not_found", message: "没有找到这个聊天 route。" };
    }),
    revokeRouteTrust: overrides.revokeRouteTrust ?? ((routeKey: string) => {
      const route = dashboard.pairing.routes.find((item) => item.route.routeKey === routeKey);
      return route ? { ok: true, route, message: `已撤销信任：${route.label}` } : { ok: false, reason: "not_found", message: "没有找到这个聊天 route。" };
    }),
    startWeixinLogin: async () => ({
      started: {
        state: "login_required",
        message: "微信扫码登录已发起。",
        sessionKey: "login-session",
      },
      qrCode: "QR-CODE",
      fallbackLink: WEIXIN_LOGIN_LINK,
    }),
    checkWeixinLogin: overrides.checkWeixinLogin ?? (async () => ({ state: "pending", message: "还没有检测到扫码确认。" })),
    cancelWeixinLogin: () => ({ state: "cancelled", message: "已返回管理渠道，未添加微信账号。" }),
    addFeishuBot: overrides.addFeishuBot ?? (async () => ({ ok: true, message: "飞书机器人已添加。" })),
    supportsGroupManagement: () => false,
    listSessionChoices: overrides.listSessionChoices ?? (() => ({ selectable: [], unavailable: [] })),
    bindExistingSession: overrides.bindExistingSession ?? (() => ({ ok: true, binding: dashboard.bindings[0], session: { id: "session", shortId: "session" } })),
    setChannelGroupEnabled: overrides.setChannelGroupEnabled ?? (async (channelId: string, enabled: boolean) => {
      const channel = dashboard.channels.find((item) => item.record.id === channelId);
      if (!channel) return undefined;
      channel.record.capabilityOverrides = {
        ...channel.record.capabilityOverrides,
        group: enabled,
      };
      channel.capabilities.group = enabled;
      return channel;
    }),
    listWeixinPrimaryChoices: overrides.listWeixinPrimaryChoices ?? (() => ({ selectable: [], unavailable: [] })),
    setWeixinPrimaryNew: overrides.setWeixinPrimaryNew ?? (() => ({ ok: true, message: "已设置：收到第一条微信私聊后创建新 session。" })),
    setWeixinPrimaryNone: () => ({ ok: true, message: "已设置：暂不绑定，首条消息自动创建。" }),
    setWeixinPrimaryExisting: () => ({ ok: true, message: "已设置微信主聊天绑定。" }),
    formatRunPolicy: () => "审批模式（workspace-write 沙箱）",
    getCurrentProcessWorkdir: () => "/terminal/repo",
    setDefaultWorkdir: (input?: string, options?: { createIfMissing?: boolean }) => {
      const cwd = input?.trim() || "/terminal/repo";
      if (cwd === "/missing/repo" && !options?.createIfMissing) {
        return { ok: false, reason: "missing", cwd, message: "工作目录不存在: /missing/repo。确认后会创建这个目录。" };
      }
      dashboard.startup.cwd = cwd;
      return { ok: true, cwd, created: Boolean(options?.createIfMissing), message: `已设置新 session 工作目录：${cwd}` };
    },
    startConfirmationSummary: () => [
      "即将启动",
      "",
      "渠道",
      "- 飞书 / default: 已连接",
      "",
      "聊天绑定",
      "- 新聊天策略: 首条消息自动创建新 session",
      "- 待生效绑定: 1",
      "",
      "权限",
      "- 新 session 默认权限: 审批模式（workspace-write 沙箱）",
      "",
      "上下文刷新",
      "- 默认策略: 关闭；没有单独规则的聊天会继承当前全局默认，发送前不检测当前 session",
      "",
      "运行",
      "- 新 session 工作目录: /repo",
    ],
    getContextRefreshDefaults: () => dashboard.contextRefreshDefault,
    setContextRefreshDefaults: (policy: ContextRefreshPolicy) => {
      dashboard.contextRefreshDefault = policy;
      return policy;
    },
    getRouteContextRefreshPolicy: () => undefined,
    getRouteContextRefreshEffectivePolicy: () => ({ policy: dashboard.contextRefreshDefault, source: "global" }),
    setRouteContextRefreshPolicy: (_routeKey: string, policy: ContextRefreshPolicy) => ({ policy, source: "route" }),
    clearRouteContextRefreshPolicy: () => ({ policy: dashboard.contextRefreshDefault, source: "global" }),
    formatContextRefreshPolicy: (policy: ContextRefreshPolicy | undefined) => policy?.mode === "reload" ? "检测并刷新" : policy?.mode === "detect" ? "检测提醒" : "关闭",
    formatContextRefreshEffectivePolicy: (effective: ContextRefreshEffectivePolicy) => `${effective.policy.mode}`,
  } as unknown as LauncherActions;
}

function cloneDashboardForRender(dashboard: LauncherDashboard): LauncherDashboard {
  return {
    ...dashboard,
    channels: dashboard.channels.map((channel) => ({
      ...channel,
      record: {
        ...channel.record,
        capabilityOverrides: channel.record.capabilityOverrides
          ? { ...channel.record.capabilityOverrides }
          : undefined,
      },
      status: { ...channel.status },
      capabilities: { ...channel.capabilities },
    })),
  };
}

function dashboardFixture(): LauncherDashboard {
  const dashboard: LauncherDashboard = {
    channels: [{
      record: {
        id: "feishu-default",
        type: "feishu",
        enabled: true,
        stateDir: "state/channels/feishu/feishu-default",
        defaultAccountId: "default",
        credentialSource: "interactive",
        createdAt: "2026-05-16T00:00:00.000Z",
        updatedAt: "2026-05-16T00:00:00.000Z",
      },
      status: {
        channelId: "feishu-default",
        state: "connected",
        account: "default",
      },
      capabilities: {
        text: true,
        media: false,
        typing: true,
        direct: true,
        group: false,
        thread: false,
        login: "none",
        messageUpdate: false,
        streamingHint: true,
      },
    }],
    bindings: [{
      route: {
        routeKey: "feishu-default:default:direct:oc_abc",
        channelId: "feishu-default",
        channelType: "feishu",
        accountId: "default",
        conversationKind: "direct",
        conversationId: "oc_abc",
        identity: {
          lastSenderDisplayName: "张三",
        },
        createdAt: "2026-05-16T00:00:00.000Z",
        updatedAt: "2026-05-16T00:00:00.000Z",
      },
      label: "飞书 / default / oc_abc",
      trusted: true,
    }, {
      route: {
        routeKey: "feishu-default:default:direct:oc_pending",
        channelId: "feishu-default",
        channelType: "feishu",
        accountId: "default",
        conversationKind: "direct",
        conversationId: "oc_pending",
        identity: {
          lastSenderDisplayName: "李四",
        },
        lastSeenAt: "2026-05-17T00:00:00.000Z",
        createdAt: "2026-05-17T00:00:00.000Z",
        updatedAt: "2026-05-17T00:00:00.000Z",
      },
      label: "飞书 / default / oc_pending",
      trusted: false,
    }],
    pendingBindings: [{
      id: "weixin-primary-weixin-wx-main-wx-main",
      channelId: "weixin-wx-main",
      accountId: "wx-main",
      conversationKind: "direct",
      label: "微信 / wx-main / 主聊天",
      binding: { type: "existing", sessionId: "019e3024-session" },
      createdAt: "2026-05-16T00:00:00.000Z",
      updatedAt: "2026-05-16T00:00:00.000Z",
    }],
    routes: {
      known: 2,
      bound: 0,
      pending: 0,
      unboundPolicy: "auto_new",
    },
    contextRefreshDefault: { mode: "off" },
    startup: {
      adapterMode: "app-server",
      cwd: "/repo",
      policy: {
        permissionMode: "approval",
        sandbox: "workspace-write",
      },
      codexStatus: codexStatusFixture(),
    },
    pairing: {
      trusted: 1,
      pending: 1,
      routes: [],
    },
    canStart: {
      ok: true,
      channels: [],
      message: "可以启动服务。",
    },
  };
  dashboard.canStart = {
    ok: true,
    channels: dashboard.channels,
    message: "可以启动服务。",
  };
  dashboard.pairing.routes = dashboard.bindings.map((binding) => ({
    route: binding.route,
    label: binding.label,
    trusted: binding.trusted !== false,
    trustedRecord: binding.trusted === false ? undefined : {
      routeKey: binding.route.routeKey,
      channelId: binding.route.channelId,
      accountId: binding.route.accountId,
      conversationKind: binding.route.conversationKind,
      conversationId: binding.route.conversationId,
      displayName: binding.route.displayName,
      trustedAt: "2026-05-16T00:00:00.000Z",
      trustedBySenderId: "ou_abc",
      trustedBySenderDisplayName: "张三",
      trustMethod: "pairing_code" as const,
      lastSeenAt: binding.route.lastSeenAt,
      createdAt: "2026-05-16T00:00:00.000Z",
      updatedAt: "2026-05-16T00:00:00.000Z",
    },
    activeSession: binding.activeSession,
  })).sort((left, right) => Number(left.trusted) - Number(right.trusted));
  return dashboard;
}

function codexStatusFixture(): LauncherDashboard["startup"]["codexStatus"] {
  return {
    available: true,
    codexBin: "/usr/local/bin/codex",
    requestedCodexBin: "codex",
    codexBinSource: "path",
    platform: "darwin",
    arch: "arm64",
    version: "codex-cli 0.130.0",
    command: {
      command: "/usr/local/bin/codex",
      requested: "codex",
      source: "path",
      platform: "darwin",
      arch: "arm64",
      pathResolved: true,
    },
  };
}

function emptyDashboardFixture(): LauncherDashboard {
  return {
    ...dashboardFixture(),
    channels: [],
    bindings: [],
    pendingBindings: [],
    routes: {
      known: 0,
      bound: 0,
      pending: 0,
      unboundPolicy: "auto_new",
    },
    pairing: {
      trusted: 0,
      pending: 0,
      routes: [],
    },
    canStart: {
      ok: false,
      reason: "no_enabled_channels",
      message: "还没有启用的渠道。请先添加或启用微信账号、飞书机器人。",
    },
  };
}

async function waitForInk(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

type View = ReturnType<typeof render>;

async function resize(view: View, columns: number, rows: number): Promise<void> {
  setWindowSize(view, columns, rows);
  await waitForInk();
}

function assertFits(view: View, columns: number, rows: number): void {
  const lines = cleanFrame(view).split("\n");
  assert.ok(lines.length <= rows, `${lines.length} rows exceed ${rows}${"\n"}${cleanFrame(view)}`);
  for (const line of lines) assert.ok(displayWidth(line) <= columns, line);
}

async function press(view: View, ...keys: string[]): Promise<void> {
  for (const key of keys) {
    view.stdin.write(key);
    await waitForInk();
  }
}

test("TUI cell layout preserves combining characters, Chinese and joined emoji", () => {
  assert.equal(truncate("开发👩🏽‍💻计划", 7), "开发👩🏽‍💻…");
  assert.equal(truncate("开发👩🏽‍💻计划", 7, true), "…👩🏽‍💻计划");
  assert.equal(dropLastCharacter("e\u0301👩🏽‍💻"), "e\u0301");
  assert.deepEqual(wrapCells("\u001b[31m开发👩🏽‍💻e\u0301\n\n尾", 4), ["开发", "👩🏽‍💻e\u0301", "", "尾"]);
});

test("log cell widths and line breaks match grapheme layout for simple and mixed scripts", () => {
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const text of ["", "英文ABC 123，测试。", "ＡＢＣ　！", "a".repeat(255), "中文".repeat(115),
    "A\u0301一1️⃣👨‍👩‍👧‍👦", "ｶﾞかなかな𠀀", "中文\n\n结束\n", "a\u200db"]) {
    assert.equal(displayWidth(text), stringWidth(text));
    for (const width of [1, 2, 5, 16, 32, 95]) {
      const expected: string[] = [];
      for (const line of text.split("\n")) {
        let current = "";
        let used = 0;
        for (const { segment } of segments.segment(line)) {
          const size = stringWidth(segment);
          if (used && used + size > width) {
            expected.push(current);
            current = "";
            used = 0;
          }
          current += segment;
          used += size;
        }
        expected.push(current);
      }
      assert.deepEqual(wrapCells(text, width), expected);
    }
  }
});

test("TUI adapts to resize and explains the effective refresh policy in scrollable status", async () => {
  const dashboard = dashboardFixture();
  dashboard.startup.cwd = "/repo/" + "很长的目录👩🏽‍💻".repeat(10);
  const view = render(<ChatCodexTui actions={mockActions(dashboard)} onDone={() => {}} />);
  await waitForInk();
  for (const [width, height] of [[80, 24], [60, 18], [42, 14], [118, 30]]) {
    await resize(view, width, height);
    assertFits(view, width, height);
    assert.match(cleanFrame(view), /❯ 9\. 启动服务/);
  }
  await press(view, "s");
  assert.match(cleanFrame(view), /没有单独规则的聊天会继承当前全局默认/);
  assert.match(cleanFrame(view), /发送前不检测当前 session/);
  await resize(view, 60, 18);
  await press(view, "\u001b[F");
  assertFits(view, 60, 18);
  assert.match(cleanFrame(view), /主要能力/);
  await press(view, "\u001b[H");
  assert.match(cleanFrame(view), /darwin arm64/);
  view.unmount();
});

test("TUI returns to the selected row after help, details and refresh", async () => {
  const view = render(<ChatCodexTui actions={mockActions(dashboardFixture())} onDone={() => {}} />);
  await waitForInk();
  await press(view, "t", "/", "飞书", "\r", "j", "?", "\u001b");
  assert.match(cleanFrame(view), /❯ 2\. 已信任/);
  await press(view, "\r", "\u001b");
  assert.match(cleanFrame(view), /❯ 2\. 已信任/);
  await press(view, "\u001b", "\u001b", "b", "j", "r");
  assert.match(cleanFrame(view), /❯ 2\./);
  await press(view, "k");
  assert.match(cleanFrame(view), /❯ 1\./);
  view.unmount();
});

test("TUI filters chats and sessions without firing shortcuts or re-reading choices per key", async () => {
  const dashboard = dashboardFixture();
  let reads = 0;
  let bound: string | undefined;
  const view = render(<ChatCodexTui actions={mockActions(dashboard, {
    listSessionChoices: () => {
      reads++;
      return { selectable: [
        { id: "old", shortId: "old", title: "历史" },
        { id: "correct", shortId: "new", title: "项目 q1" },
      ], unavailable: [] };
    },
    bindExistingSession: (_, sessionId) => {
      bound = sessionId;
      return { ok: true, session: { id: sessionId, shortId: sessionId } };
    },
  })} onDone={() => {}} />);
  await waitForInk();
  await press(view, "b", "/", "微信", "\r");
  assert.match(cleanFrame(view), /1 条/);
  assert.doesNotMatch(cleanFrame(view), /oc_abc/);
  await press(view, "\u001b", "\r", "\r", "/", "项目 ", "q", "1", "\r");
  assert.equal(reads, 1);
  assert.match(cleanFrame(view), /1\. 可用\s+项目 q1/);
  assert.equal(bound, undefined);
  await press(view, "1");
  assert.equal(bound, "correct");
  view.unmount();
});

test("TUI missing directory prompts before creating and keeps typed path after cancelling", async () => {
  const dashboard = dashboardFixture();
  const view = render(<ChatCodexTui actions={mockActions(dashboard)} onDone={() => {}} />);
  await waitForInk();
  await press(view, "d", "m", "/missing/repo", "\r");
  assert.match(cleanFrame(view), /确认操作/);
  assert.equal(dashboard.startup.cwd, "/repo");
  await press(view, "n");
  assert.match(cleanFrame(view), /输入工作目录/);
  assert.match(cleanFrame(view), /missing\/repo/);
  await press(view, "\r", "y");
  assert.equal(dashboard.startup.cwd, "/missing/repo");
  view.unmount();
});

test("TUI blocks starting when a refresh invalidates the confirmation", async () => {
  const dashboard = dashboardFixture();
  let started = false;
  const view = render(<ChatCodexTui actions={mockActions(dashboard)} onDone={(result) => { started = result.start; }} />);
  await waitForInk();
  await press(view, "\r");
  dashboard.canStart = emptyDashboardFixture().canStart;
  await press(view, "r", "\r");
  assert.equal(started, false);
  assert.match(cleanFrame(view), /管理渠道/);
  view.unmount();
});

function renderRuntime(store: RuntimeLogStore): View {
  return render(<RuntimeLogView store={store} summary={{
    title: "Chat-Codex 运行中", channels: ["weixin-work", "feishu-team"],
    cwd: "/repo/work", policy: { permissionMode: "approval" },
    routePolicy: "自动创建", codexStatus: codexStatusFixture(),
  }} />);
}

test("Runtime TUI keeps a stable history during rollover and resumes at the live tail", async () => {
  const store = new RuntimeLogStore();
  for (let i = 0; i < 30; i++) store.add("inbound", "微信", `历史-${i}`);
  const view = renderRuntime(store);
  await resize(view, 80, 24);
  assertFits(view, 80, 24);
  assert.equal(cleanFrame(view).match(/历史-/g)?.length, 15);
  await press(view, "\u001b[H");
  assert.match(cleanFrame(view), /历史-0/);
  for (let i = 0; i < 305; i++) store.add("outbound", "飞书", `最新-${i}`);
  await waitForInk();
  assert.match(cleanFrame(view), /历史-0/);
  assert.match(cleanFrame(view), /\+305 条新日志/);
  assert.doesNotMatch(cleanFrame(view), /最新-/);
  await press(view, "\u001b[F");
  assert.match(cleanFrame(view), /最新-304/);
  assert.match(cleanFrame(view), /实时/);
  await press(view, " ");
  store.add("warn", "飞书", "断线重连");
  await waitForInk();
  assert.match(cleanFrame(view), /暂停显示/);
  assert.doesNotMatch(cleanFrame(view), /断线重连/);
  await press(view, " ");
  assert.match(cleanFrame(view), /断线重连/);
  view.unmount();
});

test("runtime log skips live snapshots while paused and restores the latest snapshot after clear", async t => {
  const store = new RuntimeLogStore();
  store.add("progress", "wx", "before");
  const view = renderRuntime(store);
  t.after(() => view.unmount());
  await resize(view, 100, 24);
  await press(view, " ");
  const read = t.mock.method(store, "snapshot");
  for (let i = 0; i < 320; i++) store.add("progress", "wx", "row-" + i);
  await waitForInk();
  assert.equal(read.mock.callCount(), 0);
  assert.match(cleanFrame(view), /before/);
  assert.match(cleanFrame(view), /\+320 条新日志/);
  await press(view, "\u001b[F");
  assert.match(cleanFrame(view), /row-319/);
  store.clear();
  await waitForInk();
  assert.doesNotMatch(cleanFrame(view), /row-319/);
  assert.match(cleanFrame(view), /0 条日志/);
  store.add("inbound", "wx", "new tail");
  await waitForInk();
  assert.match(cleanFrame(view), /new tail/);
});

test("related log updates across microtasks share a frame and preserve every entry", async t => {
  const store = new RuntimeLogStore();
  const view = renderRuntime(store);
  t.after(() => view.unmount());
  await resize(view, 100, 24);
  const before = view.frames.length;
  store.add("inbound", "demo", "incoming-1");
  await Promise.resolve();
  store.add("system", "demo", "running-1");
  await Promise.resolve();
  store.add("outbound", "demo", "answer-1");
  await waitForInk();
  assert.equal(view.frames.length - before, 1);
  assert.match(cleanFrame(view), /incoming-1[\s\S]*running-1[\s\S]*answer-1/);
});

test("Runtime TUI filters, searches and shows service details without losing the current view", async () => {
  const store = new RuntimeLogStore();
  store.add("inbound", "微信", "收到测试");
  store.add("warn", "飞书", "重试请求");
  store.add("error", "微信", "channel 1");
  store.add("commentary", "Codex", "本地旁白");
  store.add("system", "INFO", "已连接");
  const view = renderRuntime(store);
  await resize(view, 80, 24);
  await press(view, "4");
  assert.match(cleanFrame(view), /重试请求/);
  assert.match(cleanFrame(view), /channel 1/);
  assert.doesNotMatch(cleanFrame(view), /收到测试/);
  await press(view, "/", "c", "hannel ", "1", "\r");
  assert.equal(store.snapshot().length, 5);
  assert.match(cleanFrame(view), /channel 1/);
  assert.doesNotMatch(cleanFrame(view), /重试请求/);
  assertFits(view, 80, 24);
  await press(view, "i");
  assert.match(cleanFrame(view), /已启动/);
  assert.match(cleanFrame(view), /工作目录\s+\/repo\/work/);
  assert.match(cleanFrame(view), /darwin arm64/);
  assert.match(cleanFrame(view), /审批模式/);
  await press(view, "\u001b");
  assert.match(cleanFrame(view), /1 条日志/);
  await press(view, "\u001b", "\t");
  assert.match(cleanFrame(view), /已连接/);
  assert.doesNotMatch(cleanFrame(view), /重试请求/);
  await press(view, "3");
  assert.match(cleanFrame(view), /本地旁白/);
  await press(view, "2");
  assert.match(cleanFrame(view), /收到测试/);
  await press(view, "?", "\u001b", "1");
  assert.match(cleanFrame(view), /5 条日志/);
  view.unmount();
});

test("Runtime TUI wraps long sources and keeps the full message tail on resize", async () => {
  const store = new RuntimeLogStore();
  store.add("inbound", "微信" + "私聊标识".repeat(20), "👩🏽‍💻任务\n" + "中".repeat(120) + "\nlong-log-tail");
  const view = renderRuntime(store);
  for (const [columns, rows] of [[100, 24], [60, 18], [40, 14]]) {
    await resize(view, columns, rows);
    assertFits(view, columns, rows);
    assert.match(cleanFrame(view), /long-log-tail/);
    await press(view, "\u001b[H");
    assert.match(cleanFrame(view), /收到\s+微信/);
    await press(view, "\u001b[F");
  }
  view.unmount();
});


test("TUI palette honors NO_COLOR and terminals reporting a light background", () => {
  assert.ok(Object.values(tuiTheme({ NO_COLOR: "1" })).every((value) => !value));
  assert.notEqual(tuiTheme({ COLORFGBG: "0;15" }).brand, tuiTheme({ COLORFGBG: "15;0" }).brand);
});

test("TUI preserves every Weixin QR row or offers a complete fallback when too small", async () => {
  const actions = mockActions(emptyDashboardFixture());
  const original = await actions.startWeixinLogin();
  const rows = Array.from({ length: 21 }, (_, i) => "█".repeat(36) + String(i).padStart(2, "0"));
  actions.startWeixinLogin = async () => ({ ...original, qrCode: rows.join("\n") + "\n" });
  const view = render(<ChatCodexTui actions={actions} onDone={() => {}} />);
  await resize(view, 80, 24);
  await press(view, "w");
  assertFits(view, 80, 24);
  for (const row of rows) assert.ok(cleanFrame(view).includes(row));
  await resize(view, 50, 18);
  assertFits(view, 50, 18);
  assert.match(cleanFrame(view), /请放大终端/);
  assert.match(cleanFrame(view), /完整备用链接/);
  assert.doesNotMatch(cleanFrame(view), /██/);
  view.unmount();
});

test("runtime reminder view fits narrow terminals, applies one-key actions and returns to logs", async () => {
  const actions: string[] = [];
  const view = render(
    <RuntimeLogView
      store={new RuntimeLogStore()}
      summary={{
        title: "Chat-Codex 运行中",
        channels: ["weixin-demo"],
        cwd: "/repo",
        policy: { permissionMode: "approval" },
        routePolicy: "auto",
        reminders: {
          history: () => ({ rows: [], more: false }),
          list: () => [
            {
              id: "a",
              ref: "T-a",
              routeKey: "weixin:main:direct:peer",
              platform: "weixin",
              chat: "个人",
              kind: "direct",
              rule: "每天 09:00",
              zone: "Asia/Shanghai",
              revision: 2,
              title: "交周报🌦️".repeat(12),
              channel: "微信 · 个人",
              status: "active",
              next: "2026-12-15 09:00 Asia/Shanghai",
              last: "送达待核实",
              retry: "run-1",
            },
          ],
          apply: (item, action) => {
            actions.push(item.id + action);
            return "已安排补发";
          },
        },
      }}
    />,
  );
  await resize(view, 42, 15);
  await press(view, "t");
  assert.match(cleanFrame(view), /交周报/);
  assertFits(view, 42, 15);
  assert.match(cleanFrame(view), /可能重复/);
  await press(view, "p");
  assert.deepEqual(actions, ["apause"]);
  assert.doesNotMatch(cleanFrame(view), /Enter 确认/);
  await press(view, "f");
  await press(view, "x");
  assert.deepEqual(actions, ["apause", "aretry", "acancel"]);
  await press(view, "\u001B");
  assert.match(cleanFrame(view), /实时/);
  view.unmount();
});

function reminderMenuFixture() {
  const rows: import("../../src/reminders/panel.js").LocalReminder[] = Array.from({ length: 12 }, (_, n) => ({
    id: "job" + n, ref: "T-abcdef" + n, title: n === 0 ? "整理项目日报" : n === 1 ? "研发组周会" : "提醒 " + n,
    platform: n === 1 ? "feishu" : "weixin", channel: n === 1 ? "fs" : "wx",
    chat: n === 1 ? "研发组" : n === 0 || n === 3 ? "小黄" : "其他联系人",
    routeKey: n === 1 ? "fs:bot:group:dev" : "wx:bot:direct:" + (n === 3 ? 0 : n),
    kind: n === 1 ? "group" : "direct", status: n === 1 ? "paused" : "active",
    revision: 1, rule: "每周二 09:00", zone: "Asia/Shanghai", next: "2027-01-12 09:00:00 Asia/Shanghai",
    last: "平台已受理", skipDue: n === 1 ? undefined : 100, condition: "仅在变更时通知",
  }));
  const actions = mockActions(dashboardFixture());
  const called: string[] = [];
  actions.reminderPanel = () => ({
    list: () => rows.slice(),
    history: (id, page) => ({
      rows: [{ due: "2027-01-05 09:00:00", dispatched: "2027-01-05 09:00:01", result: id + " 记录 " + page }],
      more: page === 0,
    }),
    apply: (item, action) => {
      called.push(item.id + ":" + action);
      if (action === "cancel" || action === "undo") {
        const pos = rows.findIndex(j => j.id === item.id);
        rows[pos] = { ...item, status: action === "cancel" ? "cancelled" : "active",
          undo: action === "cancel", skipDue: action === "cancel" ? undefined : 100 };
        return action === "cancel" ? "已取消" : "已撤销取消";
      }
      return "已跳过一次";
    },
  });
  const view = render(<ChatCodexTui actions={actions} onDone={() => { throw new Error("should stay in launcher"); }} />);
  return { view, rows, called };
}

test("TUI home opens schedules by key or menu, preserving pairing, launch and focused search shortcuts", async () => {
  const {view, called} = reminderMenuFixture();
  await resize(view, 100, 26);
  assert.match(cleanFrame(view), /4\. 定时任务/);
  await press(view, "m");
  assert.match(cleanFrame(view), /本机管理/);
  await press(view, "\u001b[C");
  assert.match(cleanFrame(view), /整理项目日报/);
  assert.doesNotMatch(cleanFrame(view), /研发组周会/);
  await press(view, "c");
  assert.match(cleanFrame(view), /1 \/ 2/);
  assert.doesNotMatch(cleanFrame(view), /其他联系人/);
  await press(view, "0", "\t", "\t");
  assert.match(cleanFrame(view), /研发组周会/);
  assert.doesNotMatch(cleanFrame(view), /整理项目日报/);
  await press(view, "0", "/", "x", "s", "f", "p", "q");
  assert.match(cleanFrame(view), /没有匹配的任务/);
  assert.deepEqual(called, []);
  await press(view, "\u001b", "/", "研发组", "\r");
  assert.match(cleanFrame(view), /研发组周会/);
  await press(view, "\u001b", "\u001b", "t");
  assert.match(cleanFrame(view), /配对管理/);
  await press(view, "\u001b", "4", "s", "x");
  assert.deepEqual(called, ["job0:skip", "job0:cancel"]);
  assert.match(cleanFrame(view), /5 分钟内可按 u 撤销/);
  await press(view, "u", "q", "9");
  assert.deepEqual(called, ["job0:skip", "job0:cancel", "job0:undo"]);
  assert.match(cleanFrame(view), /确认配置/);
  view.unmount();
});

test("TUI schedule details preserve long text and allow paging through history without mutating tasks", async () => {
  const {view, rows, called} = reminderMenuFixture();
  rows[0].title = "检查状态👩🏽‍💻".repeat(36) + "末尾标记";
  await resize(view, 100, 24);
  await press(view, "m");
  for (const [width, height] of [[118, 30], [92, 19], [80, 22], [60, 18], [42, 14], [38, 12]]) {
    await resize(view, width, height);
    assertFits(view, width, height);
  }
  await press(view, "\r");
  assert.match(cleanFrame(view), /任务详情/);
  assertFits(view, 38, 12);
  await resize(view, 90, 30);
  assert.match(cleanFrame(view), /末尾标记/);
  assert.match(cleanFrame(view), /仅在变更时通知/);
  await press(view, "h");
  assert.match(cleanFrame(view), /实际投递/);
  assert.match(cleanFrame(view), /job0 记录 0/);
  await press(view, "\u001b[C");
  assert.match(cleanFrame(view), /job0 记录 1/);
  await press(view, "\u001b[D", "\u001b");
  assert.match(cleanFrame(view), /任务详情/);
  await press(view, "\u001b", "?");
  assert.match(cleanFrame(view), /操作立即生效/);
  await press(view, "x", "p", "s", "\u001b", "\u001b");
  assert.deepEqual(called, []);
  assert.match(cleanFrame(view), /管理渠道/);
  view.unmount();
});

test("TUI schedule menu stays usable when no channels exist or the local store cannot open", async () => {
  const actions = mockActions(emptyDashboardFixture());
  let failed = true;
  actions.reminderPanel = () => ({
    list: () => { if (failed) throw new Error("sensitive path"); return []; },
    history: () => ({rows: [], more: false}), apply: () => "unreachable",
  });
  const view = render(<ChatCodexTui actions={actions} onDone={() => {}} />);
  await resize(view, 72, 22);
  await press(view, "m");
  assert.match(cleanFrame(view), /读取失败/);
  assert.doesNotMatch(cleanFrame(view), /sensitive path/);
  failed = false;
  await press(view, "r");
  assert.match(cleanFrame(view), /三分钟后提醒我喝水/);
  await press(view, "\u001b");
  assert.match(cleanFrame(view), /添加微信账号/);
  view.unmount();
});
