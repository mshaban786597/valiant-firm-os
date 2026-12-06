import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { writeAuditLog } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { runAccountManager, runTeamLead } from "@/lib/team/daily";
import { runSeoAnalyst } from "@/lib/team/seo-analyst";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const bodySchema = z.discriminatedUnion("agent", [
  z.object({ agent: z.literal("seo_analyst"), clientId: z.string().uuid() }),
  z.object({ agent: z.literal("daily_brief") }),
]);

/**
 * Ask an agent to work now instead of waiting for its schedule.
 *
 *   { agent: "seo_analyst", clientId }   analyse one client; the result shows on the AI Team page
 *   { agent: "daily_brief" }             the Team Lead's check and the brief, sent to the alert channels
 */
export async function POST(req: Request) {
  const org = await requirePermission("automation.write");
  if (!org.ok) return org.response;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request", issues: parsed.error.flatten() }, { status: 400 });

  if (parsed.data.agent === "seo_analyst") {
    const client = await prisma.client.findFirst({
      where: { id: parsed.data.clientId, organizationId: org.organizationId },
      select: { id: true, organizationId: true, businessName: true },
    });
    if (!client) return NextResponse.json({ error: "Not found" }, { status: 404 });
    // Asked for by hand: the owner is looking at the page, so no message is sent.
    const result = await runSeoAnalyst(client, { announce: false });
    await writeAuditLog({
      organizationId: org.organizationId,
      userId: org.userId,
      action: "team.run",
      entity: "AgentRun",
      entityId: result.runId,
      meta: { agent: "seo_analyst", clientId: client.id, provider: result.provider, tasksCreated: result.tasksCreated },
    });
    return NextResponse.json({
      ok: true,
      message: result.skipped
        ? `${client.businessName}: nothing to analyse yet (${result.skipped}).`
        : `${result.headline}${result.tasksCreated ? ` ${result.tasksCreated} ${result.tasksCreated === 1 ? "task" : "tasks"} added.` : ""}`,
    });
  }

  const review = await runTeamLead(org.organizationId);
  const { brief, provider, runId } = await runAccountManager(org.organizationId, review);
  await writeAuditLog({
    organizationId: org.organizationId,
    userId: org.userId,
    action: "team.run",
    entity: "AgentRun",
    entityId: runId,
    meta: { agent: "daily_brief", provider },
  });
  return NextResponse.json({ ok: true, message: `Brief sent: ${brief.headline}` });
}
