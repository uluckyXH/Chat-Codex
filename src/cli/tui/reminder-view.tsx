import React, { useEffect, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { LocalAction, LocalReminder, ReminderPanel } from "../../reminders/service.js";
import { truncate } from "./cells.js";
import { Frame, Hints, Rule, THEME } from "./ui-components.js";

const labels = { pause: "暂停", resume: "恢复", cancel: "取消", retry: "补发未确认的内容，可能重复" };
type Confirmation = { item: LocalReminder; action: LocalAction };

export function ReminderView({ panel, close }: { panel: ReminderPanel; close(): void }): React.JSX.Element {
  const { columns, rows } = useWindowSize();
  const [items, setItems] = useState<LocalReminder[]>([]);
  const [selected, select] = useState<string>();
  const [confirm, setConfirm] = useState<Confirmation>();
  const [info, setInfo] = useState("");
  const width = Math.max(10, columns - 4);
  const count = Math.max(1, Math.floor((rows - 10) / 2));
  const index = Math.max(
    0,
    items.findIndex((i) => i.id === selected),
  );
  const current = confirm?.item ?? items[index];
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
  useInput((input, key) => {
    if (confirm) {
      if (key.escape) setConfirm(undefined);
      if (key.return) {
        setInfo(panel.apply(confirm.item, confirm.action));
        setConfirm(undefined);
        refresh();
      }
      return;
    }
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
    else if (input === "x") setConfirm({ item: current, action: "cancel" });
    else if (input === "f" && current.retry) setConfirm({ item: current, action: "retry" });
    else if (input === "p" && ["active", "paused"].includes(current.status)) {
      setConfirm({ item: current, action: current.status === "active" ? "pause" : "resume" });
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
            {current.project && rows >= 12 && <Text>{truncate("只读检查 · " + current.project, width, true)}</Text>}
            <Text color={current.retry ? THEME.warning : THEME.muted}>
              {truncate(current.last || "等待首次执行", width)}
            </Text>
          </>
        )}
        <Text color={confirm ? THEME.warning : THEME.success}>
          {truncate(
            confirm ? labels[confirm.action] + "「" + confirm.item.title + "」？" : info || "每次到点都会调用 Codex",
            width,
          )}
        </Text>
      </Frame>
      <Hints
        keys={
          confirm
            ? ["Enter 确认", "Esc 放弃"]
            : [
                "Esc 返回",
                "↑↓ 选择",
                ...(current?.retry ? ["f 补发"] : []),
                ...(current?.status === "active" ? ["p 暂停"] : current?.status === "paused" ? ["p 恢复"] : []),
                ...(current ? ["x 取消"] : []),
                "PgUp/PgDn 翻页",
              ]
        }
      />
    </Box>
  );
}
