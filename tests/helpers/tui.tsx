import React from "react";
import { render as renderInk } from "ink-testing-library";

export function setWindowSize(view: ReturnType<typeof renderInk>, columns: number, rows: number): void {
  Object.defineProperties(view.stdout, {
    columns: { value: columns, configurable: true },
    rows: { value: rows, configurable: true },
  });
  view.stdout.emit("resize");
}

export function render(tree: React.ReactElement): ReturnType<typeof renderInk> {
  // ink-testing-library sets only columns. Mount the UI after setting both
  // dimensions so its first useWindowSize() never inherits the caller's TTY.
  const view = renderInk(<></>);
  setWindowSize(view, 100, 24);
  view.rerender(tree);
  return view;
}
