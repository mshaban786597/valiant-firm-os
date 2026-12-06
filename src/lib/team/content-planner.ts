import { ApprovalStatus, ContentStatus, type ApprovalRequest, type Prisma } from "@prisma/client";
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
  MAX_WAITING_BRIEFS,
  PLANNER_SOURCE,
  briefText,
  MIN_TARGET_IMPRESSIONS,
  checkBrief,
  contentPlanSchema,
  contentPlannerPrompt,
  hasTarget,
  isBrandQuery,
  splitQueries,
  type ContentBrief,
  type ContentFacts,
  type QueryFact,
} from "@/lib/team/content-plan";
import { saveAgentRun } from "@/lib/team/runs";

const DAY = 86_400_000;
type ClientRef = { id: string; organizationId: string; businessName: string };
type PlannerPayload = ContentBrief & { source: string; clientId: string; site: string; evidence: QueryFact; period: ContentFacts["period"] };

const plannerApprovals = (client: ClientRef) => ({ organizationId: client.organizationId, kind: "content", entityType: "Client", entityId: client.id });

/** The search facts for one client, from what the Search Console sync stored. Null without a synced property. */
export async function gatherContentFacts(client: ClientRef, now: Date = new Date()): Promise<ContentFacts | null> {
  const [row, gsc, items, approvals] = await Promise.all([
    prisma.client.findFirst({ where: { id: client.id, organizationId: client.organizationId }, select: { targetServices: true, targetLocations: true, servicePurchased: true } }),
    prisma.gscProperty.findMany({
      where: { organizationId: client.organizationId, clientId: client.id, dataSource: "live", disconnectedAt: null, periodEnd: { not: null } },
      select: { id: true, siteUrl: true, periodEnd: true },
      orderBy: { impressions28d: "desc" },
    }),
    prisma.contentItem.findMany({ where: { organizationId: client.organizationId, clientId: client.id }, select: { title: true, targetKeyword: true, status: true }, take: 300 }),
    // What the planner already asked about: waiting, or turned down in the last three months.
    prisma.approvalRequest.findMany({
      where: { ...plannerApprovals(client), OR: [{ status: ApprovalStatus.PENDING }, { status: ApprovalStatus.REJECTED, createdAt: { gte: new Date(now.getTime() - 90 * DAY) } }] },
      select: { status: true, payload: true },
      take: 100,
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
    const { near, other } = splitQueries(
      mine
        .filter((m) => m.dimension === "query" && !isBrandQuery(m.key, client.businessName))
        .map((m) => ({ query: m.key, position: m.position ?? 0, impressions: m.impressions, clicks: m.clicks })),
    );
    return {
      site: siteHost(p.siteUrl),
      queriesNearPageOne: near,
      otherQueries: other,
      topPages: mine
        .filter((m) => m.dimension === "page")
        .slice(0, MAX_PAGES)
        .map((m) => ({ page: m.key, clicks: m.clicks, impressions: m.impressions, avgPosition: Math.round((m.position ?? 0) * 10) / 10 })),
    };
  });

  const asked = approvals.flatMap((a) => {
    const p = a.payload as Partial<PlannerPayload> | null;
    return p?.source === PLANNER_SOURCE && p.target_keyword ? [{ title: p.title ?? "", targetKeyword: p.target_keyword, status: a.status === ApprovalStatus.PENDING ? "Waiting for a yes or no" : "Turned down" }] : [];
  });
  const services = row?.targetServices.length ? row.targetServices : row?.servicePurchased ? [row.servicePurchased] : [];
  return {
    client: client.businessName,
    services,
    locations: row?.targetLocations ?? [],
    period: windowRange(gsc[0]!.periodEnd!, 28),
    sites,
    alreadyPlanned: [...items.map((i) => ({ title: i.title, targetKeyword: i.targetKeyword, status: i.status as string })), ...asked],
  };
}

export interface PlannerResult {
  ok: boolean;
  runId: string | null;
  headline: string;
  provider: "anthropic" | "rules";
  /** The approval that holds the brief, when one was written. */
  approvalId: string | null;
  skipped?: string;
}

/**
 * Plan one piece of content for a client: read the stored search facts, ask
 * Claude for a brief, hold it against the facts and put it in Review &
 * Approvals. Nothing enters the Content Pipeline until the owner says yes,
 * and nothing is ever published from here. Without Claude no brief is
 * written: a brief is judgement, and the built-in rules have none.
 */
export async function runContentPlanner(client: ClientRef, opts: { now?: Date; announce?: boolean } = {}): Promise<PlannerResult> {
  const now = opts.now ?? new Date();
  const skip = async (headline: string, skipped: string, facts?: ContentFacts): Promise<PlannerResult> => {
    const runId = await saveAgentRun({ organizationId: client.organizationId, agent: "content_planner", clientId: client.id, provider: "rules", headline, output: { skipped }, facts });
    return { ok: true, runId, headline, provider: "rules", approvalId: null, skipped };
  };

  const facts = await gatherContentFacts(client, now);
  if (!facts) return skip(`${client.businessName}: no search data to plan from`, "No synced Search Console property is linked to this client.");
  if (!hasTarget(facts)) {
    return skip(`${client.businessName}: no query is close to page one yet`, `No query averaged position 8 to 20 with at least ${MIN_TARGET_IMPRESSIONS} impressions in the last 28 days.`, facts);
  }
  const waiting = await prisma.approvalRequest.count({ where: { ...plannerApprovals(client), status: ApprovalStatus.PENDING } });
  if (waiting >= MAX_WAITING_BRIEFS) {
    return skip(`${client.businessName}: ${waiting} content briefs are still waiting for your yes or no`, "No new brief is written while earlier ones wait in Review & Approvals.", facts);
  }

  const ai = await aiStructured(CONTENT_PLANNER_SYSTEM, contentPlannerPrompt(facts), contentPlanSchema, "medium");
  if (!ai) return skip(`${client.businessName}: no brief written, Claude was not available`, "A content brief needs Claude; the built-in rules do not write one.", facts);

  const checked = checkBrief(ai.value, facts);
  const period = `${facts.period.startDate}..${facts.period.endDate}`;
  const log = (payloadOut: unknown) =>
    logAiEvent({
      organizationId: client.organizationId,
      agentName: "Content Planner",
      inputType: "content_facts",
      outputType: "content_brief_json",
      status: "success",
      relatedRecord: client.id,
      payloadIn: facts,
      payloadOut,
      tokensUsed: ai.tokensUsed ?? 0,
      costEstimate: ai.costEstimate ?? 0,
    }).catch(() => {});

  if (!checked.ok) {
    const headline = `${client.businessName}: no content brief this week`;
    const runId = await saveAgentRun({
      organizationId: client.organizationId,
      agent: "content_planner",
      clientId: client.id,
      period,
      provider: "anthropic",
      headline,
      output: { skipped: checked.reason },
      facts,
      tokensUsed: ai.tokensUsed,
      costEstimate: ai.costEstimate,
    });
    await log({ skipped: checked.reason });
    return { ok: true, runId, headline, provider: "anthropic", approvalId: null, skipped: checked.reason };
  }

  const { brief, evidence, site } = checked;
  const payload: PlannerPayload = { ...brief, source: PLANNER_SOURCE, clientId: client.id, site, evidence, period: facts.period };
  const approval = await prisma.approvalRequest.create({
    data: {
      organizationId: client.organizationId,
      kind: "content",
      title: `Content brief → ${client.businessName}: ${brief.title}`.slice(0, 200),
      body: briefText(brief, evidence, facts, site),
      payload: payload as unknown as Prisma.InputJsonValue,
      entityType: "Client",
      entityId: client.id,
    },
  });
  await writeAuditLog({ organizationId: client.organizationId, action: "approval.request", entity: "ApprovalRequest", entityId: approval.id, meta: { kind: "content", clientId: client.id, by: PLANNER_SOURCE } });

  const headline = `${client.businessName}: write "${brief.title}" (position ${evidence.avgPosition}, ${evidence.impressions} impressions for "${evidence.query}")`.slice(0, 300);
  const runId = await saveAgentRun({
    organizationId: client.organizationId,
    agent: "content_planner",
    clientId: client.id,
    period,
    provider: "anthropic",
    headline,
    output: { brief, evidence, site, approvalId: approval.id },
    facts,
    tokensUsed: ai.tokensUsed,
    costEstimate: ai.costEstimate,
  });
  await log(brief);

  if (opts.announce !== false) {
    await notify({
      organizationId: client.organizationId,
      event: "team_report",
      title: `Content Planner, ${headline}`,
      body: `${brief.why}\n\nThe brief is waiting for your yes or no. Nothing is written or published until then.`,
      path: "/approvals",
    }).catch(() => []);
  }
  return { ok: true, runId, headline, provider: "anthropic", approvalId: approval.id };
}

/**
 * What a yes does to one of the planner's briefs: it becomes an item in the
 * Content Pipeline, at the Brief stage, for someone to write. Returns the
 * line shown as the approval's outcome, or null when the approval is not one
 * of the planner's.
 */
export async function acceptPlannedBrief(approval: Pick<ApprovalRequest, "id" | "organizationId" | "kind" | "payload">): Promise<string | null> {
  const p = approval.payload as Partial<PlannerPayload> | null;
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
      internalLinks: p.internal_links ?? [],
      schemaType: p.schema_recommendation?.slice(0, 190) ?? null,
      briefDraft: { ...p, approvalId: approval.id } as unknown as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  await writeAuditLog({ organizationId: approval.organizationId, action: "content.brief_added", entity: "ContentItem", entityId: item.id, meta: { approvalId: approval.id, by: PLANNER_SOURCE } });
  return "Approved — the brief is in the Content Pipeline, ready to be written. Nothing was published";
}
