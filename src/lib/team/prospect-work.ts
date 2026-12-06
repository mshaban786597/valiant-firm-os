import { ApprovalStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runProspecting } from "@/lib/prospecting/agent";
import { resolveSerpProvider } from "@/lib/prospecting/run-target";
import { emailBacklog, nextLeadForEmail, runEmailWriter } from "@/lib/team/email-writer";
import { OPEN_LEAD_STATUSES, latestResearch, leadPeriod, nextLeadToResearch, researchBacklog, runResearcher } from "@/lib/team/researcher";
import { saveAgentRun } from "@/lib/team/runs";

/**
 * The prospect side of the team's work, one lead at a time: the Researcher
 * reviews a lead's website, then the Email Writer drafts its email. Used by
 * the scheduler (one lead per call) and when the owner asks for it now (as
 * much as fits in the time given). Every email stops in Review & Approvals.
 */

export interface ProspectWork {
  researched: number;
  emailsWritten: number;
}

export const NO_PROSPECT_WORK: ProspectWork = { researched: 0, emailsWritten: 0 };

/** How long work the owner asked for goes on before the rest is left to the schedule. */
export const ASKED_BUDGET_MS = 240_000;

async function writeFor(organizationId: string, leadId: string, now: Date, userId?: string | null): Promise<boolean> {
  try {
    const r = await runEmailWriter(organizationId, leadId, { now, requestedBy: userId });
    if (!r.ok && r.reason !== "nothing_to_say") {
      // Recorded, so the same lead is not tried again on the next call.
      await saveAgentRun({ organizationId, agent: "email_writer", period: leadPeriod(leadId), status: r.reason === "failed" ? "failed" : "ok", provider: "rules", headline: r.headline, output: { leadId, skipped: r.reason } });
    }
    return r.ok;
  } catch (err) {
    await saveAgentRun({ organizationId, agent: "email_writer", period: leadPeriod(leadId), status: "failed", provider: "rules", headline: "An outreach email could not be written", output: { leadId }, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** Review one named lead and, when it has an email address, write its email. */
export async function workOnLead(organizationId: string, leadId: string, now: Date, done: ProspectWork, userId?: string | null, force = false): Promise<void> {
  const r = await runResearcher(organizationId, leadId, { now, userId, force });
  if (!r.ok) return;
  done.researched++;
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { email: true } });
  if (lead?.email && (await writeFor(organizationId, leadId, now, userId))) done.emailsWritten++;
}

/**
 * One lead: review it, and if it has an email address write its email. When
 * no lead is waiting for a review, the next reviewed lead without an email
 * draft is written for. False when nothing is waiting at all.
 */
export async function oneProspectPiece(organizationId: string, now: Date, done: ProspectWork, userId?: string | null): Promise<boolean> {
  const toResearch = await nextLeadToResearch(organizationId, now);
  if (toResearch) {
    await workOnLead(organizationId, toResearch, now, done, userId);
    return true;
  }
  const toWrite = await nextLeadForEmail(organizationId, now);
  if (toWrite) {
    if (await writeFor(organizationId, toWrite, now, userId)) done.emailsWritten++;
    return true;
  }
  return false;
}

/** Work through the waiting leads until none is left or the time is used. A new lead is only started inside the budget. */
export async function runProspectWork(organizationId: string, opts: { now?: Date; budgetMs: number; maxLeads?: number; userId?: string | null; first?: string[] }): Promise<ProspectWork> {
  const started = Date.now();
  const done: ProspectWork = { ...NO_PROSPECT_WORK };
  // Leads the owner just asked about go before the ones that have been waiting.
  for (const leadId of opts.first ?? []) {
    if (Date.now() - started >= opts.budgetMs) return done;
    await workOnLead(organizationId, leadId, opts.now ?? new Date(), done, opts.userId);
  }
  for (let n = 0; n < (opts.maxLeads ?? 20) && Date.now() - started < opts.budgetMs; n++) {
    if (!(await oneProspectPiece(organizationId, opts.now ?? new Date(), done, opts.userId))) break;
  }
  return done;
}

/** Organizations that have a lead waiting for a review or an email. */
export async function orgsWithProspectWork(): Promise<string[]> {
  const rows = await prisma.lead.findMany({ where: { isDemo: false, websiteUrl: { not: null }, status: { in: OPEN_LEAD_STATUSES } }, select: { organizationId: true }, distinct: ["organizationId"], take: 50 });
  return rows.map((r) => r.organizationId);
}

/**
 * The scheduler's share: one lead, for the first organization that has one
 * waiting. One lead takes about a minute, so the schedule calls this after it
 * has answered, several times an hour. It never throws.
 */
export async function prospectTick(now: Date = new Date()): Promise<ProspectWork> {
  const done: ProspectWork = { ...NO_PROSPECT_WORK };
  try {
    for (const organizationId of await orgsWithProspectWork()) {
      if (await oneProspectPiece(organizationId, now, done)) break;
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "prospect.tick", ok: false, error: err instanceof Error ? err.message : String(err) }));
  }
  return done;
}

/** One line for the scheduler's log, or null when nothing was done. */
export function prospectLine(w: ProspectWork): string | null {
  const parts = [w.researched ? `${w.researched} ${w.researched === 1 ? "prospect" : "prospects"} reviewed` : "", w.emailsWritten ? `${w.emailsWritten} outreach ${w.emailsWritten === 1 ? "email" : "emails"} drafted for approval` : ""].filter(Boolean);
  return parts.length ? `Prospects: ${parts.join(", ")}` : null;
}

export interface ProspectStatus {
  /** Leads with a website that the Researcher has not reviewed yet. */
  toReview: number;
  /** Reviewed leads with an email address that have no written email yet. */
  toWrite: number;
  reviewed: number;
  /** Outreach emails waiting for the owner's yes or no. */
  draftsWaiting: number;
}

/** Where the prospect work stands, for the AI Team page and the Assistant. */
export async function prospectStatus(organizationId: string): Promise<ProspectStatus> {
  const [toReview, toWrite, reviewed, draftsWaiting] = await Promise.all([
    researchBacklog(organizationId),
    emailBacklog(organizationId),
    prisma.lead.count({ where: { organizationId, isDemo: false, researchedAt: { not: null } } }),
    prisma.approvalRequest.count({ where: { organizationId, kind: "outreach_email", status: ApprovalStatus.PENDING, isDemo: false } }),
  ]);
  return { toReview, toWrite, reviewed, draftsWaiting };
}

/** Something that goes on after the answer has been given. */
export type Background = () => Promise<unknown>;

export interface Started {
  ok: boolean;
  message: string;
  /** Set when the work takes longer than a person should wait: the caller runs it after answering. */
  background?: Background;
  approvalId?: string;
}

const quiet = (work: () => Promise<unknown>): Background => async () => {
  try {
    await work();
  } catch (err) {
    console.error(JSON.stringify({ event: "prospect.background", ok: false, error: err instanceof Error ? err.message : String(err) }));
  }
};

/**
 * The owner asked for one lead's outreach email. With a review in hand the
 * Email Writer writes it now. Without one, the website is reviewed first and
 * the email follows, which takes about a minute, so that part is handed back
 * as background work. A lead with no website gets the plain template.
 */
export async function draftForLead(organizationId: string, leadId: string, userId: string | null, now: Date = new Date()): Promise<Started> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, organizationId }, select: { businessName: true, websiteUrl: true, email: true } });
  if (!lead) return { ok: false, message: "That lead is no longer in Leads." };
  if (lead.email) {
    const blocked = await prisma.suppression.findFirst({ where: { organizationId, email: lead.email.toLowerCase() }, select: { id: true } });
    if (blocked) return { ok: false, message: `${lead.businessName} is on the do-not-email list, so no email was drafted.` };
  }
  const review = lead.websiteUrl ? await latestResearch(organizationId, leadId) : null;
  if (lead.websiteUrl && !review) {
    return {
      ok: true,
      message: `The Researcher is reviewing ${lead.businessName}'s website now, and the Email Writer writes the email from that review. It takes about a minute. The draft will be waiting in Review & Approvals; nothing is sent.`,
      background: quiet(() => runEmailWriter(organizationId, leadId, { now, requestedBy: userId, research: true })),
    };
  }
  const r = await runEmailWriter(organizationId, leadId, { now, requestedBy: userId });
  if (!r.ok) return { ok: false, message: r.reason === "suppressed" ? `${lead.businessName} is on the do-not-email list, so no email was drafted.` : r.headline };
  return {
    ok: true,
    approvalId: r.approvalId,
    message: `${r.writer === "claude" ? "The Email Writer wrote" : "Drafted from the template,"} an outreach email for ${lead.businessName}: "${r.subject}". It is waiting in Review & Approvals; nothing was sent.${lead.email ? "" : " The lead has no email address yet, so it could not be sent even when approved."}`,
  };
}

/** The owner asked for one lead's website to be reviewed now (again, when it already has a review). */
export async function reviewLeadNow(organizationId: string, leadId: string, userId: string | null, opts: { thenEmail?: boolean } = {}): Promise<Started> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, organizationId }, select: { businessName: true, websiteUrl: true } });
  if (!lead) return { ok: false, message: "That lead is no longer in Leads." };
  if (!lead.websiteUrl) return { ok: false, message: `${lead.businessName} has no website on its lead, so there is nothing to review. Add the website first.` };
  return {
    ok: true,
    message: `The Researcher is reviewing ${lead.businessName}'s website now. It takes about a minute${opts.thenEmail ? ", and the Email Writer drafts the email after it" : ""}.`,
    background: quiet(async () => {
      const done: ProspectWork = { ...NO_PROSPECT_WORK };
      if (opts.thenEmail) await workOnLead(organizationId, leadId, new Date(), done, userId, true);
      else await runResearcher(organizationId, leadId, { userId, force: true });
    }),
  };
}

/** The owner asked the two agents to get on with the leads that are waiting. */
export async function workOnProspectsNow(organizationId: string, userId: string | null): Promise<Started> {
  const s = await prospectStatus(organizationId);
  const waiting = s.toReview + s.toWrite;
  if (waiting === 0) return { ok: true, message: "No lead is waiting: every lead with a website has its review, and every reviewed lead with an email address has its draft." };
  const parts = [s.toReview ? `${s.toReview} ${s.toReview === 1 ? "lead is" : "leads are"} waiting for a review` : "", s.toWrite ? `${s.toWrite} reviewed ${s.toWrite === 1 ? "lead is" : "leads are"} waiting for an email` : ""].filter(Boolean);
  return {
    ok: true,
    message: `Started: ${parts.join(" and ")}. Each lead takes about a minute, and this run works for about four minutes; the schedule carries on with the rest. Drafts go to Review & Approvals and nothing is sent.`,
    background: quiet(() => runProspectWork(organizationId, { budgetMs: ASKED_BUDGET_MS, userId })),
  };
}

export interface SearchInput {
  organizationId: string;
  niche: string;
  keyword: string;
  city: string;
  state: string;
  userId?: string | null;
}

/**
 * Find new prospects for one search: the search is saved (so it runs again
 * each week) and run now. The businesses it finds are handed back, with the
 * work on them (review, then email) as background work for the caller.
 */
export async function findProspects(input: SearchInput): Promise<Started & { added: string[] }> {
  const provider = await resolveSerpProvider(input.organizationId);
  if (!provider) return { ok: false, added: [], message: "No search provider is connected, so the tool cannot search Google by itself. Connect Ubersuggest on the Integrations page." };
  const where = { organizationId_keyword_city_state: { organizationId: input.organizationId, keyword: input.keyword, city: input.city, state: input.state } };
  const target = await prisma.prospectTarget.upsert({ where, update: { active: true }, create: { organizationId: input.organizationId, niche: input.niche, keyword: input.keyword, city: input.city, state: input.state } });
  const found = await runProspecting({ organizationId: input.organizationId, niche: input.niche, keyword: input.keyword, city: input.city, state: input.state, provider, targetId: target.id, maxNew: 8 });
  const place = `${input.city}, ${input.state}`;
  const names = found.added.map((a) => a.businessName);
  await saveAgentRun({
    organizationId: input.organizationId,
    agent: "sales_agent",
    status: found.status === "ok" ? "ok" : "failed",
    provider: "rules",
    headline: found.status === "ok" ? `Searched "${input.keyword}" in ${place}: ${names.length} new ${names.length === 1 ? "prospect" : "prospects"} from ${found.resultsSeen} results` : `The search "${input.keyword}" in ${place} did not run`,
    output: { search: input.keyword, place, resultsSeen: found.resultsSeen, added: names, skipped: found.skipped, askedBy: "assistant" },
    error: found.error ?? null,
  });
  if (found.status !== "ok") return { ok: false, added: [], message: found.error ?? `The search "${input.keyword}" in ${place} did not run.` };
  if (names.length === 0) {
    return { ok: true, added: [], message: `Searched "${input.keyword}" in ${place}: ${found.resultsSeen} results checked and no new low-ranking business found (the ones there are already in Leads, or rank on page one). The search is saved and runs again each week.` };
  }
  return {
    ok: true,
    added: names,
    message: `Searched "${input.keyword}" in ${place} and added ${names.length} new ${names.length === 1 ? "prospect" : "prospects"} to Leads: ${names.join(", ")}. The Researcher is reviewing ${names.length === 1 ? "its website" : "their websites"} now and the Email Writer drafts an email for each one that publishes an address. Drafts go to Review & Approvals; nothing is sent. The search is saved and runs again each week.`,
    background: quiet(() => runProspectWork(input.organizationId, { budgetMs: ASKED_BUDGET_MS, userId: input.userId, first: found.added.map((a) => a.leadId), maxLeads: 0 })),
  };
}
