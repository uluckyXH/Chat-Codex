import React, { useCallback, useState } from "react";
import { Text, useWindowSize, type Key } from "ink";
import { dropLastCharacter, plainText, truncate } from "./cells.js";
import { THEME } from "./ui-components.js";

export function useSearch() {
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState(false);
  const needle = query.trim().toLowerCase();
  const matches = useCallback((...parts: (string | undefined)[]) =>
    !needle || parts.some((part) => part?.toLowerCase().includes(needle)), [needle]);
  function reset(value = "") {
    setQuery(value);
    setEditing(false);
  }
  // Capture even single-letter shortcuts while the search prompt has focus.
  function handle(input: string, key: Key): boolean {
    if (!editing) {
      if (input === "/") setEditing(true);
      else if (key.escape && query) reset();
      else return false;
    } else if (key.escape) reset();
    else if (key.return || key.downArrow || key.upArrow) setEditing(false);
    else if (key.backspace || key.delete) setQuery(dropLastCharacter);
    else if (key.ctrl && input === "u") setQuery("");
    else if (!key.ctrl && !key.meta && !key.tab && input) {
      const addition = plainText(input).replace(/\n/g, " ");
      setQuery((text) => text + addition);
    }
    return true;
  }
  return { query, editing, handle, matches, reset };
}

export function SearchBar({ search, count }: { search: ReturnType<typeof useSearch>; count: number }): React.JSX.Element | null {
  const { columns } = useWindowSize();
  if (!search.editing && !search.query) return null;
  const prompt = search.editing ? "Enter 完成" : "Esc 清除";
  return (
    <Text wrap="truncate-end" color={THEME.inbound}>
      {"  / "}{truncate(search.query, columns - 33, true)}{search.editing ? "▏" : ""}  {count} 条  {prompt}
    </Text>
  );
}
