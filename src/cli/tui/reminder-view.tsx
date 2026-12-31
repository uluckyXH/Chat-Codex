import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import { statuses } from "../../reminders/manager.js";
import type { LocalAction, LocalReminder, ReminderHistory, ReminderPanel } from "../../reminders/panel.js";
import { truncate, wrapCells } from "./cells.js";
import { Details, type DetailRow } from "./details.js";
import { SearchBar, useSearch } from "./search.js";
import { Frame, Hints, ListRow, Rule, THEME, visibleWindow } from "./ui-components.js";

const platforms = ["全部渠道", "微信", "飞书"];
const filters = ["all", "active", "paused", "done", "retry", "cancelled"] as const;
const filterLabels = { ...statuses, all: "全部任务", retry: "可补发" };
const platform = (item: LocalReminder) => item.platform === "feishu" ? "飞书" : "微信";
const target = (item: LocalReminder) => platform(item) + (item.kind === "group" ? "群 · " : "私聊 · ") + item.chat;
const result = (item: LocalReminder) => item.last || "暂无执行记录";
const readError = "读取失败，请检查 Node.js 的 SQLite 支持和数据目录权限，按 r 重试。";

function actionKeys(item: LocalReminder): string[] {
  return [
    item.status === "active" ? "p 暂停" : item.status === "paused" ? "p 恢复" : "",
    item.skipDue !== undefined ? "s 跳过一次" : "",
    item.retry ? "f 补发" : "",
    item.status !== "cancelled" ? "x 取消" : item.undo ? "u 撤销取消" : "",
  ].filter(Boolean);
}

function detailRows(item: LocalReminder): DetailRow[] {
  return [
    { title: "任务提示词" },
    { label: "", value: item.title },
    ...(item.condition ? [{ label: "通知条件", value: item.condition }] : []),
    { title: "执行计划" },
    { label: "状态", value: statuses[item.status] },
    { label: "时间规则", value: item.rule },
    { label: "时区", value: item.zone },
    ...(item.status === "active" ? [{ label: "下次执行", value: item.next }] : []),
    { label: "最近结果", value: result(item) },
    { title: "投递目标" },
    { label: "聊天", value: target(item) },
    { label: "渠道", value: item.channel },
    ...(item.project ? [{ label: "项目", value: item.project }] : []),
    { label: "任务编号", value: item.ref },
  ];
}

function historyRows(history: ReminderHistory, page: number): DetailRow[] {
  if (!history.rows.length) return [{ label: "", value: "暂无执行记录" }];
  return [
    { title: "第 " + (page + 1) + " 页 · 从新到旧" },
    ...history.rows.flatMap(run => [
      { label: "计划时间", value: run.due },
      ...(run.dispatched ? [{ label: "实际投递", value: run.dispatched }] : []),
      { label: "结果", value: run.result },
    ]),
  ];
}

function Preview({ item, width, height }: { item: LocalReminder; width: number; height: number }) {
  const lines = wrapCells(item.title, width);
  const room = Math.max(1, height - 8);
  const data = [target(item), item.rule, ...(item.status === "active" ? [item.next] : []),
    ...(item.project ? ["项目 · " + item.project] : [])];
  return (
    <Box flexDirection="column" width={width}>
      <Rule title={item.ref + " · " + statuses[item.status]} width={width} />
      {lines.slice(0, room).map((line, i) => (
        <Text key={i}>{truncate(line + (i === room - 1 && lines.length > room ? "…" : ""), width)}</Text>
      ))}
      <Box marginTop={1} flexDirection="column">
        {data.map((value, i) => <Text key={i} color={i === 0 ? THEME.inbound : THEME.muted}>{truncate(value, width)}</Text>)}
      </Box>
      <Rule title="最近结果" width={width} />
      <Text color={item.retry ? THEME.warning : THEME.muted}>{truncate(result(item), width)}</Text>
    </Box>
  );
}

type Page = { kind: "detail"; item: LocalReminder } |
  { kind: "history"; item: LocalReminder; history: ReminderHistory; page: number; fromDetail: boolean } |
  { kind: "help" };

export function ReminderView({ panel, close, launcher = false }: {
  panel: ReminderPanel; close(): void; launcher?: boolean;
}): React.JSX.Element {
  const { columns, rows } = useWindowSize();
  const [items, setItems] = useState<LocalReminder[]>([]);
  const [selected, select] = useState<string>();
  const [page, setPage] = useState<Page>();
  const [status, setStatus] = useState(0);
  const [channel, setChannel] = useState(0);
  const [chat, setChat] = useState<Pick<LocalReminder, "routeKey" | "chat">>();
  const [info, setInfo] = useState("");
  const [failed, setFailed] = useState(false);
  const search = useSearch();
  const refresh = useCallback(() => {
    try {
      setItems(panel.list(true));
      setFailed(false);
    } catch {
      setItems([]);
      setFailed(true);
    }
  }, [panel]);
  useEffect(() => {
    if (page) return;
    refresh();
    if (launcher) return;
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh, page, launcher]);

  const filter = filters[status];
  const filtered = useMemo(() => items.filter(item => {
    if (channel && platforms[channel] !== platform(item)) return false;
    if (chat && chat.routeKey !== item.routeKey) return false;
    if (filter === "retry" ? !item.retry : filter !== "all" && filter !== item.status) return false;
    return search.matches(item.title, item.chat, item.channel, item.routeKey, item.condition, item.project, item.ref, item.rule, target(item));
  }), [items, channel, chat, filter, search.matches]);

  const width = Math.max(4, columns - 4);
  const split = width >= 88 && rows >= 19;
  const listWidth = split ? Math.floor(width * 0.52) : width;
  const searching = search.editing || !!search.query;
  const compactPreview = !split && rows >= 15;
  const available = rows - 8 - Number(searching) - (compactPreview ? 2 : 0);
  const twoLines = available >= 4;
  const count = Math.max(1, Math.floor(available / (twoLines ? 2 : 1)));
  const index = Math.max(0, filtered.findIndex(i => i.id === selected));
  const current = filtered[index];
  const window = visibleWindow(filtered, index, count);

  function showHistory(item: LocalReminder, number: number, fromDetail: boolean) {
    try {
      const history = panel.history(item.id, number);
      setPage({ kind: "history", item, page: number, history, fromDetail });
    } catch {
      setPage(undefined);
      setInfo(readError);
    }
  }
  function apply(item: LocalReminder, action: LocalAction) {
    try {
      const message = panel.apply(item, action);
      if (message === "已取消") {
        setStatus(0);
        setInfo("已取消 · 5 分钟内可按 u 撤销");
      } else setInfo(message);
    } catch { setInfo("操作失败，请按 r 刷新并核对任务状态。"); }
    select(item.id);
    refresh();
  }

  useInput((input, key) => {
    if (page) {
      if (key.escape || input === "q" || input === "?" || key.return) {
        setPage(page.kind === "history" && page.fromDetail ? { kind: "detail", item: page.item } : undefined);
      } else if (page.kind === "detail" && input === "h") showHistory(page.item, 0, true);
      else if (page.kind === "history") {
        if (key.leftArrow && page.page) showHistory(page.item, page.page - 1, page.fromDetail);
        if (key.rightArrow && page.history.more) showHistory(page.item, page.page + 1, page.fromDetail);
      }
      return;
    }
    if (search.handle(input, key)) return;
    if (key.escape || input === "q" || (!launcher && input === "t")) return close();
    setInfo("");
    if (input === "?") return setPage({ kind: "help" });
    if (input === "r") return refresh();
    if (key.leftArrow || key.rightArrow || key.tab) {
      select(undefined);
      if (key.tab) setStatus(i => (i + (key.shift ? -1 : 1) + filters.length) % filters.length);
      else {
        setChat(undefined);
        setChannel(i => (i + (key.leftArrow ? -1 : 1) + platforms.length) % platforms.length);
      }
      return;
    }
    if (input === "c") {
      setChat(chat || !current ? undefined : { routeKey: current.routeKey, chat: current.chat });
      return;
    }
    if (input === "0") {
      select(undefined);
      setChannel(0);
      setChat(undefined);
      setStatus(0);
      search.reset();
      return;
    }
    if (!current) return;
    const step = key.pageUp ? -count : key.pageDown ? count : key.upArrow || input === "k" ? -1 : key.downArrow || input === "j" ? 1 : 0;
    if (step || key.home || key.end) {
      const next = key.home ? 0 : key.end ? filtered.length - 1 : Math.max(0, Math.min(filtered.length - 1, index + step));
      select(filtered[next].id);
    } else if (key.return) setPage({ kind: "detail", item: current });
    else if (input === "h") showHistory(current, 0, false);
    else if (input === "x" && current.status !== "cancelled") apply(current, "cancel");
    else if (input === "u" && current.undo) apply(current, "undo");
    else if (input === "f" && current.retry) apply(current, "retry");
    else if (input === "s" && current.skipDue !== undefined) apply(current, "skip");
    else if (input === "p" && ["active", "paused"].includes(current.status)) {
      apply(current, current.status === "active" ? "pause" : "resume");
    }
  });

  if (page) {
    const help: DetailRow[] = [
      { label: "↑↓ / j k", value: "选择任务，PgUp / PgDn 翻页" },
      { label: "← →", value: "切换全部渠道、微信、飞书" },
      { label: "c", value: "只看选中任务所在的聊天，再按一次取消筛选" },
      { label: "Tab", value: "切换任务状态，Shift+Tab 反向切换" },
      { label: "/", value: "搜索聊天对象、任务内容、项目或任务编号" },
      { label: "0 / r", value: "清空筛选 / 刷新记录" },
      { label: "Enter / h", value: "查看详情 / 执行记录，记录用左右键翻页" },
      { title: "操作立即生效" },
      { label: "p / s", value: "暂停或恢复 / 跳过下一次循环" },
      { label: "x / u", value: "取消 / 5 分钟内撤销取消" },
      { label: "f", value: "只补发未确认的结果，可能重复，请先核对聊天" },
      { label: "新建与修改", value: "请在微信或飞书原聊天里直接告诉 Codex" },
      { label: "服务", value: "任务执行和补发需要服务运行，首页不会启动服务" },
    ];
    return (
      <Box flexDirection="column">
        <Details key={page.kind === "history" ? "history" + page.page : page.kind}
          title={page.kind === "help" ? "定时任务 · 快捷键" : page.kind === "detail" ? "任务详情" : "执行记录"}
          subtitle={page.kind === "help" ? "按 ? 关闭" : page.item.ref}
          rows={page.kind === "help" ? help : page.kind === "detail" ? detailRows(page.item) : historyRows(page.history, page.page)} />
        <Hints keys={["Esc 返回", ...(page.kind === "detail" ? ["h 执行记录"] : []),
          ...(page.kind === "history" ? [page.page ? "← 上页" : "", page.history.more ? "→ 下页" : ""] : []), "↑↓ 滚动"]} />
      </Box>
    );
  }

  const warning = current?.retry && !info;
  const notice = failed ? readError : info || (warning ? "补发可能重复，请先核对收件记录" :
    launcher ? "本机管理 · 执行和补发需要服务运行" : "到点由当前绑定的 Codex 会话执行");
  return (
    <Box flexDirection="column">
      <Frame title="定时任务" subtitle={current ? `${index + 1} / ${filtered.length}` : "暂无任务"} accent={THEME.brand}>
        <Text color={THEME.inbound} wrap="truncate-end">
          ←→ {platforms[channel]}   Tab {filterLabels[filter]}
          {chat ? "   c " + truncate(chat.chat, Math.max(4, width - 28)) : width >= 46 ? "   c 仅此聊天" : ""}
          {width >= 65 ? "   / 搜索任务或聊天" : ""}
        </Text>
        <Rule />
        {current ? (
          <Box columnGap={3}>
            <Box flexDirection="column" width={listWidth}>
              {window.slice.map((item, i) => (
                <Box key={item.id} flexDirection="column">
                  <ListRow active={i + window.startIndex === index} width={listWidth} left={item.title}
                    right={item.retry ? "可补发" : statuses[item.status]}
                    tone={item.retry ? "warning" : item.status === "active" ? "default" : "muted"} />
                  {twoLines && <Text color={THEME.muted}>{truncate("  " +
                    (item.status === "active" ? item.next.slice(0, 16) : item.rule) + " · " + target(item), listWidth)}</Text>}
                </Box>
              ))}
            </Box>
            {split && <Preview item={current} width={width - listWidth - 3} height={available} />}
          </Box>
        ) : !failed && <Text wrap="truncate-end">{items.length ? "没有匹配的任务，按 0 清除筛选" : "在微信或飞书里说「三分钟后提醒我喝水」"}</Text>}
        {compactPreview && current && <>
          <Rule />
          <Text color={THEME.muted}>{truncate(current.rule + " · " + result(current), width)}</Text>
        </>}
        <Text color={failed || warning ? THEME.warning : info ? (info.startsWith("已") ? THEME.success : THEME.gold) : THEME.muted}>
          {truncate(notice, width)}
        </Text>
      </Frame>
      <SearchBar search={search} count={filtered.length} />
      <Hints keys={search.editing ? ["Enter 完成", "Esc 清除"] : ["Enter 详情", "h 记录", "? 帮助", "Esc 返回", "↑↓ 选择", "/ 搜索", "r 刷新"]} />
      {!search.editing && current && <Hints keys={actionKeys(current)} />}
    </Box>
  );
}
