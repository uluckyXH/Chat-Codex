import React, { useEffect, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { LocalAction, LocalReminder, ReminderPanel } from "../../reminders/service.js";
import { truncate } from "./cells.js";
import { Frame, Hints, Rule, THEME } from "./ui-components.js";

export function ReminderView({ panel, close }: { panel: ReminderPanel; close(): void }): React.JSX.Element {
  const { columns, rows } = useWindowSize();
  const [items, setItems] = useState<LocalReminder[]>([]);
  const [selected, select] = useState<string>();
  const [info, setInfo] = useState("");
  const width = Math.max(10, columns - 4);
  const count = Math.max(1, Math.floor((rows - 10) / 2));
  const index = Math.max(
    0,
    items.findIndex((i) => i.id === selected),
  );
  const current = items[index];
  const first = Math.floor(index / count) * count;
  const refresh = () => {
    try {
      setItems(panel.list());
    } catch {
      setItems([]);
      setInfo("读取失败，请检查数据目录。");
    }
  };
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [panel]);
  const apply = (item: LocalReminder, action: LocalAction) => {
    setInfo(panel.apply(item, action));
    refresh();
  };
  useInput((input, key) => {
    if (key.escape || input === "t" || input === "q") return close();
    if (!current) return;
    setInfo("");
    const step = key.pageUp
      ? -count
      : key.pageDown
        ? count
        : key.upArrow || input === "k"
          ? -1
          : key.downArrow || input === "j"
            ? 1
            : 0;
    if (step) select(items[Math.max(0, Math.min(items.length - 1, index + step))]?.id);
    else if (input === "x") apply(current, "cancel");
    else if (input === "f" && current.retry) apply(current, "retry");
    else if (input === "p" && ["active", "paused"].includes(current.status)) {
      apply(current, current.status === "active" ? "pause" : "resume");
    }
  });
  return (
    <Box flexDirection="column">
      <Frame title="定时任务" subtitle={current ? `${index + 1} / ${items.length}` : "暂无任务"} accent={THEME.brand}>
        {!items.length && <Text wrap="truncate-end">在微信或飞书里说「三分钟后提醒我喝水」</Text>}
        {items.slice(first, first + count).map((item, i) => {
          const active = i + first === index;
          return (
            <Box key={item.id} flexDirection="column">
              <Text bold={active} color={active ? THEME.brand : undefined}>
                {truncate((active ? "› " : "  ") + item.title, width)}
              </Text>
              <Text color={item.retry ? THEME.warning : THEME.muted}>
                {truncate("  " + item.next + (item.last ? " · " + item.last : ""), width)}
              </Text>
            </Box>
          );
        })}
        {current && (
          <>
            <Rule />
            <Text>{truncate(current.channel, width)}</Text>
            {current.project && rows >= 12 && <Text>{truncate("项目 · " + current.project, width, true)}</Text>}
            <Text color={current.retry ? THEME.warning : THEME.muted}>
              {truncate(current.last || "等待首次执行", width)}
            </Text>
          </>
        )}
        <Text color={!info && current?.retry ? THEME.warning : THEME.success}>
          {truncate(info || (current?.retry ? "补发可能重复，请先核对收件记录" : "每次到点都会调用 Codex"), width)}
        </Text>
      </Frame>
      <Hints
        keys={[
          "Esc 返回",
          "↑↓ 选择",
          ...(current?.retry ? ["f 补发"] : []),
          ...(current?.status === "active" ? ["p 暂停"] : current?.status === "paused" ? ["p 恢复"] : []),
          ...(current ? ["x 取消"] : []),
          "PgUp/PgDn 翻页",
        ]}
      />
    </Box>
  );
}
