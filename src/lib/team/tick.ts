import { ClientStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runClientHealth } from "@/lib/team/client-health-run";
import { runContentPlanner } from "@/lib/team/content-planner";
import { runAccountManager, runTeamLead } from "@/lib/team/daily";
import type { AgentId } from "@/lib/team/roster";
import { saveAgentRun } from "@/lib/team/runs";
import { runSeoAnalyst } from "@/lib/team/seo-analyst";
import { incidentPeriod, nextIncidentForTechnician, runSiteTechnician } from "@/lib/team/site-technician";
import { runTaskChecker } from "@/lib/team/task-check";

/** Hour of the day (UTC) from which the Team Lead and the brief run. 04:00 UTC is 9 am in Pakistan. */
export const DAILY_HOUR_UTC = 4;
/** The SEO Analyst, Client Health and the Content Planner each look at a client once in this many days. */
export const ANALYST_EVERY_DAYS = 7;
/** After a failed run the same work is not tried again for this long. */
export const RETRY_AFTER_HOURS = 20;
/** No new piece of work is started once a tick has run this long. */
export const TICK_BUDGET_MS = 25_000;
/** The most pieces of work one tick does, however fast they are. */
export const TICK_MAX_PIECES = 4;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Is the morning's work due: past the hour today, and nothing done yet today (UTC)? */
export function dailyDue(now: Date, lastRunAt: Date | null): boolean {
  if (now.getUTCHours() < DAILY_HOUR_UTC) return false;
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return !lastRunAt || lastRunAt.getTime() < dayStart;
}

/**
 * The client a weekly agent takes next, or null when nobody is due. A client
 * is due when the agent last looked at it a week or more ago, or never; one
 * that failed is left alone for most of a day. Never-seen clients go first,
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
  /** Website issues the Site Technician wrote a note for. */
  issueNotes: number;
  /** Clients Client Health checked. */
  healthChecks: number;
  /** Clients the Content Planner looked at. */
  contentPlans: number;
  /** Tasks the Task Checker closed, confirmed or opened again. */
  tasksChecked: number;
}

export const EMPTY_TICK: TeamTickResult = { briefSent: 0, analysed: 0, issueNotes: 0, healthChecks: 0, contentPlans: 0, tasksChecked: 0 };

type ClientRef = { id: string; organizationId: string; businessName: string };
type Counter = Exclude<keyof TeamTickResult, "tasksChecked">;

/** The weekly agents, in the order they are given a turn. */
const WEEKLY: { agent: AgentId; counts: Counter; run: (c: ClientRef, now: Date) => Promise<unknown>; failed: (c: ClientRef) => string }[] = [
  { agent: "seo_analyst", counts: "analysed", run: (c, now) => runSeoAnalyst(c, { now }), failed: (c) => `${c.businessName}: the analysis could not be written` },
  { agent: "client_health", counts: "healthChecks", run: (c, now) => runClientHealth(c, { now }), failed: (c) => `${c.businessName}: the health check could not be written` },
  { agent: "content_planner", counts: "contentPlans", run: (c, now) => runContentPlanner(c, { now }), failed: (c) => `${c.businessName}: the content plan could not be written` },
];

/**
 * One piece of work for one organization, or false when nothing is due. In
 * order: the morning brief; a note on a critical website issue; one client
 * for the SEO Analyst; one client for Client Health; one client for the
 * Content Planner; a note on any other open issue. A failure is stored as a
 * failed run, which also keeps it from being retried at once.
 */
async function onePiece(organizationId: string, now: Date, result: TeamTickResult, opts: { skipBrief?: boolean }): Promise<boolean> {
  if (!opts.skipBrief) {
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
      return true;
    }
  }

  const technician = async (incidentId: string) => {
    try {
      await runSiteTechnician(organizationId, incidentId, { now });
      result.issueNotes++;
    } catch (err) {
      await saveAgentRun({
        organizationId,
        agent: "site_technician",
        period: incidentPeriod(incidentId),
        status: "failed",
        provider: "rules",
        headline: "The note for a website issue could not be written",
        output: { incidentId },
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const critical = await nextIncidentForTechnician(organizationId, { criticalOnly: true, now });
  if (critical) {
    await technician(critical);
    return true;
  }

  const clients = await prisma.client.findMany({
    where: { organizationId, isDemo: false, status: { in: [ClientStatus.Active, ClientStatus.AtRisk] } },
    select: { id: true, organizationId: true, businessName: true },
    orderBy: { createdAt: "asc" },
  });
  const lastRuns = clients.length
    ? await prisma.agentRun.findMany({
        where: {
          organizationId,
          agent: { in: WEEKLY.map((w) => w.agent) },
          clientId: { in: clients.map((c) => c.id) },
          createdAt: { gte: new Date(now.getTime() - 2 * ANALYST_EVERY_DAYS * DAY) },
        },
        select: { agent: true, clientId: true, status: true, createdAt: true },
      })
    : [];

  for (const w of WEEKLY) {
    const runs = lastRuns.filter((r): r is typeof r & { clientId: string } => r.agent === w.agent && !!r.clientId);
    const client = clients.find((c) => c.id === nextAnalystClient(now, clients.map((c) => c.id), runs));
    if (!client) continue;
    try {
      await w.run(client, now);
      result[w.counts]++;
    } catch (err) {
      await saveAgentRun({
        organizationId,
        agent: w.agent,
        clientId: client.id,
        status: "failed",
        provider: "rules",
        headline: w.failed(client),
        output: {},
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  const incident = await nextIncidentForTechnician(organizationId, { now });
  if (incident) {
    await technician(incident);
    return true;
  }
  return false;
}

export interface TickOptions {
  /** Only this organization (the owner pressed "Run the team now"). */
  organizationId?: string;
  /** The daily brief is left to its own time and button. */
  skipBrief?: boolean;
  budgetMs?: number;
  maxPieces?: number;
}

/**
 * The AI team's share of one scheduler tick. First the Task Checker, which
 * is rules only. Then pieces of work, one after another, until nothing is
 * due, the tick has run its budget, or the most a tick may do is done, so a
 * backlog clears in a few ticks without one tick running long.
 */
export async function runTeamTick(now: Date = new Date(), opts: TickOptions = {}): Promise<TeamTickResult> {
  const started = Date.now();
  const budget = opts.budgetMs ?? TICK_BUDGET_MS;
  const maxPieces = opts.maxPieces ?? TICK_MAX_PIECES;
  const result: TeamTickResult = { ...EMPTY_TICK };
  const orgs = opts.organizationId
    ? [{ id: opts.organizationId }]
    : await prisma.organization.findMany({ where: { clients: { some: { isDemo: false } } }, select: { id: true } });

  for (const { id: organizationId } of orgs) {
    try {
      const checked = await runTaskChecker(organizationId, { now });
      result.tasksChecked += checked.closed.length + checked.reopened.length + checked.confirmed.length;
    } catch (err) {
      await saveAgentRun({
        organizationId,
        agent: "task_checker",
        status: "failed",
        provider: "rules",
        headline: "The tasks could not be checked",
        output: {},
        error: err instanceof Error ? err.message : String(err),
      });
    }

    for (let pieces = 0; pieces < maxPieces && Date.now() - started < budget; pieces++) {
      if (!(await onePiece(organizationId, now, result, opts))) break;
    }
  }
  return result;
}

/** One line for the scheduler's log, or null when the team did nothing this tick. */
export function tickLine(t: TeamTickResult): string | null {
  const n = (count: number, one: string, many: string) => (count ? `${count} ${count === 1 ? one : many}` : "");
  const parts = [
    n(t.briefSent, "daily brief", "daily briefs"),
    n(t.analysed, "client analysed", "clients analysed"),
    n(t.healthChecks, "client health check", "client health checks"),
    n(t.contentPlans, "content plan", "content plans"),
    n(t.issueNotes, "website issue note", "website issue notes"),
    n(t.tasksChecked, "task checked", "tasks checked"),
  ].filter(Boolean);
  return parts.length ? `AI team: ${parts.join(", ")}` : null;
}
