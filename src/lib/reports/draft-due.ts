import { ClientStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { dueReportClientIds, reportDueWindow } from "@/lib/automations/signals";
import { notify } from "@/lib/notifications/dispatch";
import { summarizeReport } from "@/lib/report-scheduler";
import { draftMonthlyReport } from "@/lib/reports/monthly-draft";
import { saveAgentRun } from "@/lib/team/runs";

/**
 * Day of the month (UTC) from which last month's drafts are made. Not the 1st:
 * at 00:00 UTC the month is not over yet for a US site, and Analytics and
 * Search Console are still filling in the last two or three days.
 */
export const DRAFT_FROM_DAY = 3;

/** From this day a draft is saved even if Google still gives no answer (the number stays empty, with the reason). */
const GIVE_UP_DAY = 7;

/** Is it time to draft last month's reports? */
export function draftingOpen(now: Date): boolean {
  return now.getUTCDate() >= DRAFT_FROM_DAY;
}

/**
 * Draft last month's report for active clients that have none, a few per call.
 * Called from the scheduler tick. The report itself is the marker: once a
 * client has a report for the month, nothing more is made for it.
 */
export async function draftDueMonthlyReports(now: Date = new Date(), limit = 1): Promise<{ drafted: number; waiting: number }> {
  if (!draftingOpen(now)) return { drafted: 0, waiting: 0 };
  const w = reportDueWindow(now);

  const clients = await prisma.client.findMany({
    where: { isDemo: false, status: { in: [ClientStatus.Active, ClientStatus.AtRisk] }, createdAt: { lt: w.monthStart } },
    select: { id: true, organizationId: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  if (clients.length === 0) return { drafted: 0, waiting: 0 };
  const reports = await prisma.report.findMany({
    where: { kind: "monthly", clientId: { in: clients.map((c) => c.id) }, OR: [{ month: w.period }, { createdAt: { gte: w.reportsSince } }] },
    select: { clientId: true, month: true, createdAt: true },
  });
  const dueIds = dueReportClientIds({ now, clients, reports, alreadyFired: [] });

  let drafted = 0;
  for (const id of dueIds.slice(0, limit)) {
    const client = clients.find((c) => c.id === id)!;
    const r = await draftMonthlyReport(
      { organizationId: client.organizationId, clientId: id, period: w.period },
      { now, finalAttempt: now.getUTCDate() >= GIVE_UP_DAY },
    );
    if (!r.created) continue; // no answer from Google, or made meanwhile: looked at again on the next tick
    drafted++;

    const report = await prisma.report.findUnique({ where: { id: r.reportId }, include: { client: { select: { businessName: true } } } });
    const summaryBy = report ? await summarizeReport(report).catch(() => null) : null;
    await saveAgentRun({
      organizationId: client.organizationId,
      agent: "report_writer",
      clientId: id,
      period: w.period,
      provider: summaryBy === "anthropic" ? "anthropic" : "rules",
      headline: `${r.clientName}: ${w.period} report drafted, organic sessions ${r.organicSessions ?? "not available"}`,
      output: { reportId: r.reportId, organicSessions: r.organicSessions, summaryWritten: summaryBy !== null, notes: r.notes },
    });
    await notify({
      organizationId: client.organizationId,
      event: "report_ready",
      title: `${r.clientName}, ${w.period} (draft)`,
      body:
        `Organic sessions: ${r.organicSessions ?? "not available"}.\n` +
        "The draft is filled from Analytics, Search Console and the tool's own records. Check it before it goes to the client.",
      path: "/reports",
    }).catch(() => []);
  }
  return { drafted, waiting: dueIds.length - drafted };
}
