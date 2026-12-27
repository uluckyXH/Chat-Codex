import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import { formatCodexCommandSource, formatCodexPlatform } from "../../codex/codex-process.js";
import { formatLocalClock } from "../../time/display-time.js";
import type { RuntimeLogEntry, RuntimeLogKind, RuntimeLogStore, RuntimeLogSummary } from "./runtime-log.js";
import { Details } from "./details.js";
import { displayWidth, padRight, plainText, truncate, wrapCells } from "./cells.js";
import { Frame, Hints, Rule, THEME, formatPermission } from "./ui-components.js";
import { ReminderView } from "./reminder-view.js";
import { SearchBar, useSearch } from "./search.js";

const groups = ["全部", "对话", "进度", "异常", "系统"];
const styles: Record<RuntimeLogKind, { label: string; color: string; group: number }> = {
  timer: { label: "定时", color: THEME.gold, group: 4 },
  inbound: { label: "收到", color: THEME.inbound, group: 1 },
  quote: { label: "引用", color: THEME.inbound, group: 1 },
  outbound: { label: "发送", color: THEME.outbound, group: 1 },
  media: { label: "媒体", color: THEME.media, group: 1 },
  progress: { label: "进度", color: THEME.progressLog, group: 2 },
  commentary: { label: "旁白", color: THEME.progressLog, group: 2 },
  warn: { label: "警告", color: THEME.warning, group: 3 },
  error: { label: "错误", color: THEME.danger, group: 3 },
  system: { label: "系统", color: THEME.muted, group: 4 },
};

interface LogLine {
  key: string;
  entry?: RuntimeLogEntry;
  source?: string;
  text: string;
}

function layoutEntry(entry: RuntimeLogEntry, width: number): LogLine[] {
  const source = plainText(entry.source);
  const message = plainText(entry.message.trim()) || "空消息";
  // The fixed prefix is HH:MM:SS, two spaces, a four-cell label and two spaces.
  const sourceWidth = Math.min(28, Math.floor(width * 0.28));
  if (!source.includes("\n") && !message.includes("\n") &&
      displayWidth(source) <= sourceWidth && displayWidth(message) <= width - 18 - sourceWidth) {
    return [{ key: `${entry.id}`, entry, source: padRight(source, sourceWidth) + "  ", text: message }];
  }
  const [first, ...rest] = wrapCells(source, Math.max(2, width - 16));
  const indent = width >= 58 ? "          " : "  ";
  return [
    { key: `${entry.id}`, entry, source: first, text: "" },
    ...rest.map((line, i) => ({ key: `${entry.id}:s${i}`, source: " ".repeat(16) + line, text: "" })),
    ...wrapCells(message, width - indent.length).map((line, i) => ({ key: `${entry.id}:m${i}`, text: indent + line })),
  ];
}

function LogRow({ line }: { line: LogLine }): React.JSX.Element {
  const { entry, source, text } = line;
  const style = entry && styles[entry.kind];
  return (
    <Text>
      {entry && style ? (
        <Text color={THEME.muted}>
          {formatLocalClock(entry.time)}{"  "}
          <Text bold color={style.color}>{style.label}</Text>{"  "}
        </Text>
      ) : null}
      <Text color={THEME.muted}>{source}</Text>{text}
    </Text>
  );
}

function RuntimeDetails({ summary, help }: { summary: RuntimeLogSummary; help: boolean }): React.JSX.Element {
  const status = summary.codexStatus;
  return (
    <Box flexDirection="column">
      <Details title={help ? "运行日志快捷键" : "服务详情"} subtitle="● 已启动" accent={THEME.success} rows={help ? [
        { title: "筛选与查找" },
        { label: "1–5 / Tab", value: "全部、对话、进度、异常、系统" },
        { label: "/", value: "搜索来源或正文，Enter 完成，Esc 清除" },
        ...(summary.reminders ? [{label:"t",value:"查看定时任务和最近结果，暂停、恢复、取消或补发"}] : []),
        { label: "i", value: "查看渠道、工作目录、权限和 Codex CLI" },
        { title: "查看历史" },
        { label: "Space", value: "暂停或恢复显示，服务继续收发消息" },
        { label: "↑↓ / k j", value: "按行滚动，PgUp / PgDn 翻页" },
        { label: "Home / End", value: "最早记录 / 回到实时日志" },
        { label: "c", value: "清空内存中的日志列表，保留磁盘日志" },
      ] : [
        { title: "服务配置" },
        { label: "渠道", value: summary.channels.join("、") || "无" },
        { label: "工作目录", value: summary.cwd },
        { label: "新聊天策略", value: summary.routePolicy },
        { label: "默认权限", value: formatPermission(summary.policy) },
        { title: "Codex CLI" },
        { label: "平台", value: formatCodexPlatform(status) },
        { label: "版本", value: status?.version ?? status?.error ?? "尚未检测" },
        { label: "路径", value: status?.codexBin ?? "未知" },
        { label: "来源", value: status ? formatCodexCommandSource(status.codexBinSource) : "未知" },
      ]} />
      <Hints keys={["Esc 返回日志", "Ctrl+C 停止服务", "↑↓ 滚动"]} />
    </Box>
  );
}

interface PausedView {
  lastId: number;
  entries: RuntimeLogEntry[];
  offset: number;
}

export function RuntimeLogView({ summary, store, interactive = true }: {
  summary: RuntimeLogSummary;
  store: RuntimeLogStore;
  interactive?: boolean;
}): React.JSX.Element {
  const { columns, rows } = useWindowSize();
  const width = Math.max(18, columns - 4);
  const [logs, setLogs] = useState(() => store.snapshot());
  const [paused, setPaused] = useState<PausedView>();
  const [group, setGroup] = useState(0);
  const [panel, setPanel] = useState<"help" | "info" | "reminders">();
  const search = useSearch();
  useEffect(() => {
    const update = () => setLogs(store.snapshot());
    const unsubscribe = store.subscribe(update);
    update();
    return unsubscribe;
  }, [store]);

  // Keep at most one extra snapshot while reading history. Even if the live
  // 300-entry buffer rolls over, the displayed rows stay fixed until resume.
  const entries = paused?.entries ?? logs;
  const pending = paused ? (logs.at(-1)?.id ?? 0) - paused.lastId : 0;
  const matches = useMemo(() => entries.filter((entry) => {
    const style = styles[entry.kind];
    return (!group || group === style.group) && search.matches(style.label, entry.source, entry.message);
  }), [entries, group, search.matches]);
  const cache = useMemo(() => new WeakMap<RuntimeLogEntry, LogLine[]>(), [width]);
  const lines = useMemo(() => matches.flatMap((entry) => {
    const cached = cache.get(entry);
    if (cached) return cached;
    const result = layoutEntry(entry, width);
    cache.set(entry, result);
    return result;
  }), [matches, cache, width]);
  const filtering = search.editing || !!search.query;
  const visible = Math.max(1, rows - 9 - Number(filtering));
  const maxOffset = Math.max(0, lines.length - visible);
  const offset = Math.min(paused?.offset ?? 0, maxOffset);
  const end = lines.length - offset;
  const start = Math.max(0, end - visible);
  const issueCount = entries.filter((entry) => styles[entry.kind].group === 3).length;

  const freeze = (offset: number): PausedView => ({ entries: logs, lastId: logs.at(-1)?.id ?? store.latestId, offset });
  useInput((input, key) => {
    if (panel === "reminders") return;
    if (panel) {
      if (key.escape || key.return || input === "?" || input === "i" || input === "q") setPanel(undefined);
      return;
    }
    if (search.handle(input, key)) return;
    if (input === "t" && summary.reminders) setPanel("reminders");
    else if (input === "?" || input === "i") setPanel(input === "?" ? "help" : "info");
    else if (key.tab || /^[1-5]$/.test(input)) {
      setGroup((value) => key.tab ? (value + (key.shift ? -1 : 1) + groups.length) % groups.length : Number(input) - 1);
      setPaused((prev) => prev && { ...prev, offset: 0 });
    } else if (input === "c") {
      store.clear();
      setPaused(undefined);
    } else if (key.end) setPaused(undefined);
    else if (input === " ") setPaused((prev) => prev ? undefined : freeze(0));
    else {
      const step = key.pageUp ? visible : key.pageDown ? -visible : key.upArrow || input === "k" ? 1 : key.downArrow || input === "j" ? -1 : 0;
      if (!step && !key.home) return;
      setPaused((prev) => {
        const next = key.home ? maxOffset : Math.max(0, Math.min(maxOffset, Math.min(prev?.offset ?? 0, maxOffset) + step));
        if (!next && !key.home) return undefined;
        return prev ? { ...prev, offset: next } : freeze(next);
      });
    }
  }, { isActive: interactive });

  if (panel === "reminders" && summary.reminders) return <ReminderView panel={summary.reminders} close={()=>setPanel(undefined)} />;
  if (panel) return <RuntimeDetails summary={summary} help={panel === "help"} />;
  const version = summary.codexStatus?.version ?? "Codex CLI";
  const channels = summary.channels.join(" · ") || "无渠道";
  const status = paused ? `暂停显示${pending ? `   +${pending} 条新日志` : ""}` : "● 实时";
  const empty = group || search.query ? "没有匹配的日志。按 1 查看全部，Esc 清除搜索。" : "正在等待微信或飞书消息。";
  const compactSummary = `${version}   ·   ${channels}`;
  const remaining = width - displayWidth(compactSummary) - 7;
  const overview = remaining >= 12 ? `${compactSummary}   ·   ${truncate(summary.cwd, remaining, true)}` : truncate(compactSummary, width);
  const keys = search.editing ? ["Enter 完成", "Esc 清除", "Ctrl+C 停止服务"] : [
    "Ctrl+C 停止服务", ...(summary.reminders ? ["t 定时任务"] : []), "/ 搜索", paused ? "End 实时" : "Space 暂停", "Tab 筛选", "i 详情", "? 帮助", "↑↓ 滚动", "c 清屏",
  ];
  return (
    <Box flexDirection="column">
      <Frame title={summary.title} subtitle={status} accent={paused ? THEME.warning : THEME.success}>
        <Text color={THEME.muted} wrap="truncate-end">{overview}</Text>
        <Rule />
        <Box columnGap={width < 60 ? 1 : 2}>
          {groups.map((label, index) => {
            if (width < 46 && index !== group) return null;
            const active = group === index;
            const count = index === 3 && issueCount && width >= 60 ? ` (${issueCount})` : "";
            return (
              <Text key={label} bold={active} color={active ? THEME.activeText : count ? THEME.warning : THEME.muted} backgroundColor={active ? THEME.brand : undefined}>
                {`${active ? "›" : " "}${width >= 60 ? " " : ""}${index + 1} ${label}${count} `}
              </Text>
            );
          })}
        </Box>
        <Box height={visible} flexDirection="column">
          {lines.length ? lines.slice(start, end).map((line) => <LogRow key={line.key} line={line} />) : <Text color={THEME.muted} wrap="truncate-end">{empty}</Text>}
        </Box>
        <Text color={THEME.muted} wrap="truncate-end">
          {matches.length} 条日志{start ? `   ↑ 还有 ${start} 行` : ""}{offset ? `   ↓ 还有 ${offset} 行` : ""}
        </Text>
      </Frame>
      <SearchBar search={search} count={matches.length} />
      {interactive ? <Hints keys={keys} /> : null}
    </Box>
  );
}
