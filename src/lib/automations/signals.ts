/**
 * Pure rules that decide when a time- or sync-based trigger fires. No database
 * and no clock of their own, so they can be tested directly.
 */

/** How many days before the month starts a report still counts for that month. */
const EARLY_REPORT_DAYS = 5;

export interface ReportDueWindow {
  /** First instant of the current month (UTC). */
  monthStart: Date;
  /** A monthly report created on or after this instant covers last month. */
  reportsSince: Date;
  /** Last month as YYYY-MM, the month the report is about. */
  period: string;
}

export function reportDueWindow(now: Date): ReportDueWindow {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const reportsSince = new Date(monthStart.getTime() - EARLY_REPORT_DAYS * 86_400_000);
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return { monthStart, reportsSince, period: prev.toISOString().slice(0, 7) };
}

/**
 * Clients whose monthly report for last month is due and has not been flagged
 * yet. A client is due when it existed before this month started, has no
 * monthly report for last month (labelled YYYY-MM, or created since shortly
 * before the month turned), and "report due" has not fired for it this month.
 */
export function dueReportClientIds(input: {
  now: Date;
  clients: { id: string; createdAt: Date }[];
  reports: { clientId: string; month: string; createdAt: Date }[];
  alreadyFired: Iterable<string>;
}): string[] {
  const w = reportDueWindow(input.now);
  const fired = new Set(input.alreadyFired);
  const covered = new Set(
    input.reports.filter((r) => r.month.trim() === w.period || r.createdAt >= w.reportsSince).map((r) => r.clientId),
  );
  return input.clients
    .filter((c) => c.createdAt < w.monthStart && !covered.has(c.id) && !fired.has(c.id))
    .map((c) => c.id);
}

/**
 * Reviews added since the last successful read. Zero unless the previous count
 * was itself read from Google: the first read only sets the baseline, so a
 * profile's existing reviews never count as new.
 */
export function newReviewsSince(prev: { reviewCount: number; reviewsState: string | null }, nextCount: number): number {
  if (prev.reviewsState !== "ok") return 0;
  return Math.max(0, nextCount - prev.reviewCount);
}
