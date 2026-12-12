import { IncidentStatus, TaskStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { windowDimension } from "@/lib/integrations/ga4";
import { dailyTotals, queriesForWindow } from "@/lib/seo/query-window";
import { loadRankRows, siteHost } from "@/lib/seo/rank-data";
import { rankFilterCounts } from "@/lib/seo/rank-export";
import type { RankRow } from "@/lib/seo/rank-tracking";
import { sumWindow, windowRange } from "@/lib/seo/windows";
import { splitIncidentTitle } from "@/lib/monitoring/digest";
import type { RankMove, SeoAnalyticsFacts, SeoFacts, SeoSiteFacts } from "@/lib/team/seo-analysis";

/** The period the analyst compares: the last 7 days against the 7 before. */
export const ANALYST_DAYS = 7;
const TOP_QUERIES = 8;
const MOVES = 5;
/** A position change on fewer impressions than this says nothing. */
const MIN_IMPRESSIONS = 5;

const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

/** The largest moves in one direction that have enough impressions to mean something. */
export function topMoves(rows: RankRow[], direction: "up" | "down", limit = MOVES): RankMove[] {
  return rows
    .filter((r) => r.status === direction && r.current !== null && r.previous !== null && r.change !== null && r.impressions >= MIN_IMPRESSIONS)
    .sort((a, b) => Math.abs(b.change!) - Math.abs(a.change!) || b.impressions - a.impressions)
    .slice(0, limit)
    .map((r) => ({ query: r.query, positionLast7Days: r.current!, positionPrevious7Days: r.previous!, positionsGained: r.change!, impressionsLast28Days: r.impressions }));
}

/**
 * Everything the SEO Analyst is told about one client, read from what the
 * syncs have stored. Returns null when the client has neither a synced Search
 * Console property nor a synced Analytics property: there is nothing to analyse.
 */
export async function gatherSeoFacts(client: { id: string; organizationId: string; businessName: string }, now: Date = new Date()): Promise<SeoFacts | null> {
  const [gsc, ga4, incidents, tasks] = await Promise.all([
    prisma.gscProperty.findMany({
      where: { organizationId: client.organizationId, clientId: client.id, dataSource: "live", disconnectedAt: null, periodEnd: { not: null } },
      orderBy: { impressions28d: "desc" },
    }),
    prisma.ga4Property.findMany({ where: { organizationId: client.organizationId, clientId: client.id, syncState: "ok" }, orderBy: { sessions28d: "desc" } }),
    prisma.incident.findMany({
      where: { organizationId: client.organizationId, clientId: client.id, isDemo: false, status: { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] } },
      select: { title: true, severity: true, firstSeenAt: true },
      orderBy: { firstSeenAt: "asc" },
    }),
    prisma.task.findMany({
      where: { organizationId: client.organizationId, clientId: client.id, serviceType: "SEO", status: { not: TaskStatus.Completed } },
      select: { title: true },
      orderBy: { createdAt: "desc" },
      take: 15,
    }),
  ]);
  if (gsc.length === 0 && ga4.length === 0) return null;

  // All of a client's sites are synced together; the first one names the period.
  const anchor = gsc[0]?.periodEnd ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  const current = windowRange(anchor, ANALYST_DAYS);
  const previous = windowRange(new Date(anchor.getTime() - ANALYST_DAYS * 86_400_000), ANALYST_DAYS);

  const days = await dailyTotals(gsc);
  const search: SeoSiteFacts[] = [];
  for (const p of gsc) {
    const end = p.periodEnd!;
    const rows = days[p.id] ?? [];
    const cur = sumWindow(rows, windowRange(end, ANALYST_DAYS));
    const prev = sumWindow(rows, windowRange(new Date(end.getTime() - ANALYST_DAYS * 86_400_000), ANALYST_DAYS));
    const [queries, rank] = await Promise.all([queriesForWindow([p], ANALYST_DAYS, TOP_QUERIES), loadRankRows({ id: p.id, periodEnd: end }, ANALYST_DAYS)]);
    const counts = rankFilterCounts(rank.rows);
    search.push({
      site: siteHost(p.siteUrl),
      last7Days: { clicks: cur.clicks, impressions: cur.impressions, avgPosition: round1(cur.position) },
      previous7Days: { clicks: prev.clicks, impressions: prev.impressions, avgPosition: round1(prev.position) },
      last28Days: { clicks: p.clicks28d, impressions: p.impressions28d },
      topQueriesLast7Days: queries.map((q) => ({
        query: q.query,
        clicksLast7Days: q.clicks,
        impressionsLast7Days: q.impressions,
        avgPositionLast7Days: Math.round(q.position * 10) / 10,
      })),
      biggestMovesUp: topMoves(rank.rows, "up"),
      biggestMovesDown: topMoves(rank.rows, "down"),
      queryMovement: { reportedInLast28Days: counts.all, movedUp: counts.up, movedDown: counts.down, noChange: counts.flat, newThisWeek: counts.new, notSeenThisWeek: counts.lost },
    });
  }

  const analytics: SeoAnalyticsFacts[] = [];
  if (ga4.length > 0) {
    const rows = await prisma.ga4Metric.findMany({
      where: {
        ga4PropertyId: { in: ga4.map((p) => p.id) },
        dimension: { in: [windowDimension("total", ANALYST_DAYS), windowDimension("channel", ANALYST_DAYS)] },
      },
      orderBy: { sessions: "desc" },
    });
    for (const p of ga4) {
      const mine = rows.filter((r) => r.ga4PropertyId === p.id);
      const cur = mine.find((r) => r.dimension === windowDimension("total", ANALYST_DAYS) && r.key === "current");
      if (!cur) continue; // the 7-day figures are not stored for this property yet
      const prev = mine.find((r) => r.dimension === windowDimension("total", ANALYST_DAYS) && r.key === "previous");
      const channels = mine.filter((r) => r.dimension === windowDimension("channel", ANALYST_DAYS));
      const organic = channels.find((c) => c.key.toLowerCase() === "organic search");
      analytics.push({
        property: p.displayName,
        last7Days: { sessions: cur.sessions, users: cur.users, keyEvents: cur.keyEvents },
        previous7Days: { sessions: prev?.sessions ?? 0, users: prev?.users ?? 0, keyEvents: prev?.keyEvents ?? 0 },
        organicSearchSessionsLast7Days: channels.length === 0 ? null : (organic?.sessions ?? 0),
        topChannelsLast7Days: channels.slice(0, 4).map((c) => ({ channel: c.key, sessions: c.sessions })),
      });
    }
  }

  return {
    client: client.businessName,
    period: { last7Days: current, previous7Days: previous },
    search,
    analytics,
    siteIssues: incidents.map((i) => ({
      issue: (splitIncidentTitle(i.title)[1] || i.title).slice(0, 180),
      severity: i.severity,
      openDays: Math.max(0, Math.floor((now.getTime() - i.firstSeenAt.getTime()) / 86_400_000)),
    })),
    openSeoTasks: tasks.map((t) => t.title),
  };
}
