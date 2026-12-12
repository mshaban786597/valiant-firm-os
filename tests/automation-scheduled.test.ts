import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  workflow: { findMany: vi.fn() },
  client: { findMany: vi.fn() },
  report: { findMany: vi.fn() },
  auditLog: { findMany: vi.fn(), create: vi.fn() },
}));
const runTrigger = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/automations/engine", () => ({ runTrigger }));

import { REPORT_DUE_ACTION, fireReportDue } from "@/lib/automations/scheduled";

const now = new Date("2026-12-03T09:00:00Z");
const client = (id: string) => ({ id, businessName: `Client ${id}`, createdAt: new Date("2026-06-01T00:00:00Z") });

describe("report due on the scheduler tick", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.report.findMany.mockResolvedValue([]);
    db.auditLog.findMany.mockResolvedValue([]);
    db.auditLog.create.mockResolvedValue({});
    runTrigger.mockResolvedValue([]);
  });

  it("does nothing and writes nothing when no report-due workflow is enabled", async () => {
    db.workflow.findMany.mockResolvedValue([]);
    expect(await fireReportDue(now)).toEqual({ due: 0, fired: 0 });
    expect(db.client.findMany).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(runTrigger).not.toHaveBeenCalled();
  });

  it("marks the client, then runs the trigger with the client and the month", async () => {
    db.workflow.findMany.mockResolvedValue([{ organizationId: "org1" }]);
    db.client.findMany.mockResolvedValue([client("a")]);
    expect(await fireReportDue(now)).toEqual({ due: 1, fired: 1 });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: { organizationId: "org1", action: REPORT_DUE_ACTION, entity: "Client", entityId: "a", meta: { period: "2026-11" } },
    });
    expect(runTrigger).toHaveBeenCalledWith("report_due", {
      organizationId: "org1",
      clientId: "a",
      payload: { clientName: "Client a", period: "2026-11" },
    });
    expect(db.auditLog.create.mock.invocationCallOrder[0]!).toBeLessThan(runTrigger.mock.invocationCallOrder[0]!);
  });

  it("does not fire again for a client already marked this month", async () => {
    db.workflow.findMany.mockResolvedValue([{ organizationId: "org1" }]);
    db.client.findMany.mockResolvedValue([client("a"), client("b")]);
    db.auditLog.findMany.mockResolvedValue([{ entityId: "a" }]);
    expect(await fireReportDue(now)).toEqual({ due: 1, fired: 1 });
    expect(runTrigger).toHaveBeenCalledTimes(1);
    expect(runTrigger.mock.calls[0]![1].clientId).toBe("b");
  });

  it("does not run the trigger when the marker cannot be written", async () => {
    db.workflow.findMany.mockResolvedValue([{ organizationId: "org1" }]);
    db.client.findMany.mockResolvedValue([client("a")]);
    db.auditLog.create.mockRejectedValue(new Error("db down"));
    expect(await fireReportDue(now)).toEqual({ due: 1, fired: 0 });
    expect(runTrigger).not.toHaveBeenCalled();
  });

  it("stops at the per-tick limit; the rest are picked up on the next tick", async () => {
    db.workflow.findMany.mockResolvedValue([{ organizationId: "org1" }]);
    db.client.findMany.mockResolvedValue([client("a"), client("b"), client("c")]);
    expect(await fireReportDue(now, 2)).toEqual({ due: 3, fired: 2 });
    expect(runTrigger).toHaveBeenCalledTimes(2);
  });

  it("a failing workflow does not stop the tick", async () => {
    db.workflow.findMany.mockResolvedValue([{ organizationId: "org1" }]);
    db.client.findMany.mockResolvedValue([client("a"), client("b")]);
    runTrigger.mockRejectedValueOnce(new Error("boom"));
    expect(await fireReportDue(now)).toEqual({ due: 2, fired: 2 });
  });
});
