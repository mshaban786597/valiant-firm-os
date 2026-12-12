import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  agentComputer: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  incident: { findMany: vi.fn() },
  approvalRequest: { findMany: vi.fn() },
  auditLog: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  task: { findMany: vi.fn() },
  monitorCheck: { findMany: vi.fn() },
}));
const changes = vi.hoisted(() => ({ proposeChange: vi.fn(), executeChange: vi.fn(), rollbackChange: vi.fn() }));
const recheck = vi.hoisted(() => ({ verifyByRecheck: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/changes/lifecycle", () => changes);
vi.mock("@/lib/changes/recheck", () => recheck);

import { GET as readQueue } from "@/app/api/claude-code/queue/route";
import { POST as propose } from "@/app/api/claude-code/propose/route";
import { POST as change } from "@/app/api/claude-code/change/route";
import { mergeComputers } from "@/lib/agents/claude-code";
import { fileProposal, recordStage, remoteRules } from "@/lib/agents/claude-code-work";
import { KEY_PREFIX, bearerKey, cleanComputerName, hashKey, newKey, requireComputer } from "@/lib/agents/computer-keys";
import { connectMessage } from "@/components/automation/connect-computer";

const now = new Date("2026-12-07T09:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 3_600_000);
const { key, hash } = newKey();
const computer = { id: "pc1", organizationId: "org1", name: "DESKTOP-UP5A59L", agent: "claude-code", revokedAt: null };
let caller = 0;
/** Each request comes from its own address, so the wrong-code limit of one test does not reach the next. */
const request = (path: string, code: string | null, body?: unknown, ip = `10.0.0.${++caller}`) =>
  new Request(`https://app.example.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-forwarded-for": ip, ...(code ? { authorization: `Bearer ${code}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const issue = { id: "incident-0001", title: "Big Bend Gutters — Security headers: Missing HSTS", severity: "WARNING", firstSeenAt: daysAgo(9), evidence: null, taskId: null, monitorId: "m1", monitor: { target: "https://bigbendgutters.com", name: "Security headers", kind: "SECURITY", type: "CUSTOM" } };
const proposal = {
  incidentId: "incident-0001",
  title: "Big Bend Gutters: add the two missing security headers",
  summary: "Adds HSTS and X-Frame-Options in .htaccess.",
  scope: { site: "bigbendgutters.com", environment: "production" as const, artifactVersion: ".htaccess as read on 2026-12-07", expectedBehavior: "Both headers are sent on every page.", testResults: "Not applied yet.", rollbackPath: "Put the saved copy of .htaccess back.", filesInScope: [".htaccess"] },
};

beforeEach(() => {
  for (const table of Object.values(db)) for (const fn of Object.values(table)) fn.mockReset();
  for (const fn of [...Object.values(changes), ...Object.values(recheck)]) fn.mockReset();
  db.agentComputer.findUnique.mockImplementation(async ({ where }: { where: { keyHash: string } }) => (where.keyHash === hash ? computer : null));
  db.incident.findMany.mockResolvedValue([issue]);
  db.approvalRequest.findMany.mockResolvedValue([]);
  db.auditLog.findFirst.mockResolvedValue(null);
  db.task.findMany.mockResolvedValue([]);
  db.monitorCheck.findMany.mockResolvedValue([]);
  changes.proposeChange.mockResolvedValue({ id: "approval-0001" });
});

describe("a computer's connection code", () => {
  it("is long, random and kept only as a hash", () => {
    const other = newKey();
    expect(key.startsWith(KEY_PREFIX)).toBe(true);
    expect(key.length).toBeGreaterThan(40);
    expect(other.key).not.toBe(key);
    expect(hash).toBe(hashKey(key));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(key.slice(KEY_PREFIX.length, 20));
  });

  it("is read only from a proper Authorization header", () => {
    expect(bearerKey(`Bearer ${key}`)).toBe(key);
    expect(bearerKey(key)).toBeNull();
    expect(bearerKey("Bearer vfcc_short")).toBeNull();
    expect(bearerKey("Bearer sk-something-else-entirely-0000000000000000")).toBeNull();
    expect(bearerKey(null)).toBeNull();
    expect(cleanComputerName("  DESKTOP-UP5A59L <script> ")).toBe("DESKTOP-UP5A59L script");
  });

  it("lets the computer in, and notes when it was last seen", async () => {
    const r = await requireComputer(request("/api/claude-code/queue", key), now);
    expect(r).toEqual({ ok: true, organizationId: "org1", computerId: "pc1", name: "DESKTOP-UP5A59L" });
    expect(db.agentComputer.findUnique.mock.calls[0]![0].where).toEqual({ keyHash: hash });
    expect(db.agentComputer.update).toHaveBeenCalledWith({ where: { id: "pc1" }, data: { lastSeenAt: now } });
  });

  it("refuses no code, a wrong code and a removed computer", async () => {
    for (const code of [null, newKey().key]) {
      const r = await requireComputer(request("/api/claude-code/queue", code), now);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.response.status).toBe(401);
    }
    db.agentComputer.findUnique.mockResolvedValue({ ...computer, revokedAt: daysAgo(1) });
    const removed = await requireComputer(request("/api/claude-code/queue", key), now);
    expect(removed.ok).toBe(false);
    expect(db.agentComputer.update).not.toHaveBeenCalled();
  });

  it("stops answering an address that keeps sending wrong codes", async () => {
    let last = 0;
    for (let i = 0; i < 22; i++) {
      const r = await requireComputer(request("/api/claude-code/queue", newKey().key, undefined, "203.0.113.9"), now);
      if (!r.ok) last = r.response.status;
    }
    expect(last).toBe(429);
    // Even the right code waits out the ten minutes from that address; another address is not affected.
    expect((await requireComputer(request("/api/claude-code/queue", key, undefined, "203.0.113.9"), now)).ok).toBe(false);
    expect((await requireComputer(request("/api/claude-code/queue", key), now)).ok).toBe(true);
    expect((await requireComputer(request("/api/claude-code/queue", key, undefined, "203.0.113.9"), new Date(now.getTime() + 11 * 60_000))).ok).toBe(true);
  });
});

describe("the computers on the Claude Code card", () => {
  it("lists each computer once, connected ones first, with the day it last worked", () => {
    const rows = mergeComputers(
      [
        { id: "pc1", name: "DESKTOP-UP5A59L", createdAt: daysAgo(0) },
        { id: "pc2", name: "OFFICE-PC", createdAt: daysAgo(40) },
      ],
      [
        { computer: "DESKTOP-FURRUTC", at: daysAgo(1) },
        { computer: "DESKTOP-FURRUTC", at: daysAgo(3) },
        { computer: "office-pc", at: daysAgo(30) },
      ],
      now,
    );
    expect(rows).toEqual([
      // Works from the repository itself: no connection code, so nothing to remove.
      { id: null, name: "DESKTOP-FURRUTC", lastWorked: "2026-12-06", addedOn: null, connected: true },
      { id: "pc2", name: "OFFICE-PC", lastWorked: "2026-11-07", addedOn: "2026-10-28", connected: false },
      // A code was made, but Claude Code on it has not come yet: it is not shown as connected.
      { id: "pc1", name: "DESKTOP-UP5A59L", lastWorked: null, addedOn: "2026-12-07", connected: false },
    ]);
    expect(mergeComputers([], [], now)).toEqual([]);

    // A computer the owner removed no longer shows, unless it has worked again since.
    const seen = [{ computer: "OLD-PC", at: daysAgo(5) }];
    expect(mergeComputers([], seen, now, [{ name: "old-pc", at: daysAgo(2) }])).toEqual([]);
    expect(mergeComputers([], seen, now, [{ name: "OLD-PC", at: daysAgo(9) }]).map((c) => c.name)).toEqual(["OLD-PC"]);
  });

  it("gives the owner one message to paste, with the code and what to do with it", () => {
    const m = connectMessage("https://app.valiantfirm.net", "DESKTOP-UP5A59L", key);
    expect(m).toContain(`Connection code: ${key}`);
    expect(m).toContain("GET https://app.valiantfirm.net/api/claude-code/queue");
    expect(m).toContain("Do not change any website now.");
    expect(m).toContain("Never print the code");
  });
});

describe("what a connected computer can do", () => {
  it("reads its rules and the queue, and that visit is what shows it as connected", async () => {
    const res = await readQueue(request("/api/claude-code/queue", key));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.computer).toBe("DESKTOP-UP5A59L");
    expect(body.queue.toPlan.map((i: { incidentId: string }) => i.incidentId)).toEqual(["incident-0001"]);
    expect(body.rules).toContain("No change to any website without an approved proposal");
    expect(body.rules).toContain("/api/claude-code/propose");
    expect(JSON.stringify(body)).not.toContain(key);
    expect(db.incident.findMany.mock.calls[0]![0].where.organizationId).toBe("org1");
    expect(db.auditLog.create.mock.calls[0]![0].data).toMatchObject({ organizationId: "org1", action: "claude_code.checkin", meta: { note: "read the queue", computer: "DESKTOP-UP5A59L" } });
  });

  it("gets nothing without its code", async () => {
    for (const res of [await readQueue(request("/api/claude-code/queue", null)), await propose(request("/api/claude-code/propose", null, proposal)), await change(request("/api/claude-code/change", newKey().key, { approvalId: "approval-0001", stage: "executed", note: "Added two headers in .htaccess." }))]) {
      expect(res.status).toBe(401);
      expect(JSON.stringify(await res.json())).not.toContain("toPlan");
    }
    expect(db.incident.findMany).not.toHaveBeenCalled();
    expect(changes.proposeChange).not.toHaveBeenCalled();
    expect(changes.executeChange).not.toHaveBeenCalled();
  });

  it("files a proposal that waits for the owner, only for an issue that has none", async () => {
    const res = await propose(request("/api/claude-code/propose", key, proposal));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, approvalId: "approval-0001", message: expect.stringContaining("Nothing was changed") });
    expect(changes.proposeChange.mock.calls[0]![0]).toMatchObject({ organizationId: "org1", incidentId: "incident-0001", isDemo: false, summary: expect.stringContaining("Proposed by Claude Code on DESKTOP-UP5A59L") });

    expect((await propose(request("/api/claude-code/propose", key, { ...proposal, scope: { ...proposal.scope, filesInScope: [] } }))).status).toBe(400);
    expect(await fileProposal("org1", { ...proposal, incidentId: "incident-9999" }, "DESKTOP-UP5A59L")).toMatchObject({ ok: false, message: expect.stringContaining("not waiting for a proposal") });
    expect(changes.proposeChange).toHaveBeenCalledTimes(1);
  });

  it("records a change through the same gate as everything else: refused without a valid approval", async () => {
    changes.executeChange.mockResolvedValue({ ok: false, reason: "not_approved", message: "This change is not approved." });
    const refused = await change(request("/api/claude-code/change", key, { approvalId: "approval-0001", stage: "executed", note: "Added two headers in .htaccess." }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, reason: "not_approved" });
    const call = changes.executeChange.mock.calls[0]![0];
    expect(call).toMatchObject({ organizationId: "org1", approvalId: "approval-0001" });
    expect(await call.worker({})).toEqual({ ok: true, detail: "Claude Code on DESKTOP-UP5A59L: Added two headers in .htaccess." });

    // A sentence is needed; a stage that does not exist is refused.
    expect(await recordStage("org1", "approval-0001", "executed", "done", "DESKTOP-UP5A59L")).toMatchObject({ ok: false, reason: "note" });
    expect((await change(request("/api/claude-code/change", key, { approvalId: "approval-0001", stage: "approve" }))).status).toBe(400);
    expect(changes.executeChange).toHaveBeenCalledTimes(1);

    // "failed" is recorded through the worker as not done; "verify" re-runs the check.
    changes.executeChange.mockResolvedValue({ ok: false, message: "Recorded as failed." });
    await recordStage("org1", "approval-0001", "failed", "The file is not in the scope.", null);
    expect(await changes.executeChange.mock.calls[1]![0].worker({})).toEqual({ ok: false, detail: "Claude Code: The file is not in the scope." });
    recheck.verifyByRecheck.mockResolvedValue({ ok: true, message: "The check passes now.", status: 200 });
    expect(await recordStage("org1", "approval-0001", "verify", "", "DESKTOP-UP5A59L")).toEqual({ ok: true, message: "The check passes now." });
    changes.rollbackChange.mockResolvedValue({ ok: true, message: "Rolled back." });
    expect(await recordStage("org1", "approval-0001", "rolledback", "The check failed after the change.", "DESKTOP-UP5A59L")).toMatchObject({ ok: true });
  });

  it("is told the rules in full, with the tool's own address", () => {
    const rules = remoteRules("https://app.valiantfirm.net", "DESKTOP-UP5A59L");
    for (const part of ["DESKTOP-UP5A59L", "https://app.valiantfirm.net/api/claude-code/change", "Only the files the proposal names", "Never DNS, email, databases, deletions", "Roman Urdu", "Hostinger connection"]) expect(rules).toContain(part);
  });
});
