import { IncidentStatus, Prisma, ReportStatus, TaskStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getGoogleAccessToken } from "@/lib/integrations/google-auth";
import { GA4_SCOPE, ga4RunReport, toTotals, type Ga4ReportRow } from "@/lib/integrations/ga4";
import { GSC_SCOPE, gscQuery } from "@/lib/integrations/gsc";

/**
 * Draft of a client's monthly report, filled from what the tool can actually
 * read: Google Analytics, Search Console and its own task and incident
 * records. A number that cannot be read is left empty with the reason noted;
 * it is never guessed and never zero-filled. The draft is for the owner to
 * check: nothing here marks it ready for a client or sends it.
 */

type Env = Record<string, string | undefined>;
type FetchLike = typeof fetch;

export interface MonthBounds {
  /** YYYY-MM */
  period: string;
  startDate: string;
  endDate: string;
  start: Date;
  /** First instant of the following month. */
  endExclusive: Date;
}

/** The calendar month named by "YYYY-MM", or null when the text is not a month. */
export function monthBounds(period: string): MonthBounds | null {
  const m = /^(\d{4})-(\d{2})$/.exec(period.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  const start = new Date(Date.UTC(year, month - 1, 1));
  const endExclusive = new Date(Date.UTC(year, month, 1));
  const last = new Date(endExclusive.getTime() - 86_400_000);
  return { period: `${m[1]}-${m[2]}`, startDate: start.toISOString().slice(0, 10), endDate: last.toISOString().slice(0, 10), start, endExclusive };
}

/** The month before `now` (UTC), as YYYY-MM. */
export function previousPeriod(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

/**
 * Organic search sessions and key events from a channel breakdown. A report
 * that came back without an "Organic Search" row means there were none, which
 * is a real zero.
 */
export function organicFromChannels(rows: Ga4ReportRow[]): { sessions: number; keyEvents: number } {
  const row = rows.find((r) => (r.dims[0] ?? "").toLowerCase() === "organic search");
  if (!row) return { sessions: 0, keyEvents: 0 };
  const t = toTotals(row.values);
  return { sessions: t.sessions, keyEvents: t.keyEvents };
}

export interface DraftEvidence {
  autoDraft: true;
  period: string;
  range: { startDate: string; endDate: string };
  pulledAt: string;
  analytics: { property: string; organicSessions: number; organicKeyEvents: number }[];
  searchConsole: { site: string; clicks: number; impressions: number }[];
  /** Why a number is empty, in plain words. */
  notes: string[];
}

export type DraftResult =
  | { created: true; reportId: string; clientName: string; organicSessions: number | null; notes: string[] }
  /** `retry`: Google gave no answer; the caller should try again later instead of saving an empty number. */
  | { created: false; reason: string; retry?: boolean };

/**
 * Create the draft for one client and month. Does nothing when a monthly
 * report for that month already exists, so it is safe to run again.
 */
export async function draftMonthlyReport(
  input: { organizationId: string; clientId: string; period: string },
  deps: {
    env?: Env;
    fetchImpl?: FetchLike;
    now?: Date;
    /** Save the draft even when Google gave no answer (the number stays empty, with the reason). */
    finalAttempt?: boolean;
  } = {},
): Promise<DraftResult> {
  const bounds = monthBounds(input.period);
  if (!bounds) return { created: false, reason: `"${input.period}" is not a month (expected YYYY-MM)` };
  const now = deps.now ?? new Date();
  if (bounds.endExclusive.getTime() > now.getTime()) return { created: false, reason: `${bounds.period} is not over yet` };

  const client = await prisma.client.findFirst({
    where: { id: input.clientId, organizationId: input.organizationId },
    select: { id: true, businessName: true, isDemo: true },
  });
  if (!client) return { created: false, reason: "client not found in this organization" };

  const existing = await prisma.report.findFirst({
    where: { organizationId: input.organizationId, clientId: client.id, kind: "monthly", month: bounds.period },
    select: { id: true },
  });
  if (existing) return { created: false, reason: `a ${bounds.period} report already exists` };

  const notes: string[] = [];
  const range = { startDate: bounds.startDate, endDate: bounds.endDate };

  // ---- Google Analytics: organic search sessions for the calendar month --------
  const analytics: DraftEvidence["analytics"] = [];
  let organicSessions: number | null = null;
  const ga4 = await prisma.ga4Property.findMany({
    where: { organizationId: input.organizationId, clientId: client.id },
    select: { propertyId: true, displayName: true },
  });
  if (ga4.length === 0) {
    notes.push("Organic sessions: no Analytics property is linked to this client.");
  } else {
    const token = await getGoogleAccessToken([GA4_SCOPE], deps.env, deps.fetchImpl);
    if (!token.ok) {
      notes.push(`Organic sessions: Google sign-in failed (${token.detail}).`);
    } else {
      let failed = false;
      for (const p of ga4) {
        const r = await ga4RunReport(token.token, p.propertyId, { ...range, dimension: "sessionDefaultChannelGroup", limit: 50 }, deps.fetchImpl);
        if (!r.ok && r.state === "error" && !deps.finalAttempt) {
          return { created: false, retry: true, reason: `Analytics gave no answer for ${p.displayName}` };
        }
        if (!r.ok) {
          failed = true;
          notes.push(`Organic sessions: Analytics could not be read for ${p.displayName} (${r.detail}).`);
          continue;
        }
        const o = organicFromChannels(r.data);
        analytics.push({ property: p.displayName, organicSessions: o.sessions, organicKeyEvents: o.keyEvents });
      }
      // A total that leaves a property out would understate the month: leave it empty instead.
      if (!failed) organicSessions = analytics.reduce((sum, a) => sum + a.organicSessions, 0);
    }
  }

  // ---- Search Console: clicks and impressions, kept as evidence ------------------
  const searchConsole: DraftEvidence["searchConsole"] = [];
  const gsc = await prisma.gscProperty.findMany({
    where: { organizationId: input.organizationId, clientId: client.id, dataSource: "live", disconnectedAt: null },
    select: { siteUrl: true, searchType: true },
  });
  if (gsc.length > 0) {
    const token = await getGoogleAccessToken([GSC_SCOPE], deps.env, deps.fetchImpl);
    if (!token.ok) {
      notes.push(`Search Console: Google sign-in failed (${token.detail}).`);
    } else {
      for (const g of gsc) {
        const r = await gscQuery({ token: token.token, siteUrl: g.siteUrl, ...range, dimension: null, searchType: g.searchType, fetchImpl: deps.fetchImpl });
        if (!r.ok && r.state === "error" && !deps.finalAttempt) {
          return { created: false, retry: true, reason: `Search Console gave no answer for ${g.siteUrl}` };
        }
        if (!r.ok) {
          notes.push(`Search Console could not be read for ${g.siteUrl} (${r.detail}).`);
          continue;
        }
        const total = r.data[0];
        searchConsole.push({ site: g.siteUrl, clicks: total?.clicks ?? 0, impressions: total?.impressions ?? 0 });
      }
    }
  }

  // ---- the tool's own records -----------------------------------------------------
  const inMonth = { gte: bounds.start, lt: bounds.endExclusive };
  const [tasksCompleted, issuesFixed, contentPublished] = await Promise.all([
    prisma.task.count({ where: { organizationId: input.organizationId, clientId: client.id, status: TaskStatus.Completed, updatedAt: inMonth } }),
    prisma.incident.count({ where: { organizationId: input.organizationId, clientId: client.id, status: IncidentStatus.RESOLVED, resolvedAt: inMonth } }),
    prisma.contentItem.count({ where: { organizationId: input.organizationId, clientId: client.id, publishDate: inMonth } }),
  ]);
  notes.push("Leads, keyword growth, backlinks and Business Profile numbers are empty: the tool has no measured source for them yet.");

  const evidence: DraftEvidence = { autoDraft: true, period: bounds.period, range, pulledAt: now.toISOString(), analytics, searchConsole, notes };
  const report = await prisma.report.create({
    data: {
      organizationId: input.organizationId,
      clientId: client.id,
      month: bounds.period,
      kind: "monthly",
      status: ReportStatus.Draft,
      isDemo: client.isDemo,
      organicSessions,
      tasksCompleted,
      issuesFixed,
      contentPublished,
      evidence: evidence as unknown as Prisma.InputJsonValue,
    },
  });
  return { created: true, reportId: report.id, clientName: client.businessName, organicSessions, notes };
}
