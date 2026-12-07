import { autoFixOf } from "@/lib/sites/header-fix";
import { ApprovalStatus, type ApprovalRequest } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { processDueSends, providerFor, recipientAllowed, startSequence } from "@/lib/outreach/engine";
import { prisma } from "@/lib/prisma";
import { acceptPlannedBrief } from "@/lib/team/content-planner";

/**
 * A yes or a no to one request in Review & Approvals, and what follows from
 * it. One place for it, so the page's button and the Assistant do exactly
 * the same thing and neither can skip a lock.
 */

/**
 * Start the approved outreach sequence and send the first email now.
 * Returns the truthful outcome: sent (with provider reference), canceled by a
 * pre-send recheck, or scheduled-but-not-sent when no sender is configured.
 */
async function startApprovedOutreach(approval: { id: string; organizationId: string; entityId: string | null; isDemo: boolean; payload: unknown }): Promise<string> {
  const payload = (approval.payload ?? {}) as { to?: string; subject?: string; body?: string; followUps?: unknown };
  if (!payload.to) return "Approved — not sent: the lead has no email address";
  if (!approval.entityId) return "Approved — not sent: no lead is linked to this draft";

  await startSequence({
    organizationId: approval.organizationId,
    leadId: approval.entityId,
    toEmail: payload.to,
    subject: payload.subject ?? "",
    body: payload.body ?? "",
    followUpBodies: Array.isArray(payload.followUps) ? payload.followUps.filter((f): f is string => typeof f === "string").slice(0, 2) : undefined,
    approvalId: approval.id,
    isDemo: approval.isDemo,
  });
  if (!providerFor(approval.isDemo)) {
    return "Approved — scheduled, not sent: real outreach sending is switched off";
  }
  if (!approval.isDemo && !recipientAllowed(payload.to)) {
    return "Approved — scheduled, not sent: this address is not on the allowed-recipient list";
  }
  await processDueSends({ organizationId: approval.organizationId, isDemo: approval.isDemo });
  const first = await prisma.outreachSend.findFirst({
    where: { leadId: approval.entityId, step: 0 },
    select: { status: true, provider: true, providerMessageId: true, cancelReason: true },
  });
  if (!first) return "Approved — nothing was scheduled";
  if (first.status === "sent") {
    return `Email accepted by ${first.provider} (ref ${first.providerMessageId ?? "none"}) for ${payload.to}; 2 follow-ups scheduled`;
  }
  if (first.status === "canceled") return `Approved — not sent: ${first.cancelReason}`;
  if (first.status === "needs_reconcile") return "Approved — send result unclear; it will be reconciled before any retry";
  return `Approved — send ${first.status}${first.cancelReason ? ` (${first.cancelReason})` : ""}`;
}

export type Decided = { ok: true; approval: ApprovalRequest; outcome: string } | { ok: false; status: 404 | 409; error: string };

export async function decideApproval(input: { organizationId: string; id: string; decision: "APPROVED" | "REJECTED"; userId: string | null; note?: string | null }): Promise<Decided> {
  // Compare-and-set: only a PENDING request can be decided, exactly once.
  const claimed = await prisma.approvalRequest.updateMany({
    where: { id: input.id, organizationId: input.organizationId, status: ApprovalStatus.PENDING },
    data: { status: input.decision, decidedBy: input.userId, decidedAt: new Date(), decisionNote: input.note ?? null },
  });
  if (claimed.count === 0) {
    const exists = await prisma.approvalRequest.findFirst({ where: { id: input.id, organizationId: input.organizationId }, select: { status: true } });
    if (!exists) return { ok: false, status: 404, error: "Not found" };
    return { ok: false, status: 409, error: `Already ${exists.status.toLowerCase()}` };
  }

  const approval = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: input.id } });
  let outcome: string;
  if (input.decision === "REJECTED") {
    outcome = "Rejected — nothing was sent or changed";
  } else if (approval.kind === "outreach_email") {
    outcome = await startApprovedOutreach(approval);
  } else if (approval.kind === "fix") {
    // A fix the tool makes itself is started by the route right after this, and by the scheduler otherwise.
    outcome = autoFixOf(approval.payload) ? "Approved — the tool makes the change itself within a few minutes" : "Approved — ready to execute";
  } else {
    // A brief from the Content Planner enters the Content Pipeline on a yes; any other request is only marked.
    outcome = (await acceptPlannedBrief(approval)) ?? "Approved";
  }
  await prisma.approvalRequest.update({ where: { id: approval.id }, data: { outcome } });

  await writeAuditLog({
    organizationId: input.organizationId,
    userId: input.userId,
    action: `approval.${input.decision.toLowerCase()}`,
    entity: "ApprovalRequest",
    entityId: approval.id,
    meta: { outcome },
  });
  return { ok: true, approval: { ...approval, outcome }, outcome };
}
