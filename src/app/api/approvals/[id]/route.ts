import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/api-permission";
import { decideApproval } from "@/lib/approvals/decide";
import { approvalDecisionSchema } from "@/lib/schemas/approvals";
import { autoFixOf } from "@/lib/sites/header-fix";
import { applyOwnFixes } from "@/lib/sites/site-fixer";

export const runtime = "nodejs";

/** A yes or a no to one request in Review & Approvals. What follows from it is in lib/approvals/decide.ts. */
export async function PATCH(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await requirePermission("approval.decide");
  if (!org.ok) return org.response;

  const parsed = approvalDecisionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid payload" }, { status: 400 });

  const result = await decideApproval({ organizationId: org.organizationId, id: params.id, decision: parsed.data.decision, userId: org.userId, note: parsed.data.note });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  // A fix the tool makes itself starts now, after this answer; the scheduler would pick it up otherwise.
  if (parsed.data.decision === "APPROVED" && result.approval.kind === "fix" && autoFixOf(result.approval.payload)) {
    const organizationId = org.organizationId;
    after(() => applyOwnFixes(organizationId).catch(() => undefined));
  }
  return NextResponse.json({ approval: result.approval });
}
