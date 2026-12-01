import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  monitor: { findMany: vi.fn(), groupBy: vi.fn() },
  incident: { findMany: vi.fn() },
  gscProperty: { findMany: vi.fn() },
  ga4Property: { findMany: vi.fn() },
  auditLog: { findFirst: vi.fn(), create: vi.fn() },
  founderAlert: { create: vi.fn() },
  workflow: { update: vi.fn() },
  automationLog: { create: vi.fn() },
  $transaction: vi.fn(),
}));
const notify = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/notifications/dispatch", () => ({ notify }));

import { buildSiteDigest, digestDue, splitIncidentTitle } from "@/lib/monitoring/digest";
import { DIGEST_ACTION, sendDailyDigest } from "@/lib/monitoring/daily-digest";
import { runWorkflow } from "@/lib/automations/engine";

const d = (iso: string) => new Date(iso);
const now = d("2026-12-01T08:00:00Z");
const checks = { passing: 129, failing: 15, unmeasured: 0, neverRun: 0 };

describe("daily site report text", () => {
  it("lists every open issue under its site, critical first, with how long it has been open", () => {
    const r = buildSiteDigest({
      now,
      checks,
      syncProblems: [],
      incidents: [
        { title: "Big Bend Gutters — Security headers: Missing HSTS", severity: "WARNING", firstSeenAt: d("2026-11-16T20:00:00Z") },
        { title: "Big Bend Gutters — Uptime: HTTP 503", severity: "CRITICAL", firstSeenAt: d("2026-12-01T07:45:00Z") },
        { title: "Polar Insulation — Page speed & Core Web Vitals: LCP 9.7s", severity: "WARNING", firstSeenAt: d("2026-11-30T07:00:00Z") },
      ],
    });
    expect(r.title).toBe("3 open issues on 2 sites (1 critical)");
    expect(r.severity).toBe("critical");
    const lines = r.body.split("\n");
    expect(lines[0]).toBe("Checks: 129 of 144 passing, 15 failing.");
    expect(lines.slice(2)).toEqual([
      "Big Bend Gutters:",
      "- CRITICAL Uptime: HTTP 503 (open today)",
      "- Security headers: Missing HSTS (open 14 days)",
      "Polar Insulation:",
      "- Page speed & Core Web Vitals: LCP 9.7s (open 1 day)",
    ]);
  });

  it("says so plainly when nothing is open, and still reports the checks", () => {
    const r = buildSiteDigest({ now, checks: { passing: 144, failing: 0, unmeasured: 0, neverRun: 0 }, syncProblems: [], incidents: [] });
    expect(r.title).toBe("no open issues on any site");
    expect(r.severity).toBe("info");
    expect(r.body).toBe("Checks: 144 of 144 passing.");
  });

  it("names data sources that are not syncing and checks that could not be measured", () => {
    const r = buildSiteDigest({
      now,
      checks: { passing: 10, failing: 0, unmeasured: 2, neverRun: 1 },
      syncProblems: ["Search Console https://a.example/ (needs_reauth)"],
      incidents: [],
    });
    expect(r.body).toContain("Checks: 10 of 13 passing, 2 could not be measured, 1 not run yet.");
    expect(r.body).toContain("Data not syncing:\n- Search Console https://a.example/ (needs_reauth)");
  });

  it("stays inside one Telegram message however many issues are open", () => {
    const incidents = Array.from({ length: 120 }, (_, i) => ({
      title: `Site ${i} — Security headers: ${"x".repeat(400)}`,
      severity: "WARNING",
      firstSeenAt: d("2026-11-20T00:00:00Z"),
    }));
    const r = buildSiteDigest({ now, checks, syncProblems: [], incidents });
    expect(r.body.length).toBeLessThan(3400);
    expect(r.body).toContain("more lines. Open Monitoring for the full list.");

    // Worst case: one site, so every line is a long issue line.
    const oneSite = incidents.map((i) => ({ ...i, title: i.title.replace(/^Site \d+/, "One Site") }));
    const single = buildSiteDigest({ now, checks, syncProblems: [], incidents: oneSite });
    expect(single.body.length).toBeLessThan(3400);
    expect(single.body).toContain("more lines. Open Monitoring for the full list.");
  });

  it("keeps a title without a site separator whole", () => {
    expect(splitIncidentTitle("Something odd")).toEqual(["Something odd", ""]);
  });
});

describe("daily site report timing", () => {
  it("goes out once a day, from 04:00 UTC", () => {
    expect(digestDue(d("2026-12-01T03:59:00Z"), null)).toBe(false);
    expect(digestDue(d("2026-12-01T04:00:00Z"), null)).toBe(true);
    expect(digestDue(d("2026-12-01T04:00:00Z"), d("2026-11-30T04:00:05Z"))).toBe(true);
    expect(digestDue(d("2026-12-01T23:45:00Z"), d("2026-12-01T04:00:05Z"))).toBe(false);
  });
});

describe("sending the daily site report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.monitor.findMany.mockResolvedValue([{ organizationId: "org1" }]);
    db.monitor.groupBy.mockResolvedValue([{ lastStatus: "ok", _count: 129 }, { lastStatus: "fail", _count: 15 }]);
    db.incident.findMany.mockResolvedValue([
      { title: "Big Bend Gutters — Security headers: Missing HSTS", severity: "WARNING", firstSeenAt: d("2026-11-16T20:00:00Z") },
    ]);
    db.gscProperty.findMany.mockResolvedValue([{ siteUrl: "https://a.example/", syncState: "ok", lastSyncAt: d("2026-12-01T00:00:00Z") }]);
    db.ga4Property.findMany.mockResolvedValue([{ displayName: "A", syncState: "error", lastSyncAt: d("2026-12-01T00:00:00Z") }]);
    db.auditLog.findFirst.mockResolvedValue(null);
    db.auditLog.create.mockResolvedValue({});
    notify.mockResolvedValue([]);
  });

  it("sends one report with the open issues and marks the day first", async () => {
    expect(await sendDailyDigest(now)).toEqual({ sent: 1 });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: { organizationId: "org1", action: DIGEST_ACTION, entity: "Organization", entityId: "org1", meta: { open: 1 } },
    });
    const sent = notify.mock.calls[0]![0];
    expect(sent.event).toBe("site_digest");
    expect(sent.title).toBe("1 open issue on 1 site");
    expect(sent.body).toContain("Checks: 129 of 144 passing, 15 failing.");
    expect(sent.body).toContain("- Security headers: Missing HSTS (open 14 days)");
    expect(sent.body).toContain("Data not syncing:\n- Analytics A (error)");
    expect(db.auditLog.create.mock.invocationCallOrder[0]!).toBeLessThan(notify.mock.invocationCallOrder[0]!);
  });

  it("does not send twice on the same day", async () => {
    db.auditLog.findFirst.mockResolvedValue({ createdAt: d("2026-12-01T04:00:03Z") });
    expect(await sendDailyDigest(now)).toEqual({ sent: 0 });
    expect(notify).not.toHaveBeenCalled();
  });

  it("looks nothing up before the sending hour", async () => {
    expect(await sendDailyDigest(d("2026-12-01T02:00:00Z"))).toEqual({ sent: 0 });
    expect(db.monitor.findMany).not.toHaveBeenCalled();
  });

  it("does not send when the day cannot be marked, so a fault cannot turn into a message every 15 minutes", async () => {
    db.auditLog.create.mockRejectedValue(new Error("db down"));
    expect(await sendDailyDigest(now)).toEqual({ sent: 0 });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("an alert made by a workflow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.$transaction.mockResolvedValue([]);
    db.automationLog.create.mockResolvedValue({});
    db.auditLog.create.mockResolvedValue({});
    db.founderAlert.create.mockResolvedValue({ id: "al1" });
    notify.mockResolvedValue([]);
  });
  const wf = {
    id: "wf1",
    name: "New lead: review alert",
    organizationId: "org1",
    actions: [{ type: "create_alert", config: { title: "New lead to review", body: "Open Leads and check it.", severity: "info" } }],
  };

  it("is stored and also sent to the alert channels, naming who it is about", async () => {
    const r = await runWorkflow(wf, { organizationId: "org1", leadId: "l1", payload: { businessName: "Acme Fencing" } });
    expect(r.ok).toBe(true);
    expect(db.founderAlert.create.mock.calls[0]![0].data.body).toBe("Open Leads and check it.\nAbout: Acme Fencing");
    expect(notify).toHaveBeenCalledWith({
      organizationId: "org1",
      event: "workflow_alert",
      title: "New lead to review",
      body: "Open Leads and check it.\nAbout: Acme Fencing",
      severity: "info",
      path: "/dashboard",
    });
  });

  it("still succeeds when the channels cannot be reached", async () => {
    notify.mockRejectedValue(new Error("telegram down"));
    const r = await runWorkflow(wf, { organizationId: "org1" });
    expect(r.ok).toBe(true);
    expect(db.founderAlert.create).toHaveBeenCalledTimes(1);
  });
});
