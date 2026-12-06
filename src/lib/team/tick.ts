import { ClientStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runAccountManager, runTeamLead } from "@/lib/team/daily";
import { saveAgentRun } from "@/lib/team/runs";
import { runSeoAnalyst } from "@/lib/team/seo-analyst";

/** Hour of the day (UTC) from which the Team Lead and the brief run. 04:00 UTC is 9 am in Pakistan. */
export const DAILY_HOUR_UTC = 4;
/** The SEO Analyst looks at each client once in this many days. */
export const ANALYST_EVERY_DAYS = 7;
/** After a failed run the same work is not tried again for this long. */
export const RETRY_AFTER_HOURS = 20;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Is the morning's work due: past the hour today, and nothing done yet today (UTC)? */
export function dailyDue(now: Date, lastRunAt: Date | null): boolean {
  if (now.getUTCHours() < DAILY_HOUR_UTC) return false;
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return !lastRunAt || lastRunAt.getTime() < dayStart;
}

/**
 * The client the SEO Analyst takes next, or null when nobody is due. A client
 * is due when it was last analysed a week or more ago, or never; one that
 * failed is left alone for most of a day. Never-analysed clients go first,
 * then the one that has waited longest.
 */
export function nextAnalystClient(
  now: Date,
  clientIds: string[],
  lastRuns: { clientId: string; status: string; createdAt: Date }[],
): string | null {
  const due: { id: string; waitedSince: number }[] = [];
  for (const id of clientIds) {
    const mine = lastRuns.filter((r) => r.clientId === id);
    const latest = mine.reduce<Date | null>((m, r) => (!m || r.createdAt > m ? r.createdAt : m), null);
    if (!latest) {
      due.push({ id, waitedSince: 0 });
      continue;
    }
    const latestRun = mine.find((r) => r.createdAt.getTime() === latest.getTime())!;
    const wait = latestRun.status === "ok" ? ANALYST_EVERY_DAYS * DAY : RETRY_AFTER_HOURS * HOUR;
    if (now.getTime() - latest.getTime() >= wait) due.push({ id, waitedSince: latest.getTime() });
  }
  due.sort((a, b) => a.waitedSince - b.waitedSince);
  return due[0]?.id ?? null;
}

export interface TeamTickResult {
  briefSent: number;
  analysed: number;
}

/**
 * The AI team's share of one scheduler tick. At most one piece of work that
 * calls Claude per organization per tick, so a tick stays short: the morning
 * brief first, otherwise one client for the SEO Analyst. A failure is stored
 * as a failed run, which also keeps it from being retried every 15 minutes.
 */
export async function runTeamTick(now: Date = new Date()): Promise<TeamTickResult> {
  const result: TeamTickResult = { briefSent: 0, analysed: 0 };
  const orgs = await prisma.organization.findMany({ where: { clients: { some: { isDemo: false } } }, select: { id: true } });

  for (const { id: organizationId } of orgs) {
    const lastBrief = await prisma.agentRun.findFirst({
      where: { organizationId, agent: "account_manager" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    if (dailyDue(now, lastBrief?.createdAt ?? null)) {
      try {
        const review = await runTeamLead(organizationId, now);
        await runAccountManager(organizationId, review, { now });
        result.briefSent++;
      } catch (err) {
        await saveAgentRun({
          organizationId,
          agent: "account_manager",
          status: "failed",
          provider: "rules",
          headline: "The daily brief could not be written",
          output: {},
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    const clients = await prisma.client.findMany({
      where: { organizationId, isDemo: false, status: { in: [ClientStatus.Active, ClientStatus.AtRisk] } },
      select: { id: true, organizationId: true, businessName: true },
      orderBy: { createdAt: "asc" },
    });
    if (clients.length === 0) continue;
    const lastRuns = await prisma.agentRun.findMany({
      where: { organizationId, agent: "seo_analyst", clientId: { in: clients.map((c) => c.id) }, createdAt: { gte: new Date(now.getTime() - 2 * ANALYST_EVERY_DAYS * DAY) } },
      select: { clientId: true, status: true, createdAt: true },
    });
    const nextId = nextAnalystClient(now, clients.map((c) => c.id), lastRuns.filter((r): r is typeof r & { clientId: string } => !!r.clientId));
    const client = clients.find((c) => c.id === nextId);
    if (!client) continue;
    try {
      await runSeoAnalyst(client, { now });
      result.analysed++;
    } catch (err) {
      await saveAgentRun({
        organizationId,
        agent: "seo_analyst",
        clientId: client.id,
        status: "failed",
        provider: "rules",
        headline: `${client.businessName}: the analysis could not be written`,
        output: {},
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}
