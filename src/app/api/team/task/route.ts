import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { settleTask } from "@/lib/team/task-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const bodySchema = z.object({ taskId: z.string().uuid(), action: z.enum(["check", "done"]) });

/**
 * The owner's options on one task from the AI Team page.
 *
 *   { taskId, action: "check" }  run the website check behind the task now; a pass closes the task
 *   { taskId, action: "done" }   mark it done; a task that came from a check is checked first
 */
export async function POST(req: Request) {
  const org = await requirePermission("task.write");
  if (!org.ok) return org.response;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  const result = await settleTask(org.organizationId, parsed.data.taskId, parsed.data.action, org.userId);
  if (result.outcome === "not_found") return NextResponse.json({ error: result.message }, { status: 404 });
  return NextResponse.json({ ok: true, outcome: result.outcome, message: result.message });
}
