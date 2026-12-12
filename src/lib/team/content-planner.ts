import { ContentStatus, TaskPriority, type ApprovalRequest, type Prisma } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { logAiEvent } from "@/lib/ai/log";
import { writeAuditLog } from "@/lib/audit";
import { notify } from "@/lib/notifications/dispatch";
import { prisma } from "@/lib/prisma";
import { siteHost } from "@/lib/seo/rank-data";
import { windowRange } from "@/lib/seo/windows";
import {
  CONTENT_PLANNER_SYSTEM,
  MAX_PAGES,
  PLANNER_SOURCE,
  checkPlan,
  contentPlanSchema,
  contentPlannerPrompt,
  highImpressionQueries,
  optionNumbers,
  optionText,
  planHeadline,
  ruleContentPlan,
  type ContentFacts,
  type PlanOption,
} from "@/lib/team/content-plan";
import { saveAgentRun } from "@/lib/team/runs";

const DAY = 86_400_000;
type ClientRef = { id: string; organizationId: string; businessName: string };

/** What a planner run stores: the options and the period they were read from. */
export interface PlanOutput {
  options?: PlanOption[];
  period?: ContentFacts["period"];
  skipped?: string;
}

/** The search facts for one client, from what the Search Console sync stored. Null without a synced property. */
export async function gatherContentFacts(client: ClientRef, now: Date = new Date()): Promise<ContentFacts | null> {
  const [row, gsc, items, earlier] = await Promise.all([
    prisma.client.findFirst({ where: { id: client.id, organizationId: client.organizationId }, select: { targetServices: true, targetLocations: true, servicePurchased: true } }),
    prisma.gscProperty.findMany({
      where: { organizationId: client.organizationId, clientId: client.id, dataSource: "live", disconnectedAt: null, periodEnd: { not: null } },
      select: { id: true, siteUrl: true, periodEnd: true },
      orderBy: { impressions28d: "desc" },
    }),
    prisma.contentItem.findMany({ where: { organizationId: client.organizationId, clientId: client.id }, select: { title: true, targetKeyword: true, status: true }, take: 300 }),
    // Options the owner turned down in the last three months are not offered again.
    prisma.agentRun.findMany({
      where: { organizationId: client.organizationId, agent: "content_planner", clientId: client.id, status: "ok", createdAt: { gte: new Date(now.getTime() - 90 * DAY) } },
      select: { output: true },
      take: 30,
    }),
  ]);
  if (gsc.length === 0) return null;

  const metrics = await prisma.gscMetric.findMany({
    where: { dimension: { in: ["query", "page"] }, OR: gsc.map((p) => ({ propertyId: p.id, periodEnd: p.periodEnd! })) },
    select: { propertyId: true, dimension: true, key: true, clicks: true, impressions: true, position: true },
    orderBy: { impressions: "desc" },
    take: 6000,
  });

  const sites: ContentFacts["sites"] = gsc.map((p) => {
    const mine = metrics.filter((m) => m.propertyId === p.id);
    return {
      site: siteHost(p.siteUrl),
      highImpressionQueries: highImpressionQueries(
        mine.filter((m) => m.dimension === "query").map((m) => ({ query: m.key, position: m.position ?? 0, impressions: m.impressions, clicks: m.clicks })),
        client.businessName,
      ),
      topPages: mine
        .filter((m) => m.dimension === "page")
        .slice(0, MAX_PAGES)
        .map((m) => ({ page: m.key, clicks: m.clicks, impressions: m.impressions, avgPosition: Math.round((m.position ?? 0) * 10) / 10 })),
    };
  });

  const dismissed = earlier.flatMap((r) => ((r.output as PlanOutput | null)?.options ?? []).filter((o) => o.decision === "dismissed"));
  const services = row?.targetServices.length ? row.targetServices : row?.servicePurchased ? [row.servicePurchased] : [];
  return {
    client: client.businessName,
    services,
    locations: row?.targetLocations ?? [],
    period: windowRange(gsc[0]!.periodEnd!, 28),
    sites,
    alreadyPlanned: [
      ...items.map((i) => ({ title: i.title, targetKeyword: i.targetKeyword, status: i.status as string })),
      ...dismissed.map((o) => ({ title: o.title, targetKeyword: o.target_keyword, status: "Turned down" })),
    ],
  };
}

export interface PlannerResult {
  ok: boolean;
  runId: string | null;
  headline: string;
  provider: "anthropic" | "rules";
  /** How many options the plan offers. */
  options: number;
  skipped?: string;
}

/**
 * Plan a client's content for the week: read the stored search facts, ask
 * Claude for the topics most worth writing, hold them against the facts and
 * store the plan as options for the owner. When Claude is not connected, or
 * none of its topics stand, the built-in rules list the highest-impression
 * queries instead. Nothing enters the Content Pipeline until the owner adds
 * an option, and nothing is ever published from here.
 */
export async function runContentPlanner(client: ClientRef, opts: { now?: Date; announce?: boolean } = {}): Promise<PlannerResult> {
  const now = opts.now ?? new Date();
  const skip = async (headline: string, skipped: string, facts?: ContentFacts): Promise<PlannerResult> => {
    const runId = await saveAgentRun({ organizationId: client.organizationId, agent: "content_planner", clientId: client.id, provider: "rules", headline, output: { skipped } satisfies PlanOutput, facts });
    return { ok: true, runId, headline, provider: "rules", options: 0, skipped };
  };

  const facts = await gatherContentFacts(client, now);
  if (!facts) return skip(`${client.businessName}: no search data to plan from`, "No synced Search Console property is linked to this client.");
  if (!facts.sites.some((s) => s.highImpressionQueries.length > 0)) {
    return skip(`${client.businessName}: no query has enough impressions yet`, "No query outside the top three had 10 or more impressions in the last 28 days.", facts);
  }

  const ai = await aiStructured(CONTENT_PLANNER_SYSTEM, contentPlannerPrompt(facts), contentPlanSchema, "low");
  const fromClaude = ai ? checkPlan(ai.value, facts) : [];
  const provider: "anthropic" | "rules" = fromClaude.length > 0 ? "anthropic" : "rules";
  const options = provider === "anthropic" ? fromClaude : ruleContentPlan(facts);
  if (options.length === 0) return skip(`${client.businessName}: everything worth writing is already planned`, "Every high-impression query is already in the Content Pipeline or was turned down.", facts);

  const headline = planHeadline(client.businessName, options);
  const runId = await saveAgentRun({
    organizationId: client.organizationId,
    agent: "content_planner",
    clientId: client.id,
    period: `${facts.period.startDate}..${facts.period.endDate}`,
    provider,
    headline,
    output: { options, period: facts.period } satisfies PlanOutput,
    facts,
    tokensUsed: ai?.tokensUsed,
    costEstimate: ai?.costEstimate,
  });
  await logAiEvent({
    organizationId: client.organizationId,
    agentName: "Content Planner",
    inputType: "content_facts",
    outputType: "content_plan_json",
    status: provider === "rules" ? "fallback" : "success",
    relatedRecord: runId ?? client.id,
    payloadIn: facts,
    payloadOut: options,
    tokensUsed: ai?.tokensUsed ?? 0,
    costEstimate: ai?.costEstimate ?? 0,
  }).catch(() => {});

  if (opts.announce !== false) {
    await notify({
      organizationId: client.organizationId,
      event: "team_report",
      title: `Content Planner, ${headline}`,
      body: `${options.map((o, i) => `${i + 1}. ${o.title}\n   ${optionNumbers(o)}`).join("\n")}\n\nPick the ones to write on the AI Team page. Nothing is written or published until you do.`,
      path: "/ai-team",
    }).catch(() => []);
  }
  return { ok: true, runId, headline, provider, options: options.length };
}

export interface DecisionResult {
  ok: boolean;
  message: string;
}

/**
 * The owner's choice on one option of a plan. "add" puts it in the Content
 * Pipeline at the Brief stage and adds a writing task to Delivery; "dismiss"
 * records that it is not wanted, so it is not offered again. Either way the
 * option is decided once.
 */
export async function decidePlanOption(organizationId: string, runId: string, index: number, decision: "add" | "dismiss", userId?: string | null): Promise<DecisionResult> {
  const run = await prisma.agentRun.findFirst({ where: { id: runId, organizationId, agent: "content_planner" }, select: { id: true, clientId: true, provider: true, output: true } });
  const output = (run?.output ?? {}) as PlanOutput;
  const option = output.options?.[index];
  if (!run || !run.clientId || !option) return { ok: false, message: "That option no longer exists. Reload the page." };
  if (option.decision) return { ok: false, message: option.decision === "added" ? "That option is already in the Content Pipeline." : "That option was already turned down." };

  const options = output.options!.map((o, i) => (i === index ? { ...o, decision: decision === "add" ? ("added" as const) : ("dismissed" as const) } : o));
  if (decision === "add") {
    const client = await prisma.client.findFirst({ where: { id: run.clientId, organizationId }, select: { id: true, targetLocations: true } });
    if (!client) return { ok: false, message: "The client no longer exists." };
    const brief = optionText(option, output.period ?? { startDate: "", endDate: "" }, run.provider === "anthropic" ? "anthropic" : "rules");
    const item = await prisma.contentItem.create({
      data: {
        organizationId,
        clientId: client.id,
        title: option.title,
        targetKeyword: option.target_keyword,
        secondaryKeywords: option.secondary_keywords,
        location: client.targetLocations[0] ?? null,
        contentType: option.page_advice,
        status: ContentStatus.Brief,
        briefDraft: { ...option, source: PLANNER_SOURCE, runId: run.id } as unknown as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    const task = await prisma.task.create({
      data: {
        organizationId,
        clientId: client.id,
        title: `Write: ${option.title}`.slice(0, 190),
        description: brief,
        serviceType: "Content",
        priority: TaskPriority.Medium,
      },
      select: { id: true },
    });
    await writeAuditLog({ organizationId, userId, action: "content.brief_added", entity: "ContentItem", entityId: item.id, meta: { runId: run.id, taskId: task.id, by: PLANNER_SOURCE } });
  } else {
    await writeAuditLog({ organizationId, userId, action: "content.option_dismissed", entity: "AgentRun", entityId: run.id, meta: { keyword: option.target_keyword } });
  }
  await prisma.agentRun.update({ where: { id: run.id }, data: { output: { ...output, options } as unknown as Prisma.InputJsonValue } });
  return {
    ok: true,
    message: decision === "add" ? `"${option.title}" is in the Content Pipeline and has a writing task in Delivery.` : `"${option.title}" will not be offered again.`,
  };
}

/**
 * A yes to a brief the first version of the planner put in Review &
 * Approvals: it becomes an item in the Content Pipeline. Returns the line
 * shown as the approval's outcome, or null when the approval is not one of
 * the planner's.
 */
export async function acceptPlannedBrief(approval: Pick<ApprovalRequest, "id" | "organizationId" | "kind" | "payload">): Promise<string | null> {
  const p = approval.payload as { source?: string; clientId?: string; title?: string; target_keyword?: string; secondary_keywords?: string[]; page_advice?: string } | null;
  if (approval.kind !== "content" || p?.source !== PLANNER_SOURCE || !p.clientId || !p.title || !p.target_keyword) return null;
  const client = await prisma.client.findFirst({ where: { id: p.clientId, organizationId: approval.organizationId }, select: { id: true, targetLocations: true } });
  if (!client) return "Approved — the client no longer exists, so nothing was added";
  const item = await prisma.contentItem.create({
    data: {
      organizationId: approval.organizationId,
      clientId: client.id,
      title: p.title,
      targetKeyword: p.target_keyword,
      secondaryKeywords: p.secondary_keywords ?? [],
      location: client.targetLocations[0] ?? null,
      contentType: p.page_advice ?? null,
      status: ContentStatus.Brief,
      briefDraft: { ...p, approvalId: approval.id } as unknown as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  await writeAuditLog({ organizationId: approval.organizationId, action: "content.brief_added", entity: "ContentItem", entityId: item.id, meta: { approvalId: approval.id, by: PLANNER_SOURCE } });
  return "Approved — the brief is in the Content Pipeline, ready to be written. Nothing was published";
}
