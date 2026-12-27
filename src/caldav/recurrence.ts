// Whether a recurrence rule (RFC 5545 §3.3.10) has an occurrence at a given
// time. The client expands series itself; this is for the one question the
// proxy has to answer: does a day belong to a series.

const DAY_MS = 86_400_000;
const WEEKDAYS = ["su", "mo", "tu", "we", "th", "fr", "sa"];
/** How far from the start of a series a day is looked for. */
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

const dayOf = (year: number, month: number, day: number) => new Date(0).setUTCFullYear(year, month, day) / DAY_MS;
const partsOf = (day: number) => {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate(), weekday: d.getUTCDay() };
};
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/**
 * Whether the series that starts at `start` has an occurrence at `at`, both
 * LocalDateTimes on one clock. False as well for a rule with parts this
 * doesn't know (by the hour, by week number, by day of the year) or with
 * endless lists, and more than 200 years after the start.
 */
export function hasOccurrence(rule: Rule, start: string, at: string): boolean {
  if (at === start) return true;
  if (at < start || at.slice(10) !== start.slice(10) || (rule.until && at > rule.until)) return false;
  if (["byHour", "byMinute", "bySecond", "byWeekNo", "byYearDay"].some((k) => rule[k] != null)) return false;
  if ([rule.byDay, rule.byMonthDay, rule.byMonth, rule.bySetPosition].some((list) => list && list.length > MAX_ENTRIES)) return false;
  const interval = Math.max(1, Math.trunc(Number(rule.interval)) || 1);
  const first = Date.parse(`${start.slice(0, 10)}T00:00:00Z`) / DAY_MS;
  const wanted = Date.parse(`${at.slice(0, 10)}T00:00:00Z`) / DAY_MS;
  if (wanted - first > MAX_DAYS) return false;
  const from = partsOf(first);
  const months = rule.byMonth?.map((m) => Number.parseInt(m, 10) - 1) ?? null;
  const byDay = rule.byDay ?? null;
  const inMonths = (day: number) => !months || months.includes(partsOf(day).month);
  /** BYMONTHDAY, counted from the first or, below 0, from the last day of the month. */
  const onMonthDay = (day: number) => {
    const { year, month, day: d } = partsOf(day);
    return !rule.byMonthDay || rule.byMonthDay.includes(d) || rule.byMonthDay.includes(day - dayOf(year, month + 1, 1));
  };
  const onWeekday = (day: number) => !byDay || byDay.some((d) => d.day === WEEKDAYS[partsOf(day).weekday]);

  /** The days of `days` that BYDAY names, with "2MO" counted among them. */
  const weekdaysIn = (days: number[]) =>
    byDay!.flatMap(({ day, nthOfPeriod: n }) => {
      const those = days.filter((d) => WEEKDAYS[partsOf(d).weekday] === day);
      return n ? those.slice(n > 0 ? n - 1 : n, n > 0 ? n : n + 1 || undefined) : those;
    });
  const monthDays = (year: number, month: number) => {
    const days = range(dayOf(year, month, 1), dayOf(year, month + 1, 1));
    if (rule.byMonthDay) return days.filter((d) => onMonthDay(d) && onWeekday(d));
    return byDay ? weekdaysIn(days) : days.slice(from.day - 1, from.day);
  };
  /** The occurrences of the period `n` periods after the first. */
  const period = (n: number): { begins: number; days: number[] } | null => {
    switch (rule.frequency) {
      case "daily": {
        const day = first + n * interval;
        return { begins: day, days: inMonths(day) && onWeekday(day) && onMonthDay(day) ? [day] : [] };
      }
      case "weekly": {
        const opens = Math.max(0, WEEKDAYS.indexOf(String(rule.firstDayOfWeek ?? "mo")));
        const begins = first - ((from.weekday - opens + 7) % 7) + n * interval * 7;
        return { begins, days: range(begins, begins + 7).filter((d) => inMonths(d) && (byDay ? onWeekday(d) : partsOf(d).weekday === from.weekday)) };
      }
      case "monthly": {
        const begins = dayOf(from.year, from.month + n * interval, 1);
        const { year, month } = partsOf(begins);
        return { begins, days: inMonths(begins) ? monthDays(year, month) : [] };
      }
      case "yearly": {
        const year = from.year + n * interval;
        const begins = dayOf(year, 0, 1);
        if (!months && byDay && !rule.byMonthDay) return { begins, days: weekdaysIn(range(begins, dayOf(year + 1, 0, 1))) };
        return { begins, days: (months ?? (rule.byMonthDay ? range(0, 12) : [from.month])).flatMap((m) => monthDays(year, m)) };
      }
      default:
        return null;
    }
  };

  // The start counts as the first occurrence, also when the rule doesn't produce it.
  let left = rule.count ? rule.count - 1 : Infinity;
  for (let n = 0; left > 0; n++) {
    const p = period(n);
    if (!p || p.begins > wanted) return false;
    let days = [...new Set(p.days)].sort((a, b) => a - b);
    if (rule.bySetPosition) days = [...new Set(rule.bySetPosition.flatMap((i) => days.at(i > 0 ? i - 1 : i) ?? []))].sort((a, b) => a - b);
    for (const day of days) {
      if (day <= first) continue;
      if (day === wanted) return true;
      if (day > wanted || --left <= 0) return false;
    }
  }
  return false;
}
