import Link from "next/link";
import { PageShell } from "@/components/layout/page-shell";
import { SeoTabs } from "@/components/seo/seo-tabs";
import { EmptyState } from "@/components/ui/empty-state";
import { KeywordsTable, type KeywordRow } from "@/components/seo/keywords-table";
import { prisma } from "@/lib/prisma";
import { requireSessionOrg } from "@/lib/session-org";
import { WindowChips } from "@/components/seo/window-chips";
import { queriesForWindow } from "@/lib/seo/query-window";
import { describeRange, parseGscWindow, windowRange } from "@/lib/seo/windows";

export const dynamic = "force-dynamic";

export default async function SeoKeywordsPage(
  props: {
    searchParams?: Promise<Record<string, string | undefined>>;
  }
) {
  const searchParams = await props.searchParams;
  const days = parseGscWindow(searchParams?.days);
  const { organizationId } = await requireSessionOrg();

  const properties = await prisma.gscProperty.findMany({
    where: { organizationId, dataSource: "live", periodEnd: { not: null } },
    select: { id: true, siteUrl: true, periodStart: true, periodEnd: true },
    orderBy: { siteUrl: "asc" },
  });
  const selected = properties.filter((p) => p.id === searchParams?.property)[0] ?? null;
  const scope = selected ? [selected] : properties;

  // Observed Search Console queries for the chosen period, ending on each property's last synced day.
  const live = await queriesForWindow(scope, days, 1500);
  const siteOf: Record<string, string> = {};
  properties.forEach((p) => (siteOf[p.id] = p.siteUrl));

  const rows: KeywordRow[] = live.map((k) => ({
    id: k.id,
    query: k.query,
    site: siteOf[k.propertyId] ?? "",
    clicks: k.clicks,
    impressions: k.impressions,
    ctr: k.impressions ? (k.clicks / k.impressions) * 100 : 0,
    position: k.position,
  }));

  const period = scope[0]?.periodEnd ? describeRange(windowRange(scope[0].periodEnd, days)) : null;
  const daysParam = days === 28 ? "" : `days=${days}`;
  const withDays = (href: string) => (daysParam ? `${href}${href.includes("?") ? "&" : "?"}${daysParam}` : href);
  const chip = (active: boolean) =>
    `rounded-lg border px-2.5 py-1 text-xs font-semibold ${active ? "border-valiant/40 bg-valiant-soft" : "border-card-border text-muted hover:text-foreground"}`;

  return (
    <PageShell title="Search Queries">
      <SeoTabs />
      {properties.length > 0 ? (
        <>
          <WindowChips basePath="/seo/keywords" days={days} params={{ property: selected?.id }} />
          <div className="flex flex-wrap gap-2">
            <Link href={withDays("/seo/keywords")} className={chip(!selected)}>
              All sites
            </Link>
            {properties.map((p) => (
              <Link key={p.id} href={withDays(`/seo/keywords?property=${p.id}`)} className={chip(selected?.id === p.id)}>
                {p.siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}
              </Link>
            ))}
          </div>
          <div className="rounded-xl border border-card-border bg-card p-3 text-xs text-muted">
            Observed in Google Search Console{period ? `, ${period}` : ""} (last {days} days), web search. {rows.length} queries shown
            {rows.length === 1500 ? " (top 1,500)" : ""}. CTR is clicks divided by impressions for each query. Search Console
            leaves rare queries out for privacy, so these do not add up to the site total.
          </div>
        </>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          title="No query data yet"
          description="Connect and sync a Search Console property on the Overview tab to see the queries people search."
        />
      ) : (
        <KeywordsTable rows={rows} />
      )}
    </PageShell>
  );
}
