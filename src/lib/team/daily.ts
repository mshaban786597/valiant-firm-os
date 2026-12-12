import { ApprovalStatus, IncidentStatus, ReportStatus, TaskStatus } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { logAiEvent } from "@/lib/ai/log";
import { windowDimension } from "@/lib/integrations/ga4";
import { notify } from "@/lib/notifications/dispatch";
import { prisma } from "@/lib/prisma";
import { dailyTotals } from "@/lib/seo/query-window";
import { sumWindow, windowRange } from "@/lib/seo/windows";
import { ACCOUNT_MANAGER_SYSTEM, briefMessage, briefPrompt, briefSchema, ruleBrief, stuckCountsForBrief, stuckForBrief, tidyBrief, type Brief, type BriefFacts } from "@/lib/team/brief";
import { teamAgent } from "@/lib/team/roster";
import { dayKey, saveAgentRun } from "@/lib/team/runs";
import { reviewWork, type WorkReview } from "@/lib/team/work-review";

const DAY = 86_400_000;

/** The open work as the Team Lead's rules see it right now. Reads only; nothing is stored. */
export async function reviewOpenWork(organizationId: string, now: Date = new Date()): Promise<WorkReview> {
  const [tasks, approvals, drafts, unscoredLeads] = await Promise.all([
    prisma.task.findMany({
      where: { organizationId, isDemo: false, status: { not: TaskStatus.Completed } },
      select: { id: true, title: true, status: true, dueDate: true, createdAt: true, updatedAt: true, client: { select: { businessName: true } } },
      take: 2000,
    }),
    prisma.approvalRequest.findMany({ where: { organizationId, status: ApprovalStatus.PENDING }, select: { title: true, createdAt: true }, take: 500 }),
    prisma.report.findMany({
      where: { organizationId, isDemo: false, kind: "monthly", status: ReportStatus.Draft },
      select: { month: true, createdAt: true, client: { select: { businessName: true } } },
      take: 200,
    }),
    prisma.lead.count({ where: { organizationId, isDemo: false, leadScore: null } }),
  ]);
  return reviewWork({
    now,
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, client: t.client.businessName, status: t.status, dueDate: t.dueDate, createdAt: t.createdAt, updatedAt: t.updatedAt })),
    approvals,
    reportDrafts: drafts.map((r) => ({ client: r.client.businessName, month: r.month, createdAt: r.createdAt })),
    unscoredLeads,
  });
}

/**
 * The Team Lead's morning look at the open work. Rules only, no model: the
 * thresholds are in work-review.ts. The result is stored and handed to the
 * Account Manager for the brief.
 */
export async function runTeamLead(organizationId: string, now: Date = new Date()): Promise<WorkReview> {
  const review = await reviewOpenWork(organizationId, now);
  await saveAgentRun({
    organizationId,
    agent: "team_lead",
    period: dayKey(now),
    provider: "rules",
    headline: review.headline,
    output: { counts: review.counts, items: review.items.slice(0, 60), total: review.items.length },
  });
  return review;
}

/**
 * Which of the other agents' runs belong in the brief: every note on a
 * website issue, a client that is not fine, a content plan that has options,
 * and what the Task Checker closed or opened again. A client found fine and
 * a week with nothing to plan are left out.
 */
export function worthBriefing(agent: string, output: unknown): boolean {
  const out = (output ?? {}) as { level?: string; options?: unknown[] };
  if (agent === "site_technician" || agent === "task_checker") return true;
  if (agent === "client_health") return out.level === "watch" || out.level === "risk";
  if (agent === "content_planner") return (out.options?.length ?? 0) > 0;
  return false;
}

/** Everything the Account Manager is told this morning, read from what the tool already holds. */
export async function gatherBriefFacts(organizationId: string, review: WorkReview, now: Date = new Date()): Promise<BriefFacts> {
  const since = new Date(now.getTime() - DAY);
  const open = { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] };
  const [openIncidents, opened, resolved, byStatus, approvalsWaiting, reportDrafts, leadsTotal, leadsNew, leadsUnscored, clients, analystRuns, automation] = await Promise.all([
    prisma.incident.findMany({ where: { organizationId, isDemo: false, status: open }, select: { severity: true } }),
    prisma.incident.findMany({ where: { organizationId, isDemo: false, firstSeenAt: { gte: since } }, select: { title: true }, take: 10 }),
    prisma.incident.findMany({ where: { organizationId, isDemo: false, status: IncidentStatus.RESOLVED, resolvedAt: { gte: since } }, select: { title: true }, take: 10 }),
    prisma.monitor.groupBy({ by: ["lastStatus"], where: { organizationId, enabled: true, isDemo: false }, _count: true }),
    prisma.approvalRequest.count({ where: { organizationId, status: ApprovalStatus.PENDING } }),
    prisma.report.count({ where: { organizationId, isDemo: false, kind: "monthly", status: ReportStatus.Draft } }),
    prisma.lead.count({ where: { organizationId, isDemo: false } }),
    prisma.lead.count({ where: { organizationId, isDemo: false, createdAt: { gte: since } } }),
    prisma.lead.count({ where: { organizationId, isDemo: false, leadScore: null } }),
    prisma.client.findMany({ where: { organizationId, isDemo: false }, select: { id: true, businessName: true }, orderBy: { businessName: "asc" } }),
    prisma.agentRun.findMany({
      where: { organizationId, agent: { in: ["seo_analyst", "site_technician", "client_health", "content_planner", "task_checker"] }, status: "ok", createdAt: { gte: since } },
      select: { agent: true, headline: true, tasksCreated: true, output: true, client: { select: { businessName: true } } },
      orderBy: { createdAt: "desc" },
      take: 80,
    }),
    prisma.automationLog.groupBy({ by: ["name", "status"], where: { organizationId, lastRun: { gte: since } }, _count: true }),
  ]);

  // Search clicks and visits per client, from what the syncs stored.
  const [gsc, ga4] = await Promise.all([
    prisma.gscProperty.findMany({
      where: { organizationId, clientId: { not: null }, dataSource: "live", disconnectedAt: null, periodEnd: { not: null } },
      select: { id: true, clientId: true, periodEnd: true },
    }),
    prisma.ga4Property.findMany({ where: { organizationId, clientId: { not: null }, syncState: "ok" }, select: { id: true, clientId: true } }),
  ]);
  const days = await dailyTotals(gsc);
  const ga4Totals = ga4.length
    ? await prisma.ga4Metric.findMany({ where: { ga4PropertyId: { in: ga4.map((p) => p.id) }, dimension: windowDimension("total", 7) }, select: { ga4PropertyId: true, key: true, sessions: true } })
    : [];

  const searchClicks: BriefFacts["searchClicks"] = [];
  const visits: BriefFacts["visits"] = [];
  for (const c of clients) {
    const sites = gsc.filter((p) => p.clientId === c.id);
    if (sites.length) {
      let nowClicks = 0;
      let before = 0;
      for (const p of sites) {
        const rows = days[p.id] ?? [];
        nowClicks += sumWindow(rows, windowRange(p.periodEnd!, 7)).clicks;
        before += sumWindow(rows, windowRange(new Date(p.periodEnd!.getTime() - 7 * DAY), 7)).clicks;
      }
      searchClicks.push({ client: c.businessName, last7Days: nowClicks, previous7Days: before });
    }
    const props = ga4.filter((p) => p.clientId === c.id).map((p) => p.id);
    const mine = ga4Totals.filter((r) => props.includes(r.ga4PropertyId));
    if (mine.some((r) => r.key === "current")) {
      visits.push({
        client: c.businessName,
        last7Days: mine.filter((r) => r.key === "current").reduce((n, r) => n + r.sessions, 0),
        previous7Days: mine.filter((r) => r.key === "previous").reduce((n, r) => n + r.sessions, 0),
      });
    }
  }

  const count = (s: string | null) => byStatus.find((r) => r.lastStatus === s)?._count ?? 0;
  const names = Array.from(new Set(automation.map((a) => a.name)));
  return {
    date: dayKey(now),
    sites: {
      openIssues: openIncidents.length,
      criticalIssues: openIncidents.filter((i) => i.severity === "CRITICAL").length,
      openedInLast24Hours: opened.map((i) => i.title.slice(0, 140)),
      resolvedInLast24Hours: resolved.map((i) => i.title.slice(0, 140)),
      checksPassing: count("ok"),
      checksTotal: byStatus.reduce((n, r) => n + r._count, 0),
    },
    stuckCounts: stuckCountsForBrief(review.counts),
    stuck: stuckForBrief(review.items),
    stuckTotal: review.items.length,
    approvalsWaiting,
    reportDraftsToRead: reportDrafts,
    leads: { total: leadsTotal, addedInLast24Hours: leadsNew, notScored: leadsUnscored },
    searchClicks,
    visits,
    seoAnalyst: analystRuns
      .filter((r) => r.agent === "seo_analyst")
      .slice(0, 10)
      .map((r) => ({ client: r.client?.businessName ?? "", headline: r.headline, tasksAdded: r.tasksCreated })),
    otherAgents: analystRuns
      .filter((r) => worthBriefing(r.agent, r.output))
      .slice(0, 12)
      .map((r) => ({ agent: teamAgent(r.agent)?.name ?? r.agent, client: r.client?.businessName ?? null, did: r.headline.slice(0, 220) })),
    automations: names.map((name) => ({
      name,
      runs: automation.filter((a) => a.name === name).reduce((n, a) => n + a._count, 0),
      failed: automation.filter((a) => a.name === name && a.status === "failed").reduce((n, a) => n + a._count, 0),
    })),
  };
}

/**
 * The Account Manager's morning brief: gather the facts, ask Claude (the
 * built-in rules when it is not connected), store it and send it to the alert
 * channels. It only reports; nothing it writes goes to a client.
 */
export async function runAccountManager(
  organizationId: string,
  review: WorkReview,
  opts: { now?: Date; announce?: boolean } = {},
): Promise<{ brief: Brief; provider: "anthropic" | "rules"; runId: string | null }> {
  const now = opts.now ?? new Date();
  const facts = await gatherBriefFacts(organizationId, review, now);
  const ai = await aiStructured(ACCOUNT_MANAGER_SYSTEM, briefPrompt(facts), briefSchema, "low");
  const provider: "anthropic" | "rules" = ai ? "anthropic" : "rules";
  const brief = tidyBrief(ai ? ai.value : ruleBrief(facts));

  const runId = await saveAgentRun({
    organizationId,
    agent: "account_manager",
    period: facts.date,
    provider,
    headline: brief.headline,
    output: brief,
    facts,
    tokensUsed: ai?.tokensUsed,
    costEstimate: ai?.costEstimate,
  });
  await logAiEvent({
    organizationId,
    agentName: "Account Manager",
    inputType: "brief_facts",
    outputType: "daily_brief_json",
    status: provider === "rules" ? "fallback" : "success",
    relatedRecord: runId ?? organizationId,
    payloadIn: facts,
    payloadOut: brief,
    tokensUsed: ai?.tokensUsed ?? 0,
    costEstimate: ai?.costEstimate ?? 0,
  }).catch(() => {});

  if (opts.announce !== false) {
    const message = briefMessage(brief);
    await notify({ organizationId, event: "daily_brief", title: message.title, body: message.body, path: "/ai-team" }).catch(() => []);
  }
  return { brief, provider, runId };
}
