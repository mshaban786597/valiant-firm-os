import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { decidePlanOption } from "@/lib/team/content-planner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ runId: z.string().uuid(), index: z.number().int().min(0).max(20), decision: z.enum(["add", "dismiss"]) });

/**
 * The owner's choice on one option of a content plan: add it to the Content
 * Pipeline (with a writing task in Delivery) or turn it down.
 */
export async function POST(req: Request) {
  const org = await requirePermission("task.write");
  if (!org.ok) return org.response;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  const result = await decidePlanOption(org.organizationId, parsed.data.runId, parsed.data.index, parsed.data.decision, org.userId);
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: 409 });
  return NextResponse.json({ ok: true, message: result.message });
}
