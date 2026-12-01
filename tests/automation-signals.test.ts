import { describe, expect, it } from "vitest";
import { dueReportClientIds, newReviewsSince, reportDueWindow } from "@/lib/automations/signals";
import { TRIGGERS, workflowCreateSchema } from "@/lib/automations/types";

const d = (iso: string) => new Date(iso);

describe("monthly report due", () => {
  const now = d("2026-12-03T09:00:00Z");

  it("looks at last month and accepts a report made a few days early", () => {
    const w = reportDueWindow(now);
    expect(w.period).toBe("2026-11");
    expect(w.monthStart.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(w.reportsSince.toISOString()).toBe("2026-11-26T00:00:00.000Z");
  });

  it("handles January: last month is December of the year before", () => {
    expect(reportDueWindow(d("2027-01-02T00:00:00Z")).period).toBe("2026-12");
  });

  it("flags a client with no report for last month", () => {
    const ids = dueReportClientIds({
      now,
      clients: [{ id: "a", createdAt: d("2026-06-01T00:00:00Z") }],
      reports: [{ clientId: "a", month: "2026-10", createdAt: d("2026-11-02T00:00:00Z") }],
      alreadyFired: [],
    });
    expect(ids).toEqual(["a"]);
  });

  it("skips a client whose report exists, by its month label or by when it was made", () => {
    const ids = dueReportClientIds({
      now,
      clients: [
        { id: "labelled", createdAt: d("2026-06-01T00:00:00Z") },
        { id: "recent", createdAt: d("2026-06-01T00:00:00Z") },
        { id: "early", createdAt: d("2026-06-01T00:00:00Z") },
      ],
      reports: [
        { clientId: "labelled", month: " 2026-11 ", createdAt: d("2026-11-10T00:00:00Z") },
        { clientId: "recent", month: "November", createdAt: d("2026-12-02T00:00:00Z") },
        { clientId: "early", month: "Nov 2026", createdAt: d("2026-11-28T00:00:00Z") },
      ],
      alreadyFired: [],
    });
    expect(ids).toEqual([]);
  });

  it("fires once a month: a client already flagged this month is skipped", () => {
    const clients = [
      { id: "a", createdAt: d("2026-06-01T00:00:00Z") },
      { id: "b", createdAt: d("2026-06-01T00:00:00Z") },
    ];
    expect(dueReportClientIds({ now, clients, reports: [], alreadyFired: ["a"] })).toEqual(["b"]);
  });

  it("skips a client added this month: there is no last month to report on", () => {
    const ids = dueReportClientIds({
      now,
      clients: [{ id: "new", createdAt: d("2026-12-01T08:00:00Z") }],
      reports: [],
      alreadyFired: [],
    });
    expect(ids).toEqual([]);
  });
});

describe("new GBP reviews", () => {
  it("counts the reviews added since the last successful read", () => {
    expect(newReviewsSince({ reviewCount: 40, reviewsState: "ok" }, 43)).toBe(3);
  });

  it("the first read only sets the baseline", () => {
    expect(newReviewsSince({ reviewCount: 0, reviewsState: null }, 43)).toBe(0);
    expect(newReviewsSince({ reviewCount: 12, reviewsState: "unavailable: 403" }, 43)).toBe(0);
  });

  it("never goes negative when a review is removed", () => {
    expect(newReviewsSince({ reviewCount: 43, reviewsState: "ok" }, 41)).toBe(0);
  });
});

describe("trigger list", () => {
  it("says when every trigger fires, and each one is accepted by the workflow form", () => {
    for (const t of TRIGGERS) {
      expect(t.when.length).toBeGreaterThan(10);
      expect(workflowCreateSchema.safeParse({ name: "x", trigger: t.value, actions: [] }).success).toBe(true);
    }
  });

  // Every trigger offered in the form must be fired somewhere in the app. This
  // list failed for three of them before: they were offered and never ran.
  it("has a caller in the app for every trigger", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name)) files.push(p);
      }
    };
    walk(join(process.cwd(), "src"));
    const source = files.map((f) => readFileSync(f, "utf8")).join("\n");
    for (const t of TRIGGERS) {
      expect(source.includes(`runTrigger("${t.value}"`), `${t.value} is never fired`).toBe(true);
    }
  });
});
