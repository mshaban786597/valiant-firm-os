import { TaskPriority, TaskStatus } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { logAiEvent } from "@/lib/ai/log";
import { notify } from "@/lib/notifications/dispatch";
import { prisma } from "@/lib/prisma";
import { saveAgentRun } from "@/lib/team/runs";
import { SEO_ANALYST_SYSTEM, ruleSeoAnalysis, seoAnalysisSchema, seoAnalystPrompt, tidyAnalysis, type SeoAnalysis, type SeoFacts } from "@/lib/team/seo-analysis";
import { gatherSeoFacts } from "@/lib/team/seo-facts";

/** How many tasks one weekly analysis may add for a client. */
export const MAX_TASKS_PER_RUN = 2;
/** With this many of the analyst's tasks still open for a client, it adds no more. */
export const MAX_OPEN_ANALYST_TASKS = 6;
/** In every task the analyst creates, so its tasks can be told apart and counted. */
export const ANALYST_TASK_MARK = "Suggested by the SEO Analyst";

const PRIORITY: Record<SeoAnalysis["actions"][number]["priority"], TaskPriority> = {
  High: TaskPriority.High,
  Medium: TaskPriority.Medium,
  Low: TaskPriority.Low,
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Which of the analysis's actions become tasks: at most two per run, none that
 * repeats an open task, and none at all once the client already has six of
 * the analyst's tasks waiting. A backlog nobody works through does not help.
 */
export function actionsToCreate(actions: SeoAnalysis["actions"], openTitles: string[], openAnalystTasks: number): SeoAnalysis["actions"] {
  if (openAnalystTasks >= MAX_OPEN_ANALYST_TASKS) return [];
  const room = Math.min(MAX_TASKS_PER_RUN, MAX_OPEN_ANALYST_TASKS - openAnalystTasks);
  const picked: SeoAnalysis["actions"] = [];
  for (const a of actions) {
    if (picked.length >= room) break;
    if (openTitles.some((t) => same(t, a.title)) || picked.some((p) => same(p.title, a.title))) continue;
    picked.push(a);
  }
  return picked;
}

export interface AnalystResult {
  ok: boolean;
  runId: string | null;
  headline: string;
  provider: "anthropic" | "rules";
  tasksCreated: number;
  /** Why nothing was analysed, when that is the case. */
  skipped?: string;
}

/**
 * Analyse one client: read the stored facts, ask Claude (the built-in rules
 * when it is not connected), store the analysis with its facts, add up to two
 * tasks to Delivery and tell the owner. Nothing here touches a website or
 * sends anything to a client.
 */
export async function runSeoAnalyst(
  client: { id: string; organizationId: string; businessName: string },
  opts: { now?: Date; announce?: boolean } = {},
): Promise<AnalystResult> {
  const now = opts.now ?? new Date();
  const facts: SeoFacts | null = await gatherSeoFacts(client, now);
  if (!facts) {
    const headline = `${client.businessName}: nothing to analyse yet`;
    const runId = await saveAgentRun({
      organizationId: client.organizationId,
      agent: "seo_analyst",
      clientId: client.id,
      provider: "rules",
      headline,
      output: { skipped: "No synced Search Console or Analytics property is linked to this client." },
    });
    return { ok: true, runId, headline, provider: "rules", tasksCreated: 0, skipped: "no data source linked" };
  }

  const ai = await aiStructured(SEO_ANALYST_SYSTEM, seoAnalystPrompt(facts), seoAnalysisSchema, "medium");
  const provider: "anthropic" | "rules" = ai ? "anthropic" : "rules";
  const analysis = tidyAnalysis(ai ? ai.value : ruleSeoAnalysis(facts));
  const period = `${facts.period.last7Days.startDate}..${facts.period.last7Days.endDate}`;

  const [openTasks, openAnalyst] = await Promise.all([
    prisma.task.findMany({ where: { clientId: client.id, status: { not: TaskStatus.Completed } }, select: { title: true }, take: 300 }),
    prisma.task.count({ where: { clientId: client.id, status: { not: TaskStatus.Completed }, description: { contains: ANALYST_TASK_MARK } } }),
  ]);
  const toCreate = actionsToCreate(analysis.actions, openTasks.map((t) => t.title), openAnalyst);
  const created: string[] = [];
  for (const action of toCreate) {
    await prisma.task.create({
      data: {
        organizationId: client.organizationId,
        clientId: client.id,
        title: action.title,
        description:
          `${action.why}\n\n${ANALYST_TASK_MARK} on ${now.toISOString().slice(0, 10)}, from Search Console and Analytics for ${facts.period.last7Days.startDate} to ${facts.period.last7Days.endDate}. ` +
          "Check it against the numbers on the AI Team page before acting.",
        serviceType: "SEO",
        priority: PRIORITY[action.priority],
      },
    });
    created.push(action.title);
  }

  const runId = await saveAgentRun({
    organizationId: client.organizationId,
    agent: "seo_analyst",
    clientId: client.id,
    period,
    provider,
    headline: analysis.headline,
    output: { ...analysis, tasksCreated: created },
    facts,
    tasksCreated: created.length,
    tokensUsed: ai?.tokensUsed,
    costEstimate: ai?.costEstimate,
  });

  await logAiEvent({
    organizationId: client.organizationId,
    agentName: "SEO Analyst",
    inputType: "seo_facts",
    outputType: "seo_analysis_json",
    status: provider === "rules" ? "fallback" : "success",
    relatedRecord: runId ?? client.id,
    payloadIn: facts,
    payloadOut: analysis,
    tokensUsed: ai?.tokensUsed ?? 0,
    costEstimate: ai?.costEstimate ?? 0,
  }).catch(() => {});

  if (opts.announce !== false) {
    const lines = [analysis.summary];
    if (analysis.actions.length) lines.push("", "To do:", ...analysis.actions.map((a) => `- ${a.title}${created.includes(a.title) ? " (task added)" : ""}`));
    await notify({
      organizationId: client.organizationId,
      event: "team_report",
      title: `SEO Analyst, ${analysis.headline}`,
      body: lines.join("\n"),
      path: "/ai-team",
    }).catch(() => []);
  }

  return { ok: true, runId, headline: analysis.headline, provider, tasksCreated: created.length };
}
