import React from "react";
import { Box, Text, useWindowSize } from "ink";
import { formatChannelStateForUser } from "../serve-wizard.js";
import type { ChannelStatus } from "../../protocol/channel.js";
import type { CodexRunPolicy } from "../../codex/codex-cli.js";
import type { SelectableSessionChoice, SessionDisplay } from "../actions/binding-actions.js";
import { formatSessionActiveTime } from "../actions/binding-actions.js";
import type { Flash, Screen } from "./types.js";
import { displayWidth, padRight, truncate } from "./cells.js";
export { padRight, truncate } from "./cells.js";

export function tuiTheme(env: NodeJS.ProcessEnv = process.env) {
  const light = /^(7|15)$/.test(env.COLORFGBG?.split(";").at(-1) ?? "");
  const color = (darkBackground: string, lightBackground: string): string =>
    env.NO_COLOR ? "" : light ? lightBackground : darkBackground;
  return {
    brand: color("#FFAA70", "#A53D0C"),
    gold: color("#FFCB89", "#87410D"),
    activeText: color("#182131", "#FFFFFF"),
    rule: color("#49596E", "#96A4B5"),
    success: color("#61D6AE", "#00674E"),
    warning: color("#FFCA75", "#8C5200"),
    danger: color("#FF838E", "#B0213B"),
    dangerBright: color("#FF9299", "#B0213B"),
    inbound: color("#81BFFF", "#005DA7"),
    outbound: color("#61D6AE", "#00674E"),
    progressLog: color("#CAB1FF", "#69469A"),
    media: color("#62CADA", "#006B78"),
    muted: color("#92A5BB", "#495970"),
  };
}

export const THEME = tuiTheme();

const ContentWidth = React.createContext(76);

export function Frame({
  title, subtitle, children, borderColor = THEME.rule, accent = THEME.muted,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  borderColor?: string;
  accent?: string;
}): React.JSX.Element {
  const { columns } = useWindowSize();
  const width = Math.max(1, columns - 4);
  const room = width - displayWidth(title) - 4;
  return (
    <Box borderStyle="round" borderColor={borderColor} paddingX={1} flexDirection="column" width={columns}>
      <ContentWidth.Provider value={width}>
        <Box justifyContent="space-between">
          <Text bold color={THEME.brand} wrap="truncate-end">◆ {title}</Text>
          {subtitle && room > 5 ? <Text bold color={accent}>{truncate(subtitle, room)}</Text> : null}
        </Box>
        {children}
      </ContentWidth.Provider>
    </Box>
  );
}

export function Rule({ title = "", width }: { title?: string; width?: number }): React.JSX.Element {
  const available = React.useContext(ContentWidth);
  const size = width ?? available;
  const label = title ? truncate(title, size - 1) + " " : "";
  return (
    <Text wrap="truncate-end">
      <Text bold color={THEME.inbound}>{label}</Text>
      <Text color={THEME.rule}>{"─".repeat(Math.max(0, size - displayWidth(label)))}</Text>
    </Text>
  );
}

export function Section({ title, children }: { title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Rule title={title} />
      {children}
    </Box>
  );
}

export function ListRow({
  active, left, right, tone, width,
}: {
  active: boolean;
  left: string;
  right?: string;
  tone?: "default" | "primary" | "success" | "warning" | "danger" | "muted";
  width?: number;
}): React.JSX.Element {
  const available = React.useContext(ContentWidth);
  const space = Math.max(0, (width ?? available) - 3);
  const reserved = Math.min(displayWidth(left), Math.floor(space * 0.55));
  const aside = right && space >= 16 ? truncate(right, space - reserved - 2) : "";
  const label = truncate(left, space - displayWidth(aside) - (aside ? 2 : 0));
  const color = rowToneColor(tone);
  return (
    <Text wrap="truncate-end" bold={active} color={active ? THEME.activeText : color} backgroundColor={active ? THEME.brand : undefined}>
      {active ? "❯ " : "  "}{padRight(label, space - displayWidth(aside))}
      <Text color={active ? THEME.activeText : color ?? THEME.muted}>{aside}</Text>{" "}
    </Text>
  );
}

export function SessionRow({
  active,
  index,
  session,
}: {
  active: boolean;
  index: number;
  session: SelectableSessionChoice;
}): React.JSX.Element {
  return (
    <ListRow
      active={active}
      left={`${index + 1}. ${session.current ? "当前" : "可用"}   ${session.title ?? session.id}`}
      right={`${session.shortId}  最近 ${formatSessionActiveTime(session.updatedAt)}`}
    />
  );
}

export function KeyValue({ label, value }: { label: string; value: string }): React.JSX.Element {
  const width = React.useContext(ContentWidth);
  const field = Math.min(24, Math.max(10, Math.floor(width / 3)));
  return (
    <Text>
      <Text color={THEME.muted}>{padRight(label, field)}  </Text>{value}
    </Text>
  );
}

export function Hints({ keys }: { keys: string[] }): React.JSX.Element {
  const { columns } = useWindowSize();
  let remaining = columns - 4;
  const visible = keys.filter((item) => {
    const size = displayWidth(item);
    if (!size || size > remaining) return false;
    remaining -= size + 2;
    return true;
  });
  return (
    <Box paddingX={2} columnGap={2}>
      {visible.map((item) => {
        const [key, ...description] = item.split(" ");
        return <Text key={item} color={THEME.muted}><Text bold color={THEME.gold}>{key}</Text> {description.join(" ")}</Text>;
      })}
    </Box>
  );
}

export function Footer({ loading, flash, screen, context }: {
  loading: boolean;
  flash: Flash;
  screen: Screen["name"];
  context?: "firstRun" | "emptyChannels";
}): React.JSX.Element {
  const icon = flash.kind === "error" ? "✗" : flash.kind === "success" ? "✓" : "·";
  const color = loading ? THEME.warning : flash.kind === "error" ? THEME.danger : flash.kind === "success" ? THEME.success : THEME.muted;
  return (
    <Box flexDirection="column">
      {loading || flash.message ? <Text color={color} wrap={screen === "addWeixin" ? "truncate-end" : "wrap"}>  {loading ? "… 正在处理" : `${icon} ${flash.message}`}</Text> : null}
      {!loading || screen === "addWeixin" ? <Hints keys={footerKeys(screen, context)} /> : null}
    </Box>
  );
}

export function ConfirmBar({ message }: { message: string }): React.JSX.Element {
  return (
    <Frame title="确认操作" borderColor={THEME.warning}>
      <Box marginY={1}><Text>{message}</Text></Box>
      <Hints keys={["y 确认", "n/Esc 取消"]} />
    </Frame>
  );
}

export function Muted({ text }: { text: string }): React.JSX.Element {
  return <Text color={THEME.muted}>{text}</Text>;
}

// ─── Format helpers ───────────────────────────────────────────────────────────

export function formatSession(session: SessionDisplay): string {
  return `${session.title ?? session.id} / ${session.shortId}`;
}

export function formatSessionWithActivity(session: SessionDisplay): string {
  return `${formatSession(session)}  最近 ${formatSessionActiveTime(session.updatedAt)}`;
}

export function formatPermission(policy: CodexRunPolicy): string {
  if (policy.permissionMode === "full") return "完全权限（跳过审批和沙箱，高风险）";
  if (policy.permissionMode === "approve-for-me") return "Approve for me（自动审阅，workspace-write 沙箱）";
  return `审批模式（${policy.sandbox ?? "workspace-write"} 沙箱）`;
}

export function channelStatus(status: ChannelStatus): string {
  const { state } = status;
  if (state === "connected") return "✓ " + formatChannelStateForUser(status);
  if (state === "login_required") return "⚠ 需要配置";
  if (state === "failed") return "✗ 异常";
  if (state === "stopped") return "— 已停止";
  return state;
}

export function statusColor(state: string): string {
  if (state === "connected") return THEME.success;
  if (state === "login_required") return THEME.warning;
  if (state === "failed") return THEME.danger;
  if (state === "stopped") return THEME.muted;
  return THEME.brand;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function rowToneColor(tone: "default" | "primary" | "success" | "warning" | "danger" | "muted" = "default"): string | undefined {
  if (tone === "primary") return THEME.brand;
  if (tone === "success") return THEME.success;
  if (tone === "warning") return THEME.warning;
  if (tone === "danger") return THEME.dangerBright;
  if (tone === "muted") return THEME.muted;
  return undefined;
}

function footerKeys(screen: Screen["name"], context?: "firstRun" | "emptyChannels"): string[] {
  const back = "Esc 返回";
  const move = "↑↓ 选择";
  const enter = "Enter 执行";
  const help = "? 帮助";
  switch (screen) {
    case "home": return [move, enter, "m 定时任务", context === "firstRun" ? "0/q 退出" : "q 退出", help, "r 刷新", "w 微信", "f 飞书"];
    case "channels": return [move, enter, back, "w 微信", "f 飞书", context ? "" : "e 启停", help];
    case "channelRename": return ["Enter 保存", back, "留空 清除备注"];
    case "bindings": return [move, "Enter 详情", "/ 搜索", back, "n 新建", "m 手动绑定", "u 解绑", "p 权限", help];
    case "pairing": case "pairingDetail": return [move, screen === "pairing" ? "Enter 详情" : enter, screen === "pairing" ? "/ 搜索" : "", back, "m 手动信任", "r 撤销信任", "u 撤销并解绑", help];
    case "addWeixin": return ["Enter 获取或检查", back, "c 复制链接"];
    case "addFeishu": return ["Enter 确认", back, "Secret 不回显"];
    case "weixinBinding": case "sessionSelect": return [move, "←→ 翻页", screen === "sessionSelect" ? "Enter 绑定" : enter, "/ 搜索", back, "n 新建", "m 手动输入", screen === "weixinBinding" ? "0 暂不绑定" : "", help];
    case "permission": case "contextRefresh": return [move, "Enter 保存", back, help];
    case "workdir": return [move, enter, back, "d 当前目录", "m 输入路径"];
    case "workdirInput": case "manualSession": return ["Enter 保存", back];
    case "startConfirm": return ["Enter 启动服务", back, "↑↓ 滚动"];
    case "status": return ["↑↓ 滚动", "PgUp/PgDn 翻页", "Enter/Esc 返回", "r 刷新"];
    case "help": return ["Enter/Esc 返回"];
    case "groupAccess": return ["Enter 提交", back];
    default: return [move, enter, back, help];
  }
}

// ─── Height adaptation ────────────────────────────────────────────────────────

/** Returns the number of rows available for a list section, given how many rows
 *  are consumed by fixed chrome (Frame border, Section headers, Footer, etc.). */
export function useViewportRows(fixedRows: number): number {
  const { rows } = useWindowSize();
  return Math.max(3, rows - fixedRows);
}

export interface VisibleWindow<T> {
  slice: T[];
  startIndex: number;
  above: number;
  below: number;
}

/** Compute the visible slice of `items` centred around `selected`, capped at `maxVisible`. */
export function visibleWindow<T>(items: T[], selected: number, maxVisible: number): VisibleWindow<T> {
  if (items.length <= maxVisible) {
    return { slice: items, startIndex: 0, above: 0, below: 0 };
  }
  let start = Math.max(0, selected - Math.floor(maxVisible / 2));
  start = Math.min(start, items.length - maxVisible);
  const slice = items.slice(start, start + maxVisible);
  return { slice, startIndex: start, above: start, below: items.length - (start + maxVisible) };
}

export function ScrollHint({ above, below }: { above: number; below: number }): React.JSX.Element | null {
  if (above === 0 && below === 0) return null;
  return (
    <Box flexDirection="column">
      {above > 0 ? <Text color={THEME.muted}>  ↑ 还有 {above} 项</Text> : null}
      {below > 0 ? <Text color={THEME.muted}>  ↓ 还有 {below} 项</Text> : null}
    </Box>
  );
}
