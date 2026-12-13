import React, { useState } from "react";
import { Text, useInput, useWindowSize } from "ink";
import { displayWidth, padRight, wrapCells } from "./cells.js";
import { Frame, Rule, THEME } from "./ui-components.js";

export type DetailRow = { label: string; value: string } | { title: string };

/** Scroll physical lines so a long path, exception or channel list remains readable. */
export function Details({ title, rows, subtitle, accent }: {
  title: string;
  rows: DetailRow[];
  subtitle: string;
  accent?: string;
}): React.JSX.Element {
  const size = useWindowSize();
  const width = Math.max(4, size.columns - 4);
  const visible = Math.max(1, size.rows - 5);
  const labelWidth = Math.min(Math.floor(width / 2), Math.max(...rows.map((row) => "label" in row ? displayWidth(row.label) + 2 : 0)));
  const lines: DetailRow[] = [];
  for (const row of rows) {
    if ("title" in row) {
      lines.push(row);
      continue;
    }
    const indent = row.label ? labelWidth : 0;
    const labels = wrapCells(row.label, Math.max(2, indent - 2));
    const values = wrapCells(row.value, width - indent);
    for (let i = 0; i < Math.max(labels.length, values.length); i++) {
      lines.push({ label: padRight(labels[i] ?? "", indent), value: values[i] ?? "" });
    }
  }
  const [offset, setOffset] = useState(0);
  const max = Math.max(0, lines.length - visible);
  const top = Math.min(offset, max);
  useInput((input, key) => {
    const step = key.pageUp ? -visible : key.pageDown ? visible : key.upArrow || input === "k" ? -1 : key.downArrow || input === "j" ? 1 : 0;
    setOffset((prev) => key.home ? 0 : key.end ? max : Math.max(0, Math.min(max, Math.min(prev, max) + step)));
  });
  return (
    <Frame title={title} subtitle={max ? `↑↓ ${top + 1}–${top + visible}/${lines.length}` : subtitle} accent={accent}>
      {lines.slice(top, top + visible).map((line, i) => "title" in line
        ? <Rule title={line.title} key={top + i} />
        : <Text key={top + i}><Text color={THEME.muted}>{line.label}</Text>{line.value}</Text>)}
    </Frame>
  );
}
