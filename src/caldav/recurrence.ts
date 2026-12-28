// Which days belong to a series: the occurrences of a recurrence rule
// (RFC 5545 §3.3.10). The client expands series itself; this is for the one
// question the proxy has to answer.

import type { Steps } from "../util/slices.js";

const DAY_MS = 86_400_000;
const WEEKDAYS = ["su", "mo", "tu", "we", "th", "fr", "sa"];
/** How far from the start of a series its days are looked for. */
const MAX_DAYS = 200 * 366;
/** Entries of a list in the rule. A month has 62 days counted from both ends, and nobody writes them all. */
const MAX_ENTRIES = 62;

/** A rule as the JSCalendar conversion gives it. `until` is on the clock of the start. */
export interface Rule {
  frequency?: unknown;
  interval?: unknown;
  firstDayOfWeek?: unknown;
  byDay?: { day: string; nthOfPeriod?: number }[] | null;
  byMonthDay?: number[] | null;
  byMonth?: string[] | null;
  bySetPosition?: number[] | null;
  count?: number | null;
  until?: string | null;
  [other: string]: unknown;
}

// Days are counted from 1 January 1970, a Thursday.
const dayOf = (year: number, month: number, day: number) => new Date(0).setUTCFullYear(year, month, day) / DAY_MS;
const numberOf = (local: string) => Date.parse(`${local.slice(0, 10)}T00:00:00Z`) / DAY_MS;
const weekdayOf = (day: number) => (((day + 4) % 7) + 7) % 7;
const partsOf = (day: number) => {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate() };
};
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/**
 * Those of `wanted` at which the series that starts at `start` has an
 * occurrence, all of them LocalDateTimes on one clock. For a rule with parts
 * this doesn't know (by the hour, by week number, by day of the year) or with
 * endless lists only the start itself, and nothing more than 200 years after it.
 */
export function* occurrencesAmong(rule: Rule, start: string, wanted: Iterable<string>): Steps<Set<string>> {
  const found = new Set<string>();
  const first = numberOf(start);
  const looksFor = new Map<number, string>();
  let last = -Infinity;
  for (const key of wanted) {
    if (key === start) found.add(key);
    else if (key > start && key.slice(10) === start.slice(10) && !(rule.until && key > rule.until)) {
      const day = numberOf(key);
      if (!(day - first <= MAX_DAYS)) continue;
      looksFor.set(day, key);
      last = Math.max(last, day);
    }
  }
  if (looksFor.size === 0) return found;
  if (["byHour", "byMinute", "bySecond", "byWeekNo", "byYearDay"].some((k) => rule[k] != null)) return found;
  if ([rule.byDay, rule.byMonthDay, rule.byMonth, rule.bySetPosition].some((list) => list && list.length > MAX_ENTRIES)) return found;

  const interval = Math.min(MAX_DAYS + 1, Math.max(1, Math.trunc(Number(rule.interval)) || 1));
  const from = partsOf(first);
  const months = rule.byMonth ? new Set(rule.byMonth.map((m) => Number.parseInt(m, 10) - 1)) : null;
  const monthDaysWanted = rule.byMonthDay ? new Set(rule.byMonthDay) : null;
  const byDay = rule.byDay?.map(({ day, nthOfPeriod }) => ({ weekday: WEEKDAYS.indexOf(day), nth: nthOfPeriod ?? 0 })) ?? null;
  const weekdays = byDay && new Set(byDay.map((d) => d.weekday));
  const inMonths = (day: number) => !months || months.has(partsOf(day).month);
  const onWeekday = (day: number) => !weekdays || weekdays.has(weekdayOf(day));
  /** BYMONTHDAY, counted from the first or, below 0, from the last day of the month. */
  const onMonthDay = (day: number) => {
    if (!monthDaysWanted) return true;
    const { year, month, day: d } = partsOf(day);
    return monthDaysWanted.has(d) || monthDaysWanted.has(day - dayOf(year, month + 1, 1));
  };

  /** The days from `begin` up to `end` that BYDAY names, with "2MO" counted among them. */
  const weekdaysIn = (begin: number, end: number) =>
    byDay!.flatMap(({ weekday, nth }) => {
      const earliest = begin + ((weekday - weekdayOf(begin) + 7) % 7);
      const count = Math.ceil((end - earliest) / 7);
      if (!nth) return Array.from({ length: Math.max(0, count) }, (_, i) => earliest + i * 7);
      const i = nth > 0 ? nth - 1 : count + nth;
      return i >= 0 && i < count ? [earliest + i * 7] : [];
    });
  const monthDays = (year: number, month: number) => {
    const [begin, end] = [dayOf(year, month, 1), dayOf(year, month + 1, 1)];
    if (monthDaysWanted) return range(begin, end).filter((d) => onMonthDay(d) && onWeekday(d));
    if (byDay) return weekdaysIn(begin, end);
    return begin + from.day - 1 < end ? [begin + from.day - 1] : [];
  };
  const firstOfWeek = first - ((weekdayOf(first) - Math.max(0, WEEKDAYS.indexOf(String(rule.firstDayOfWeek ?? "mo"))) + 7) % 7);
  /** Where the period `n` periods after the first begins, NaN when no calendar goes that far. */
  const begins = (n: number): number => {
    switch (rule.frequency) {
      case "daily": return first + n * interval;
      case "weekly": return firstOfWeek + n * interval * 7;
      case "monthly": return dayOf(from.year, from.month + n * interval, 1);
      case "yearly": return dayOf(from.year + n * interval, 0, 1);
      default: return NaN;
    }
  };
  const daysOf = (begin: number): number[] => {
    if (rule.frequency === "daily") return inMonths(begin) && onWeekday(begin) && onMonthDay(begin) ? [begin] : [];
    if (rule.frequency === "weekly") {
      return range(begin, begin + 7).filter((d) => inMonths(d) && (weekdays ? weekdays.has(weekdayOf(d)) : weekdayOf(d) === weekdayOf(first)));
    }
    const { year, month } = partsOf(begin);
    if (rule.frequency === "monthly") return inMonths(begin) ? monthDays(year, month) : [];
    if (!months && byDay && !monthDaysWanted) return weekdaysIn(begin, dayOf(year + 1, 0, 1));
    return [...(months ?? (monthDaysWanted ? range(0, 12) : [from.month]))].flatMap((m) => monthDays(year, m));
  };

  // The start counts as the first occurrence, also when the rule doesn't produce it.
  let left = rule.count ? rule.count - 1 : Infinity;
  for (let n = 0; left > 0; n++) {
    yield;
    const begin = begins(n);
    // Also ends for NaN.
    if (!(begin <= last)) break;
    let days = [...new Set(daysOf(begin))].sort((a, b) => a - b);
    if (rule.bySetPosition) days = [...new Set(rule.bySetPosition.flatMap((i) => days.at(i > 0 ? i - 1 : i) ?? []))].sort((a, b) => a - b);
    for (const day of days) {
      if (day <= first) continue;
      const key = looksFor.get(day);
      if (key !== undefined) found.add(key);
      if (--left <= 0) break;
    }
  }
  return found;
}
