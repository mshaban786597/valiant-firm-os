import { ClientStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runTrigger } from "@/lib/automations/engine";
import { dueReportClientIds, reportDueWindow } from "@/lib/automations/signals";

/** Audit action that marks "report due" as fired for a client this month. */
export const REPORT_DUE_ACTION = "automation.report_due";

/**
 * Fires the "report due" trigger once per client per month. Called from the
 * scheduler tick. Does nothing, and writes nothing, for an organization that
 * has no enabled "report due" workflow, so a workflow added mid-month still
 * fires for every client whose report is missing.
 *
 * The marker is written before the workflow runs: a failing workflow is logged
 * as a failed run and is not retried every tick.
 */
export async function fireReportDue(now: Date = new Date(), limit = 10): Promise<{ due: number; fired: number }> {
  const orgs = await prisma.workflow.findMany({
    where: { trigger: "report_due", enabled: true },
    select: { organizationId: true },
    distinct: ["organizationId"],
  });
  if (orgs.length === 0) return { due: 0, fired: 0 };

  const w = reportDueWindow(now);
  let due = 0;
  let fired = 0;
  for (const { organizationId } of orgs) {
    const clients = await prisma.client.findMany({
      where: { organizationId, isDemo: false, status: { in: [ClientStatus.Active, ClientStatus.AtRisk] } },
      select: { id: true, businessName: true, createdAt: true },
    });
    if (clients.length === 0) continue;
    const [reports, markers] = await Promise.all([
      prisma.report.findMany({
        where: {
          organizationId,
          kind: "monthly",
          OR: [{ month: w.period }, { createdAt: { gte: w.reportsSince } }],
        },
        select: { clientId: true, month: true, createdAt: true },
      }),
      prisma.auditLog.findMany({
        where: { organizationId, action: REPORT_DUE_ACTION, createdAt: { gte: w.monthStart } },
        select: { entityId: true },
      }),
    ]);
    const ids = dueReportClientIds({
      now,
      clients,
      reports,
      alreadyFired: markers.map((m) => m.entityId).filter((id): id is string => !!id),
    });
    due += ids.length;

    for (const id of ids) {
      if (fired >= limit) return { due, fired };
      const client = clients.find((c) => c.id === id)!;
      try {
        await prisma.auditLog.create({
          data: { organizationId, action: REPORT_DUE_ACTION, entity: "Client", entityId: id, meta: { period: w.period } },
        });
      } catch {
        continue; // no marker, no run: it is picked up again on the next tick
      }
      await runTrigger("report_due", {
        organizationId,
        clientId: id,
        payload: { clientName: client.businessName, period: w.period },
      }).catch(() => []);
      fired++;
    }
  }
  return { due, fired };
}
