import { describe, expect, it, vi } from "vitest";
import { gscQuery } from "@/lib/integrations/gsc";
import { GSC_WINDOWS, describeRange, parseGscWindow, sumWindow, windowRange } from "@/lib/seo/windows";

const end = new Date("2026-12-03T00:00:00Z");
const day = (key: string, clicks: number, impressions: number, position: number | null = 10) => ({ key, clicks, impressions, position });

describe("Search Console periods", () => {
  it("offers 3, 7, 15 and 28 days and falls back to 28 for anything else", () => {
    expect([...GSC_WINDOWS]).toEqual([3, 7, 15, 28]);
    expect(parseGscWindow("7")).toBe(7);
    expect(parseGscWindow("3")).toBe(3);
    expect(parseGscWindow("15")).toBe(15);
    expect(parseGscWindow(undefined)).toBe(28);
    expect(parseGscWindow("30")).toBe(28);
    expect(parseGscWindow("abc")).toBe(28);
  });

  it("counts back from the last synced day, that day included", () => {
    expect(windowRange(end, 3)).toEqual({ startDate: "2026-12-01", endDate: "2026-12-03" });
    expect(windowRange(end, 7)).toEqual({ startDate: "2026-11-27", endDate: "2026-12-03" });
    expect(windowRange(end, 15)).toEqual({ startDate: "2026-11-19", endDate: "2026-12-03" });
    expect(windowRange(end, 28)).toEqual({ startDate: "2026-11-06", endDate: "2026-12-03" });
  });

  it("writes the range in words", () => {
    expect(describeRange(windowRange(end, 7))).toBe("27 Nov to 3 Dec 2026");
    expect(describeRange(windowRange(end, 1))).toBe("3 Dec 2026");
  });
});

describe("adding up the daily totals", () => {
  const rows = [
    day("2026-11-26", 9, 900),
    day("2026-11-27", 1, 100, 20),
    day("2026-12-01", 2, 300, 10),
    day("2026-12-02", 0, 100, 30),
    day("2026-12-03", 3, 100, 5),
    day("2026-12-04", 50, 5000), // after the period: never counted
  ];

  it("only counts the days inside the period", () => {
    expect(sumWindow(rows, windowRange(end, 3))).toMatchObject({ clicks: 5, impressions: 500, daysWithData: 3 });
    expect(sumWindow(rows, windowRange(end, 7))).toMatchObject({ clicks: 6, impressions: 600, daysWithData: 4 });
    expect(sumWindow(rows, windowRange(end, 15))).toMatchObject({ clicks: 15, impressions: 1500, daysWithData: 5 });
  });

  it("averages position by impressions, not by day", () => {
    // (10*300 + 30*100 + 5*100) / 500 = 13, where a plain average of the days would say 15.
    expect(sumWindow(rows, windowRange(end, 3)).position).toBeCloseTo(13, 5);
  });

  it("has no position when nothing was shown, and says how many days had data", () => {
    expect(sumWindow([], windowRange(end, 7))).toEqual({ clicks: 0, impressions: 0, position: null, daysWithData: 0 });
    expect(sumWindow([day("2026-12-03", 0, 0, null)], windowRange(end, 3))).toEqual({ clicks: 0, impressions: 0, position: null, daysWithData: 1 });
  });
});

describe("daily totals from Search Console", () => {
  it("asks for the date dimension and keys each row by its day", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ rows: [{ keys: ["2026-12-02"], clicks: 4, impressions: 120, position: 8.5 }, { keys: ["2026-12-03"], clicks: 1, impressions: 80, position: 11 }] }), { status: 200 }),
    ) as unknown as typeof fetch;
    const r = await gscQuery({ token: "t", siteUrl: "https://a.example/", startDate: "2026-11-06", endDate: "2026-12-03", dimension: "date", fetchImpl });
    expect(r).toEqual({
      ok: true,
      data: [
        { key: "2026-12-02", clicks: 4, impressions: 120, position: 8.5 },
        { key: "2026-12-03", clicks: 1, impressions: 80, position: 11 },
      ],
    });
    const body = JSON.parse(String((fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]![1].body));
    expect(body.dimensions).toEqual(["date"]);
  });
});
