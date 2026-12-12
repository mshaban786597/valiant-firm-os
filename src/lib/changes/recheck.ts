import { prisma } from "@/lib/prisma";
import { recordCheckResult } from "@/lib/monitoring/incidents";
import { runMonitorCheck } from "@/lib/monitoring/runner";
import { verifyChange, type StageResult } from "@/lib/changes/lifecycle";

/**
 * Verify an executed change by running, for real, the check that raised its
 * issue. Used by the Approvals page's button and by Claude Code's queue script,
 * so both prove a fix the same way.
 */
export async function verifyByRecheck(input: { organizationId: string; approvalId: string; userId?: string | null }): Promise<StageResult & { status: number }> {
  const approval = await prisma.approvalRequest.findFirst({
    where: { id: input.approvalId, organizationId: input.organizationId },
    select: { incidentId: true },
  });
  if (!approval) return { ok: false, reason: "not_found", message: "Change not found.", status: 404 };
  const incident = approval.incidentId
    ? await prisma.incident.findFirst({ where: { id: approval.incidentId, organizationId: input.organizationId }, include: { monitor: true } })
    : null;
  const monitor = incident?.monitor ?? null;
  if (!monitor) return { ok: false, reason: "no_check", message: "This change is not linked to a check that can be re-run.", status: 409 };
  if (monitor.type === "LEAD_ROUTE" || monitor.type === "CUSTOM") {
    return { ok: false, reason: "no_probe", message: "This check has no automated probe. Record its result from Monitoring, then verify.", status: 409 };
  }
  const r = await verifyChange({
    ...input,
    recheck: async () => {
      const result = await runMonitorCheck(monitor);
      await recordCheckResult(monitor, result, { trigger: "manual" });
      return { passed: result.status === "ok", detail: result.detail ?? result.status };
    },
  });
  return { ...r, status: r.ok ? 200 : 409 };
}
