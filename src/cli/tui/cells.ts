import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// These ranges contain only standalone, fixed-width cells. Test the entire
// string so a following combining mark or emoji selector always takes the
// grapheme-aware path, even when its base is ASCII.
const simpleCells = /^[\x20-\x7e\u3000-\u3003\u4e00-\u9fff\uff01-\uff60]*$/;

export function displayWidth(text: string): number {
  if (!simpleCells.test(text)) return stringWidth(text);
  let width = text.length;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) width++;
  return width;
}

export function plainText(value: string): string {
  return stripVTControlCharacters(value).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

export function dropLastCharacter(value: string): string {
  return value.slice(0, graphemes.segment(value).containing(value.length - 1)?.index ?? 0);
}

export function truncate(value: string, width: number, fromEnd = false): string {
  if (width <= 0) return "";
  const text = plainText(value).replace(/\n/g, " ");
  const length = displayWidth(text);
  if (length <= width) return text;
  let used = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    used += displayWidth(segment);
    if (fromEnd) {
      if (length - used < width) return "…" + text.slice(index + segment.length);
    } else if (used >= width) return text.slice(0, index) + "…";
  }
  return "…";
}

export function padRight(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - displayWidth(value)));
}

/** Wrap by terminal cells without breaking emoji sequences or dropping empty lines. */
export function wrapCells(value: string, width: number): string[] {
  const lines: string[] = [];
  for (const line of plainText(value).split("\n")) {
    let used = 0;
    let start = 0;
    if (simpleCells.test(line)) {
      for (let i = 0; i < line.length; i++) {
        const size = line.charCodeAt(i) > 127 ? 2 : 1;
        if (used && used + size > width) {
          lines.push(line.slice(start, i));
          start = i;
          used = 0;
        }
        used += size;
      }
      lines.push(line.slice(start));
      continue;
    }
    if (stringWidth(line) <= width) {
      lines.push(line);
      continue;
    }
    for (const { segment, index } of graphemes.segment(line)) {
      const size = displayWidth(segment);
      if (used && used + size > width) {
        lines.push(line.slice(start, index));
        start = index;
        used = 0;
      }
      used += size;
    }
    lines.push(line.slice(start));
  }
  return lines;
}
