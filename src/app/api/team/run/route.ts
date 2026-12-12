import { after, NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { writeAuditLog } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { runClientHealth } from "@/lib/team/client-health-run";
import { LEVEL_LABEL } from "@/lib/team/client-health";
import { runContentPlanner } from "@/lib/team/content-planner";
import { runAccountManager, runTeamLead } from "@/lib/team/daily";
import { workOnProspectsNow } from "@/lib/team/prospect-work";
import { nextIncidentForTechnician, runSiteTechnician } from "@/lib/team/site-technician";
import { runTeamTick, tickLine } from "@/lib/team/tick";
import { runSeoAnalyst } from "@/lib/team/seo-analyst";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const bodySchema = z.discriminatedUnion("agent", [
  z.object({ agent: z.literal("seo_analyst"), clientId: z.string().uuid() }),
  z.object({ agent: z.literal("client_health"), clientId: z.string().uuid() }),
  z.object({ agent: z.literal("content_planner"), clientId: z.string().uuid() }),
  z.object({ agent: z.literal("site_technician") }),
  z.object({ agent: z.literal("team") }),
  z.object({ agent: z.literal("prospects") }),
  z.object({ agent: z.literal("daily_brief") }),
]);

/**
 * Ask an agent to work now instead of waiting for its schedule.
 *
 *   { agent: "seo_analyst", clientId }   analyse one client; the result shows on the AI Team page
 *   { agent: "client_health", clientId } check one client; no message is sent
 *   { agent: "content_planner", clientId } plan one client's next content; a brief goes to Review & Approvals
 *   { agent: "site_technician" }         write the note for the next open website issue that has none
 *   { agent: "team" }                    everything that is due now (not the brief), for about half a minute
 *   { agent: "prospects" }               the Researcher and the Email Writer start on the waiting leads; they go on after the answer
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

  if (parsed.data.agent === "prospects") {
    // A lead takes about a minute (its website is read and tested), so this starts the work and answers.
    const started = await workOnProspectsNow(org.organizationId, org.userId);
    if (started.background) after(started.background);
    await writeAuditLog({ organizationId: org.organizationId, userId: org.userId, action: "team.run", entity: "AgentRun", meta: { agent: "prospects", started: !!started.background } });
    return NextResponse.json({ ok: true, message: started.message });
  }

  if (parsed.data.agent === "team") {
    // The same work the scheduler does, now, with more time than a scheduler tick gets.
    const done = await runTeamTick(new Date(), { organizationId: org.organizationId, skipBrief: true, budgetMs: 35_000, maxPieces: 6 });
    await writeAuditLog({ organizationId: org.organizationId, userId: org.userId, action: "team.run", entity: "AgentRun", meta: { agent: "team", ...done } });
    const line = tickLine(done);
    return NextResponse.json({ ok: true, message: line ? `${line.replace("AI team: ", "Done: ")}. Press again if more is waiting.` : "Nothing is due right now: every agent is up to date." });
  }

  if (parsed.data.agent === "site_technician") {
    // By hand there is no waiting period: the owner asked, so the oldest open issue without a note is taken now.
    const incidentId = await nextIncidentForTechnician(org.organizationId, { now: new Date(Date.now() + 86_400_000) });
    if (!incidentId) return NextResponse.json({ ok: true, message: "Every open website issue already has a note." });
    const result = await runSiteTechnician(org.organizationId, incidentId, { announce: false });
    await writeAuditLog({
      organizationId: org.organizationId,
      userId: org.userId,
      action: "team.run",
      entity: "AgentRun",
      entityId: result.runId,
      meta: { agent: "site_technician", incidentId, provider: result.provider, taskUpdated: result.taskUpdated },
    });
    return NextResponse.json({ ok: true, message: `${result.headline}${result.taskUpdated ? " The note was added to its task." : ""}` });
  }

  if (parsed.data.agent === "client_health" || parsed.data.agent === "content_planner") {
    const client = await prisma.client.findFirst({
      where: { id: parsed.data.clientId, organizationId: org.organizationId },
      select: { id: true, organizationId: true, businessName: true },
    });
    if (!client) return NextResponse.json({ error: "Not found" }, { status: 404 });
    let runId: string | null;
    let message: string;
    if (parsed.data.agent === "client_health") {
      const result = await runClientHealth(client, { announce: false });
      runId = result.runId;
      message = `${LEVEL_LABEL[result.level]}: ${result.headline}${result.taskCreated ? " A check-in task was added." : ""}`;
    } else {
      const result = await runContentPlanner(client, { announce: false });
      runId = result.runId;
      message = result.options ? `${result.headline}. Pick the options below.` : `${result.headline}. ${result.skipped ?? ""}`.trim();
    }
    await writeAuditLog({
      organizationId: org.organizationId,
      userId: org.userId,
      action: "team.run",
      entity: "AgentRun",
      entityId: runId,
      meta: { agent: parsed.data.agent, clientId: client.id },
    });
    return NextResponse.json({ ok: true, message });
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
