import type { TextPageFormat } from "../protocol/channel.js";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Fit the actual wire payload, reserving the title and page number before slicing. */
export function textPages(
  text: string,
  fits: (s: string) => boolean,
  maxUnits: number,
  questionRef?: string,
  format: TextPageFormat = "numbered",
): string[] {
  if (fits(text)) return [text];
  const header = (page: number, total: number) => {
    if (format === "plain") return "";
    const label = questionRef ? `问题 ${questionRef}` : page === 1 ? "内容较长，已分段" : "续";
    return `【Chat-Codex ${label} · ${page}/${total}】\n`;
  };
  const pages: string[] = [];
  let offset = 0;
  const segments = segmenter.segment(text);
  while (offset < text.length) {
    if (pages.length === 9999) throw new RangeError("消息过长，请在本机查看。");
    const prefix = header(pages.length + 1, 9999);
    let lo = offset,
      hi = Math.min(text.length, offset + maxUnits);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(prefix + text.slice(offset, mid))) lo = mid;
      else hi = mid - 1;
    }
    if (lo < text.length) {
      const lineBreak = text.lastIndexOf("\n", lo - 1);
      if (lineBreak >= offset + (lo - offset) / 2) lo = lineBreak + 1;
      else lo = segments.containing(lo)?.index ?? lo;
    }
    if (lo <= offset) throw new RangeError("单个字符超出渠道长度限制。");
    pages.push(text.slice(offset, lo));
    offset = lo;
  }
  return format === "plain" ? pages : pages.map((body, i) => header(i + 1, pages.length) + body);
}
