import { PageShell } from "@/components/layout/page-shell";
import { KpiCard } from "@/components/dashboard/kpi-card";
import { SeoTabs } from "@/components/seo/seo-tabs";
import { GscWorkspace, type GscRow } from "@/components/seo/gsc-workspace";
import { VisibilityEstimates, type VisibilitySite } from "@/components/seo/visibility-estimates";
import { UbersuggestRefreshButton } from "@/components/seo/ubersuggest-refresh";
import { ubersuggestState } from "@/lib/integrations/ubersuggest";
import { prisma } from "@/lib/prisma";
import { requireSessionOrg } from "@/lib/session-org";
import { GSC_STATE_COPY, aggregateCtr, type GscSyncState } from "@/lib/integrations/gsc";
import Link from "next/link";
import { WindowChips } from "@/components/seo/window-chips";
import { dailyTotals, queriesForWindow } from "@/lib/seo/query-window";
import { describeRange, parseGscWindow, sumWindow, windowRange } from "@/lib/seo/windows";

export const dynamic = "force-dynamic";

const TOP_QUERIES = 15;

export default async function SeoOverviewPage(props: { searchParams?: Promise<Record<string, string | undefined>> }) {
  const searchParams = await props.searchParams;
  const days = parseGscWindow(searchParams?.days);
  const { organizationId } = await requireSessionOrg();

  const [properties, clients] = await Promise.all([
    prisma.gscProperty.findMany({
      where: { organizationId },
      include: {
        client: { select: { businessName: true } },
        _count: { select: { keywords: true } },
      },
      orderBy: { siteUrl: "asc" },
      take: 200,
    }),
    prisma.client.findMany({
      where: { organizationId },
      select: { id: true, businessName: true },
      orderBy: { businessName: "asc" },
    }),
  ]);

  const ubersuggestConnected = (await ubersuggestState(organizationId)) === "connected";
  const registeredDomains = (
    await prisma.site.findMany({ where: { organizationId, domain: { not: { endsWith: ".vercel.app" } } }, select: { domain: true }, orderBy: { domain: "asc" } })
  ).map((s) => s.domain);

  // Latest third-party snapshot per domain and kind (older ones stay as history).
  const snapshots = await prisma.seoSnapshot.findMany({
    where: { organizationId },
    orderBy: { observedAt: "desc" },
    take: 300,
  });
  const siteMap: Record<string, VisibilitySite> = {};
  const seenKind: Record<string, true> = {};
  snapshots.forEach((snap) => {
    const key = `${snap.domain}|${snap.kind}`;
    if (seenKind[key]) return;
    seenKind[key] = true;
    const site = (siteMap[snap.domain] = siteMap[snap.domain] ?? {
      domain: snap.domain,
      provider: snap.provider,
      location: snap.location,
      observedAt: snap.observedAt.toISOString(),
      overview: null,
      keywords: [],
    });
    if (snap.kind === "domain_overview") site.overview = snap.data as VisibilitySite["overview"];
    if (snap.kind === "keywords") {
      site.keywords = ((snap.data as { rows?: VisibilitySite["keywords"] }).rows ?? []).slice(0, 50);
    }
  });
  const visibility = Object.keys(siteMap).map((d) => siteMap[d]!);

  // Figures for the chosen period. 28 days is the total Search Console returned
  // for the synced period; a shorter period is added up from the stored daily
  // totals and stays empty until a sync has stored them.
  const liveScope = properties.filter((p) => p.dataSource === "live" && p.periodEnd);
  const daily = days === 28 ? {} : await dailyTotals(liveScope);
  const figures = (p: (typeof properties)[number]): { clicks: number | null; impressions: number | null; position: number | null } => {
    if (days === 28) return { clicks: p.clicks28d, impressions: p.impressions28d, position: p.avgPosition };
    const rows = daily[p.id];
    if (p.dataSource !== "live" || !p.periodEnd || !rows || rows.length === 0) return { clicks: null, impressions: null, position: null };
    const t = sumWindow(rows, windowRange(p.periodEnd, days));
    return { clicks: t.clicks, impressions: t.impressions, position: t.position };
  };
  const byId: Record<string, ReturnType<typeof figures>> = {};
  properties.forEach((p) => (byId[p.id] = figures(p)));

  const rows: GscRow[] = properties.map((p) => ({
    id: p.id,
    siteUrl: p.siteUrl,
    clientName: p.client?.businessName ?? null,
    verified: p.verified,
    clicks: byId[p.id]!.clicks,
    impressions: byId[p.id]!.impressions,
    avgPosition: byId[p.id]!.position,
    keywordCount: p._count.keywords,
    lastSyncAt: p.lastSyncAt ? p.lastSyncAt.toISOString() : null,
    dataSource: p.dataSource,
    syncState: p.syncState,
    stateCopy: p.lastError
      ? `${GSC_STATE_COPY[p.syncState as GscSyncState] ?? p.syncState} (${p.lastError})`
      : (GSC_STATE_COPY[p.syncState as GscSyncState] ?? p.syncState),
    lastAttemptAt: p.lastAttemptAt ? p.lastAttemptAt.toISOString() : null,
    dataThrough: p.dataThrough ? p.dataThrough.toISOString() : null,
    propertyType: p.propertyType,
    ctrPct: (() => {
      const f = byId[p.id]!;
      const c = f.clicks === null || f.impressions === null ? null : aggregateCtr(f.clicks, f.impressions);
      return c === null ? null : c * 100;
    })(),
    disconnected: !!p.disconnectedAt,
  }));

  // Headline totals use observed Search Console data only; sample data is never mixed in.
  const liveProps = properties.filter((p) => p.dataSource === "live");
  const sampleCount = properties.filter((p) => p.dataSource === "sample").length;
  const measured = liveProps.filter((p) => byId[p.id]!.clicks !== null);
  const totalClicks = measured.reduce((s, p) => s + (byId[p.id]!.clicks ?? 0), 0);
  const totalImpr = measured.reduce((s, p) => s + (byId[p.id]!.impressions ?? 0), 0);
  const ctr = aggregateCtr(totalClicks, totalImpr);
  const none = measured.length === 0;
  const waiting = liveProps.length - measured.length;
  const noData = liveProps.length === 0 ? "No live data" : "Sync needed";

  // All sites are synced together, so they share the period; the first one names it.
  const anchor = liveScope[0]?.periodEnd ?? null;
  const rangeText = anchor ? describeRange(windowRange(anchor, days)) : null;

  const topQueries = (await queriesForWindow(liveScope, days, TOP_QUERIES)).map((q) => ({
    ...q,
    site: (properties.find((p) => p.id === q.propertyId)?.siteUrl ?? "").replace(/^https?:\/\//, "").replace(/\/$/, ""),
  }));

  return (
    <PageShell title="SEO / Search Console">
      <SeoTabs />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <WindowChips basePath="/seo" days={days} />
        <p className="text-xs text-muted">
          {rangeText
            ? `${rangeText}. Search Console is still filling in the last three days, so every period ends three days back.`
            : "No property has been synced yet."}
          {waiting > 0 ? ` ${waiting} ${waiting === 1 ? "site has" : "sites have"} no daily figures stored yet: press Sync on it.` : ""}
        </p>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="Properties"
          value={String(properties.length)}
          hint={`${liveProps.length} with live data${sampleCount ? `, ${sampleCount} on sample data` : ""}`}
        />
        <KpiCard label={`Clicks (${days}d, live)`} value={none ? noData : totalClicks.toLocaleString()} hint="Observed in Search Console" />
        <KpiCard label={`Impressions (${days}d, live)`} value={none ? noData : totalImpr.toLocaleString()} hint="Observed in Search Console" />
        <KpiCard label="CTR (clicks ÷ impressions)" value={ctr === null ? noData : `${(ctr * 100).toFixed(1)}%`} hint="Aggregate, not an average of rows" />
      </div>
      <GscWorkspace properties={rows} clients={clients} days={days} />
      <section className="rounded-xl border border-card-border bg-card shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-card-border px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold">Top queries, last {days} days</h2>
            <p className="text-xs text-muted">What people searched before they saw or clicked a site, all sites together.</p>
          </div>
          <Link href={days === 28 ? "/seo/keywords" : `/seo/keywords?days=${days}`} className="rounded-lg border border-card-border px-2.5 py-1.5 text-xs font-semibold hover:border-valiant/40">
            All queries
          </Link>
        </div>
        {topQueries.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted">No query was recorded in this period.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead className="bg-background/40 text-left text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th className="px-4 py-2">Query</th>
                  <th className="px-4 py-2">Site</th>
                  <th className="px-4 py-2">Clicks</th>
                  <th className="px-4 py-2">Impressions</th>
                  <th className="px-4 py-2">CTR</th>
                  <th className="px-4 py-2">Position</th>
                </tr>
              </thead>
              <tbody>
                {topQueries.map((q) => (
                  <tr key={q.id} className="border-t border-card-border">
                    <td className="px-4 py-2 font-medium">{q.query}</td>
                    <td className="px-4 py-2 text-muted">{q.site}</td>
                    <td className="px-4 py-2">{q.clicks.toLocaleString()}</td>
                    <td className="px-4 py-2">{q.impressions.toLocaleString()}</td>
                    <td className="px-4 py-2">{q.impressions ? `${((q.clicks / q.impressions) * 100).toFixed(1)}%` : "—"}</td>
                    <td className="px-4 py-2">{q.position.toFixed(1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted">
          {ubersuggestConnected
            ? "Ubersuggest is connected: refresh pulls a new snapshot for every website in the register."
            : "Ubersuggest is not connected, so the estimates below are the last imported snapshots."}
        </p>
        <UbersuggestRefreshButton domains={registeredDomains} connected={ubersuggestConnected} />
      </div>
      <VisibilityEstimates sites={visibility} />
    </PageShell>
  );
}
