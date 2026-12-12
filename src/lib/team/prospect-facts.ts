import { prisma } from "@/lib/prisma";
import { prospectStatus } from "@/lib/team/prospect-work";
import { VERDICT_LABEL } from "@/lib/team/research";
import type { ResearchOutput } from "@/lib/team/researcher";
import { teamAgent } from "@/lib/team/roster";

/**
 * What the Assistant knows about the work on leads: how many are waiting,
 * and what the latest reviews found. Read-only. A review is large, so only
 * the few lines the owner would ask about are kept from each.
 */

export interface ProspectFacts {
  /** Leads with a website that the Researcher has not reviewed yet. */
  waitingForReview: number;
  /** Reviewed leads with an email address whose email is not written yet. */
  waitingForEmail: number;
  reviewedTotal: number;
  /** Outreach emails waiting in Review & Approvals. None is sent before the owner approves it. */
  outreachDraftsWaiting: number;
  /** The latest reviews. speedOnPhone is the score out of 100 in Google's speed test on a phone. */
  latestReviews: { business: string; reviewedOn: string; design: string; speedOnPhone: number | null; mainProblems: string[]; emailFound: boolean }[];
}

export const NO_PROSPECT_FACTS: ProspectFacts = { waitingForReview: 0, waitingForEmail: 0, reviewedTotal: 0, outreachDraftsWaiting: 0, latestReviews: [] };

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The few lines of one stored review that the Assistant is given, or null when the run holds no review. */
export function reviewLine(output: unknown, createdAt: Date): (ProspectFacts["latestReviews"][number] & { leadId: string }) | null {
  const out = output as Partial<ResearchOutput> | null;
  if (!out?.dossier || !out.leadId) return null;
  return {
    leadId: out.leadId,
    business: out.business ?? "",
    reviewedOn: day(createdAt),
    design: VERDICT_LABEL[out.dossier.design.verdict] ?? out.dossier.design.verdict,
    speedOnPhone: out.scores?.speedOnPhone ?? null,
    // What could not be confirmed is not passed on as a finding.
    mainProblems: out.dossier.problems.filter((p) => p.basis !== "unconfirmed").slice(0, 3).map((p) => p.title.slice(0, 140)),
    emailFound: (out.contact?.emails.length ?? 0) > 0,
  };
}

export async function gatherProspectFacts(organizationId: string): Promise<{ prospects: ProspectFacts; team: { agent: string; lastWorkedOn: string; lastDid: string }[] }> {
  const [status, reviews, lastEmail] = await Promise.all([
    prospectStatus(organizationId),
    prisma.agentRun.findMany({ where: { organizationId, status: "ok", agent: "researcher" }, select: { headline: true, output: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 10 }),
    prisma.agentRun.findFirst({ where: { organizationId, status: "ok", agent: "email_writer" }, select: { headline: true, createdAt: true }, orderBy: { createdAt: "desc" } }),
  ]);
  const seen: Record<string, true> = {};
  const latestReviews = reviews.flatMap((r) => {
    const line = reviewLine(r.output, r.createdAt);
    if (!line || seen[line.leadId]) return [];
    seen[line.leadId] = true;
    const { leadId: _leadId, ...rest } = line;
    void _leadId;
    return [rest];
  });
  const team = [
    ...(reviews[0] ? [{ agent: teamAgent("researcher")?.name ?? "Researcher", lastWorkedOn: day(reviews[0].createdAt), lastDid: reviews[0].headline.slice(0, 200) }] : []),
    ...(lastEmail ? [{ agent: teamAgent("email_writer")?.name ?? "Email Writer", lastWorkedOn: day(lastEmail.createdAt), lastDid: lastEmail.headline.slice(0, 200) }] : []),
  ];
  return { prospects: { waitingForReview: status.toReview, waitingForEmail: status.toWrite, reviewedTotal: status.reviewed, outreachDraftsWaiting: status.draftsWaiting, latestReviews }, team };
}
