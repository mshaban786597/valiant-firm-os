import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  ga4Metric: { deleteMany: vi.fn(), createMany: vi.fn() },
  ga4Property: { update: vi.fn() },
  $transaction: vi.fn(),
}));
const google = vi.hoisted(() => ({ getGoogleAccessToken: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/integrations/google-auth", () => google);

import { GA4_SHORT_WINDOWS, ga4WindowRanges, windowDimension } from "@/lib/integrations/ga4";
import { syncGa4Property } from "@/lib/integrations/ga4-sync";

const property = { id: "p1", organizationId: "org1", propertyId: "111" };
const now = new Date("2026-12-06T12:00:00Z"); // data ends 5 Dec

/** A runReport reply: sessions, totalUsers, newUsers, keyEvents, engagedSessions, views, engagement seconds. */
const report = (rows: [string | null, number[]][]) =>
  new Response(
    JSON.stringify({ rows: rows.map(([dim, values]) => ({ dimensionValues: dim === null ? [] : [{ value: dim }], metricValues: values.map((v) => ({ value: String(v) })) })) }),
    { status: 200 },
  );

/** Answers each report by what it asks for, so the order of requests does not matter. */
function fakeGoogle(failOn?: (body: { dateRanges: { startDate: string; endDate: string }[]; dimensions?: { name: string }[] }) => boolean) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (failOn?.(body)) return new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 });
    const { startDate, endDate } = body.dateRanges[0];
    const span = Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000) + 1;
    const dim = body.dimensions?.[0]?.name;
    if (!dim) return report([[null, [span * 10, span * 4, span, span, span * 6, span * 20, span * 100]]]);
    if (dim === "date") return report([["20261205", [10, 4, 1, 1, 6, 20, 100]]]);
    if (dim === "sessionDefaultChannelGroup") return report([["Direct", [span * 7, span * 3, 0, 0, 0, 0, 0]], ["Organic Search", [span * 3, span, 0, span, 0, 0, 0]]]);
    return report([[`${dim}-top`, [span * 5, span * 2, 0, 0, 0, 0, 0]]]);
  }) as unknown as typeof fetch;
}

describe("shorter Analytics periods", () => {
  it("are 3, 7 and 15 days", () => {
    expect([...GA4_SHORT_WINDOWS]).toEqual([3, 7, 15]);
  });

  it("end on the same day as the 28 days and compare with the same length before", () => {
    expect(ga4WindowRanges("2026-12-05", 3)).toEqual({
      current: { startDate: "2026-12-03", endDate: "2026-12-05" },
      previous: { startDate: "2026-11-30", endDate: "2026-12-02" },
    });
    expect(ga4WindowRanges("2026-12-05", 7)).toEqual({
      current: { startDate: "2026-11-29", endDate: "2026-12-05" },
      previous: { startDate: "2026-11-22", endDate: "2026-11-28" },
    });
    expect(ga4WindowRanges("2026-12-05", 15).current).toEqual({ startDate: "2026-11-21", endDate: "2026-12-05" });
  });

  it("marks stored rows with the period they belong to", () => {
    expect(windowDimension("total", 7)).toBe("total:7");
    expect(windowDimension("channel", 3)).toBe("channel:3");
  });
});

describe("sync stores the shorter periods", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    google.getGoogleAccessToken.mockResolvedValue({ ok: true, token: "t" });
    db.ga4Metric.deleteMany.mockImplementation((args: unknown) => ({ op: "deleteMany", args }));
    db.ga4Metric.createMany.mockImplementation((args: unknown) => ({ op: "createMany", args }));
    db.ga4Property.update.mockImplementation((args: unknown) => ({ op: "update", args }));
    db.$transaction.mockResolvedValue([]);
  });

  it("asks Analytics for each period's own totals instead of adding up days", async () => {
    const fetchImpl = fakeGoogle();
    const r = await syncGa4Property(property, { fetchImpl, now });
    expect(r.ok).toBe(true);

    const ops = db.$transaction.mock.calls[0]![0] as { op: string; args: { data?: Record<string, unknown>[]; where?: { dimension?: { in: string[] } } } }[];
    const windowDelete = ops.find((o) => o.op === "deleteMany" && o.args.where?.dimension);
    expect(windowDelete!.args.where!.dimension!.in).toEqual(
      [3, 7, 15].flatMap((d) => [`total:${d}`, `channel:${d}`, `source:${d}`, `landing_page:${d}`, `device:${d}`]),
    );

    const rows = ops.filter((o) => o.op === "createMany").flatMap((o) => o.args.data!) as { dimension: string; key: string; sessions: number; users: number; periodStart: Date; periodEnd: Date }[];
    const total = (d: number, key: string) => rows.find((x) => x.dimension === `total:${d}` && x.key === key)!;
    // The fake reports 10 sessions and 4 users per day of the range asked for.
    expect([total(3, "current").sessions, total(3, "current").users]).toEqual([30, 12]);
    expect([total(7, "current").sessions, total(15, "current").sessions]).toEqual([70, 150]);
    expect(total(7, "previous").sessions).toBe(70);
    expect(total(7, "current").periodStart.toISOString().slice(0, 10)).toBe("2026-11-29");
    expect(total(7, "current").periodEnd.toISOString().slice(0, 10)).toBe("2026-12-05");

    const channels = rows.filter((x) => x.dimension === "channel:3").map((x) => `${x.key} ${x.sessions}`);
    expect(channels).toEqual(["Direct 21", "Organic Search 9"]);
    expect(rows.filter((x) => x.dimension === "device:15")).toHaveLength(1);
    // No daily rows are stored per period: the 28-day ones are reused for the chart.
    expect(rows.some((x) => x.dimension.startsWith("date:"))).toBe(false);
  });

  it("a period that cannot be read fails the sync and stores nothing, so no period is half read", async () => {
    const fetchImpl = fakeGoogle((body) => body.dateRanges[0]!.startDate === "2026-11-29" && body.dimensions?.[0]?.name === "deviceCategory");
    const r = await syncGa4Property(property, { fetchImpl, now });
    expect(r.ok).toBe(false);
    expect(r.state).toBe("quota");
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.ga4Property.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ syncState: "quota" }) }));
  });
});
