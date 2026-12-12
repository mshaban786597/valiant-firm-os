import { ApprovalStatus, type Prisma } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { seniorModel } from "@/lib/ai/claude";
import { logAiEvent } from "@/lib/ai/log";
import { writeAuditLog } from "@/lib/audit";
import { buildOutreachDraft, draftOptionsFromEnv, outreachFooter } from "@/lib/outreach/draft";
import { prisma } from "@/lib/prisma";
import { EMAIL_WRITER_SYSTEM, checkEmail, emailFacts, emailPrompt, emailSchema, reviewerNote, tidyEmail, type EmailFacts, type RawEmail } from "@/lib/team/email-writing";
import { OPEN_LEAD_STATUSES, latestResearch, leadPeriod, mayRetry, recentFailures, runResearcher, type ResearchOutput } from "@/lib/team/researcher";
import { saveAgentRun } from "@/lib/team/runs";

/**
 * The Email Writer, with the database: writes one prospect's first email and
 * its two follow-ups from the Researcher's review, checks them, and leaves
 * them in Review & Approvals. It sends nothing. A draft that is still
 * waiting there is replaced; one a person has already decided is left alone.
 */

/** What the agency does, as the email may say it. */
const AGENCY_DOES = "local SEO, website rebuilds and speed fixes for local service businesses";

export interface WrittenEmail {
  subject: string;
  /** With the footer, as it would be sent. */
  body: string;
  followUps: string[];
  writer: "claude" | "template";
}

export type EmailResult =
  | { ok: true; approvalId: string; subject: string; created: boolean; writer: "claude" | "template"; runId: string | null; headline: string }
  | { ok: false; reason: "lead_not_found" | "no_review" | "suppressed" | "already_decided" | "nothing_to_say" | "failed"; headline: string };

/** One email from the review: Claude's, written again once if the checks fail, else the template. */
export async function writeEmail(facts: EmailFacts): Promise<{ raw: RawEmail | null; failed: string[]; firstFailed: string[]; attempts: number; model?: string; tokensUsed: number; costEstimate: number }> {
  let failed: string[] = [];
  /** What the checks said about the first draft, kept so it can be seen why a second was needed. */
  let firstFailed: string[] = [];
  let tokensUsed = 0;
  let costEstimate = 0;
  let model: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ai = await aiStructured(EMAIL_WRITER_SYSTEM, emailPrompt(facts, failed), emailSchema, "medium", { model: seniorModel() });
    if (!ai) return { raw: null, failed: failed.length ? failed : ["Claude is not connected or did not answer."], firstFailed, attempts: attempt, model, tokensUsed, costEstimate };
    tokensUsed += ai.tokensUsed ?? 0;
    costEstimate += ai.costEstimate ?? 0;
    model = ai.model;
    failed = checkEmail(ai.value, facts);
    if (attempt === 1) firstFailed = failed;
    if (failed.length === 0) return { raw: ai.value, failed: [], firstFailed, attempts: attempt, model, tokensUsed, costEstimate };
  }
  return { raw: null, failed, firstFailed, attempts: 2, model, tokensUsed, costEstimate };
}

/** The facts the writer gets for one lead, from its stored review. */
export function factsFor(lead: { businessName: string; niche: string; city: string; state: string }, review: ResearchOutput, company: string): EmailFacts {
  return emailFacts({
    business: { name: lead.businessName, kind: lead.niche, city: lead.city, state: lead.state, website: review.website },
    dossier: review.dossier,
    findings: review.findings.map((f) => ({ id: f.id, finding: f.finding, basis: f.basis })),
    ranking: review.ranking.map((r) => ({ search: r.search, place: r.place, position: r.position })),
    scores: { speedOnPhone: review.scores.speedOnPhone, googleSeoCheck: review.scores.googleSeoCheck },
    sender: { company, does: AGENCY_DOES },
    bookingLink: draftOptionsFromEnv().bookingUrl ?? null,
  });
}

/**
 * Write the outreach email for one lead and put it in Review & Approvals.
 * A lead with no review yet is reviewed first when "research" is set.
 */
export async function runEmailWriter(organizationId: string, leadId: string, opts: { now?: Date; requestedBy?: string | null; research?: boolean } = {}): Promise<EmailResult> {
  const now = opts.now ?? new Date();
  const lead = await prisma.lead.findFirst({ where: { id: leadId, organizationId }, include: { evidence: { orderBy: { observedAt: "desc" }, take: 30 } } });
  if (!lead) return { ok: false, reason: "lead_not_found", headline: "That lead is no longer in the tool." };

  if (lead.email) {
    const blocked = await prisma.suppression.findFirst({ where: { organizationId, email: lead.email.toLowerCase() }, select: { id: true } });
    if (blocked) return { ok: false, reason: "suppressed", headline: `${lead.businessName} is on the do-not-email list, so no email was written.` };
  }
  const [decided, sends] = await Promise.all([
    prisma.approvalRequest.findFirst({ where: { organizationId, kind: "outreach_email", entityType: "Lead", entityId: leadId, status: ApprovalStatus.APPROVED }, select: { id: true } }),
    prisma.outreachSend.count({ where: { organizationId, leadId } }),
  ]);
  if (decided || sends > 0) return { ok: false, reason: "already_decided", headline: `${lead.businessName} already has an approved email, so it was not rewritten.` };

  let review = await latestResearch(organizationId, leadId);
  if (!review && opts.research && lead.websiteUrl) {
    await runResearcher(organizationId, leadId, { now, userId: opts.requestedBy });
    review = await latestResearch(organizationId, leadId);
  }

  const options = draftOptionsFromEnv();
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  const company = options.sender ?? org?.name ?? "Valiant Firm";
  let email: WrittenEmail;
  let note: string;
  let run: { provider: "anthropic" | "rules"; model?: string; tokensUsed?: number; costEstimate?: number; failed: string[]; used: string[]; why: string } = { provider: "rules", failed: [], used: [], why: "" };
  const template = () => {
    const t = buildOutreachDraft(lead, options, lead.evidence);
    return { email: { subject: t.subject, body: t.body, followUps: [], writer: "template" as const }, category: t.category };
  };

  if (!review) {
    // No website to review: the plain template from what is on the lead, as before.
    email = template().email;
    note = `Written from the plain template: ${lead.websiteUrl ? "the Researcher has not reviewed this website yet" : "the lead has no website to review"}.\nNothing is sent until you approve.`;
  } else if (review.output.dossier.problems.filter((p) => p.basis !== "unconfirmed").length === 0) {
    const headline = `${lead.businessName}: the review found no problem worth writing about, so no email was drafted`;
    await saveAgentRun({ organizationId, agent: "email_writer", period: leadPeriod(leadId), provider: "rules", headline, output: { leadId, skipped: "nothing to say" } });
    return { ok: false, reason: "nothing_to_say", headline };
  } else {
    const facts = factsFor(lead, review.output, company);
    const written = await writeEmail(facts);
    const reviewedOn = review.createdAt.toISOString().slice(0, 10);
    if (written.raw) {
      const tidy = tidyEmail(written.raw);
      const used = facts.review.problems.filter((p) => written.raw!.problems_used.indexOf(p.id) !== -1);
      email = { subject: tidy.subject, body: `${tidy.body}\n${outreachFooter(options)}`, followUps: tidy.followUps, writer: "claude" };
      note = reviewerNote({ business: lead.businessName, website: review.output.website, reviewedOn, why: written.raw.why_this_angle.replace(/\s+/g, " ").trim(), used: used.map((p) => ({ title: p.title, measured: p.measured })), writer: "claude", ranking: review.output.ranking });
      run = { provider: "anthropic", model: written.model, tokensUsed: written.tokensUsed, costEstimate: written.costEstimate, failed: written.firstFailed, used: used.map((p) => p.title), why: written.raw.why_this_angle };
    } else {
      email = template().email;
      note = reviewerNote({ business: lead.businessName, website: review.output.website, reviewedOn, why: "", used: [], writer: "template", ranking: review.output.ranking, templateReason: written.attempts > 1 || written.tokensUsed ? "the Email Writer's draft did not pass its checks twice" : "Claude is not connected" });
      run = { provider: "rules", tokensUsed: written.tokensUsed, costEstimate: written.costEstimate, failed: written.failed, used: [], why: "" };
    }
  }

  const followUpText = email.followUps.length
    ? `\n\n----- Follow-up 1, sent a few working days later if there is no reply -----\n${email.followUps[0]}\n\n----- Follow-up 2, the last one -----\n${email.followUps[1]}`
    : "";
  const body = `${note}\n\nTo: ${lead.email ?? "(no email address on the lead)"}\nSubject: ${email.subject}\n\n${email.body}${followUpText}`;
  const category = lead.outreachCategory ?? template().category;
  const payload = { to: lead.email ?? undefined, subject: email.subject, body: email.body, category, writer: email.writer, ...(email.followUps.length ? { followUps: email.followUps } : {}) } as Prisma.InputJsonValue;

  const waiting = await prisma.approvalRequest.findFirst({
    where: { organizationId, kind: "outreach_email", entityType: "Lead", entityId: leadId, status: ApprovalStatus.PENDING },
    select: { id: true },
  });
  const title = `Outreach email → ${lead.businessName}`;
  let approvalId: string;
  if (waiting) {
    // Still waiting, so nobody has acted on it: the better draft takes its place.
    const swapped = await prisma.approvalRequest.updateMany({ where: { id: waiting.id, status: ApprovalStatus.PENDING }, data: { title, body, payload } });
    if (swapped.count === 0) return { ok: false, reason: "already_decided", headline: `${lead.businessName}'s draft was decided while the new one was being written, so it was left as it was.` };
    approvalId = waiting.id;
  } else {
    const made = await prisma.approvalRequest.create({
      data: { organizationId, kind: "outreach_email", isDemo: lead.isDemo, title, body, payload, entityType: "Lead", entityId: leadId, requestedBy: opts.requestedBy ?? null },
      select: { id: true },
    });
    approvalId = made.id;
  }
  if (!lead.outreachCategory) await prisma.lead.update({ where: { id: leadId }, data: { outreachCategory: category } }).catch(() => null);

  const headline = `${lead.businessName}: ${email.writer === "claude" ? "email written" : "template email drafted"}, "${email.subject}"${lead.email ? "" : " (the lead has no email address)"}`;
  const runId = await saveAgentRun({
    organizationId,
    agent: "email_writer",
    period: leadPeriod(leadId),
    provider: run.provider,
    model: run.model ?? null,
    headline,
    output: { leadId, approvalId, subject: email.subject, body: email.body, followUps: email.followUps, writer: email.writer, replaced: !!waiting, problemsUsed: run.used, why: run.why, failedChecks: run.failed },
    tokensUsed: run.tokensUsed,
    costEstimate: run.costEstimate,
  });
  await writeAuditLog({ organizationId, userId: opts.requestedBy ?? undefined, action: "approval.request", entity: "ApprovalRequest", entityId: approvalId, meta: { leadId, kind: "outreach_email", writer: email.writer, replaced: !!waiting, runId } });
  await logAiEvent({
    organizationId,
    agentName: "Email Writer",
    inputType: "lead_review",
    outputType: "email_draft",
    status: email.writer === "claude" ? "success" : "fallback",
    relatedRecord: leadId,
    payloadIn: { lead: lead.businessName },
    payloadOut: { subject: email.subject },
    tokensUsed: run.tokensUsed ?? 0,
    costEstimate: run.costEstimate ?? 0,
  }).catch(() => {});
  return { ok: true, approvalId, subject: email.subject, created: !waiting, writer: email.writer, runId, headline };
}

/**
 * The next lead whose review is done, that has an email address, and that
 * the Email Writer has not written for yet.
 */
export async function nextLeadForEmail(organizationId: string, now: Date = new Date()): Promise<string | null> {
  const [leads, written, failures] = await Promise.all([
    prisma.lead.findMany({
      where: { organizationId, isDemo: false, researchedAt: { not: null }, email: { not: null }, status: { in: OPEN_LEAD_STATUSES }, sends: { none: {} } },
      select: { id: true },
      orderBy: { researchedAt: "asc" },
      take: 200,
    }),
    prisma.agentRun.findMany({ where: { organizationId, agent: "email_writer", status: "ok" }, select: { period: true }, take: 2000 }),
    recentFailures(organizationId, "email_writer", now),
  ]);
  const done: Record<string, true> = {};
  written.forEach((r) => r.period && (done[r.period] = true));
  return leads.find((l) => !done[leadPeriod(l.id)] && mayRetry(failures[leadPeriod(l.id)], now))?.id ?? null;
}

/** Leads with a review and an address that are still waiting for their email. */
export async function emailBacklog(organizationId: string): Promise<number> {
  const [leads, written] = await Promise.all([
    prisma.lead.findMany({ where: { organizationId, isDemo: false, researchedAt: { not: null }, email: { not: null }, status: { in: OPEN_LEAD_STATUSES }, sends: { none: {} } }, select: { id: true }, take: 2000 }),
    prisma.agentRun.findMany({ where: { organizationId, agent: "email_writer", status: "ok" }, select: { period: true }, take: 2000 }),
  ]);
  const done: Record<string, true> = {};
  written.forEach((r) => r.period && (done[r.period] = true));
  return leads.filter((l) => !done[leadPeriod(l.id)]).length;
}
