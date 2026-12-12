import { draftMonthlyReport, previousPeriod } from "@/lib/reports/monthly-draft";
import { monthLabel, STATUS_PLAIN } from "@/lib/reports/monthly-file";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { matchClient, pickByName, type RawAction } from "@/lib/team/actions";
import type { AnswerLanguage } from "@/lib/team/assistant";
import { runClientHealth } from "@/lib/team/client-health-run";
import { runContentPlanner } from "@/lib/team/content-planner";
import { ASKED_BUDGET_MS, draftForLead, reviewLeadNow, runProspectWork, workOnProspectsNow, type Background } from "@/lib/team/prospect-work";
import { runSeoAnalyst } from "@/lib/team/seo-analyst";
import { nextIncidentForTechnician, runSiteTechnician } from "@/lib/team/site-technician";
import { runTeamTick } from "@/lib/team/tick";

/**
 * The Assistant putting one of the team to work because the owner said so.
 * The work is the same the buttons on the AI Team page and the schedule
 * start; it goes on after the answer, and what it writes stays in the tool
 * (an outreach email only ever becomes a draft in Review & Approvals).
 */

export const RUNNABLE_AGENTS = ["researcher", "email_writer", "seo_analyst", "client_health", "content_planner", "report_writer", "site_technician", "team"] as const;
export type RunnableAgent = (typeof RUNNABLE_AGENTS)[number];

export interface AgentStart {
  /** started: working in the background. drafted: an email was written at once. nothing: no work is waiting. */
  status: "started" | "drafted" | "nothing" | "not_allowed" | "problem";
  /** What happened, in plain English, for the record (and for the owner when it is a problem). */
  detail: string;
  background?: Background;
}

/** What the tool says after the Assistant's own sentence, in the language of the conversation. */
export const AGENT_SAID: Record<Exclude<AgentStart["status"], "problem">, Record<AnswerLanguage, string>> = {
  started: {
    english: "The work has started in the background. The result will show on the AI Team page, and any email only becomes a draft in Review and Approvals.",
    roman_urdu: "Kaam background mein shuru ho gaya hai. Natija AI Team page par nazar aayega, aur koi bhi email sirf draft ban kar Review and Approvals mein aayegi.",
    urdu_script: "کام پس منظر میں شروع ہو گیا ہے۔ نتیجہ اے آئی ٹیم کے صفحے پر نظر آئے گا، اور کوئی بھی ای میل صرف ڈرافٹ بن کر ریویو اینڈ اپروولز میں آئے گی۔",
  },
  drafted: {
    english: "The email is written and waiting in Review and Approvals. Nothing was sent.",
    roman_urdu: "Email likh di gayi hai aur Review and Approvals mein aap ka intezar kar rahi hai. Kuch bheja nahi gaya.",
    urdu_script: "ای میل لکھ دی گئی ہے اور ریویو اینڈ اپروولز میں آپ کا انتظار کر رہی ہے۔ کچھ بھیجا نہیں گیا۔",
  },
  nothing: {
    english: "Nothing is waiting for that right now.",
    roman_urdu: "Is waqt is ke liye koi kaam baaqi nahi hai.",
    urdu_script: "اس وقت اس کے لیے کوئی کام باقی نہیں ہے۔",
  },
  not_allowed: {
    english: "Your role cannot put the team to work.",
    roman_urdu: "Aap ke role ko team ko kaam par lagane ki ijazat nahi.",
    urdu_script: "آپ کے رول کو ٹیم کو کام پر لگانے کی اجازت نہیں۔",
  },
};

const isRunnable = (value: string): value is RunnableAgent => (RUNNABLE_AGENTS as readonly string[]).includes(value);

const quiet = (work: () => Promise<unknown>): Background => async () => {
  try {
    await work();
  } catch (err) {
    console.error(JSON.stringify({ event: "assistant.run_agent", ok: false, error: err instanceof Error ? err.message : String(err) }));
  }
};

/** The one lead the owner named, or why it cannot be told. */
export async function pickLead(organizationId: string, said: string): Promise<{ lead: { id: string; businessName: string; city: string | null; email: string | null } } | { problem: string }> {
  const first = said.split(" ")[0] ?? "";
  const leads = await prisma.lead.findMany({
    where: { organizationId, isDemo: false, businessName: { contains: first, mode: "insensitive" } },
    select: { id: true, businessName: true, city: true, email: true },
    take: 200,
  });
  const picked = pickByName(said, leads, (l) => l.businessName);
  if ("item" in picked) return { lead: picked.item };
  return {
    problem: "many" in picked ? `More than one lead matches "${said}": ${picked.many.slice(0, 5).map((l) => l.businessName).join(", ")}. Say the full name.` : `There is no lead called "${said}" in the tool.`,
  };
}

const CLIENT_AGENT: Record<"seo_analyst" | "client_health" | "content_planner", { name: string; doing: string; run: (c: { id: string; organizationId: string; businessName: string }) => Promise<unknown> }> = {
  // Asked for by hand: the owner is looking at the tool, so no message is sent.
  seo_analyst: { name: "SEO Analyst", doing: "analysing", run: (c) => runSeoAnalyst(c, { announce: false }) },
  client_health: { name: "Client Health", doing: "checking", run: (c) => runClientHealth(c, { announce: false }) },
  content_planner: { name: "Content Planner", doing: "planning content for", run: (c) => runContentPlanner(c, { announce: false }) },
};

export async function startAgent(organizationId: string, raw: RawAction, actor: { id: string | null; role: string | null | undefined }, now: Date = new Date()): Promise<AgentStart> {
  if (!can(actor.role, "automation.write")) return { status: "not_allowed", detail: "Your role cannot put the team to work." };
  const agent = raw.agent.trim().toLowerCase();
  if (!isRunnable(agent)) {
    return { status: "problem", detail: "I can put these to work: the Researcher, the Email Writer, the SEO Analyst, Client Health, the Content Planner, the Report Writer, the Site Technician, or the whole team. Which one?" };
  }

  if (agent === "researcher" || agent === "email_writer") {
    const said = raw.lead.replace(/\s+/g, " ").trim().slice(0, 160);
    if (!said) {
      const all = await workOnProspectsNow(organizationId, actor.id);
      return { status: all.background ? "started" : "nothing", detail: all.message, background: all.background };
    }
    const found = await pickLead(organizationId, said);
    if ("problem" in found) return { status: "problem", detail: found.problem };
    if (agent === "researcher") {
      const r = await reviewLeadNow(organizationId, found.lead.id, actor.id, { thenEmail: true });
      return r.ok ? { status: "started", detail: r.message, background: r.background } : { status: "problem", detail: r.message };
    }
    const r = await draftForLead(organizationId, found.lead.id, actor.id, now);
    if (!r.ok) return { status: "problem", detail: r.message };
    return { status: r.background ? "started" : "drafted", detail: r.message, background: r.background };
  }

  if (agent === "site_technician") {
    // By hand there is no waiting period: the oldest open issue without a note is taken now.
    const incidentId = await nextIncidentForTechnician(organizationId, { now: new Date(now.getTime() + 86_400_000) });
    if (!incidentId) return { status: "nothing", detail: "Every open website issue already has a note." };
    return { status: "started", detail: "The Site Technician is writing the note for the next open website issue.", background: quiet(() => runSiteTechnician(organizationId, incidentId, { announce: false })) };
  }

  if (agent === "team") {
    return {
      status: "started",
      detail: "The team is working on everything that is due, then on the leads that are waiting.",
      background: quiet(async () => {
        await runTeamTick(new Date(), { organizationId, skipBrief: true, budgetMs: 35_000, maxPieces: 6 });
        await runProspectWork(organizationId, { budgetMs: ASKED_BUDGET_MS, userId: actor.id });
      }),
    };
  }

  const clients = await prisma.client.findMany({ where: { organizationId, isDemo: false }, select: { id: true, organizationId: true, businessName: true } });
  const found = matchClient(raw.client, clients);
  if ("problem" in found) return { status: "problem", detail: found.problem };
  if (agent === "report_writer") {
    // Last month's report for this one client; the scheduler writes the others from the 3rd of the month.
    const period = previousPeriod(now);
    const existing = await prisma.report.findFirst({ where: { organizationId, clientId: found.client.id, kind: "monthly", month: period }, select: { status: true } });
    if (existing) {
      return { status: "problem", detail: `${found.client.businessName}'s report for ${monthLabel(period)} is already written (${(STATUS_PLAIN[existing.status] ?? existing.status).toLowerCase()}). Say "send me ${found.client.businessName}'s report" to get the file.` };
    }
    return {
      status: "started",
      detail: `The Report Writer is writing ${found.client.businessName}'s report for ${monthLabel(period)}.`,
      background: quiet(() => draftMonthlyReport({ organizationId, clientId: found.client.id, period }, { finalAttempt: true })),
    };
  }
  const a = CLIENT_AGENT[agent];
  return { status: "started", detail: `The ${a.name} is ${a.doing} ${found.client.businessName}.`, background: quiet(() => a.run(found.client)) };
}
