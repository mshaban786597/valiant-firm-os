import { IncidentSeverity, IncidentStatus, InvoiceStatus, ReportStatus, TaskPriority, TaskStatus } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { logAiEvent } from "@/lib/ai/log";
import { windowDimension } from "@/lib/integrations/ga4";
import { notify } from "@/lib/notifications/dispatch";
import { prisma } from "@/lib/prisma";
import { dailyTotals } from "@/lib/seo/query-window";
import { sumWindow, windowRange } from "@/lib/seo/windows";
import {
  CLIENT_HEALTH_SYSTEM,
  HEALTH_TASK_MARK,
  LEVEL_LABEL,
  healthPrompt,
  healthSchema,
  healthSignals,
  notMeasured,
  overallLevel,
  ruleHealth,
  tidyHealth,
  worthTelling,
  type HealthFacts,
  type HealthLevel,
} from "@/lib/team/client-health";
import { dayKey, saveAgentRun } from "@/lib/team/runs";

const DAY = 86_400_000;
const daysBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY));

/** The measured facts about one client, from what the tool already holds. Read-only. */
export async function gatherHealthFacts(client: { id: string; organizationId: string; businessName: string }, now: Date = new Date()): Promise<HealthFacts> {
  const organizationId = client.organizationId;
  const [row, gsc, ga4, openTasks, completed, incidents, invoices, reports] = await Promise.all([
    prisma.client.findFirst({ where: { id: client.id, organizationId }, select: { status: true, contractStart: true, createdAt: true, monthlyValue: true } }),
    prisma.gscProperty.findMany({ where: { organizationId, clientId: client.id, dataSource: "live", disconnectedAt: null, periodEnd: { not: null } }, select: { id: true, periodEnd: true } }),
    prisma.ga4Property.findMany({ where: { organizationId, clientId: client.id, syncState: "ok" }, select: { id: true } }),
    prisma.task.findMany({ where: { organizationId, clientId: client.id, isDemo: false, status: { not: TaskStatus.Completed } }, select: { status: true, dueDate: true }, take: 1000 }),
    prisma.task.count({ where: { organizationId, clientId: client.id, isDemo: false, status: TaskStatus.Completed, updatedAt: { gte: new Date(now.getTime() - 30 * DAY) } } }),
    prisma.incident.findMany({
      where: { organizationId, clientId: client.id, isDemo: false, status: { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] } },
      select: { severity: true, firstSeenAt: true },
    }),
    prisma.invoice.findMany({ where: { organizationId, clientId: client.id, status: { in: [InvoiceStatus.Open, InvoiceStatus.Paid] } }, select: { status: true, dueAt: true, paidAt: true, amount: true }, take: 500 }),
    prisma.report.findMany({
      where: { organizationId, clientId: client.id, isDemo: false, kind: "monthly" },
      select: { month: true, status: true, createdAt: true },
      orderBy: { month: "desc" },
      take: 24,
    }),
  ]);

  let searchClicks: HealthFacts["searchClicks"] = null;
  if (gsc.length) {
    const days = await dailyTotals(gsc);
    searchClicks = { last7Days: 0, previous7Days: 0 };
    for (const p of gsc) {
      const rows = days[p.id] ?? [];
      searchClicks.last7Days += sumWindow(rows, windowRange(p.periodEnd!, 7)).clicks;
      searchClicks.previous7Days += sumWindow(rows, windowRange(new Date(p.periodEnd!.getTime() - 7 * DAY), 7)).clicks;
    }
  }

  let visits: HealthFacts["visits"] = null;
  if (ga4.length) {
    const totals = await prisma.ga4Metric.findMany({
      where: { ga4PropertyId: { in: ga4.map((p) => p.id) }, dimension: windowDimension("total", 7) },
      select: { key: true, sessions: true },
    });
    // Only once the 7-day figures are stored: an unsynced property is not a property with no visits.
    if (totals.some((t) => t.key === "current")) {
      const sum = (key: string) => totals.filter((t) => t.key === key).reduce((n, t) => n + t.sessions, 0);
      visits = { last7Days: sum("current"), previous7Days: sum("previous") };
    }
  }

  const late = openTasks.filter((t) => t.dueDate && t.dueDate.getTime() < now.getTime());
  const unpaid = invoices.filter((i) => i.status === InvoiceStatus.Open);
  const overdue = unpaid.filter((i) => i.dueAt && i.dueAt.getTime() < now.getTime());
  const lastPaid = invoices.reduce<Date | null>((m, i) => (i.paidAt && (!m || i.paidAt > m) ? i.paidAt : m), null);
  const drafts = reports.filter((r) => r.status === ReportStatus.Draft);

  return {
    client: client.businessName,
    status: row?.status ?? "",
    clientForDays: daysBetween(row?.contractStart ?? row?.createdAt ?? now, now),
    monthlyValue: row?.monthlyValue == null ? null : Number(row.monthlyValue),
    searchClicks,
    visits,
    work: {
      openTasks: openTasks.length,
      lateTasks: late.length,
      oldestLateDays: late.reduce((n, t) => Math.max(n, daysBetween(t.dueDate!, now)), 0),
      blockedTasks: openTasks.filter((t) => t.status === TaskStatus.Blocked).length,
      completedInLast30Days: completed,
    },
    site: {
      openIssues: incidents.length,
      criticalIssues: incidents.filter((i) => i.severity === IncidentSeverity.CRITICAL).length,
      oldestIssueDays: incidents.reduce((n, i) => Math.max(n, daysBetween(i.firstSeenAt, now)), 0),
    },
    invoices:
      invoices.length === 0
        ? null
        : {
            unpaid: unpaid.length,
            overdue: overdue.length,
            oldestOverdueDays: overdue.reduce((n, i) => Math.max(n, daysBetween(i.dueAt!, now)), 0),
            overdueAmount: overdue.reduce((n, i) => n + Number(i.amount), 0),
            lastPaidOn: lastPaid ? dayKey(lastPaid) : null,
          },
    reports: {
      lastSentMonth: reports.find((r) => r.status === ReportStatus.Sent)?.month ?? null,
      draftsWaiting: drafts.length,
      oldestDraftDays: drafts.reduce((n, r) => Math.max(n, daysBetween(r.createdAt, now)), 0),
    },
  };
}

export interface HealthResult {
  ok: boolean;
  runId: string | null;
  headline: string;
  level: HealthLevel;
  provider: "anthropic" | "rules";
  taskCreated: boolean;
}

/**
 * Check one client: read the measured facts, let the fixed rules set the
 * signals and the level, ask Claude for the wording (the rules' own wording
 * when it is not connected) and store it. A client at risk gets one check-in
 * task. The client's status is not changed and nothing is sent to the client.
 */
export async function runClientHealth(
  client: { id: string; organizationId: string; businessName: string },
  opts: { now?: Date; announce?: boolean } = {},
): Promise<HealthResult> {
  const now = opts.now ?? new Date();
  const facts = await gatherHealthFacts(client, now);
  const signals = healthSignals(facts);
  const level = overallLevel(signals);

  // Nothing wrong needs no model: the rules' sentence says it.
  const ai = signals.length ? await aiStructured(CLIENT_HEALTH_SYSTEM, healthPrompt(facts, signals, level), healthSchema, "low") : null;
  const provider: "anthropic" | "rules" = ai ? "anthropic" : "rules";
  const words = tidyHealth(ai ? ai.value : ruleHealth(facts, signals, level));

  const previous = await prisma.agentRun.findFirst({
    where: { organizationId: client.organizationId, agent: "client_health", clientId: client.id, status: "ok" },
    orderBy: { createdAt: "desc" },
    select: { output: true },
  });
  const previousLevel = ((previous?.output as { level?: HealthLevel } | null)?.level ?? null) as HealthLevel | null;

  let taskCreated = false;
  if (level === "risk") {
    const open = await prisma.task.count({
      where: { organizationId: client.organizationId, clientId: client.id, status: { not: TaskStatus.Completed }, description: { contains: HEALTH_TASK_MARK } },
    });
    if (open === 0) {
      await prisma.task.create({
        data: {
          organizationId: client.organizationId,
          clientId: client.id,
          title: `Check in with ${client.businessName}`,
          description:
            `${words.summary}\n\n${signals.map((s) => `- ${s.evidence}`).join("\n")}\n\n` +
            `${HEALTH_TASK_MARK} on ${dayKey(now)}, from measured facts only. The client's status was not changed.`,
          serviceType: "Retention",
          priority: TaskPriority.High,
        },
      });
      taskCreated = true;
    }
  }

  const runId = await saveAgentRun({
    organizationId: client.organizationId,
    agent: "client_health",
    clientId: client.id,
    period: dayKey(now),
    provider,
    headline: words.headline,
    output: { ...words, level, signals, notMeasured: notMeasured(facts), taskCreated },
    facts,
    tasksCreated: taskCreated ? 1 : 0,
    tokensUsed: ai?.tokensUsed,
    costEstimate: ai?.costEstimate,
  });
  await logAiEvent({
    organizationId: client.organizationId,
    agentName: "Client Health",
    inputType: "health_facts",
    outputType: "health_words_json",
    status: provider === "rules" ? "fallback" : "success",
    relatedRecord: runId ?? client.id,
    payloadIn: { facts, signals, level },
    payloadOut: words,
    tokensUsed: ai?.tokensUsed ?? 0,
    costEstimate: ai?.costEstimate ?? 0,
  }).catch(() => {});

  if (opts.announce !== false && worthTelling(level, previousLevel)) {
    const lines = [words.summary];
    if (words.actions.length) lines.push("", "To do:", ...words.actions.map((a) => `- ${a}`));
    await notify({
      organizationId: client.organizationId,
      event: "team_report",
      title: `Client Health (${LEVEL_LABEL[level]}), ${words.headline}`,
      body: lines.join("\n"),
      severity: level === "risk" ? "warning" : "info",
      path: "/ai-team",
    }).catch(() => []);
  }
  return { ok: true, runId, headline: words.headline, level, provider, taskCreated };
}
