import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/api-permission";
import { prisma } from "@/lib/prisma";
import { notify } from "@/lib/notifications/dispatch";
import { draftForLead } from "@/lib/team/prospect-work";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * The Email Writer drafts an outreach email for a lead and queues it for
 * human approval. A lead whose website has not been reviewed yet is reviewed
 * first, after this answer (about a minute). Never sends.
 */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await requirePermission("approval.request");
  if (!org.ok) return org.response;

  const r = await draftForLead(org.organizationId, params.id, org.userId);
  if (!r.ok) return NextResponse.json({ error: r.message }, { status: r.message.includes("no longer") ? 404 : 409 });
  if (r.background) after(r.background);

  const approval = r.approvalId ? await prisma.approvalRequest.findUnique({ where: { id: r.approvalId } }) : null;
  if (approval) {
    await notify({
      organizationId: org.organizationId,
      event: "approval_requested",
      title: approval.title,
      path: "/approvals",
      isDemo: approval.isDemo,
    }).catch(() => []);
  }
  return NextResponse.json({ approval, started: !!r.background, message: r.message });
}
