import { NextResponse } from "next/server";
import { telemetry } from "@/lib/telemetry";
import { requireCronSecret } from "@/lib/cron-auth";
import { nextDueTarget, resolveSerpProvider, runProspectTarget } from "@/lib/prospecting/run-target";
import { saveAgentRun } from "@/lib/team/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Prospecting agent, scheduled daily: runs the one saved search that has
 * waited longest (each search at most once a week) and stores the low-ranking
 * businesses it finds. The Researcher and the Email Writer take them from
 * there, one lead at a time, on the schedule. It never sends email.
 */
export async function GET(req: Request) {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const target = await nextDueTarget();
  if (!target) return NextResponse.json({ success: true, ran: false, reason: "No saved search is due." });
  const provider = await resolveSerpProvider(target.organizationId);
  if (!provider) {
    return NextResponse.json({ success: true, ran: false, reason: "No search provider is connected (connect Ubersuggest on the Integrations page)." });
  }

  const r = await runProspectTarget(target, { provider, maxNew: 8 });
  await saveAgentRun({
    organizationId: target.organizationId,
    agent: "sales_agent",
    status: r.status === "ok" ? "ok" : "failed",
    provider: "rules",
    headline: `Searched "${target.keyword}" in ${target.city}, ${target.state}: ${r.added.length} new ${r.added.length === 1 ? "prospect" : "prospects"} from ${r.resultsSeen} results`,
    output: { search: target.keyword, place: `${target.city}, ${target.state}`, resultsSeen: r.resultsSeen, added: r.added.map((a) => a.businessName), withoutEmail: r.noEmail, skipped: r.skipped },
    error: r.error ?? null,
  });
  await telemetry.info({
    source: "cron.prospect",
    message: `Prospecting "${target.keyword}" in ${target.city}, ${target.state}: ${r.added.length} added (${r.status})`,
  });
  return NextResponse.json({
    success: true,
    ran: true,
    target: `${target.keyword} · ${target.city}, ${target.state}`,
    status: r.status,
    resultsSeen: r.resultsSeen,
    added: r.added.length,
    noEmail: r.noEmail,
    skipped: r.skipped,
    error: r.error,
  });
}
