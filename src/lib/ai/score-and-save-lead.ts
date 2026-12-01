import { LeadStatus, type Lead } from "@prisma/client";
import { computeLeadScore } from "@/lib/ai/compute-lead-score";
import { logAiEvent } from "@/lib/ai/log";
import { pickAssignee } from "@/lib/automations/assign";
import { mapLeadToScoreInput } from "@/lib/mappers/lead";
import { prisma } from "@/lib/prisma";
import type { LeadScoreOutput } from "@/lib/schemas/lead-score";

export interface ScoredLead {
  provider: "anthropic" | "rules";
  score: LeadScoreOutput;
  /** True when the score moved the lead into the outreach queue. */
  queued: boolean;
}

/**
 * Score one lead and store the result: a score row, the lead's score fields,
 * an owner if it has none, and the outreach queue status when the score is 65
 * or more and the lead has not been contacted yet. Used by the Score button
 * and by the "score lead" workflow action, so both behave the same.
 *
 * It queues; it never sends. Sending is a separate, guarded step.
 */
export async function scoreAndSaveLead(lead: Lead, organizationId: string): Promise<ScoredLead> {
  const input = mapLeadToScoreInput(lead);
  const { provider, score, tokensUsed, costEstimate } = await computeLeadScore(input);

  await prisma.leadScore.create({
    data: {
      organizationId,
      leadId: lead.id,
      compositeScore: score.composite_score,
      seoWeaknessScore: score.seo_weakness_score,
      gbpScore: score.gbp_score,
      reviewVelocityScore: score.review_velocity_score,
      websiteQualityScore: score.website_quality_score,
      businessSignalScore: score.business_signal_score,
      weaknessTags: score.weakness_tags,
      recommendedOffer: score.recommended_offer,
      firstEmailHook: score.first_email_hook,
      outreachAngle: score.outreach_angle,
      priorityStatus: score.priority_status,
      reasoningSummary: score.reasoning_summary,
    },
  });

  const preOutreach = new Set<LeadStatus>([LeadStatus.Raw, LeadStatus.Qualified]);
  const queued = score.composite_score >= 65 && preOutreach.has(lead.status);

  // Auto-assign to an eligible rep, deterministically by lead id, if unassigned.
  let assignedToId = lead.assignedToId;
  if (!assignedToId) {
    const members = await prisma.organizationMember.findMany({
      where: { organizationId },
      select: { userId: true, role: { select: { key: true } } },
    });
    assignedToId = pickAssignee(
      members.map((m) => ({ userId: m.userId, roleKey: m.role.key })),
      lead.id,
    );
  }

  await prisma.lead.update({
    where: { id: lead.id },
    data: {
      leadScore: score.composite_score,
      scoreVersion: { increment: 1 },
      assignedToId,
      weaknessTags: score.weakness_tags,
      recommendedOffer: score.recommended_offer,
      outreachAngle: score.outreach_angle,
      status: queued ? LeadStatus.OutreachQueue : lead.status,
      outreachQueuedAt: queued ? new Date() : lead.outreachQueuedAt,
    },
  });

  await logAiEvent({
    organizationId,
    agentName: "Lead Scoring Agent",
    inputType: "lead_record",
    outputType: "score_json",
    status: provider === "rules" ? "fallback" : "success",
    relatedRecord: lead.id,
    payloadIn: input,
    payloadOut: score,
    tokensUsed,
    costEstimate,
  });

  return { provider, score, queued };
}
