import { ApprovalStatus, IncidentStatus, InvoiceStatus, ReportStatus, TaskStatus } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { logAiEvent } from "@/lib/ai/log";
import { prisma } from "@/lib/prisma";
import { prepareAction } from "@/lib/team/act";
import { NO_ACTION, type PendingAction } from "@/lib/team/actions";
import { siteHost } from "@/lib/seo/rank-data";
import {
  ASSISTANT_SYSTEM,
  DAILY_QUESTION_LIMIT,
  answerLanguage,
  assistantPrompt,
  assistantSchema,
  limitMessage,
  monthNames,
  ownerDay,
  resolveStyle,
  tidyHistory,
  ruleAnswer,
  ruleLanguage,
  tidyAnswer,
  type AnswerLanguage,
  type AssistantFacts,
  type Exchange,
  type ReplyStyle,
} from "@/lib/team/assistant";
import { LEVEL_LABEL, type HealthLevel, type HealthSignal } from "@/lib/team/client-health";
import type { PlanOutput } from "@/lib/team/content-planner";
import { gatherBriefFacts, reviewOpenWork } from "@/lib/team/daily";
import { teamAgent } from "@/lib/team/roster";
import { saveAgentRun } from "@/lib/team/runs";

const DAY = 86_400_000;
const days = (from: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY));
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Everything the Assistant may answer from, read from what the tool already holds. Read-only. */
export async function gatherAssistantFacts(organizationId: string, now: Date = new Date()): Promise<AssistantFacts> {
  const review = await reviewOpenWork(organizationId, now);
  const today = await gatherBriefFacts(organizationId, review, now);
  const open = { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] };

  const [clients, sites, gsc, ga4, tasks, tasksTotal, approvals, approvalsTotal, drafts, incidents, leadsBest, runs, invoices, invoicesEver] = await Promise.all([
    prisma.client.findMany({ where: { organizationId, isDemo: false }, select: { id: true, businessName: true, status: true, monthlyValue: true }, orderBy: { businessName: "asc" } }),
    prisma.site.findMany({ where: { organizationId, clientId: { not: null } }, select: { clientId: true, domain: true } }),
    prisma.gscProperty.findMany({ where: { organizationId, clientId: { not: null }, dataSource: "live", disconnectedAt: null }, select: { id: true, clientId: true, siteUrl: true, clicks28d: true, periodEnd: true } }),
    prisma.ga4Property.findMany({ where: { organizationId, clientId: { not: null }, syncState: "ok" }, select: { clientId: true, sessions28d: true } }),
    prisma.task.findMany({
      where: { organizationId, isDemo: false, status: { not: TaskStatus.Completed } },
      select: { title: true, status: true, priority: true, dueDate: true, createdAt: true, clientId: true, client: { select: { businessName: true } } },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
      take: 40,
    }),
    prisma.task.groupBy({ by: ["clientId"], where: { organizationId, isDemo: false, status: { not: TaskStatus.Completed } }, _count: true }),
    prisma.approvalRequest.findMany({ where: { organizationId, status: ApprovalStatus.PENDING }, select: { title: true, createdAt: true }, orderBy: { createdAt: "asc" }, take: 20 }),
    prisma.approvalRequest.count({ where: { organizationId, status: ApprovalStatus.PENDING } }),
    prisma.report.findMany({
      where: { organizationId, isDemo: false, kind: "monthly", status: ReportStatus.Draft },
      select: { month: true, client: { select: { businessName: true } } },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    prisma.incident.findMany({
      where: { organizationId, isDemo: false, status: open },
      select: { id: true, title: true, severity: true, firstSeenAt: true, clientId: true },
      orderBy: { firstSeenAt: "asc" },
      take: 40,
    }),
    prisma.lead.findMany({
      where: { organizationId, isDemo: false, leadScore: { not: null } },
      select: { businessName: true, leadScore: true, status: true },
      orderBy: { leadScore: "desc" },
      take: 5,
    }),
    prisma.agentRun.findMany({
      where: { organizationId, status: "ok", agent: { not: "assistant" }, createdAt: { gte: new Date(now.getTime() - 14 * DAY) } },
      select: { agent: true, clientId: true, period: true, headline: true, output: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.invoice.findMany({ where: { organizationId, status: InvoiceStatus.Open }, select: { dueAt: true, amount: true }, take: 500 }),
    prisma.invoice.count({ where: { organizationId } }),
  ]);

  // The searches each site was shown for most, from the last synced 28 days.
  const synced = gsc.filter((p): p is typeof p & { periodEnd: Date } => !!p.periodEnd);
  const searches = synced.length
    ? await prisma.gscMetric.findMany({
        where: { dimension: "query", OR: synced.map((p) => ({ propertyId: p.id, periodEnd: p.periodEnd })) },
        select: { propertyId: true, key: true, clicks: true, impressions: true, position: true },
        orderBy: { impressions: "desc" },
        take: 600,
      })
    : [];
  const overdue = invoices.filter((i) => i.dueAt && i.dueAt.getTime() < now.getTime());

  const latestBy = (agent: string, clientId?: string) => runs.find((r) => r.agent === agent && (clientId === undefined || r.clientId === clientId));
  return {
    asOf: `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    ownerDate: ownerDay(now),
    today: { ...today, stuck: today.stuck.map((s) => ({ ...s, item: monthNames(s.item) })) },
    clients: clients.map((c) => {
      const search = gsc.filter((p) => p.clientId === c.id);
      const visits = ga4.filter((p) => p.clientId === c.id);
      const analysis = latestBy("seo_analyst", c.id);
      const out = analysis ? (analysis.output as { actions?: { title: string }[] }) : null;
      const checked = latestBy("client_health", c.id);
      const plan = latestBy("content_planner", c.id);
      const mine = search.map((p) => p.id);
      const health = checked ? (checked.output as { level?: HealthLevel; signals?: HealthSignal[] }) : null;
      return {
        name: c.businessName,
        status: c.status,
        sites: Array.from(new Set([...sites.filter((s) => s.clientId === c.id).map((s) => s.domain), ...search.map((p) => siteHost(p.siteUrl))])),
        searchClicksLast28Days: search.length ? search.reduce((n, p) => n + p.clicks28d, 0) : null,
        websiteSessionsLast28Days: visits.length ? visits.reduce((n, p) => n + p.sessions28d, 0) : null,
        openTasks: tasksTotal.find((t) => t.clientId === c.id)?._count ?? 0,
        openSiteIssues: incidents.filter((i) => i.clientId === c.id).length,
        monthlyFee: c.monthlyValue == null ? null : Number(c.monthlyValue),
        topSearchesLast28Days: searches
          .filter((q) => mine.includes(q.propertyId))
          .slice(0, 5)
          .map((q) => ({ search: q.key, impressions: q.impressions, clicks: q.clicks, avgPosition: Math.round((q.position ?? 0) * 10) / 10 })),
        contentIdeasToPick: ((plan?.output as PlanOutput | undefined)?.options ?? [])
          .filter((o) => !o.decision)
          .slice(0, 3)
          .map((o) => ({ title: o.title, search: o.target_keyword, impressions: o.totalImpressions })),
        health:
          checked && health?.level
            ? { checkedOn: day(checked.createdAt), level: LEVEL_LABEL[health.level], reasons: (health.signals ?? []).map((s) => s.evidence).slice(0, 5) }
            : null,
        seoAnalyst: analysis ? { analysedOn: day(analysis.createdAt), headline: analysis.headline, toDo: (out?.actions ?? []).map((a) => a.title).slice(0, 4) } : null,
      };
    }),
    openTasks: tasks.map((t) => ({
      task: t.title.slice(0, 140),
      client: t.client.businessName,
      status: t.status,
      priority: t.priority,
      dueDate: t.dueDate ? day(t.dueDate) : null,
      daysOld: days(t.createdAt, now),
    })),
    openTasksTotal: tasksTotal.reduce((n, t) => n + t._count, 0),
    waitingForApproval: approvals.map((a) => ({ item: a.title.slice(0, 120), daysWaiting: days(a.createdAt, now) })),
    waitingForApprovalTotal: approvalsTotal,
    reportDrafts: drafts.map((r) => ({ client: r.client.businessName, month: monthNames(r.month) })),
    openSiteIssues: incidents.slice(0, 25).map((i) => ({
      issue: i.title.slice(0, 160),
      severity: i.severity,
      daysOpen: days(i.firstSeenAt, now),
      fixNote: runs.find((r) => r.agent === "site_technician" && r.period === `incident:${i.id}`)?.headline.slice(0, 200) ?? null,
    })),
    money: {
      monthlyFeesTotal: clients.reduce((n, c) => n + (c.monthlyValue == null ? 0 : Number(c.monthlyValue)), 0),
      clientsWithoutMonthlyFee: clients.filter((c) => c.monthlyValue == null).map((c) => c.businessName),
      invoicesRecorded: invoicesEver > 0,
      unpaidInvoices: invoices.length,
      overdueInvoices: overdue.length,
      overdueAmount: overdue.reduce((n, i) => n + Number(i.amount), 0),
    },
    leads: {
      total: today.leads.total,
      notScored: today.leads.notScored,
      best: leadsBest.map((l) => ({ business: l.businessName, score: l.leadScore ?? 0, status: l.status })),
    },
    team: ["seo_analyst", "team_lead", "account_manager", "report_writer", "sales_agent", "site_technician", "content_planner", "client_health", "task_checker"].flatMap((id) => {
      const last = latestBy(id);
      return last ? [{ agent: teamAgent(id)?.name ?? id, lastWorkedOn: day(last.createdAt), lastDid: last.headline.slice(0, 200) }] : [];
    }),
  };
}

export interface AskInput {
  organizationId: string;
  question: string;
  /** Where the question came from: the tool (typed or spoken) or Telegram. */
  channel: "app_text" | "app_voice" | "telegram_text" | "telegram_voice";
  style?: ReplyStyle;
  /** Set for a Telegram update so the same message is never answered twice. */
  dedupeKey?: string;
  /** The last few questions and answers of this conversation, so a follow-up is understood. */
  history?: Exchange[];
  /** The signed-in person, in the app. Only with one can the Assistant propose adding something. */
  actor?: { id: string | null; role: string | null | undefined };
  now?: Date;
}

export interface AskResult {
  answer: string;
  /** What the answer is written in. */
  language: AnswerLanguage;
  provider: "anthropic" | "rules";
  /** True when the question was not answered because the day's limit is used up. */
  limited?: boolean;
  /** True when this exact message was answered before. */
  duplicate?: boolean;
  /** The stored record of this question and answer. */
  runId?: string | null;
  /** Something the Assistant understood it should add, waiting for the owner's yes. */
  pending?: Pick<PendingAction, "title" | "lines" | "warning"> | null;
}

/**
 * May a question be answered now? "duplicate" when this exact message was
 * answered before, "limited" when the day's questions are used up. Both are
 * read from the Assistant's own stored runs.
 */
export async function askGate(organizationId: string, dedupeKey: string | undefined, now: Date = new Date()): Promise<"ok" | "duplicate" | "limited"> {
  if (dedupeKey) {
    const seen = await prisma.agentRun.findFirst({ where: { organizationId, agent: "assistant", period: dedupeKey }, select: { id: true } });
    if (seen) return "duplicate";
  }
  const asked = await prisma.agentRun.count({ where: { organizationId, agent: "assistant", createdAt: { gte: new Date(now.getTime() - DAY) } } });
  return asked >= DAILY_QUESTION_LIMIT ? "limited" : "ok";
}

/**
 * Answer one question from the tool's data. Read-only on everything except
 * its own record: each question and answer is stored as a run of the
 * Assistant, which is also how the daily limit and the cost are counted.
 */
export async function answerQuestion(input: AskInput): Promise<AskResult> {
  const now = input.now ?? new Date();
  const question = input.question.replace(/\s+/g, " ").trim().slice(0, 600);
  const style: ReplyStyle = resolveStyle(input.style ?? "match", question);

  const gate = await askGate(input.organizationId, input.dedupeKey, now);
  if (gate === "duplicate") return { answer: "", language: "english", provider: "rules", duplicate: true };
  if (gate === "limited") return { answer: limitMessage(style, question), language: ruleLanguage(style, question), provider: "rules", limited: true };

  const facts = await gatherAssistantFacts(input.organizationId, now);
  // Adding things is offered only in the app, to a signed-in person; Telegram stays read-only.
  const allowActions = !!input.actor && input.channel.startsWith("app_");
  const ai = await aiStructured(ASSISTANT_SYSTEM, assistantPrompt(facts, question, style, tidyHistory(input.history), allowActions), assistantSchema, "low");
  const provider: "anthropic" | "rules" = ai && ai.value.answer.trim() ? "anthropic" : "rules";

  // What it understood it should add is checked here and kept as a proposal; nothing is saved without a yes.
  const prepared = allowActions && provider === "anthropic" ? await prepareAction(input.organizationId, ai!.value.action ?? NO_ACTION, input.actor!, now) : null;
  const pendingAction = prepared?.ok ? prepared.pending : null;
  const problem = prepared && !prepared.ok ? prepared.problem : null;

  const answer = problem ?? tidyAnswer(provider === "anthropic" ? ai!.value.answer : ruleAnswer(facts, style, question));
  const language = problem ? "english" : provider === "anthropic" ? answerLanguage(answer, ai!.value.language) : ruleLanguage(style, question);

  const runId = await saveAgentRun({
    organizationId: input.organizationId,
    agent: "assistant",
    period: input.dedupeKey ?? null,
    provider,
    headline: question.slice(0, 200),
    output: { question, answer, language, channel: input.channel, style, ...(pendingAction ? { pendingAction } : {}) },
    tokensUsed: ai?.tokensUsed,
    costEstimate: ai?.costEstimate,
  });
  await logAiEvent({
    organizationId: input.organizationId,
    agentName: "Assistant",
    inputType: "question",
    outputType: "answer_text",
    status: provider === "rules" ? "fallback" : "success",
    relatedRecord: runId ?? input.organizationId,
    payloadIn: { question, channel: input.channel },
    payloadOut: { answer },
    tokensUsed: ai?.tokensUsed ?? 0,
    costEstimate: ai?.costEstimate ?? 0,
  }).catch(() => {});

  // Without its stored record a proposal could not be confirmed, so it is not offered.
  const pending = pendingAction && runId ? { title: pendingAction.title, lines: pendingAction.lines, warning: pendingAction.warning } : null;
  return { answer, language, provider, runId, pending };
}
