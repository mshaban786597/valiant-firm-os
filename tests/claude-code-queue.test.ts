import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/audit", () => ({ writeAuditLog: vi.fn() }));

import { CONNECTED_FOR_DAYS, claudeCodeStatus, queueCounts, sortQueue } from "@/lib/agents/claude-code";
import { authorizeChange } from "@/lib/changes/lifecycle";

const now = new Date("2026-12-07T09:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 3_600_000);

const issue = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Big Bend Gutters — Security headers: Missing HSTS (${id})`,
  severity: "WARNING",
  firstSeenAt: daysAgo(9),
  evidence: null,
  monitor: { target: "https://bigbendgutters.com", name: "Big Bend Gutters — Security headers", kind: "SECURITY", type: "CUSTOM" },
  task: { description: "Investigate.\n\nSite Technician: the headers are not set in .htaccess." },
  lastResult: "Missing HSTS; Missing X-Frame-Options",
  ...over,
});

const proposal = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Add security headers (${id})`,
  body: "Adds four headers in .htaccess.",
  payload: { site: "bigbendgutters.com", filesInScope: [".htaccess"] },
  status: "PENDING" as const,
  incidentId: "i1" as string | null,
  decidedAt: null as Date | null,
  decisionNote: null as string | null,
  expiresAt: new Date(now.getTime() + 10 * 24 * 3_600_000) as Date | null,
  executionStatus: "not_started",
  verificationStatus: "pending",
  outcome: null as string | null,
  createdAt: daysAgo(1),
  ...over,
});

describe("Claude Code: is it connected", () => {
  it("is not connected until it has come for its work once", () => {
    const s = claudeCodeStatus(null, now);
    expect(s).toMatchObject({ connected: false, label: "Not connected yet", variant: "neutral" });
    expect(s.servedBy).toContain("Nobody yet");
  });

  it("is connected for two weeks after its last visit, and says when that was", () => {
    expect(claudeCodeStatus(daysAgo(2), now)).toMatchObject({ connected: true, label: "Connected · last worked 2026-12-05", variant: "success" });
    expect(claudeCodeStatus(daysAgo(CONNECTED_FOR_DAYS), now).connected).toBe(true);
  });

  it("stops counting as connected when it has not come for longer than that", () => {
    expect(claudeCodeStatus(daysAgo(CONNECTED_FOR_DAYS + 1), now)).toMatchObject({ connected: false, label: "Not seen since 2026-11-22", variant: "warning" });
  });
});

describe("Claude Code: the website fix queue", () => {
  it("offers an open issue for a proposal only while it has none alive", () => {
    const q = sortQueue([issue("i1"), issue("i2")], [proposal("a1")], daysAgo(1), now);
    expect(q.toPlan.map((i) => i.incidentId)).toEqual(["i2"]);
    expect(q.waitingForApproval.map((p) => p.approvalId)).toEqual(["a1"]);
    expect(q.toApply).toEqual([]);
    expect(q.toPlan[0]).toMatchObject({ site: "https://bigbendgutters.com", check: "SECURITY", openSince: "2026-11-28", lastResult: "Missing HSTS; Missing X-Frame-Options" });
    expect(q.toPlan[0]!.taskNote).toContain("Site Technician");
    expect(queueCounts(q)).toEqual({ toPlan: 1, waitingForApproval: 1, toApply: 0, toVerify: 0 });
  });

  it("hands over a change only when it is approved and the approval has not run out", () => {
    const approved = proposal("a1", { status: "APPROVED", decidedAt: daysAgo(0) });
    const lapsed = proposal("a2", { status: "APPROVED", decidedAt: daysAgo(20), incidentId: "i2", expiresAt: daysAgo(3) });
    const q = sortQueue([issue("i1"), issue("i2")], [approved, lapsed], null, now);
    expect(q.toApply.map((p) => p.approvalId)).toEqual(["a1"]);
    expect(q.toApply[0]!.scope).toEqual({ site: "bigbendgutters.com", filesInScope: [".htaccess"] });
    expect(q.expired.map((p) => p.approvalId)).toEqual(["a2"]);
    // The lapsed one needs a new proposal, and the new one is told why.
    expect(q.toPlan.map((i) => i.incidentId)).toEqual(["i2"]);
    expect(q.toPlan[0]!.earlier).toEqual([{ title: "Add security headers (a2)", status: "approval ran out before the change was made", note: null }]);
    // The same rule the recording step enforces.
    expect(authorizeChange({ kind: "fix", status: "APPROVED", expiresAt: approved.expiresAt }, now).ok).toBe(true);
    expect(authorizeChange({ kind: "fix", status: "APPROVED", expiresAt: lapsed.expiresAt }, now)).toEqual({ ok: false, reason: "expired" });
    expect(authorizeChange({ kind: "fix", status: "PENDING", expiresAt: approved.expiresAt }, now)).toEqual({ ok: false, reason: "pending" });
  });

  it("keeps a change on the list until its check passes", () => {
    const done = proposal("a1", { status: "APPROVED", executionStatus: "executed", verificationStatus: "pending" });
    const failed = proposal("a2", { status: "APPROVED", executionStatus: "executed", verificationStatus: "failed", incidentId: "i2" });
    const passed = proposal("a3", { status: "APPROVED", executionStatus: "executed", verificationStatus: "passed", incidentId: "i3" });
    const q = sortQueue([issue("i1"), issue("i2")], [done, failed, passed], null, now);
    expect(q.toVerify.map((p) => p.approvalId).sort()).toEqual(["a1", "a2"]);
    expect(q.toPlan).toEqual([]);
    expect(q.toApply).toEqual([]);
  });

  it("tries again a change that could not be made, and leaves a rejected one for a different proposal", () => {
    const couldNot = proposal("a1", { status: "APPROVED", executionStatus: "failed", outcome: "Execution failed: file not found" });
    const rejected = proposal("a2", { status: "REJECTED", incidentId: "i2", decisionNote: "Do not touch .htaccess on this site" });
    const undone = proposal("a3", { status: "APPROVED", executionStatus: "rolled_back", incidentId: "i3", outcome: "Rolled back: the page broke" });
    const q = sortQueue([issue("i1"), issue("i2"), issue("i3")], [couldNot, rejected, undone], null, now);
    expect(q.toApply.map((p) => p.approvalId)).toEqual(["a1"]);
    expect(q.toPlan.map((i) => i.incidentId)).toEqual(["i2", "i3"]);
    expect(q.toPlan[0]!.earlier).toEqual([{ title: "Add security headers (a2)", status: "rejected", note: "Do not touch .htaccess on this site" }]);
    expect(q.toPlan[1]!.earlier[0]).toMatchObject({ status: "rolled back", note: "Rolled back: the page broke" });
  });

  it("takes a fix the owner wrote by hand, which has no issue and no end date", () => {
    const byHand = proposal("a9", { status: "APPROVED", incidentId: null, expiresAt: null, title: "Change the phone number in the footer" });
    const q = sortQueue([], [byHand], null, now);
    expect(q.toApply.map((p) => p.title)).toEqual(["Change the phone number in the footer"]);
  });
});
