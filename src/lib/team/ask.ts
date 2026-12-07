import { ApprovalStatus, IncidentStatus, InvoiceStatus, ReportStatus, TaskStatus } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { logAiEvent } from "@/lib/ai/log";
import { prisma } from "@/lib/prisma";
import { prepareAction } from "@/lib/team/act";
import { NO_ACTION, type ActionMode, type PendingAction, type RawAction } from "@/lib/team/actions";
import { deliverFile, type Delivered } from "@/lib/team/deliver";
import { loadReport, siteSpeeds } from "@/lib/team/report-data";
import { REPORT_LABEL, isReportKind, reportFile, reportOutcome, type ReportFormat } from "@/lib/team/reports";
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
import { gatherBriefFacts, reviewOpenWork, runAccountManager, runTeamLead } from "@/lib/team/daily";
import { AGENT_SAID, startAgent } from "@/lib/team/dispatch";
import { gatherProspectFacts } from "@/lib/team/prospect-facts";
import { gatherOfficeFacts } from "@/lib/team/office-facts";
import { reportWhenFinal } from "@/lib/team/watches";
import type { Background } from "@/lib/team/prospect-work";
import { can } from "@/lib/permissions";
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

  const [clients, sites, gsc, ga4, tasks, tasksTotal, approvals, approvalsTotal, drafts, incidents, leadsBest, runs, invoices, invoicesEver, speeds, prospects, office] = await Promise.all([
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
      // A review of a lead is large and is read on its own, below.
      where: { organizationId, status: "ok", agent: { notIn: ["assistant", "researcher", "email_writer"] }, createdAt: { gte: new Date(now.getTime() - 14 * DAY) } },
      select: { agent: true, clientId: true, period: true, headline: true, output: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.invoice.findMany({ where: { organizationId, status: InvoiceStatus.Open }, select: { dueAt: true, amount: true }, take: 500 }),
    prisma.invoice.count({ where: { organizationId } }),
    siteSpeeds(organizationId),
    gatherProspectFacts(organizationId),
    gatherOfficeFacts(organizationId, now),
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
          .slice(0, 5)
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
    siteSpeed: speeds.slice(0, 40).map((s) => ({ site: s.site, client: s.client, score: s.score, loadSeconds: s.lcpSeconds, slow: s.slow, checkedOn: s.checkedOn })),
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
    prospects: prospects.prospects,
    monthlyReports: office.monthlyReports,
    reportsToSendWhenFinal: office.reportsToSendWhenFinal,
    websiteFixes: office.websiteFixes,
    team: [
      ...["seo_analyst", "team_lead", "account_manager", "report_writer", "sales_agent", "site_technician", "content_planner", "client_health", "task_checker"].flatMap((id) => {
        const last = latestBy(id);
        return last ? [{ agent: teamAgent(id)?.name ?? id, lastWorkedOn: day(last.createdAt), lastDid: last.headline.slice(0, 200) }] : [];
      }),
      ...prospects.team,
    ],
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
  /** A report it made, for the app to offer as a download. */
  file?: { kind: string; format: ReportFormat; client: string; name: string; month?: string } | null;
  /** An agent it put to work: the caller runs this after it has answered. */
  background?: Background;
}

const BRIEF_SAID: Record<"sent" | "failed" | "not_allowed", Record<AnswerLanguage, string>> = {
  sent: { english: "The daily brief was sent to your alert channels.", roman_urdu: "Daily brief aap ke alert channels par bhej diya hai.", urdu_script: "آج کا بریف آپ کے الرٹ چینلز پر بھیج دیا ہے۔" },
  failed: { english: "The brief could not be written just now.", roman_urdu: "Brief abhi nahi likha ja saka.", urdu_script: "بریف ابھی نہیں لکھا جا سکا۔" },
  not_allowed: { english: "Your role cannot send the brief.", roman_urdu: "Aap ke role ko brief bhejne ki ijazat nahi.", urdu_script: "آپ کے رول کو بریف بھیجنے کی اجازت نہیں۔" },
};

/** Write today's brief and send it to the alert channels, as the "Send the brief now" button does. */
async function sendBriefNow(organizationId: string, role: string | null | undefined, now: Date): Promise<"sent" | "failed" | "not_allowed"> {
  if (!can(role, "automation.write")) return "not_allowed";
  try {
    await runAccountManager(organizationId, await runTeamLead(organizationId, now), { now });
    return "sent";
  } catch {
    return "failed";
  }
}

type SentReport = { ok: true; outcome: string; file: NonNullable<AskResult["file"]>; delivered: Delivered } | { ok: false; problem: string };

/**
 * Make the report the owner asked for and send it where they said. It goes
 * only to the owner's own Telegram chat and alerts inbox. What happened is
 * said by the tool, in the language of the conversation.
 */
async function sendReport(organizationId: string, raw: RawAction, mode: ActionMode, language: AnswerLanguage, now: Date): Promise<SentReport> {
  if (!isReportKind(raw.report)) return { ok: false, problem: `I can send these reports: ${Object.values(REPORT_LABEL).join(", ")}. Which one do you want?` };
  const loaded = await loadReport(organizationId, raw.report, raw.client, now, raw.month);
  if (!loaded.ok) return { ok: false, problem: loaded.problem };
  const file = reportFile(loaded.table, raw.format, ownerDay(now));
  // In Telegram the file always comes back into the chat; in the app "here" means the download button alone.
  const where = { telegram: mode === "telegram" || raw.deliver === "telegram" || raw.deliver === "both", email: raw.deliver === "email" || raw.deliver === "both" };
  const delivered = where.telegram || where.email ? await deliverFile(organizationId, file, { title: loaded.table.title, text: loaded.table.subtitle[0] ?? "" }, where) : {};
  return {
    ok: true,
    delivered,
    file: { kind: raw.report, format: raw.format, client: raw.client.trim(), name: file.name, ...(raw.report === "monthly_report" && raw.month.trim() ? { month: raw.month.trim() } : {}) },
    // A monthly report is one document, not a list: it is named by its title, and its lines are not counted.
    outcome: reportOutcome(language, { label: raw.report === "monthly_report" ? loaded.table.title : REPORT_LABEL[raw.report], count: raw.report === "monthly_report" ? null : loaded.table.count, format: raw.format, ...delivered, downloadHere: mode === "app" }),
  };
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
  // In the app a signed-in person can have things added (each after a yes) and reports sent; in Telegram only reports.
  const mode: ActionMode = input.channel.startsWith("telegram") ? "telegram" : input.actor ? "app" : "none";
  const ai = await aiStructured(ASSISTANT_SYSTEM, assistantPrompt(facts, question, style, tidyHistory(input.history), mode), assistantSchema, "low");
  const provider: "anthropic" | "rules" = ai && ai.value.answer.trim() ? "anthropic" : "rules";
  const raw: RawAction = provider === "anthropic" ? (ai!.value.action ?? NO_ACTION) : NO_ACTION;
  const said = tidyAnswer(provider === "anthropic" ? ai!.value.answer : ruleAnswer(facts, style, question));
  const saidIn = provider === "anthropic" ? answerLanguage(said, ai!.value.language) : ruleLanguage(style, question);

  // What it understood it should add is checked here and kept as a proposal; nothing is saved without a yes.
  const prepared = mode === "app" ? await prepareAction(input.organizationId, raw, input.actor!, now) : null;
  const pendingAction = prepared?.ok ? prepared.pending : null;
  // A report is made and sent now: it reads data and goes only to the owner's own channels.
  const report = mode !== "none" && raw.type === "send_report" ? await sendReport(input.organizationId, raw, mode, saidIn, now) : null;
  // "Send it when it is final": a final report goes now, a draft goes now and is remembered, a missing one is waited for.
  const watch = mode !== "none" && raw.type === "watch_report" ? await reportWhenFinal(input.organizationId, raw, saidIn, now, input.actor?.id ?? null, [question, ...(input.history ?? []).map((h) => h.question)]) : null;
  // An agent told to work starts now and goes on after the answer: what it writes stays in the tool.
  const agent = mode === "app" && raw.type === "run_agent" ? await startAgent(input.organizationId, raw, input.actor!, now) : null;
  const problem = prepared && !prepared.ok ? prepared.problem : report && !report.ok ? report.problem : watch && !watch.ok ? watch.problem : agent?.status === "problem" ? agent.detail : null;
  // The brief, too, is sent now: to the owner's own alert channels, like the button on the AI Team page.
  const brief = mode === "app" && raw.type === "send_brief" ? await sendBriefNow(input.organizationId, input.actor!.role, now) : null;

  const agentSaid = agent && agent.status !== "problem" ? `${agent.status === "started" || agent.status === "drafted" ? `${said} ` : ""}${AGENT_SAID[agent.status][saidIn]}` : null;
  const answer = problem ?? (report?.ok ? `${said} ${report.outcome}` : watch?.ok ? watch.outcome : brief ? `${brief === "sent" ? `${said} ` : ""}${BRIEF_SAID[brief][saidIn]}` : agentSaid ?? said);
  const language = problem && !(watch && !watch.ok && watch.localized) ? "english" : saidIn;

  const runId = await saveAgentRun({
    organizationId: input.organizationId,
    agent: "assistant",
    period: input.dedupeKey ?? null,
    provider,
    headline: question.slice(0, 200),
    output: { question, answer, language, channel: input.channel, style, ...(pendingAction ? { pendingAction } : {}), ...(report?.ok ? { report: { ...report.file, delivered: report.delivered } } : {}), ...(brief ? { brief } : {}), ...(watch?.ok ? { watch: { client: watch.client, month: watch.month, state: watch.state, delivered: watch.delivered } } : watch ? { watch: { understood: raw.client, state: "asked_which_client" } } : {}), ...(agent ? { agentRun: { agent: raw.agent, status: agent.status, detail: agent.detail } } : {}) },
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
  return { answer, language, provider, runId, pending, file: mode !== "app" ? null : report?.ok ? report.file : watch?.ok ? watch.file : null, ...(agent?.background ? { background: agent.background } : {}) };
}
