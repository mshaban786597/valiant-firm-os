import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { windowRange, type DayRow, type GscWindow } from "@/lib/seo/windows";

export interface WindowQueryRow {
  id: string;
  propertyId: string;
  query: string;
  clicks: number;
  impressions: number;
  position: number;
}

interface Scope {
  id: string;
  periodEnd: Date | null;
}

/**
 * The queries people searched in the window, most clicks first.
 *
 * 28 days reads the totals Search Console itself returned for the synced
 * period. Shorter windows are added up from the stored daily rows of each
 * query; position is averaged by impressions, the way Search Console does.
 * Search Console leaves rare queries out of its per-query data for privacy,
 * so the queries never add up to the site total.
 */
export async function queriesForWindow(scope: Scope[], days: GscWindow, limit = 1500): Promise<WindowQueryRow[]> {
  const live = scope.filter((p): p is { id: string; periodEnd: Date } => !!p.periodEnd);
  if (live.length === 0) return [];

  if (days === 28) {
    const rows = await prisma.gscMetric.findMany({
      where: { dimension: "query", OR: live.map((p) => ({ propertyId: p.id, periodEnd: p.periodEnd })) },
      orderBy: [{ clicks: "desc" }, { impressions: "desc" }],
      take: limit,
    });
    return rows.map((r) => ({ id: r.id, propertyId: r.propertyId, query: r.key, clicks: r.clicks, impressions: r.impressions, position: r.position ?? 0 }));
  }

  const rows = await prisma.$queryRaw<{ propertyId: string; query: string; clicks: number; impressions: number; position: number }[]>(Prisma.sql`
    SELECT d."propertyId", d."query",
           SUM(d."clicks")::int AS clicks,
           SUM(d."impressions")::int AS impressions,
           CASE WHEN SUM(d."impressions") > 0
                THEN SUM(d."position" * d."impressions") / SUM(d."impressions")
                ELSE AVG(d."position") END AS position
    FROM "GscRankDay" d
    JOIN "GscProperty" p ON p."id" = d."propertyId"
    WHERE d."propertyId" IN (${Prisma.join(live.map((p) => p.id))})
      AND p."periodEnd" IS NOT NULL
      AND d."date" <= p."periodEnd"::date
      AND d."date" > p."periodEnd"::date - ${days}::int
    GROUP BY d."propertyId", d."query"
    ORDER BY clicks DESC, impressions DESC, d."query" ASC
    LIMIT ${limit}`);
  return rows.map((r) => ({ ...r, id: `${r.propertyId}|${r.query}`, position: Number(r.position) }));
}

/** Daily site totals stored by the sync for each property's current period, by property id. */
export async function dailyTotals(scope: Scope[]): Promise<Record<string, DayRow[]>> {
  const live = scope.filter((p): p is { id: string; periodEnd: Date } => !!p.periodEnd);
  if (live.length === 0) return {};
  const rows = await prisma.gscMetric.findMany({
    where: { dimension: "date", OR: live.map((p) => ({ propertyId: p.id, periodEnd: p.periodEnd })) },
    select: { propertyId: true, key: true, clicks: true, impressions: true, position: true },
  });
  const out: Record<string, DayRow[]> = {};
  for (const r of rows) (out[r.propertyId] ??= []).push({ key: r.key, clicks: r.clicks, impressions: r.impressions, position: r.position });
  return out;
}

export { windowRange };
