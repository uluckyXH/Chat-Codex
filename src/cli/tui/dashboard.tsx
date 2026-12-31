import React from "react";
import { Box, Text, useWindowSize } from "ink";
import { formatCodexPlatform } from "../../codex/codex-process.js";
import { chatCodexTitle } from "../../runtime/package-info.js";
import { channelDisplayName, isChannelGroupReceiveEnabled } from "../actions/channel-actions.js";
import type { LauncherDashboard } from "../actions/launcher-actions.js";
import { homeKeys } from "./navigation.js";
import { Frame, ListRow, Rule, THEME, padRight, truncate, visibleWindow } from "./ui-components.js";

function homeActions(dashboard: LauncherDashboard) {
  const info: Record<ReturnType<typeof homeKeys>[number], [string, string]> = {
    w: ["添加微信账号", "用微信扫码登录，再选择要绑定的 Codex 会话。"],
    f: ["添加飞书机器人", "准备好 App ID、App Secret 和账号标识，即可添加机器人。"],
    c: ["管理渠道", "添加账号、修改备注或启停渠道。飞书群聊可在渠道详情中开启。"],
    b: ["聊天绑定", "为聊天新建会话、绑定历史会话，或单独设置权限和上下文刷新。"],
    t: ["配对管理", "查看待配对的聊天，管理已信任的联系人。"],
    m: ["定时任务", "查看任务、执行记录和下次时间。未启动服务也能管理。"],
    p: ["权限设置", "设置新会话的审批方式和沙箱权限。"],
    x: ["默认上下文刷新", "设置发送前是否检查本机会话。没有单独规则的聊天沿用此设置。"],
    d: ["工作目录", dashboard.startup.cwd],
    s: ["状态详情", "查看 Codex CLI 路径、渠道连接状态和配置详情。"],
    "↵": ["启动服务", dashboard.canStart.ok ? "按 Enter 核对启动配置，确认后进入运行日志。" : dashboard.canStart.message],
    q: ["退出", "返回终端，已保存的设置会保留。"],
  };
  return homeKeys(!dashboard.channels.length).map(key => ({ key, label: info[key][0], hint: info[key][1] }));
}

export function HomeView({ dashboard, selected }: { dashboard: LauncherDashboard; selected: number }): React.JSX.Element {
  const { columns, rows } = useWindowSize();
  const { channels, routes, pairing, startup, canStart, contextRefreshDefault } = dashboard;
  const empty = channels.length === 0;
  const width = Math.max(1, columns - 4);
  const split = width >= 72 && rows >= 22;
  const menuWidth = split ? Math.min(36, Math.floor(width * 0.38)) : width;
  const detailWidth = width - menuWidth - 4;
  const actions = homeActions(dashboard);
  const window = visibleWindow(actions, selected, split ? actions.length : Math.max(1, rows - 10));
  const status = startup.codexStatus;
  const version = status?.available ? status.version ?? "Codex CLI 可用" : status ? "Codex CLI 不可用" : "Codex CLI 未检测";
  const policy = startup.policy.permissionMode;
  const permission = policy === "full" ? "完全权限 · 高风险" : policy === "approve-for-me" ? "自动审阅" : "审批模式";
  const refresh = { off: "关闭", detect: "检测提醒", reload: "检测并刷新" }[contextRefreshDefault.mode];
  const enabled = channels.filter((channel) => channel.record.enabled).length;
  const state = empty ? "首次配置" : canStart.ok ? "可启动" : "需配置";
  const color = empty ? THEME.inbound : canStart.ok ? THEME.success : THEME.warning;
  const groups: Record<number, string> = empty
    ? { 0: "接入渠道", 2: "偏好设置", 5: "服务" }
    : { 0: "消息管理", 4: "偏好设置", 7: "服务" };
  const detail = (label: string, value: string, tint?: string, path = false) => (
    <Text wrap="truncate-end">
      <Text color={THEME.muted}>{padRight(label, 10)}</Text>
      <Text color={tint}>{truncate(value, detailWidth - 10, path)}</Text>
    </Text>
  );

  return (
    <Frame title={chatCodexTitle()} subtitle={`● ${state}`} accent={color}>
      {split ? <Box height={rows > 22 ? 1 : 0} /> : (
        <Box flexDirection="column">
          <Text color={status?.available ? THEME.muted : THEME.warning} wrap="truncate-end">{version}  ·  {formatCodexPlatform(status)}</Text>
          <Text wrap="truncate-end">{empty ? "添加一个微信账号或飞书机器人开始使用" : `渠道 ${enabled}/${channels.length}   已绑定 ${routes.bound}/${routes.known}   待配对 ${pairing.pending}`}</Text>
        </Box>
      )}
      <Box columnGap={4}>
        <Box flexDirection="column" width={menuWidth}>
          {window.slice.map(({ label, key }, i) => {
            const index = i + window.startIndex;
            const number = key === "q" ? 0 : index + 1;
            return (
              <React.Fragment key={label}>
                {split && groups[index] ? <Box marginTop={empty && index === 2 ? 2 : index ? 1 : 0}><Rule title={groups[index]} width={menuWidth} /></Box> : null}
                <ListRow width={menuWidth} left={`${number}. ${label}`} right={key} active={selected === index} tone={key === "↵" ? (canStart.ok ? "success" : "warning") : undefined} />
              </React.Fragment>
            );
          })}
        </Box>
        {split ? (
          <Box width={detailWidth} flexDirection="column">
            <Rule title={empty ? "开始使用" : `渠道概览   ${enabled}/${channels.length} 已启用`} width={detailWidth} />
            {empty ? (
              <>
                <Text>1   选择微信或飞书，完成登录</Text>
                <Text>2   核对工作目录和权限</Text>
                <Text>3   启动服务，向机器人发消息</Text>
              </>
            ) : (
              <Box flexDirection="column" height={3}>
                {channels.slice(0, channels.length > 3 ? 2 : 3).map(({ record, status }) => {
                  const weixin = record.type === "weixin";
                  const issue = status.state === "failed" || status.state === "login_required";
                  const label = !record.enabled ? "已停用" : issue ? "需检查" : weixin ? "主聊天" : isChannelGroupReceiveEnabled(record) ? "私聊 + 群聊" : "私聊";
                  return (
                    <Box key={record.id} justifyContent="space-between">
                      <Text color={weixin ? THEME.success : THEME.inbound}>{weixin ? "微信" : "飞书"}  <Text color={THEME.muted}>{truncate(channelDisplayName(record, status), detailWidth - 20)}</Text></Text>
                      <Text color={record.enabled && issue ? THEME.warning : THEME.muted}>{label}</Text>
                    </Box>
                  );
                })}
                {channels.length > 3 ? <Text color={THEME.muted}>另有 {channels.length - 2} 个渠道，按 c 查看全部</Text> : null}
              </Box>
            )}
            <Box marginTop={1}><Rule title="新会话默认设置" width={detailWidth} /></Box>
            {detail("权限", permission, policy === "full" ? THEME.warning : undefined)}
            {detail("刷新", refresh)}
            {detail("工作目录", startup.cwd, undefined, true)}
            {!empty ? (
              <Box flexDirection="column" marginTop={1}>
                <Rule title="聊天概览" width={detailWidth} />
                {detail("聊天绑定", `${routes.bound}/${routes.known} 已绑定    ${routes.pending ?? 0} 待生效`)}
                {detail("配对信任", `${pairing.trusted} 已信任    ${pairing.pending} 待配对`, pairing.pending ? THEME.warning : undefined)}
              </Box>
            ) : null}
          </Box>
        ) : null}
      </Box>
      <Box marginTop={split && rows >= 22 ? 1 : 0} flexDirection="column">
        <Rule />
        <Text wrap="truncate-end" color={actions[selected]?.key === "↵" ? color : undefined}>› {actions[selected]?.hint}</Text>
        {split ? <Text wrap="truncate-end" color={status?.available ? THEME.muted : THEME.warning}>{version}  ·  {formatCodexPlatform(status)}</Text> : null}
      </Box>
    </Frame>
  );
}
