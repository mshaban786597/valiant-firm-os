import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  client: { findFirst: vi.fn(), findMany: vi.fn() },
  report: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  ga4Property: { findMany: vi.fn() },
  gscProperty: { findMany: vi.fn() },
  task: { count: vi.fn() },
  incident: { count: vi.fn() },
  contentItem: { count: vi.fn() },
}));
const google = vi.hoisted(() => ({ getGoogleAccessToken: vi.fn() }));
const ga4 = vi.hoisted(() => ({ ga4RunReport: vi.fn() }));
const gsc = vi.hoisted(() => ({ gscQuery: vi.fn() }));
const notify = vi.hoisted(() => vi.fn());
const summarizeReport = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/integrations/google-auth", () => google);
vi.mock("@/lib/integrations/ga4", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/ga4")>()), ga4RunReport: ga4.ga4RunReport }));
vi.mock("@/lib/integrations/gsc", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/gsc")>()), gscQuery: gsc.gscQuery }));
vi.mock("@/lib/notifications/dispatch", () => ({ notify }));
vi.mock("@/lib/report-scheduler", () => ({ summarizeReport }));

import { draftMonthlyReport, monthBounds, organicFromChannels, previousPeriod } from "@/lib/reports/monthly-draft";
import { draftDueMonthlyReports, draftingOpen } from "@/lib/reports/draft-due";

const d = (iso: string) => new Date(iso);
// GA4 metric order: sessions, totalUsers, newUsers, keyEvents, ...
const channel = (name: string, sessions: number, keyEvents = 0) => ({ dims: [name], values: [sessions, 0, 0, keyEvents, 0, 0, 0] });
const input = { organizationId: "org1", clientId: "c1", period: "2026-11" };
const now = d("2026-12-03T09:00:00Z");

describe("month arithmetic", () => {
  it("names the first and last day of a calendar month", () => {
    const b = monthBounds("2026-11")!;
    expect([b.startDate, b.endDate]).toEqual(["2026-11-01", "2026-11-30"]);
    expect(b.endExclusive.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(monthBounds("2028-02")!.endDate).toBe("2028-02-29");
    expect(monthBounds("2026-12")!.endDate).toBe("2026-12-31");
  });
  it("rejects text that is not a month", () => {
    expect(monthBounds("November 2026")).toBeNull();
    expect(monthBounds("2026-13")).toBeNull();
  });
  it("finds the month before, across a year end", () => {
    expect(previousPeriod(d("2026-12-03T00:00:00Z"))).toBe("2026-11");
    expect(previousPeriod(d("2027-01-03T00:00:00Z"))).toBe("2026-12");
  });
});

describe("organic sessions from the channel breakdown", () => {
  it("reads the Organic Search row", () => {
    expect(organicFromChannels([channel("Direct", 71), channel("Organic Search", 23, 4)])).toEqual({ sessions: 23, keyEvents: 4 });
  });
  it("no organic row in an answered report is a real zero", () => {
    expect(organicFromChannels([channel("Direct", 74)])).toEqual({ sessions: 0, keyEvents: 0 });
    expect(organicFromChannels([])).toEqual({ sessions: 0, keyEvents: 0 });
  });
});

describe("drafting one client's monthly report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.client.findFirst.mockResolvedValue({ id: "c1", businessName: "Big Bend Gutters", isDemo: false });
    db.report.findFirst.mockResolvedValue(null);
    db.report.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "r1", ...data }));
    db.ga4Property.findMany.mockResolvedValue([
      { propertyId: "111", displayName: "Site A" },
      { propertyId: "222", displayName: "Site B" },
    ]);
    db.gscProperty.findMany.mockResolvedValue([{ siteUrl: "https://a.example/", searchType: "web" }]);
    db.task.count.mockResolvedValue(3);
    db.incident.count.mockResolvedValue(2);
    db.contentItem.count.mockResolvedValue(0);
    google.getGoogleAccessToken.mockResolvedValue({ ok: true, token: "t" });
    ga4.ga4RunReport.mockReset().mockResolvedValueOnce({ ok: true, data: [channel("Organic Search", 23)] }).mockResolvedValueOnce({ ok: true, data: [channel("Direct", 9), channel("Organic Search", 4)] });
    gsc.gscQuery.mockResolvedValue({ ok: true, data: [{ key: "total", clicks: 6, impressions: 760 }] });
  });

  it("adds the client's properties together and keeps the sources as evidence", async () => {
    const r = await draftMonthlyReport(input, { now });
    expect(r).toMatchObject({ created: true, reportId: "r1", clientName: "Big Bend Gutters", organicSessions: 27 });
    const data = db.report.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ month: "2026-11", kind: "monthly", status: "Draft", organicSessions: 27, tasksCompleted: 3, issuesFixed: 2, contentPublished: 0 });
    expect(data.organicLeads).toBeUndefined();
    expect(data.evidence.analytics).toEqual([
      { property: "Site A", organicSessions: 23, organicKeyEvents: 0 },
      { property: "Site B", organicSessions: 4, organicKeyEvents: 0 },
    ]);
    expect(data.evidence.searchConsole).toEqual([{ site: "https://a.example/", clicks: 6, impressions: 760 }]);
    expect(ga4.ga4RunReport.mock.calls[0]![2]).toMatchObject({ startDate: "2026-11-01", endDate: "2026-11-30", dimension: "sessionDefaultChannelGroup" });
  });

  it("makes nothing when the month already has a report", async () => {
    db.report.findFirst.mockResolvedValue({ id: "old" });
    expect(await draftMonthlyReport(input, { now })).toEqual({ created: false, reason: "a 2026-11 report already exists" });
    expect(db.report.create).not.toHaveBeenCalled();
  });

  it("makes nothing for a month that is not over", async () => {
    const r = await draftMonthlyReport({ ...input, period: "2026-12" }, { now });
    expect(r).toEqual({ created: false, reason: "2026-12 is not over yet" });
  });

  it("when Google gives no answer it saves nothing and asks to be tried again", async () => {
    ga4.ga4RunReport.mockReset().mockResolvedValue({ ok: false, state: "error", detail: "No response from Google Analytics" });
    const r = await draftMonthlyReport(input, { now });
    expect(r).toEqual({ created: false, retry: true, reason: "Analytics gave no answer for Site A" });
    expect(db.report.create).not.toHaveBeenCalled();
  });

  it("on the last attempt it saves the draft with the number empty and says why, never a partial total", async () => {
    ga4.ga4RunReport.mockReset().mockResolvedValueOnce({ ok: true, data: [channel("Organic Search", 23)] }).mockResolvedValueOnce({ ok: false, state: "error", detail: "No response from Google Analytics" });
    const r = await draftMonthlyReport(input, { now, finalAttempt: true });
    expect(r).toMatchObject({ created: true, organicSessions: null });
    const data = db.report.create.mock.calls[0]![0].data;
    expect(data.organicSessions).toBeNull();
    expect(data.evidence.notes.join(" ")).toContain("Analytics could not be read for Site B");
  });

  it("a refused read (no access) is saved at once with the reason", async () => {
    ga4.ga4RunReport.mockReset().mockResolvedValue({ ok: false, state: "forbidden", detail: "HTTP 403" });
    const r = await draftMonthlyReport(input, { now });
    expect(r).toMatchObject({ created: true, organicSessions: null });
  });

  it("with no Analytics property the number is empty, not zero", async () => {
    db.ga4Property.findMany.mockResolvedValue([]);
    const r = await draftMonthlyReport(input, { now });
    expect(r).toMatchObject({ created: true, organicSessions: null });
    expect(db.report.create.mock.calls[0]![0].data.evidence.notes[0]).toBe("Organic sessions: no Analytics property is linked to this client.");
  });
});

describe("drafting on the scheduler tick", () => {
  const client = (id: string) => ({ id, organizationId: "org1", createdAt: d("2026-11-17T00:00:00Z") });
  beforeEach(() => {
    vi.clearAllMocks();
    db.client.findMany.mockResolvedValue([client("c1"), client("c2")]);
    db.client.findFirst.mockResolvedValue({ id: "c1", businessName: "Big Bend Gutters", isDemo: false });
    db.report.findMany.mockResolvedValue([]);
    db.report.findFirst.mockResolvedValue(null);
    db.report.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "r1", ...data }));
    db.report.findUnique.mockResolvedValue({ id: "r1", client: { businessName: "Big Bend Gutters" } });
    db.ga4Property.findMany.mockResolvedValue([{ propertyId: "111", displayName: "Site A" }]);
    db.gscProperty.findMany.mockResolvedValue([]);
    db.task.count.mockResolvedValue(0);
    db.incident.count.mockResolvedValue(0);
    db.contentItem.count.mockResolvedValue(0);
    google.getGoogleAccessToken.mockResolvedValue({ ok: true, token: "t" });
    ga4.ga4RunReport.mockReset().mockResolvedValue({ ok: true, data: [channel("Organic Search", 23)] });
    notify.mockResolvedValue([]);
    summarizeReport.mockResolvedValue("anthropic");
  });

  it("waits until the 3rd, when last month's numbers are complete", async () => {
    expect(draftingOpen(d("2026-12-01T00:00:00Z"))).toBe(false);
    expect(draftingOpen(d("2026-12-03T00:00:00Z"))).toBe(true);
    expect(await draftDueMonthlyReports(d("2026-12-02T23:45:00Z"))).toEqual({ drafted: 0, waiting: 0 });
    expect(db.client.findMany).not.toHaveBeenCalled();
  });

  it("drafts one client per tick, writes its summary and announces it", async () => {
    expect(await draftDueMonthlyReports(now)).toEqual({ drafted: 1, waiting: 1 });
    expect(db.report.create).toHaveBeenCalledTimes(1);
    expect(summarizeReport).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toMatchObject({ event: "report_ready", title: "Big Bend Gutters, 2026-11 (draft)", path: "/reports" });
    expect(notify.mock.calls[0]![0].body).toContain("Organic sessions: 23.");
  });

  it("skips clients that already have the month's report", async () => {
    db.report.findMany.mockResolvedValue([
      { clientId: "c1", month: "2026-11", createdAt: d("2026-12-03T08:00:00Z") },
      { clientId: "c2", month: "2026-11", createdAt: d("2026-12-03T08:15:00Z") },
    ]);
    expect(await draftDueMonthlyReports(now)).toEqual({ drafted: 0, waiting: 0 });
    expect(db.report.create).not.toHaveBeenCalled();
  });

  it("when Google gives no answer nothing is saved or announced, and the client is still waiting", async () => {
    ga4.ga4RunReport.mockResolvedValue({ ok: false, state: "error", detail: "No response from Google Analytics" });
    expect(await draftDueMonthlyReports(now)).toEqual({ drafted: 0, waiting: 2 });
    expect(db.report.create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("from the 7th it stops waiting for Google and saves the draft with the number empty", async () => {
    ga4.ga4RunReport.mockResolvedValue({ ok: false, state: "error", detail: "No response from Google Analytics" });
    expect(await draftDueMonthlyReports(d("2026-12-07T09:00:00Z"))).toEqual({ drafted: 1, waiting: 1 });
    expect(db.report.create.mock.calls[0]![0].data.organicSessions).toBeNull();
    expect(notify.mock.calls[0]![0].body).toContain("Organic sessions: not available.");
  });
});
