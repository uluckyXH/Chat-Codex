import type { ChannelPanel } from "../protocol/channel.js";
import { displayTime, ruleLabel } from "./calendar.js";
import type { Job, Run } from "./store.js";

function schedule(job: Job, at: number, label: string) {
  const [date, time] = displayTime(at, job.zone).split(" ");
  const weekday = "日一二三四五六"[new Date(date + "T00:00Z").getUTCDay()];
  const when = `${date} 周${weekday} ${time}`;
  const detail = `${ruleLabel(job.rule)} · ${job.zone}`;
  return { title: label, lines: [when, detail] };
}

/** One snapshot supplies both the text receipt and the interactive card. */
export function createdNotice(job: Job) {
  const once = job.rule.kind === "once";
  const label = job.cwd ? (once ? "执行时间" : "下次执行") : once ? "提醒时间" : "下次提醒";
  const timing = schedule(job, job.next!, label);
  const group = job.destination.kind === "group";
  const panel: ChannelPanel = { headline: job.instruction, sections: [timing] };
  if (job.condition) panel.sections.push({ title: "通知条件", lines: [job.condition] });
  if (group) panel.sections.push({ title: "投递范围", lines: ["结果将发到本群。"] });
  const text = [
    "【Chat-Codex · 已设置】\n" + job.instruction,
    `╭─ ${label}\n│ ${timing.lines[0]}\n╰─ ${timing.lines[1]}`,
    job.condition && "▸ 通知条件\n" + job.condition,
    group && "结果将发到本群。",
    "发 /timer 查看或管理。",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { title: job.cwd ? "定时任务已设置" : "提醒已设置", panel, text };
}

function resultHeading(run: Run) {
  const title = run.job.cwd ? "定时任务结果" : "到点提醒";
  const timing = schedule(run.job, run.due, "计划时间");
  const prefix = `╭─【Chat-Codex · ${title}】\n│ ${timing.lines[0]}\n╰─ ${timing.lines[1]}\n\n`;
  return { title, timing, prefix };
}

/** Reserve the heading before pagination so retries use the exact same wire text. */
export function resultText(run: Run, answer: string) {
  return resultHeading(run).prefix + answer;
}

/** Older pages and continuations keep their saved contents unchanged. */
export function resultCard(run: Run) {
  const { title, timing, prefix } = resultHeading(run);
  const page = run.pages.at(-1)!;
  if (run.pages.length !== 1 || !page.startsWith(prefix)) return { title };
  return { title, panel: { headline: page.slice(prefix.length), sections: [timing] } };
}
