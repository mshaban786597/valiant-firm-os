import { prisma } from "@/lib/prisma";
import { buildRankRows, type RankRow } from "@/lib/seo/rank-tracking";

/**
 * The rank rows of one property for the 28 days ending on its last synced
 * day. One loader for the page and for the downloads, so a file always holds
 * what the screen showed.
 */
export async function loadRankRows(property: { id: string; periodEnd: Date }): Promise<{ rows: RankRow[]; firstDay: Date | null }> {
  const end = property.periodEnd;
  const from = new Date(end.getTime() - 27 * 86_400_000);
  const days = await prisma.gscRankDay.findMany({
    where: { propertyId: property.id, date: { gte: from, lte: end } },
    select: { query: true, date: true, clicks: true, impressions: true, position: true },
    take: 60_000,
  });
  const rows = buildRankRows(
    days.map((d) => ({ ...d, date: d.date.toISOString().slice(0, 10) })),
    end,
  );
  const firstDay = days.length ? days.reduce((m, d) => (d.date < m ? d.date : m), days[0]!.date) : null;
  return { rows, firstDay };
}

/** "https://example.com/" or "sc-domain:example.com" → "example.com" */
export function siteHost(siteUrl: string): string {
  return siteUrl.replace(/^sc-domain:/, "").replace(/^https?:\/\//, "").replace(/\/$/, "");
}
