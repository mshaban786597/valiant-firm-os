import { after, NextResponse } from "next/server";
import { z } from "zod";
import { requireApiOrg } from "@/lib/api-org";
import { decideAction } from "@/lib/team/act";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const bodySchema = z.object({ runId: z.string().uuid(), decision: z.enum(["confirm", "cancel"]) });

/**
 * The owner's yes or no to something the Assistant understood it should add
 * (a payment, a task, a lead). The permission for the kind of thing is
 * checked where it is saved, against the signed-in person's own role.
 */
export async function POST(req: Request) {
  const org = await requireApiOrg();
  if (!org.ok) return org.response;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  const result = await decideAction(org.organizationId, parsed.data.runId, parsed.data.decision, { id: org.userId, role: org.session.role });
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: 409 });
  // A search that found prospects, or a draft for a lead not reviewed yet: the reviews go on after this answer.
  if (result.background) after(result.background);
  return NextResponse.json({ ok: true, message: result.message });
}
