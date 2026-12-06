import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { telemetry } from "@/lib/telemetry";
import { requireCronSecret } from "@/lib/cron-auth";
import { syncGa4Property } from "@/lib/integrations/ga4-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * No new property is started after this long. The schedule's request waits 110
 * seconds, and one property takes up to about 13 seconds since it also reads
 * the 3, 7 and 15 day periods.
 */
const BUDGET_MS = 80_000;

/**
 * Daily Google Analytics refresh. Syncs the properties that have gone longest
 * without an attempt (several per call, to stay inside the time limit; the
 * schedule calls four times a day). A failed sync keeps the previous numbers;
 * it never writes zeros.
 */
export async function GET(req: Request) {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const stale = new Date(Date.now() - 20 * 3_600_000);
  const properties = await prisma.ga4Property.findMany({
    where: { OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: stale } }] },
    orderBy: [{ lastAttemptAt: { sort: "asc", nulls: "first" } }],
    select: { id: true, organizationId: true, propertyId: true, displayName: true },
    take: 8,
  });

  const results: { property: string; ok: boolean; state: string }[] = [];
  const started = Date.now();
  for (const p of properties) {
    if (Date.now() - started > BUDGET_MS) break;
    const r = await syncGa4Property(p).catch(() => ({ ok: false, state: "error", message: "sync failed" }));
    results.push({ property: p.displayName, ok: r.ok, state: r.state });
  }

  await telemetry.info({
    source: "cron.sync-ga4",
    message: `Google Analytics: ${results.filter((r) => r.ok).length}/${results.length} properties synced`,
  });
  return NextResponse.json({ success: true, attempted: results.length, results });
}
