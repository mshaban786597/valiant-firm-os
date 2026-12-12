import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  lead: { findFirst: vi.fn() },
  workflow: { findMany: vi.fn(), update: vi.fn() },
  automationLog: { create: vi.fn() },
  auditLog: { create: vi.fn() },
  $transaction: vi.fn(),
}));
const scoreAndSaveLead = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ai/score-and-save-lead", () => ({ scoreAndSaveLead }));

import { runTrigger, runWorkflow } from "@/lib/automations/engine";
import { actionSchema } from "@/lib/automations/types";

const scoreWorkflow = { id: "wf1", name: "Score new leads", organizationId: "org1", actions: [{ type: "score_lead", config: {} }] };

describe("score_lead workflow action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.$transaction.mockResolvedValue([]);
    db.automationLog.create.mockResolvedValue({});
    db.auditLog.create.mockResolvedValue({});
    db.workflow.findMany.mockResolvedValue([]);
    db.lead.findFirst.mockResolvedValue({ id: "lead1", organizationId: "org1" });
    scoreAndSaveLead.mockResolvedValue({ provider: "rules", score: { composite_score: 72 }, queued: true });
  });

  it("is a valid action with or without a config", () => {
    expect(actionSchema.safeParse({ type: "score_lead", config: {} }).success).toBe(true);
    expect(actionSchema.safeParse({ type: "score_lead" }).success).toBe(true);
  });

  it("scores the lead in context and reports the score", async () => {
    const r = await runWorkflow(scoreWorkflow, { organizationId: "org1", leadId: "lead1" });
    expect(r.ok).toBe(true);
    expect(r.results).toEqual(["score_lead=lead_score:72(rules,queued)"]);
    expect(db.lead.findFirst).toHaveBeenCalledWith({ where: { id: "lead1", organizationId: "org1" } });
    expect(scoreAndSaveLead).toHaveBeenCalledTimes(1);
  });

  it("then starts 'lead scored' workflows one level down", async () => {
    await runWorkflow(scoreWorkflow, { organizationId: "org1", leadId: "lead1" });
    expect(db.workflow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: "org1", trigger: "lead_scored", enabled: true } }),
    );
  });

  it("refuses to score again inside a workflow that a score started", async () => {
    const r = await runWorkflow(scoreWorkflow, { organizationId: "org1", leadId: "lead1", depth: 1 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/cannot run in a workflow started by a score/);
    expect(scoreAndSaveLead).not.toHaveBeenCalled();
  });

  it("two workflows cannot start each other for ever", async () => {
    // "lead created → score" and "lead scored → score": the second is refused.
    db.workflow.findMany.mockImplementation(async ({ where }: { where: { trigger: string } }) =>
      where.trigger === "lead_scored" ? [{ ...scoreWorkflow, id: "wf2", name: "Score on score" }] : [scoreWorkflow],
    );
    const runs = await runTrigger("lead_created", { organizationId: "org1", leadId: "lead1" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.ok).toBe(true);
    expect(scoreAndSaveLead).toHaveBeenCalledTimes(1);
  });

  it("fails cleanly without a lead, and for a lead of another organization", async () => {
    const noLead = await runWorkflow(scoreWorkflow, { organizationId: "org1" });
    expect(noLead.ok).toBe(false);
    expect(noLead.error).toMatch(/requires a lead/);

    db.lead.findFirst.mockResolvedValue(null);
    const foreign = await runWorkflow(scoreWorkflow, { organizationId: "org1", leadId: "other" });
    expect(foreign.ok).toBe(false);
    expect(foreign.error).toMatch(/lead not found/);
    expect(scoreAndSaveLead).not.toHaveBeenCalled();
  });
});
