import { IncidentSeverity, IncidentStatus, TaskStatus } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { logAiEvent } from "@/lib/ai/log";
import { notify } from "@/lib/notifications/dispatch";
import { prisma } from "@/lib/prisma";
import { saveAgentRun } from "@/lib/team/runs";
import { SITE_TECHNICIAN_SYSTEM, TECHNICIAN_MARK, fixPlanSchema, planNote, rulePlan, technicianPrompt, tidyPlan, type IssueFacts } from "@/lib/team/site-fix";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A critical issue is looked at once it has stayed open this long: most outages clear by themselves sooner. */
export const CRITICAL_AFTER_MINUTES = 30;
/** Any other issue is looked at once it has stayed open this long. */
export const OTHER_AFTER_MINUTES = 120;
/** After a failed attempt the same issue is left alone for this long. */
export const TECHNICIAN_RETRY_HOURS = 20;

/** How an issue's runs are labelled, so each issue gets one note. */
export const incidentPeriod = (incidentId: string) => `incident:${incidentId}`;

/**
 * The issue the technician takes next, or null. One note per issue: an issue
 * it has written about is never taken again, and one whose note failed waits
 * most of a day. Critical issues go first, then the one open longest.
 */
export function pickIncident(
  now: Date,
  incidents: { id: string; severity: string; firstSeenAt: Date }[],
  runs: { period: string | null; status: string; createdAt: Date }[],
  opts: { criticalOnly?: boolean } = {},
): string | null {
  const due = incidents.filter((i) => {
    const critical = i.severity === IncidentSeverity.CRITICAL;
    if (opts.criticalOnly && !critical) return false;
    const openFor = now.getTime() - i.firstSeenAt.getTime();
    if (openFor < (critical ? CRITICAL_AFTER_MINUTES : OTHER_AFTER_MINUTES) * MINUTE) return false;
    const mine = runs.filter((r) => r.period === incidentPeriod(i.id));
    if (mine.some((r) => r.status === "ok")) return false;
    return !mine.some((r) => now.getTime() - r.createdAt.getTime() < TECHNICIAN_RETRY_HOURS * HOUR);
  });
  due.sort((a, b) => Number(b.severity === IncidentSeverity.CRITICAL) - Number(a.severity === IncidentSeverity.CRITICAL) || a.firstSeenAt.getTime() - b.firstSeenAt.getTime());
  return due[0]?.id ?? null;
}

const openIncident = (organizationId: string) => ({
  organizationId,
  isDemo: false,
  environment: "production",
  status: { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] },
});

/** The next open issue without a note, read from the database. */
export async function nextIncidentForTechnician(organizationId: string, opts: { criticalOnly?: boolean; now?: Date } = {}): Promise<string | null> {
  const now = opts.now ?? new Date();
  const incidents = await prisma.incident.findMany({
    where: { ...openIncident(organizationId), ...(opts.criticalOnly ? { severity: IncidentSeverity.CRITICAL } : {}) },
    select: { id: true, severity: true, firstSeenAt: true },
    orderBy: { firstSeenAt: "asc" },
    take: 200,
  });
  if (incidents.length === 0) return null;
  const runs = await prisma.agentRun.findMany({
    where: { organizationId, agent: "site_technician", period: { in: incidents.map((i) => incidentPeriod(i.id)) } },
    select: { period: true, status: true, createdAt: true },
  });
  return pickIncident(now, incidents, runs, opts);
}

const hostOf = (target: string) => {
  try {
    return new URL(target.includes("://") ? target : `https://${target}`).host.replace(/^www\./, "");
  } catch {
    return target;
  }
};

/** Everything the technician is told about one issue, from what monitoring stored. Null when the issue is gone. */
export async function gatherIssueFacts(organizationId: string, incidentId: string, now: Date = new Date()) {
  const incident = await prisma.incident.findFirst({
    where: { id: incidentId, ...openIncident(organizationId) },
    include: {
      monitor: { select: { id: true, name: true, kind: true, type: true, target: true, cadenceMinutes: true } },
      client: { select: { businessName: true } },
      events: { where: { type: "note" }, orderBy: { createdAt: "desc" }, take: 5, select: { note: true } },
    },
  });
  if (!incident) return null;

  const evidence = (incident.evidence ?? {}) as { target?: string };
  const site = incident.monitor?.target ?? evidence.target ?? "";
  const [checks, others] = await Promise.all([
    incident.monitorId
      ? prisma.monitorCheck.findMany({
          where: { monitorId: incident.monitorId },
          orderBy: { observedAt: "desc" },
          take: 6,
          select: { observedAt: true, status: true, statusCode: true, latencyMs: true, detail: true },
        })
      : Promise.resolve([]),
    prisma.incident.findMany({
      where: { ...openIncident(organizationId), id: { not: incident.id } },
      select: { title: true, monitor: { select: { target: true } } },
      take: 200,
    }),
  ]);

  const name = incident.monitor?.name ?? "";
  const issue = name && incident.title.startsWith(`${name}: `) ? incident.title.slice(name.length + 2) : incident.title;
  const facts: IssueFacts = {
    client: incident.client?.businessName ?? null,
    site,
    check: { name: name || "Check", kind: incident.monitor?.kind ?? incident.monitor?.type ?? "unknown", runsEveryMinutes: incident.monitor?.cadenceMinutes ?? 0 },
    issue: issue.slice(0, 600),
    severity: incident.severity,
    openDays: Math.max(0, Math.floor((now.getTime() - incident.firstSeenAt.getTime()) / DAY)),
    timesSeen: incident.occurrenceCount,
    latestResults: checks.map((c) => ({
      at: c.observedAt.toISOString().slice(0, 16).replace("T", " "),
      passed: c.status === "ok",
      statusCode: c.statusCode,
      responseMs: c.latencyMs,
      detail: c.detail ? c.detail.slice(0, 700) : null,
    })),
    otherOpenIssuesOnThisSite: site
      ? others
          .filter((o) => o.monitor && hostOf(o.monitor.target) === hostOf(site))
          .map((o) => o.title.slice(0, 200))
          .slice(0, 6)
      : [],
    // A note the technician itself left is not a person's note.
    notes: incident.events.map((e) => e.note ?? "").filter((n) => n && !n.startsWith("Site Technician")),
  };
  return { facts, incident };
}

export interface TechnicianResult {
  ok: boolean;
  runId: string | null;
  headline: string;
  provider: "anthropic" | "rules";
  /** True when the note was added to the issue's task. */
  taskUpdated: boolean;
  skipped?: string;
}

/**
 * Write the note for one open issue: read what monitoring stored, ask Claude
 * (the built-in rules when it is not connected), add the note to the issue's
 * task and to the issue's history, and store the run with its facts. Nothing
 * here touches a website; the task stays where it is for a person to pick up.
 */
export async function runSiteTechnician(organizationId: string, incidentId: string, opts: { now?: Date; announce?: boolean } = {}): Promise<TechnicianResult> {
  const now = opts.now ?? new Date();
  const got = await gatherIssueFacts(organizationId, incidentId, now);
  if (!got) return { ok: true, runId: null, headline: "The issue is no longer open", provider: "rules", taskUpdated: false, skipped: "no longer open" };
  const { facts, incident } = got;

  const ai = await aiStructured(SITE_TECHNICIAN_SYSTEM, technicianPrompt(facts), fixPlanSchema, "medium");
  const provider: "anthropic" | "rules" = ai ? "anthropic" : "rules";
  const plan = tidyPlan(ai ? ai.value : rulePlan(facts));
  const note = planNote(plan, now.toISOString().slice(0, 10), provider);

  let taskUpdated = false;
  if (incident.taskId) {
    const task = await prisma.task.findFirst({
      where: { id: incident.taskId, organizationId, status: { not: TaskStatus.Completed } },
      select: { id: true, description: true },
    });
    if (task && !(task.description ?? "").includes(TECHNICIAN_MARK)) {
      await prisma.task.update({ where: { id: task.id }, data: { description: `${task.description ?? ""}\n\n${note}`.trim() } });
      taskUpdated = true;
    }
  }
  await prisma.incidentEvent.create({ data: { incidentId: incident.id, type: "note", note: `Site Technician: ${plan.headline}`.slice(0, 500) } }).catch(() => {});

  const runId = await saveAgentRun({
    organizationId,
    agent: "site_technician",
    clientId: incident.clientId,
    period: incidentPeriod(incident.id),
    provider,
    headline: plan.headline,
    output: { ...plan, incidentId: incident.id, taskId: incident.taskId, taskUpdated, site: facts.site, issue: facts.issue, severity: facts.severity },
    facts,
    tokensUsed: ai?.tokensUsed,
    costEstimate: ai?.costEstimate,
  });
  await logAiEvent({
    organizationId,
    agentName: "Site Technician",
    inputType: "issue_facts",
    outputType: "fix_plan_json",
    status: provider === "rules" ? "fallback" : "success",
    relatedRecord: runId ?? incident.id,
    payloadIn: facts,
    payloadOut: plan,
    tokensUsed: ai?.tokensUsed ?? 0,
    costEstimate: ai?.costEstimate ?? 0,
  }).catch(() => {});

  // Only a critical issue is announced: the rest are read in the task and summed up in the daily brief.
  if (opts.announce !== false && incident.severity === IncidentSeverity.CRITICAL) {
    const lines = [`Likely cause: ${plan.likely_cause}`];
    if (plan.how_to_confirm.length) lines.push("", "Confirm first:", ...plan.how_to_confirm.map((s) => `- ${s}`));
    await notify({ organizationId, event: "team_report", title: `Site Technician, ${plan.headline}`, body: lines.join("\n"), severity: "critical", path: "/ai-team" }).catch(() => []);
  }
  return { ok: true, runId, headline: plan.headline, provider, taskUpdated };
}
