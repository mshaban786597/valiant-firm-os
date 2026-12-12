import { prisma } from "@/lib/prisma";
import { buildRankRows, rankRangeDays, type RankRow } from "@/lib/seo/rank-tracking";

/**
 * The rank rows of one property, ending on its last synced day: the last
 * `windowDays` days compared with the `windowDays` before them. One loader for
 * the page and for the downloads, so a file always holds what the screen
 * showed.
 */
export async function loadRankRows(
  property: { id: string; periodEnd: Date },
  windowDays = 7,
): Promise<{ rows: RankRow[]; firstDay: Date | null; rangeDays: number }> {
  const end = property.periodEnd;
  const rangeDays = rankRangeDays(windowDays);
  const from = new Date(end.getTime() - (rangeDays - 1) * 86_400_000);
  const days = await prisma.gscRankDay.findMany({
    where: { propertyId: property.id, date: { gte: from, lte: end } },
    select: { query: true, date: true, clicks: true, impressions: true, position: true },
    take: 150_000,
  });
  const rows = buildRankRows(
    days.map((d) => ({ ...d, date: d.date.toISOString().slice(0, 10) })),
    end,
    windowDays,
    rangeDays,
  );
  const firstDay = days.length ? days.reduce((m, d) => (d.date < m ? d.date : m), days[0]!.date) : null;
  return { rows, firstDay, rangeDays };
}

/** "https://example.com/" or "sc-domain:example.com" → "example.com" */
export function siteHost(siteUrl: string): string {
  return siteUrl.replace(/^sc-domain:/, "").replace(/^https?:\/\//, "").replace(/\/$/, "");
}
