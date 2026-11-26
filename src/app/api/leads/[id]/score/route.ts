import { NextResponse } from "next/server";
import { scoreAndSaveLead } from "@/lib/ai/score-and-save-lead";
import { requirePermission } from "@/lib/api-permission";
import { prisma } from "@/lib/prisma";
import { runTrigger } from "@/lib/automations/engine";

export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await requirePermission("lead.write");
  if (!org.ok) return org.response;

  const lead = await prisma.lead.findFirst({
    where: { id: params.id, organizationId: org.organizationId },
  });
  if (!lead) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { provider, score, queued } = await scoreAndSaveLead(lead, org.organizationId);

  // Fire automation workflows reacting to a fresh score (best-effort). Depth 1:
  // a "score lead" action inside such a workflow would score it again, so it is refused.
  await runTrigger("lead_scored", {
    organizationId: org.organizationId,
    userId: org.userId,
    leadId: lead.id,
    depth: 1,
    payload: { compositeScore: score.composite_score, queued },
  }).catch(() => {});

  return NextResponse.json({ provider, score });
}
