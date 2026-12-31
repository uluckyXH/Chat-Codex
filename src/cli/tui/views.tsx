import React from "react";
import { Box, Text, useWindowSize } from "ink";
import { PasswordInput, TextInput } from "@inkjs/ui";
import type { CodexRunPolicy } from "../../codex/codex-cli.js";
import { formatCodexCommandSource, formatCodexPlatform } from "../../codex/codex-process.js";
import { formatContextRefreshDefaultPolicyForUser } from "../../context-refresh/types.js";
import type { ChannelInstanceRecord, PendingBindingRecord } from "../../state/persistent-state-types.js";
export { HomeView } from "./dashboard.js";
import type { BindingSummary, SessionChoices } from "../actions/binding-actions.js";
import { formatSessionActiveTime } from "../actions/binding-actions.js";
import { channelDisplayName, isChannelGroupReceiveEnabled, formatFullDateTime, formatManagedChannelLabel, formatShortDateTime } from "../actions/channel-actions.js";
import type { LauncherDashboard, PairingDashboardSummary, PairingRouteSummary, StartValidation } from "../actions/launcher-actions.js";
import { formatChannelStatusDetails } from "../serve-wizard.js";
import type { ContextRefreshTarget, PermissionTarget, Screen, SessionTarget } from "./types.js";
import { displayWidth, wrapCells } from "./cells.js";
import { Details, type DetailRow } from "./details.js";
import { sessionPage } from "./session-pagination.js";
import {
  channelStatus,
  formatPermission,
  formatSession,
  formatSessionWithActivity,
  Frame,
  KeyValue,
  ListRow,
  Muted,
  ScrollHint,
  Section,
  SessionRow,
  THEME,
  truncate,
  useViewportRows,
  visibleWindow,
} from "./ui-components.js";

export function ChannelsView({ channels, selected, channelCursor = 0 }: { channels: LauncherDashboard["channels"]; selected: number; channelCursor?: number }): React.JSX.Element {
  const channelViewport = useViewportRows(16);
  if (channels.length === 0) {
    const actions = [
      ["1. 添加微信账号", "扫码登录微信"],
      ["2. 添加飞书机器人", "输入机器人凭证"],
    ];
    return (
      <Frame title="管理渠道" subtitle="添加第一个渠道">
        <Muted text="暂无渠道。请先添加微信账号或飞书机器人。" />
        <Section title="操作">
          {actions.map(([label, value], index) => <ListRow key={label} active={selected === index} left={label} right={value} />)}
        </Section>
      </Frame>
    );
  }
  const actionOffset = channels.length;
  const targetChannel = channels[Math.min(channelCursor, channels.length - 1)];
  const targetName = targetChannel ? formatManagedChannelLabel(targetChannel) : "未选择";
  const actions = [
    ["添加微信账号", "扫码登录微信"],
    ["添加飞书机器人", "输入凭证并校验连通性"],
    ["修改选中渠道备注", "只修改展示名称"],
    [targetChannel?.record.enabled ? "停用选中渠道" : "启用选中渠道", "保留聊天绑定"],
    ["删除选中渠道", "移除配置、聊天记录和绑定占用"],
    ["查看选中渠道详情", "登录状态与渠道设置"],
    ["返回首页", "回到启动页"],
  ];
  const channelSelected = selected < actionOffset ? selected : channelCursor;
  const cw = visibleWindow(channels, channelSelected, channelViewport);
  return (
    <Frame title="管理渠道" subtitle={`${channels.filter((c) => c.record.enabled).length}/${channels.length} 已启用`}>
      <Section title="已配置渠道">
        <ScrollHint above={cw.above} below={0} />
        {cw.slice.map((channel, i) => {
          const index = cw.startIndex + i;
          return (
            <ListRow
              key={channel.record.id}
              active={selected === index}
              left={`${index + 1}. ${formatManagedChannelLabel(channel)}`}
              right={`${channel.record.enabled ? "已启用" : "已停用"}   ${channelStatus(channel.status.state)}   添加 ${formatShortDateTime(channel.record.createdAt)}`}
              tone={channel.status.state === "connected" ? "success" : channel.status.state === "failed" ? "danger" : channel.status.state === "login_required" ? "warning" : undefined}
            />
          );
        })}
        <ScrollHint above={0} below={cw.below} />
      </Section>
      <Section title={`操作   ·   ${targetName}`}>
        {actions.map(([label, value], index) => (
          <ListRow
            key={label}
            active={selected === actionOffset + index}
            left={`${actionOffset + index + 1}. ${label}`}
            right={value}
            tone={label === "删除选中渠道" ? "danger" : undefined}
          />
        ))}
      </Section>
    </Frame>
  );
}

export function ChannelDetailView({ channel, selected }: { channel?: LauncherDashboard["channels"][number]; selected: number }): React.JSX.Element {
  const { rows } = useWindowSize();
  if (!channel) return <Frame title="渠道详情"><Muted text="这个渠道已经不存在。" /></Frame>;
  const group = channel.record.type === "feishu" || channel.record.type === "lark";
  const items = channel.record.type === "weixin"
    ? ["设置微信主聊天绑定", "修改备注", channel.record.enabled ? "停用这个渠道" : "启用这个渠道", "删除这个渠道", "状态详情"]
    : [
        "输入/更新本进程凭证",
        "修改备注",
        channel.record.enabled ? "停用这个渠道" : "启用这个渠道",
        "删除这个渠道",
        "状态详情",
        ...(group ? [isChannelGroupReceiveEnabled(channel.record) ? "关闭群聊接收" : "开启群聊接收"] : []),
      ];
  return (
    <Frame title="渠道详情" subtitle={formatManagedChannelLabel(channel)}>
      <Section title="渠道信息">
        <KeyValue label="备注" value={channel.record.displayName ?? "未设置"} />
        <KeyValue label="账号标识" value={channel.status.account ?? channel.record.defaultAccountId ?? "default"} />
        <KeyValue label="实例" value={channel.record.id} />
        <KeyValue label="状态" value={`${channel.record.enabled ? "已启用" : "已停用"}   ${channelStatus(channel.status.state)}`} />
        {group ? <KeyValue label="接收范围" value={isChannelGroupReceiveEnabled(channel.record) ? "私聊 + 群聊 @机器人" : "仅私聊"} /> : null}
        {rows >= 21 ? <KeyValue label="添加时间" value={formatFullDateTime(channel.record.createdAt)} /> : null}
        {rows >= 21 ? <KeyValue label="更新时间" value={formatFullDateTime(channel.record.updatedAt)} /> : null}
        {channel.status.lastError ? <KeyValue label="最近错误" value={channel.status.lastError} /> : null}
      </Section>
      <Section title="操作">
        {items.map((item, index) => (
          <ListRow
            key={item}
            active={selected === index}
            left={`${index + 1}. ${item}`}
            right={[group ? "c" : "b", "", "e", "", "", "g"][index]}
            tone={item.startsWith("删除") ? "danger" : undefined}
          />
        ))}
      </Section>
    </Frame>
  );
}

export function ChannelRenameView({ channel, value, onChange, onSubmit }: { channel?: LauncherDashboard["channels"][number]; value: string; onChange(value: string): void; onSubmit(value: string): void | Promise<void> }): React.JSX.Element {
  return (
    <Frame title="修改渠道备注">
      {channel ? (
        <>
          <KeyValue label="渠道" value={formatManagedChannelLabel(channel)} />
          <KeyValue label="账号标识" value={channel.status.account ?? channel.record.defaultAccountId ?? "default"} />
          <Muted text="备注只影响展示，不改变渠道实例、账号标识或聊天绑定。" />
          <Box marginTop={1}>
            <Text>备注: </Text>
            <TextInput defaultValue={value} placeholder={channelDisplayName(channel.record, channel.status)} onChange={onChange} onSubmit={onSubmit} />
          </Box>
        </>
      ) : <Muted text="这个渠道已经不存在。" />}
    </Frame>
  );
}

export function AddWeixinView({ screen, loading }: { screen: Extract<Screen, { name: "addWeixin" }>; loading: boolean }): React.JSX.Element {
  const { columns, rows } = useWindowSize();
  const login = screen.login;
  if (!login) return (
    <Frame title="添加微信账号">
      <Muted text={loading ? "正在发起扫码登录…" : "二维码未显示。按 Enter 重试，或按 Esc 返回。"} />
    </Frame>
  );
  const code = login.qrCode?.replace(/\n$/, "").split("\n") ?? [];
  const width = Math.max(0, ...code.map((line) => displayWidth(line)));
  const link = login.fallbackLink ?? "";
  const prompt = "请使用微信扫码，并在手机上确认。TUI 会每 5 秒自动检查登录结果。";
  const instructions = (space: number) => (
    <Box flexDirection="column" width={space}>
      <Text>{prompt}</Text>
      {link ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={THEME.inbound}>完整备用链接</Text>
          <Text>{link}</Text>
          <Muted text="按 c 可复制完整链接。" />
        </Box>
      ) : null}
    </Box>
  );
  const qr = <Box flexDirection="column" width={width}>{code.map((line, i) => <Text key={i}>{line}</Text>)}</Box>;
  const fits = width <= columns && code.length <= rows - 2;
  if (code.length && fits) {
    const inner = columns - 4;
    const extra = wrapCells(link, inner).length + wrapCells(prompt, inner).length + 9;
    if (width > inner || code.length + extra > rows) {
      // A line break inside the QR invalidates the code. Give it priority over
      // chrome, using the adjacent space for instructions when available.
      const spare = columns - width - 3;
      return (
        <Box columnGap={3}>
          {qr}
          {spare >= 26 ? (
            <Box flexDirection="column" width={spare}>
              <Text bold color={THEME.brand}>添加微信账号</Text>
              {instructions(spare)}
            </Box>
          ) : null}
        </Box>
      );
    }
  }
  return (
    <Frame title="添加微信账号" subtitle="等待扫码">
      {code.length && fits ? qr : <Text color={THEME.warning}>{code.length
        ? `完整二维码需要 ${width} 列、${code.length + 2} 行。请放大终端或使用备用链接。`
        : "二维码渲染失败，请使用备用链接。"}</Text>}
      {instructions(Math.max(2, columns - 4))}
    </Frame>
  );
}

export function AddFeishuView({ screen, onSubmit }: { screen: Extract<Screen, { name: "addFeishu" }>; onSubmit(value: string): void | Promise<void> }): React.JSX.Element {
  const label = feishuStepLabel(screen.step);
  const steps = ["appId", "appSecret", "accountId"];
  const current = steps.indexOf(screen.step);
  return (
    <Frame title="添加飞书机器人" subtitle={`第 ${current + 1} / 3 步`}>
      <Box marginY={1} columnGap={2}>
        {["App ID", "App Secret", "账号标识"].map((text, index) => (
          <Text key={text} bold={index === current} color={index < current ? THEME.success : index === current ? THEME.brand : THEME.muted}>
            {index < current ? "✓" : index + 1} {text}
          </Text>
        ))}
      </Box>
      <Muted text={[
        "从飞书开发者后台的「凭证与基础信息」复制 App ID。",
        "输入同一应用的 App Secret，输入内容将被隐藏。",
        "用账号标识区分本机的多个机器人。按 Enter 验证连接并保存。",
      ][current]} />
      <Box marginTop={1} key={screen.step}>
        <Text color={THEME.inbound}>{label}  › </Text>
        {screen.step === "appSecret"
          ? <PasswordInput placeholder="输入 App Secret" onSubmit={onSubmit} />
          : <TextInput placeholder={screen.step === "appId" ? "cli_…" : "例如 work"} onSubmit={onSubmit} />}
      </Box>
    </Frame>
  );
}

export function WeixinBindingView({ channel, choices, selected, page }: { channel?: ChannelInstanceRecord; choices?: SessionChoices; selected: number; page: number }): React.JSX.Element {
  const selectable = choices?.selectable ?? [];
  const pageData = sessionPage(selectable, page);
  const actionOffset = pageData.items.length;
  const limit = useViewportRows(14);
  const shown = visibleWindow(pageData.items, selected, limit);
  const actions = [
    ["n. 新建 Codex session", "推荐：收到第一条微信私聊后创建"],
    ["m. 手动输入 Session ID", "绑定已有 Codex session"],
    ["0. 暂不绑定", "首条消息自动创建"],
  ];
  return (
    <Frame title="微信主聊天绑定" subtitle="0 暂不绑定">
      {channel ? <KeyValue label="渠道实例" value={channel.id} /> : <Muted text="这个微信渠道已经不存在。" />}
      {channel?.defaultAccountId ? <KeyValue label="账号" value={channel.defaultAccountId} /> : null}
      <Section title={sessionSectionTitle("可选 session", pageData.total, pageData.page, pageData.pageCount)}>
        {selectable.length ? (
          <>
            {shown.slice.map((item, i) => <SessionRow key={item.id} index={i + shown.startIndex} active={selected === i + shown.startIndex} session={item} />)}
          </>
        ) : <Muted text="暂无可选历史 session。" />}
      </Section>
      <Section title="直接操作">
        {actions.map(([label, value], index) => (
          <ListRow
            key={label}
            active={selected === actionOffset + index}
            left={label}
            right={value}
            tone={index === 0 ? "success" : undefined}
          />
        ))}
      </Section>
      <UnavailableSessions items={choices?.unavailable ?? []} limit={Math.max(0, limit - shown.slice.length)} />
    </Frame>
  );
}

export function BindingsView({ bindings, pendingBindings, selected }: { bindings: BindingSummary[]; pendingBindings: PendingBindingRecord[]; selected: number }): React.JSX.Element {
  const viewportRows = useViewportRows(8);
  const allItems = [
    ...bindings.map((b, i) => ({
      key: b.route.routeKey,
      label: `${i + 1}. ${b.label}`,
      right: b.trusted === false ? "待配对，暂不能绑定" : b.activeSession ? formatSessionWithActivity(b.activeSession) : "未绑定",
      tone: b.trusted === false ? "warning" as const : undefined,
    })),
    ...pendingBindings.map((p, i) => ({
      key: p.id,
      label: `${bindings.length + i + 1}. ${p.label ?? p.id}`,
      right: p.binding.type === "existing" ? `待生效: ${p.binding.sessionId.slice(0, 8)}` : "待生效: 新 session",
      tone: undefined,
    })),
  ];
  const bw = visibleWindow(allItems, selected, viewportRows);
  return (
    <Frame title="聊天绑定" subtitle={`${bindings.length} 个聊天   ${pendingBindings.length} 待生效`}>
      {allItems.length === 0
        ? <Muted text="暂无匹配的聊天。启动服务后，私聊或已开启接收的飞书群聊会出现在这里。" />
        : (
          <>
            <ScrollHint above={bw.above} below={0} />
            {bw.slice.map((item, i) => (
              <ListRow key={item.key} active={selected === bw.startIndex + i} left={item.label} right={item.right} tone={item.tone} />
            ))}
            <ScrollHint above={0} below={bw.below} />
          </>
        )}
    </Frame>
  );
}

export function BindingDetailView({ binding, selected, groupManagement = false }: { binding?: BindingSummary; selected: number; groupManagement?: boolean }): React.JSX.Element {
  if (!binding) return <Frame title="绑定详情"><Muted text="这个聊天记录已经不存在。" /></Frame>;
  if (binding.trusted === false) {
    return (
      <Frame title="绑定详情" subtitle="Enter 前往配对详情  Esc 返回" borderColor={THEME.warning}>
        <KeyValue label="聊天" value={binding.label} />
        <KeyValue label="配对状态" value="待配对" />
        <KeyValue label="当前 session" value={binding.activeSession ? formatSession(binding.activeSession) : "未绑定"} />
        <Section title="说明">
          <Muted text="这个聊天还没有完成 Chat-Codex 配对，暂不能绑定、切换或新建 session。" />
        </Section>
        <Section title="操作">
          <ListRow active={selected === 0} left="1. 前往配对详情" right="本机确认信任或等待聊天发送配对码" tone="warning" />
          <ListRow active={selected === 1} left="2. 返回" />
        </Section>
      </Frame>
    );
  }
  const items = [
    "选择已有 session",
    "新建并绑定 session",
    binding.activeSession ? "设置当前 session 权限" : "设置当前 session 权限（请先绑定 session）",
    "设置上下文刷新",
    binding.activeSession ? "解绑当前 session" : "解绑当前 session（当前未绑定）",
    ...(groupManagement ? ["群权限管理（管理员 / 黑名单 / 审批）"] : []),
  ];
  return (
    <Frame title="绑定详情">
      <KeyValue label="聊天" value={binding.label} />
      <KeyValue label="当前 session" value={binding.activeSession ? formatSession(binding.activeSession) : "未绑定"} />
      <KeyValue label="当前权限" value={binding.permission ? formatPermission(binding.permission) : "使用默认权限"} />
      {binding.activeSession ? <KeyValue label="最近活跃" value={formatSessionActiveTime(binding.activeSession.updatedAt, "full")} /> : null}
      {binding.activeSession?.cwd ? <KeyValue label="工作目录" value={binding.activeSession.cwd} /> : null}
      {binding.route.lastSeenAt ? <KeyValue label="最近消息" value={binding.route.lastSeenAt} /> : null}
      <Section title="操作">
        {items.map((item, index) => <ListRow key={item} active={selected === index} left={`${index + 1}. ${item}`} tone={item.startsWith("解绑") ? "warning" : undefined} />)}
      </Section>
    </Frame>
  );
}

export function ContextRefreshView({
  target,
  current,
  selected,
}: {
  target: ContextRefreshTarget;
  current: string;
  selected: number;
}): React.JSX.Element {
  const route = target.kind === "route";
  const items = route
    ? [
        ["1. 跟随全局默认", "清除当前聊天覆盖"],
        ["2. 关闭", "发送前不检测本机 Codex 历史更新"],
        ["3. 检测提醒", "发现更新只提醒，不重载"],
        ["4. 检测并刷新", "发现更新先重载当前 session 再发送"],
      ]
    : [
        ["1. 关闭", "发送前不检测本机 Codex 历史更新"],
        ["2. 检测提醒", "发现更新只提醒，不重载"],
        ["3. 检测并刷新", "发现更新先重载当前 session 再发送"],
      ];
  return (
    <Frame title={route ? "聊天上下文刷新" : "默认上下文刷新"}>
      <KeyValue label="当前" value={current} />
      <Section title="说明">
        <Muted text={route
          ? "当前聊天可以覆盖全局默认；选“跟随全局默认”会删除单独规则。检测只在这个聊天发送消息前执行。"
          : "没有单独设置上下文刷新规则的聊天会沿用此设置。只在发送前检查，不会在启动服务时刷新全部 session。"}
        />
      </Section>
      <Section title="选项">
        {items.map(([label, value], index) => (
          <ListRow key={label} active={selected === index} left={label} right={value} tone={label.includes("刷新") ? "success" : undefined} />
        ))}
      </Section>
    </Frame>
  );
}

export function PairingView({ pairing, selected }: { pairing: PairingDashboardSummary; selected: number }): React.JSX.Element {
  const viewportRows = useViewportRows(11);
  const routes = pairing.routes;
  const pw = visibleWindow(routes, selected, viewportRows);
  return (
    <Frame title="配对管理" subtitle={`已信任 ${pairing.trusted}   待配对 ${pairing.pending}`}>
      <Section title="聊天">
        {routes.length === 0 ? <Muted text="暂无匹配的聊天。请先启动服务，等待微信或飞书消息。" /> : (
          <>
            <ScrollHint above={pw.above} below={0} />
            {pw.slice.map((route, i) => {
              const index = pw.startIndex + i;
              return (
                <ListRow
                  key={route.route.routeKey}
                  active={selected === index}
                  left={`${index + 1}. ${route.trusted ? "已信任" : "待配对"}   ${route.label}`}
                  right={pairingRouteRight(route)}
                  tone={route.trusted ? "success" : "warning"}
                />
              );
            })}
            <ScrollHint above={0} below={pw.below} />
          </>
        )}
      </Section>
      <Section title="说明">
        <Muted text="配对码只在本机运行日志里显示。确认对方身份后再授予信任。" />
      </Section>
    </Frame>
  );
}

export function PairingDetailView({ pairing, selected }: { pairing?: PairingRouteSummary; selected: number }): React.JSX.Element {
  if (!pairing) return <Frame title="配对详情"><Muted text="这个聊天 route 已不存在。" /></Frame>;
  const trusted = pairing.trustedRecord;
  const items = pairing.trusted
    ? [
        "撤销信任，保留 session 绑定",
        pairing.activeSession ? "撤销信任，并解绑 session" : "撤销信任，并解绑 session（当前未绑定）",
        "返回配对管理",
      ]
    : [
        "本机确认并信任",
        "返回配对管理",
      ];
  return (
    <Frame title="配对详情" subtitle={pairing.trusted ? "已信任" : "待配对"} accent={pairing.trusted ? THEME.success : THEME.warning}>
      <KeyValue label="聊天" value={pairing.label} />
      <KeyValue label="状态" value={pairing.trusted ? "已信任" : "待配对"} />
      <KeyValue label="Route" value={pairing.route.routeKey} />
      <KeyValue label="渠道" value={`${pairing.route.channelId} / ${pairing.route.accountId}`} />
      <KeyValue label="最近活跃" value={formatFullDateTime(pairing.route.lastSeenAt ?? pairing.route.updatedAt)} />
      <KeyValue label="当前绑定" value={pairing.activeSession ? "已绑定 Codex session" : "未绑定"} />
      {pairing.activeSession ? <KeyValue label="当前 session" value={formatSession(pairing.activeSession)} /> : null}
      {pairing.activeSession ? <KeyValue label="Session ID" value={pairing.activeSession.id} /> : null}
      {pairing.activeSession?.updatedAt ? <KeyValue label="Session 活跃" value={formatSessionActiveTime(pairing.activeSession.updatedAt, "full")} /> : null}
      {pairing.activeSession?.cwd ? <KeyValue label="Session 目录" value={pairing.activeSession.cwd} /> : null}
      {trusted ? (
        <Section title="信任记录">
          <KeyValue label="信任时间" value={formatFullDateTime(trusted.trustedAt)} />
          <KeyValue label="信任方式" value={trusted.trustMethod === "manual" ? "本机手动信任" : "配对码"} />
          <KeyValue
            label="信任人"
            value={[
              trusted.trustedBySenderId,
              feishuDirectRoute(pairing.route) ? undefined : trusted.trustedBySenderDisplayName,
            ].filter(Boolean).join(" / ")}
          />
        </Section>
      ) : (
        <Section title="说明">
          <Muted text="待配对聊天不能创建、绑定或切换 Codex session；可以等待对方发送 /pair 配对码，或在本机手动确认信任。" />
        </Section>
      )}
      <Section title="操作">
        {items.map((item, index) => (
          <ListRow
            key={item}
            active={selected === index}
            left={`${index + 1}. ${item}`}
            tone={item.startsWith("撤销") ? "danger" : item.startsWith("本机") ? "warning" : undefined}
          />
        ))}
      </Section>
    </Frame>
  );
}

export function SessionSelectView({ choices, selected, binding, page }: { target: SessionTarget; choices: SessionChoices; selected: number; binding?: BindingSummary; page: number }): React.JSX.Element {
  const pageData = sessionPage(choices.selectable, page);
  const limit = useViewportRows(10);
  const shown = visibleWindow(pageData.items, selected, limit);
  return (
    <Frame title="选择 Codex session" subtitle="数字选择本页会话">
      {binding ? <KeyValue label="聊天" value={binding.label} /> : null}
      <Section title={sessionSectionTitle("可选", pageData.total, pageData.page, pageData.pageCount)}>
        {choices.selectable.length ? (
          <>
            {shown.slice.map((item, i) => <SessionRow key={item.id} index={i + shown.startIndex} active={selected === i + shown.startIndex} session={item} />)}
          </>
        ) : <Muted text="暂无可选历史 session。" />}
      </Section>
      <UnavailableSessions items={choices?.unavailable ?? []} limit={Math.max(0, limit - shown.slice.length)} />
    </Frame>
  );
}

function UnavailableSessions({ items, limit }: { items: SessionChoices["unavailable"]; limit: number }): React.JSX.Element | null {
  if (!items.length) return null;
  return (
    <Section title={`已绑定其他聊天 · ${items.length} 个不可选，按 / 筛选`}>
      {items.slice(0, limit).map((item) => <Text wrap="truncate-end" key={item.id}>已绑定到 {item.ownerLabel}    {formatSessionWithActivity(item)}</Text>)}
    </Section>
  );
}

export function ManualSessionView({ value, onChange, onSubmit }: { value: string; onChange(value: string): void; onSubmit(value: string): void | Promise<void> }): React.JSX.Element {
  return (
    <Frame title="手动输入 Session ID">
      <Text>请输入本机已有 Codex Session ID。</Text>
      <Box marginTop={1}>
        <Text>Session ID: </Text>
        <TextInput defaultValue={value} onChange={onChange} onSubmit={onSubmit} />
      </Box>
    </Frame>
  );
}

export function PermissionView({ target, startupPolicy, sessionPolicy, selected }: { target: PermissionTarget; startupPolicy: CodexRunPolicy; sessionPolicy?: CodexRunPolicy; selected: number }): React.JSX.Element {
  const current = target.kind === "default" ? startupPolicy : sessionPolicy ?? startupPolicy;
  return (
    <Frame title={target.kind === "default" ? "默认权限设置" : "当前 session 权限"} subtitle="自动审阅和完全权限需确认">
      {target.kind === "session" ? <KeyValue label="Session" value={formatSession(target.session)} /> : null}
      <KeyValue label="当前" value={formatPermission(current)} />
      <Section title="选项">
        <ListRow active={selected === 0} left="1. 审批模式（推荐）" tone="success" />
        <ListRow active={selected === 1} left="2. Approve for me（自动审阅）" tone="warning" />
        <ListRow active={selected === 2} left="3. 完全权限（高风险）" tone="danger" />
      </Section>
    </Frame>
  );
}

export function WorkdirView({ cwd, processCwd, selected }: { cwd: string; processCwd: string; selected: number }): React.JSX.Element {
  return (
    <Frame title="工作目录">
      <KeyValue label="当前新 session" value={cwd} />
      <KeyValue label="当前终端目录" value={processCwd} />
      <Section title="说明">
        <Muted text="只影响以后新建的 session；已有 session 继续使用自己的工作目录。" />
      </Section>
      <Section title="操作">
        <ListRow active={selected === 0} left="1. 使用当前终端目录" right={processCwd} />
        <ListRow active={selected === 1} left="2. 输入目录路径" right="支持绝对路径、相对路径和 ~" />
      </Section>
    </Frame>
  );
}

export function WorkdirInputView({ value, onChange, onSubmit }: { value: string; onChange(value: string): void; onSubmit(value: string): void | Promise<void> }): React.JSX.Element {
  return (
    <Frame title="输入工作目录">
      <Text>请输入以后新建 Codex session 使用的工作目录。</Text>
      <Box marginTop={1}>
        <Text>目录: </Text>
        <TextInput defaultValue={value} placeholder="./project" onChange={onChange} onSubmit={onSubmit} />
      </Box>
    </Frame>
  );
}

export function StatusView({ dashboard }: { dashboard: LauncherDashboard }): React.JSX.Element {
  const status = dashboard.startup.codexStatus;
  const rows: DetailRow[] = [
    { title: "Codex CLI" },
    { label: "平台", value: formatCodexPlatform(status) },
    { label: "状态", value: status ? (status.available ? "✓ 已找到" : "✗ 不可用") : "尚未检测" },
  ];
  if (status?.version) rows.push({ label: "版本", value: status.version });
  if (status && !status.available && status.error) rows.push({ label: "错误", value: status.error });
  if (status) rows.push({ label: "路径", value: status.codexBin }, { label: "来源", value: formatCodexCommandSource(status.codexBinSource) });
  rows.push(
    { title: "会话与聊天" },
    { label: "工作目录", value: dashboard.startup.cwd },
    { label: "默认权限", value: formatPermission(dashboard.startup.policy) },
    { label: "上下文刷新", value: formatContextRefreshDefaultPolicyForUser(dashboard.contextRefreshDefault) },
    { label: "绑定", value: `已发现 ${dashboard.routes.known}   已绑定 ${dashboard.routes.bound}   待生效 ${dashboard.routes.pending ?? 0}` },
    { label: "配对信任", value: `已信任 ${dashboard.pairing.trusted}   待配对 ${dashboard.pairing.pending}` },
  );
  if (!dashboard.channels.length) rows.push({ label: "渠道", value: "暂无渠道" });
  for (const channel of dashboard.channels) {
    rows.push(
      { title: formatManagedChannelLabel(channel) },
      { label: "添加时间", value: formatFullDateTime(channel.record.createdAt) },
      { label: "更新时间", value: formatFullDateTime(channel.record.updatedAt) },
      { label: "", value: formatChannelStatusDetails(channel.status, channel.capabilities) },
    );
  }
  return <Details title="状态详情" subtitle="服务未启动" rows={rows} />;
}

export function StartConfirmView({ validation, lines }: { validation: StartValidation; lines: string[] }): React.JSX.Element {
  const rows: DetailRow[] = validation.ok ? [
    { title: "启动后进入运行日志，按 Ctrl+C 停止服务" },
    ...parseStartSummaryRows(lines),
  ] : [{ label: "需配置", value: validation.message }];
  return <Details title="启动服务" subtitle={validation.ok ? "确认配置" : "需配置"} rows={rows} accent={validation.ok ? THEME.success : THEME.warning} />;
}

export function HelpView(): React.JSX.Element {
  return (
    <Frame title="快捷键" subtitle="按 ? 关闭">
      <Section title="导航">
        <KeyValue label="↑↓ 或 k / j" value="选择项目，Enter 打开或确认" />
        <KeyValue label="Home / End" value="跳到首项或末项，PgUp / PgDn 翻页" />
        <KeyValue label="Esc 或 q" value="返回上一页，首页退出" />
        <KeyValue label="r" value="刷新状态。配对页的 r 用于撤销信任" />
      </Section>
      <Section title="渠道和会话">
        <KeyValue label="w / f" value="在首页或渠道页添加微信或飞书" />
        <KeyValue label="m" value="首页管理定时任务，运行日志页按 t" />
        <KeyValue label="e / g" value="启停渠道，或在飞书详情中切换群聊接收" />
        <KeyValue label="/" value="搜索绑定、配对或历史会话，Enter 完成，Esc 清除" />
        <KeyValue label="← / →" value="切换会话页，数字选择本页会话" />
        <KeyValue label="n / m" value="新建会话或手动输入 Session ID" />
        <KeyValue label="u / p" value="在聊天绑定页解绑或修改权限" />
      </Section>
    </Frame>
  );
}

function sessionSectionTitle(label: string, total: number, page: number, pageCount: number): string {
  return total > 0 ? `${label}（第 ${page + 1}/${pageCount} 页，共 ${total} 个）` : label;
}

export function LoadingView({ title, message }: { title: string; message: string }): React.JSX.Element {
  return <Frame title={title}><Muted text={message} /></Frame>;
}

function feishuStepLabel(step: Extract<Screen, { name: "addFeishu" }>["step"]): string {
  if (step === "appId") return "FEISHU_APP_ID";
  if (step === "appSecret") return "FEISHU_APP_SECRET";
  return "账号标识";
}

function parseStartSummary(lines: string[]): Array<{ title: string; items: string[] }> {
  const groups: Array<{ title: string; items: string[] }> = [];
  let current: { title: string; items: string[] } | undefined;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === "即将启动") continue;
    if (!line.startsWith("- ")) {
      current = { title: line, items: [] };
      groups.push(current);
      continue;
    }
    if (!current) {
      current = { title: "摘要", items: [] };
      groups.push(current);
    }
    current.items.push(line.slice(2));
  }
  return groups;
}

function parseStartSummaryRows(lines: string[]): Array<{ label: string; value: string }> {
  return parseStartSummary(lines).flatMap((group) => group.items.map((item) => {
    const [itemLabel, itemValue] = splitSummaryItem(item);
    return {
      label: itemValue ? `${group.title} / ${itemLabel}` : group.title,
      value: itemValue ?? item,
    };
  }));
}

function splitSummaryItem(item: string): [string, string | undefined] {
  const index = item.indexOf(": ");
  if (index < 0) return [item, undefined];
  return [item.slice(0, index), item.slice(index + 2)];
}

function pairingRouteRight(route: PairingRouteSummary): string {
  if (route.trustedRecord) return `配对 ${formatShortDateTime(route.trustedRecord.trustedAt)}`;
  return `最近 ${formatShortDateTime(route.route.lastSeenAt ?? route.route.updatedAt)}`;
}

function feishuDirectRoute(route: PairingRouteSummary["route"]): boolean {
  return route.conversationKind === "direct"
    && (route.channelType === "feishu"
      || route.channelId === "feishu"
      || route.channelId.startsWith("feishu-")
      || route.channelId === "lark"
      || route.channelId.startsWith("lark-"));
}
