import { IncidentStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { notify } from "@/lib/notifications/dispatch";
import { buildSiteDigest, digestDue } from "@/lib/monitoring/digest";

/** Audit action that marks the daily site report as sent for the day. */
export const DIGEST_ACTION = "monitoring.daily_digest";

const TWO_DAYS = 2 * 86_400_000;

/**
 * Sends the daily site report to the alert channels, once a day per
 * organization. Called from the scheduler tick. The marker is written before
 * sending, so a channel that is down costs one day's report and never a flood.
 */
export async function sendDailyDigest(now: Date = new Date()): Promise<{ sent: number }> {
  if (!digestDue(now, null)) return { sent: 0 }; // before the sending hour: nothing to look up
  const orgs = await prisma.monitor.findMany({
    where: { enabled: true, isDemo: false },
    select: { organizationId: true },
    distinct: ["organizationId"],
  });

  let sent = 0;
  for (const { organizationId } of orgs) {
    const last = await prisma.auditLog.findFirst({
      where: { organizationId, action: DIGEST_ACTION },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    if (!digestDue(now, last?.createdAt ?? null)) continue;

    const [incidents, byStatus, gsc, ga4] = await Promise.all([
      prisma.incident.findMany({
        where: { organizationId, isDemo: false, status: { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] } },
        select: { title: true, severity: true, firstSeenAt: true },
      }),
      prisma.monitor.groupBy({ by: ["lastStatus"], where: { organizationId, enabled: true, isDemo: false }, _count: true }),
      prisma.gscProperty.findMany({
        where: { organizationId, dataSource: "live", disconnectedAt: null },
        select: { siteUrl: true, syncState: true, lastSyncAt: true },
      }),
      prisma.ga4Property.findMany({
        where: { organizationId },
        select: { displayName: true, syncState: true, lastSyncAt: true },
      }),
    ]);

    const count = (s: string | null) => byStatus.find((r) => r.lastStatus === s)?._count ?? 0;
    const stale = (at: Date | null) => !at || now.getTime() - at.getTime() > TWO_DAYS;
    const syncProblems = [
      ...gsc.filter((g) => g.syncState !== "ok" || stale(g.lastSyncAt)).map((g) => `Search Console ${g.siteUrl} (${g.syncState})`),
      ...ga4.filter((g) => g.syncState !== "ok" || stale(g.lastSyncAt)).map((g) => `Analytics ${g.displayName} (${g.syncState})`),
    ];

    try {
      await prisma.auditLog.create({
        data: { organizationId, action: DIGEST_ACTION, entity: "Organization", entityId: organizationId, meta: { open: incidents.length } },
      });
    } catch {
      continue; // no marker, no send: tried again on the next tick
    }
    const digest = buildSiteDigest({
      now,
      incidents,
      checks: { passing: count("ok"), failing: count("fail"), unmeasured: count("unknown"), neverRun: count(null) },
      syncProblems,
    });
    await notify({ organizationId, event: "site_digest", title: digest.title, body: digest.body, severity: digest.severity, path: "/monitoring" }).catch(() => []);
    sent++;
  }
  return { sent };
}
