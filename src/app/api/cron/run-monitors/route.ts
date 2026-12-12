import { after, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { telemetry } from "@/lib/telemetry";
import { isMonitorDue } from "@/lib/monitoring/fingerprint";
import { runMonitorsBatch } from "@/lib/monitoring/run-batch";
import { fireReportDue } from "@/lib/automations/scheduled";
import { sendDailyDigest } from "@/lib/monitoring/daily-digest";
import { draftDueMonthlyReports } from "@/lib/reports/draft-due";
import { EMPTY_TICK, runTeamTick, tickLine } from "@/lib/team/tick";
import { prospectLine, prospectTick } from "@/lib/team/prospect-work";
import { settleWatches, watchLine } from "@/lib/team/watches";
import { fixerLine, siteFixerTick } from "@/lib/sites/site-fixer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Pause before a failed uptime check is looked at again in the same tick. */
const UPTIME_RECHECK_PAUSE_MS = 20_000;

/**
 * Runs every enabled monitor that is due (by its cadence), records results, and
 * drives the incident lifecycle. CRON_SECRET-gated (header `x-cron-secret` or
 * `Authorization: Bearer`). Scheduled every 15 minutes by a cron job on the
 * host. The same tick fires the time-based workflow trigger "report due" and
 * sends the daily site report, and from the 3rd of the month drafts last
 * month's client reports, one per tick. The AI team works here too (the daily
 * brief, weekly client work, notes on open website issues, checking tasks), a few pieces per tick.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 503 });
  }
  const provided =
    req.headers.get("x-cron-secret") ??
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    null;
  if (provided !== secret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // One cheap query when no "report due" workflow exists. It runs before the
  // monitors so a long monitor batch cannot starve it.
  const reportDue = await fireReportDue().catch(() => ({ due: 0, fired: 0 }));
  if (reportDue.fired > 0) {
    await telemetry.info({
      source: "cron.report-due",
      message: `Monthly report due: fired for ${reportDue.fired} of ${reportDue.due} clients`,
    });
  }

  const monitors = await prisma.monitor.findMany({
    // The scheduler only ever runs live checks; fixtures are driven by hand.
    where: { enabled: true, isDemo: false, OR: [{ type: { notIn: ["LEAD_ROUTE", "CUSTOM"] } }, { kind: { not: null } }] },
    orderBy: { lastCheckAt: { sort: "asc", nulls: "first" } },
    take: 500,
  });

  const now = new Date();
  // Cap per invocation so the run always finishes inside the function limit;
  // anything left over is still due and runs on the next tick.
  const due = monitors
    .filter((m) => isMonitorDue(m.lastCheckAt, m.cadenceMinutes, now))
    .slice(0, 80);
  const { unconfirmedIds, ...summary } = await runMonitorsBatch(due, 8, "scheduler");

  // An uptime incident needs two failures in a row. Waiting for the next tick
  // would hold a "site is down" alert back by 15 minutes, so a site that just
  // failed is looked at again after a short pause. If it answers, it was a blip
  // and nothing is opened.
  const recheckIds = due.filter((m) => m.type === "UPTIME" && unconfirmedIds.includes(m.id)).map((m) => m.id);
  let rechecked = 0;
  if (recheckIds.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, UPTIME_RECHECK_PAUSE_MS));
    const again = await prisma.monitor.findMany({ where: { id: { in: recheckIds } } });
    const second = await runMonitorsBatch(again, 8, "scheduler");
    rechecked = second.checked;
    summary.opened += second.opened;
    summary.resolved += second.resolved;
  }

  await telemetry.info({
    source: "cron.run-monitors",
    message:
      `Ran ${summary.checked} due monitors (${summary.opened} opened, ${summary.resolved} resolved)` +
      (rechecked ? `; rechecked ${rechecked} failed uptime checks` : ""),
  });

  // After the checks, so the report shows what this tick just found.
  const digest = await sendDailyDigest().catch(() => ({ sent: 0 }));
  if (digest.sent > 0) {
    await telemetry.info({ source: "cron.site-digest", message: `Daily site report sent (${digest.sent})` });
  }

  const drafts = await draftDueMonthlyReports().catch(() => ({ drafted: 0, waiting: 0 }));
  if (drafts.drafted > 0) {
    await telemetry.info({ source: "cron.report-drafts", message: `Monthly report drafted (${drafts.drafted}); ${drafts.waiting} still to do` });
  }

  // Not on a tick that drafted a report: both call Claude, and a tick stays short.
  const team = drafts.drafted > 0 ? EMPTY_TICK : await runTeamTick().catch(() => EMPTY_TICK);
  const teamLine = tickLine(team);
  if (teamLine) await telemetry.info({ source: "cron.ai-team", message: teamLine });

  // One prospect takes about a minute (its website is read and tested), so it is worked on after this answer.
  after(async () => {
    // Reports the owner asked for "when final" go out first: that takes a second.
    const sent = watchLine(await settleWatches().catch(() => ({ sent: 0, waiting: 0 })));
    if (sent) await telemetry.info({ source: "cron.report-requests", message: sent });
    // Website fixes the tool makes itself: approved ones are made, and new ones are proposed for approval.
    const fixes = fixerLine(await siteFixerTick().catch(() => ({ proposed: 0, applied: 0, failed: 0 })));
    if (fixes) await telemetry.info({ source: "cron.site-fixes", message: fixes });
    const line = prospectLine(await prospectTick());
    if (line) await telemetry.info({ source: "cron.prospects", message: line });
  });

  return NextResponse.json({
    success: true,
    ...summary,
    teamBrief: team.briefSent,
    teamAnalysed: team.analysed,
    teamIssueNotes: team.issueNotes,
    teamHealthChecks: team.healthChecks,
    teamContentPlans: team.contentPlans,
    teamTasksChecked: team.tasksChecked,
    reportsDrafted: drafts.drafted,
    uptimeRechecked: rechecked,
    reportDueFired: reportDue.fired,
    siteDigestSent: digest.sent,
  });
}
