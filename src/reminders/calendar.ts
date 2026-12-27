/** Interpret structured schedules only. Natural language is handled by Codex. */
export type Rule =
  | { kind: "once"; at: number }
  | { kind: "interval"; first: number; period: number }
  | { kind: "calendar"; time: string; days?: number[]; day?: number; month?: number; missing?: "skip" | "last" };

export class TimerInputError extends Error {}
export function requireInput(ok: unknown, hint: string): asserts ok {
  if (!ok) throw new TimerInputError(hint);
}

const dayMs = 86_400_000;
const minute = 60_000;
const formats = new Map<string, Intl.DateTimeFormat>();

export function localTime(ms: number, zone: string): string {
  let fmt = formats.get(zone);
  if (!fmt) {
    requireInput(typeof zone === "string" && zone.length > 0 && zone.length <= 80, "请选择有效时区。");
    try {
      fmt = new Intl.DateTimeFormat("sv-SE", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      throw new TimerInputError("时区无效，请确认所在城市。");
    }
    if (formats.size >= 64) formats.delete(formats.keys().next().value!);
    formats.set(zone, fmt);
  }
  const fields = Object.fromEntries(fmt.formatToParts(ms).map((p) => [p.type, p.value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}`;
}

export function localDate(ms: number, zone: string): string {
  return localTime(ms, zone).slice(0, 10);
}

export function displayTime(ms: number, zone: string): string {
  return localTime(ms, zone).replace("T", " ");
}

// Probe both sides of an offset transition. Pick the first occurrence of a folded minute.
// If the requested minute is skipped, use the first valid minute on that date.
function wallInstant(date: string, time: string, zone: string): number | undefined {
  const wall = Date.parse(`${date}T${time}:00Z`);
  requireInput(Number.isFinite(wall) && new Date(wall).toISOString().slice(0, 10) === date, "日期不存在，请核对日期。");
  const offsets = [
    ...new Set(
      [-dayMs, 0, dayMs].map((d) => {
        const t = wall + d;
        return Date.parse(localTime(t, zone) + "Z") - t;
      }),
    ),
  ].sort((a, b) => b - a);
  for (let t = wall; t < wall + dayMs && new Date(t).toISOString().startsWith(date); t += minute) {
    for (const offset of offsets) {
      if (localTime(t - offset, zone) === new Date(t).toISOString().slice(0, 19)) return t - offset;
    }
    if (offsets.length === 1) break;
  }
}

export function nextTime(rule: Rule, zone: string, after: number): number | null {
  if (rule.kind === "once") return rule.at > after ? rule.at : null;
  if (rule.kind === "interval") {
    return rule.first + Math.max(0, Math.floor((after - rule.first) / rule.period) + 1) * rule.period;
  }
  const start = Date.parse(localDate(after, zone) + "T00:00:00Z");
  for (let i = 0; i <= 8 * 366; i++) {
    const day = new Date(start + i * dayMs);
    if (rule.days && !rule.days.includes(day.getUTCDay() || 7)) continue;
    if (rule.month && day.getUTCMonth() + 1 !== rule.month) continue;
    if (rule.day) {
      const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
      if (day.getUTCDate() !== (rule.missing === "last" ? Math.min(rule.day, last) : rule.day)) continue;
    }
    const when = wallInstant(day.toISOString().slice(0, 10), rule.time, zone);
    if (when !== undefined && when > after) return when;
  }
  throw new TimerInputError("找不到有效的下次日期，请检查重复规则。");
}

export function readRule(a: Record<string, unknown>, anchor: number, zone: string): Rule {
  localTime(anchor, zone);
  if (a.kind === "after" || a.kind === "interval") {
    const seconds = a.seconds;
    requireInput(
      typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 10 * 366 * 86400,
      "请提供有效的时长。",
    );
    requireInput(
      !a.time && !a.date && !a.day && !a.month && (!a.days || (Array.isArray(a.days) && !a.days.length)),
      "相对时长不能同时指定日历时间。",
    );
    if (a.kind === "after") return { kind: "once", at: anchor + seconds * 1000 };
    return { kind: "interval", first: anchor + seconds * 1000, period: seconds * 1000 };
  }
  const time = a.time;
  requireInput(typeof time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time), "还需要确认具体时间。");
  requireInput(!a.seconds, "请只指定一种计时方式。");
  if (a.kind === "once") {
    requireInput(
      typeof a.date === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(a.date) &&
        !a.day &&
        !a.month &&
        (!a.days || (Array.isArray(a.days) && !a.days.length)),
      "请确认完整日期。",
    );
    const at = wallInstant(a.date, time, zone);
    requireInput(at !== undefined && at > anchor, "此时间已过或日期不存在，请确认新的时间。");
    return { kind: "once", at };
  }
  requireInput(!a.date, "重复规则不能同时指定单次日期。");
  if (a.kind === "weekly") {
    requireInput(
      Array.isArray(a.days) &&
        a.days.length > 0 &&
        a.days.length <= 7 &&
        a.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7) &&
        !a.day &&
        !a.month,
      "请确认每周哪几天提醒。",
    );
    return { kind: "calendar", days: [...new Set<number>(a.days)].sort(), time };
  }
  requireInput(!a.days || (Array.isArray(a.days) && !a.days.length), "星期只适用于每周规则。");
  if (a.kind === "daily" && !a.day && !a.month) return { kind: "calendar", time };
  requireInput(a.kind === "monthly" || a.kind === "yearly", "请确认提醒的时间规则。");
  const { day, month, missing } = a;
  requireInput(typeof day === "number" && Number.isInteger(day) && day > 0 && day <= 31, "请确认每月几号。");
  if (a.kind === "yearly") {
    requireInput(
      typeof month === "number" &&
        Number.isInteger(month) &&
        month >= 1 &&
        month <= 12 &&
        day <= new Date(Date.UTC(2000, month, 0)).getUTCDate(),
      "请确认有效的月和日。",
    );
  } else requireInput(!month, "每月规则无需指定月份。");
  const edge = a.kind === "monthly" ? day > 28 : month === 2 && day === 29;
  requireInput(!edge || missing === "skip" || missing === "last", "日期不存在时，要跳过还是改到月底？");
  return {
    kind: "calendar",
    time,
    day,
    ...(typeof month === "number" && month ? { month } : {}),
    ...(edge ? { missing: missing === "last" ? ("last" as const) : ("skip" as const) } : {}),
  };
}

export function ruleLabel(rule: Rule) {
  if (rule.kind === "once") return "单次";
  if (rule.kind === "interval") {
    return rule.period % minute === 0 ? `每 ${rule.period / minute} 分钟` : `每 ${rule.period / 1000} 秒`;
  }
  const frequency = rule.days
    ? "每周" + rule.days.map((d) => "一二三四五六日"[d - 1]).join("、")
    : rule.day
      ? (rule.month ? `每年 ${rule.month} 月` : "每月") + `${rule.day} 日`
      : "每天";
  return (
    frequency + " " + rule.time + (rule.missing === "last" ? "（缺日取月底）" : rule.missing ? "（缺日跳过）" : "")
  );
}
