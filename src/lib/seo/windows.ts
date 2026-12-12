/**
 * Search Console time windows. Pure: no database.
 *
 * Every window ends on the last day the sync covers (three days back, because
 * Google is still filling in the most recent days), so "3 days" means the last
 * three complete days, not today and the two days before.
 */

export const GSC_WINDOWS = [3, 7, 15, 28] as const;
export type GscWindow = (typeof GSC_WINDOWS)[number];
export const DEFAULT_GSC_WINDOW: GscWindow = 28;

/** The window named in the address bar, or the page's default (28 days unless given) for anything else. */
export function parseGscWindow(value: string | undefined | null, fallback: GscWindow = DEFAULT_GSC_WINDOW): GscWindow {
  const n = Number(value);
  return (GSC_WINDOWS as readonly number[]).includes(n) ? (n as GscWindow) : fallback;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export interface WindowRange {
  /** First day in the window, YYYY-MM-DD. */
  startDate: string;
  /** Last day in the window, YYYY-MM-DD. */
  endDate: string;
}

/** The `days` days that end on `periodEnd` (inclusive). */
export function windowRange(periodEnd: Date, days: number): WindowRange {
  const end = new Date(Date.UTC(periodEnd.getUTCFullYear(), periodEnd.getUTCMonth(), periodEnd.getUTCDate()));
  const start = new Date(end.getTime() - (days - 1) * 86_400_000);
  return { startDate: ymd(start), endDate: ymd(end) };
}

export interface DayRow {
  /** YYYY-MM-DD */
  key: string;
  clicks: number;
  impressions: number;
  position: number | null;
}

export interface WindowTotals {
  clicks: number;
  impressions: number;
  /** Average position weighted by impressions, as Search Console does; null with no impressions. */
  position: number | null;
  /** How many days of the window have a stored row. A day Google reported nothing for has none. */
  daysWithData: number;
}

/** Add up the daily totals that fall inside the window. */
export function sumWindow(rows: DayRow[], range: WindowRange): WindowTotals {
  let clicks = 0;
  let impressions = 0;
  let weighted = 0;
  let daysWithData = 0;
  for (const r of rows) {
    if (r.key < range.startDate || r.key > range.endDate) continue;
    daysWithData++;
    clicks += r.clicks;
    impressions += r.impressions;
    if (r.position !== null) weighted += r.position * r.impressions;
  }
  return { clicks, impressions, position: impressions > 0 ? weighted / impressions : null, daysWithData };
}

/** "24 Nov to 30 Nov 2026" */
export function describeRange(range: WindowRange): string {
  const fmt = (s: string, withYear: boolean) =>
    new Date(`${s}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC" });
  return range.startDate === range.endDate ? fmt(range.endDate, true) : `${fmt(range.startDate, false)} to ${fmt(range.endDate, true)}`;
}
