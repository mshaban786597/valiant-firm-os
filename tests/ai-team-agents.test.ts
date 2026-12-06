import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  incident: { findFirst: vi.fn(), findMany: vi.fn() },
  incidentEvent: { create: vi.fn() },
  monitorCheck: { findMany: vi.fn() },
  task: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn(), create: vi.fn() },
  agentRun: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  aiLog: { create: vi.fn() },
  auditLog: { create: vi.fn() },
  client: { findFirst: vi.fn() },
  gscProperty: { findMany: vi.fn() },
  gscMetric: { findMany: vi.fn() },
  ga4Property: { findMany: vi.fn() },
  ga4Metric: { findMany: vi.fn() },
  invoice: { findMany: vi.fn() },
  report: { findMany: vi.fn() },
  contentItem: { findMany: vi.fn(), create: vi.fn() },
  approvalRequest: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
}));
const ai = vi.hoisted(() => ({ aiStructured: vi.fn() }));
const notify = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ai/llm-json", () => ai);
vi.mock("@/lib/notifications/dispatch", () => ({ notify }));

import {
  DRAFT_DAYS_WATCH,
  HEALTH_TASK_MARK,
  healthPrompt,
  healthSignals,
  notMeasured,
  overallLevel,
  ruleHealth,
  tidyHealth,
  worthTelling,
  CLIENT_HEALTH_SYSTEM,
  type HealthFacts,
} from "@/lib/team/client-health";
import { runClientHealth } from "@/lib/team/client-health-run";
import {
  CONTENT_PLANNER_SYSTEM,
  MAX_WAITING_BRIEFS,
  MIN_TARGET_IMPRESSIONS,
  PLANNER_SOURCE,
  briefText,
  checkBrief,
  contentPlannerPrompt,
  hasTarget,
  isBrandQuery,
  splitQueries,
  type ContentFacts,
  type ContentPlan,
} from "@/lib/team/content-plan";
import { acceptPlannedBrief, runContentPlanner } from "@/lib/team/content-planner";
import { worthBriefing } from "@/lib/team/daily";
import { MAX_STEPS, SITE_TECHNICIAN_SYSTEM, TECHNICIAN_MARK, planNote, rulePlan, technicianPrompt, tidyPlan, type FixPlan, type IssueFacts } from "@/lib/team/site-fix";
import { CRITICAL_AFTER_MINUTES, OTHER_AFTER_MINUTES, incidentPeriod, pickIncident, runSiteTechnician } from "@/lib/team/site-technician";

const d = (iso: string) => new Date(iso);
const now = d("2026-12-07T09:00:00Z");
const client = { id: "c1", organizationId: "org1", businessName: "Big Bend Gutters" };

function resetDatabase() {
  for (const table of Object.values(db)) for (const fn of Object.values(table)) (fn as ReturnType<typeof vi.fn>).mockReset();
  for (const t of [db.incident, db.monitorCheck, db.task, db.agentRun, db.gscProperty, db.gscMetric, db.ga4Property, db.ga4Metric, db.invoice, db.report, db.contentItem, db.approvalRequest]) t.findMany.mockResolvedValue([]);
  db.agentRun.create.mockResolvedValue({ id: "run1" });
  db.agentRun.findFirst.mockResolvedValue(null);
  db.aiLog.create.mockResolvedValue({});
  db.auditLog.create.mockResolvedValue({});
  db.incidentEvent.create.mockResolvedValue({});
  db.task.count.mockResolvedValue(0);
  db.task.create.mockResolvedValue({ id: "task-new" });
  db.task.update.mockResolvedValue({});
  db.approvalRequest.count.mockResolvedValue(0);
  db.approvalRequest.create.mockResolvedValue({ id: "appr1" });
  db.contentItem.create.mockResolvedValue({ id: "content1" });
  ai.aiStructured.mockReset().mockResolvedValue(null);
  notify.mockReset().mockResolvedValue([]);
}

/* ------------------------------------------------------------------ Site Technician */

const issue: IssueFacts = {
  client: "Big Bend Gutters",
  site: "https://bigbendgutters.com",
  check: { name: "Big Bend Gutters — Security headers", kind: "SECURITY", runsEveryMinutes: 1440 },
  issue: "Missing HSTS",
  severity: "WARNING",
  openDays: 19,
  timesSeen: 19,
  latestResults: [{ at: "2026-12-07 04:00", passed: false, statusCode: 200, responseMs: 412, detail: "Missing HSTS" }],
  otherOpenIssuesOnThisSite: ["Big Bend Gutters — Page speed & Core Web Vitals: Performance 71/100"],
  notes: [],
};

const plan: FixPlan = {
  headline: "bigbendgutters.com does not send the HSTS header, most likely because the host is not configured to.",
  likely_cause: "The server answers over HTTPS but does not send a Strict-Transport-Security header.",
  how_to_confirm: ["1. Open the site's response headers in the browser's developer tools.", "Run the check again from Monitoring."],
  fix_steps: ["Add the header in the hosting panel or the server configuration.", "Start with a short max-age and test the site.", "Run the check again."],
  who: "developer",
  effort: "an hour or two",
  if_left: "Browsers are not told to always use HTTPS.",
  cannot_tell: ["Where the header should be set: the check does not show how the site is hosted."],
};

describe("Site Technician: which issue it takes", () => {
  const inc = (id: string, severity: string, openedIso: string) => ({ id, severity, firstSeenAt: d(openedIso) });

  it("waits until an issue has stayed open: 30 minutes for a critical one, two hours for the rest", () => {
    expect(CRITICAL_AFTER_MINUTES).toBe(30);
    expect(OTHER_AFTER_MINUTES).toBe(120);
    expect(pickIncident(now, [inc("a", "CRITICAL", "2026-12-07T08:45:00Z")], [])).toBeNull();
    expect(pickIncident(now, [inc("a", "CRITICAL", "2026-12-07T08:29:00Z")], [])).toBe("a");
    expect(pickIncident(now, [inc("b", "WARNING", "2026-12-07T07:30:00Z")], [])).toBeNull();
    expect(pickIncident(now, [inc("b", "WARNING", "2026-12-07T06:59:00Z")], [])).toBe("b");
  });

  it("takes a critical issue first, then the one open longest", () => {
    const list = [inc("old", "WARNING", "2026-11-18T00:00:00Z"), inc("older", "WARNING", "2026-11-10T00:00:00Z"), inc("down", "CRITICAL", "2026-12-07T08:00:00Z")];
    expect(pickIncident(now, list, [])).toBe("down");
    expect(pickIncident(now, list.slice(0, 2), [])).toBe("older");
    expect(pickIncident(now, list.slice(0, 2), [], { criticalOnly: true })).toBeNull();
  });

  it("writes one note per issue, and leaves a failed one alone for most of a day", () => {
    const list = [inc("a", "WARNING", "2026-11-18T00:00:00Z")];
    const run = (status: string, iso: string) => ({ period: incidentPeriod("a"), status, createdAt: d(iso) });
    expect(pickIncident(now, list, [run("ok", "2026-11-20T00:00:00Z")])).toBeNull();
    expect(pickIncident(now, list, [run("failed", "2026-12-07T08:00:00Z")])).toBeNull();
    expect(pickIncident(now, list, [run("failed", "2026-12-06T08:00:00Z")])).toBe("a");
    expect(pickIncident(now, list, [{ period: incidentPeriod("another"), status: "ok", createdAt: now }])).toBe("a");
  });
});

describe("Site Technician: the note", () => {
  it("is told it has not opened the site and must confirm before changing anything", () => {
    expect(SITE_TECHNICIAN_SYSTEM).toContain("You have not opened the website");
    expect(SITE_TECHNICIAN_SYSTEM).toContain('Write "likely" for a cause');
    expect(SITE_TECHNICIAN_SYSTEM).toContain("how to undo it");
    const p = technicianPrompt(issue);
    expect(p).toContain('"issue":"Missing HSTS"');
    expect(p).toContain("fix_steps");
  });

  it("tidies the plan: no numbering of its own, no markdown, a few steps at most", () => {
    const t = tidyPlan({ ...plan, headline: "**bigbendgutters.com** has no HSTS", fix_steps: ["1) one", "2. two", "three", "four", "five", "six"], how_to_confirm: ["a", "b", "c", "d"] });
    expect(t.headline).toBe("bigbendgutters.com has no HSTS");
    expect(t.fix_steps).toEqual(["one", "two", "three", "four", "five"]);
    expect(t.fix_steps).toHaveLength(MAX_STEPS);
    expect(t.how_to_confirm).toHaveLength(3);
  });

  it("without Claude it suggests no cause, only what the check said and safe first steps", () => {
    const r = rulePlan(issue);
    expect(r.likely_cause).toContain("Missing HSTS");
    expect(r.likely_cause).toContain("no cause is suggested");
    expect(r.fix_steps).toEqual([]);
    expect(r.cannot_tell[0]).toContain("no diagnosis");
    const recovered = rulePlan({ ...issue, latestResults: [{ at: "2026-12-07 08:00", passed: true, statusCode: 200, responseMs: 300, detail: null }] });
    expect(recovered.likely_cause).toContain("may already be gone");
  });

  it("reads as a note in the task, and says who wrote it and from what", () => {
    const note = planNote(tidyPlan(plan), "2026-12-07", "anthropic");
    expect(note.startsWith(`${TECHNICIAN_MARK} (2026-12-07)`)).toBe(true);
    expect(note).toContain("Confirm first:\n1. Open the site's response headers");
    expect(note).toContain("Fix:\n1. Add the header");
    expect(note).toContain("Who: developer. Effort: an hour or two.");
    expect(note).toContain("not from the site itself");
    expect(planNote(rulePlan(issue), "2026-12-07", "rules")).toContain("Written by the built-in rules");
  });
});

describe("Site Technician: one issue", () => {
  beforeEach(() => {
    resetDatabase();
    db.incident.findFirst.mockResolvedValue({
      id: "inc1",
      clientId: "c1",
      monitorId: "m1",
      taskId: "task1",
      title: "Big Bend Gutters — Security headers: Missing HSTS",
      severity: "WARNING",
      occurrenceCount: 19,
      firstSeenAt: d("2026-11-18T08:00:00Z"),
      evidence: { target: "https://bigbendgutters.com" },
      monitor: { id: "m1", name: "Big Bend Gutters — Security headers", kind: null, type: "SECURITY", target: "https://bigbendgutters.com", cadenceMinutes: 1440 },
      client: { businessName: "Big Bend Gutters" },
      events: [{ note: "Site Technician: an earlier line" }, { note: "Asked the host about this on Monday" }],
    });
    db.monitorCheck.findMany.mockResolvedValue([{ observedAt: d("2026-12-07T04:00:00Z"), status: "fail", statusCode: 200, latencyMs: 412, detail: "Missing HSTS" }]);
    db.incident.findMany.mockResolvedValue([
      { title: "Big Bend Gutters — Page speed: Performance 71/100", monitor: { target: "https://www.bigbendgutters.com/" } },
      { title: "Polar Insulation — Uptime: timeout", monitor: { target: "https://polarinsulation.us" } },
    ]);
    db.task.findFirst.mockResolvedValue({ id: "task1", description: "Automated incident from monitor." });
  });

  it("reads the check's results, adds the note to the issue's task and history, and stores the facts", async () => {
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: plan, tokensUsed: 2100, costEstimate: 0.002 });
    const r = await runSiteTechnician("org1", "inc1", { now });

    expect(r).toMatchObject({ ok: true, provider: "anthropic", taskUpdated: true, runId: "run1" });
    const facts = JSON.parse(String(ai.aiStructured.mock.calls[0]![1]).split("\n")[1]!) as IssueFacts;
    expect(facts).toMatchObject({ client: "Big Bend Gutters", site: "https://bigbendgutters.com", issue: "Missing HSTS", openDays: 19, timesSeen: 19 });
    expect(facts.check).toEqual({ name: "Big Bend Gutters — Security headers", kind: "SECURITY", runsEveryMinutes: 1440 });
    expect(facts.latestResults[0]).toMatchObject({ passed: false, detail: "Missing HSTS" });
    // Same host with or without www; another client's site is not "this site". Its own earlier line is not a person's note.
    expect(facts.otherOpenIssuesOnThisSite).toEqual(["Big Bend Gutters — Page speed: Performance 71/100"]);
    expect(facts.notes).toEqual(["Asked the host about this on Monday"]);

    const updated = db.task.update.mock.calls[0]![0];
    expect(updated.where).toEqual({ id: "task1" });
    expect(updated.data.description.startsWith("Automated incident from monitor.\n\n" + TECHNICIAN_MARK)).toBe(true);
    expect(updated.data).not.toHaveProperty("status");
    expect(db.incidentEvent.create.mock.calls[0]![0].data).toMatchObject({ incidentId: "inc1", type: "note" });
    expect(db.agentRun.create.mock.calls[0]![0].data).toMatchObject({ agent: "site_technician", clientId: "c1", period: "incident:inc1", provider: "anthropic", status: "ok" });
    expect(db.agentRun.create.mock.calls[0]![0].data.output).toMatchObject({ incidentId: "inc1", taskId: "task1", taskUpdated: true, issue: "Missing HSTS" });
    // A warning is not announced; it is summed up in the daily brief.
    expect(notify).not.toHaveBeenCalled();
  });

  it("never writes a second note into the same task", async () => {
    db.task.findFirst.mockResolvedValue({ id: "task1", description: `Automated incident.\n\n${TECHNICIAN_MARK} (2026-12-01)\nLikely cause: ...` });
    const r = await runSiteTechnician("org1", "inc1", { now });
    expect(r.taskUpdated).toBe(false);
    expect(db.task.update).not.toHaveBeenCalled();
  });

  it("announces a critical issue's note, and writes the rules' note when Claude is not connected", async () => {
    db.incident.findFirst.mockResolvedValue({ ...(await db.incident.findFirst()), severity: "CRITICAL", taskId: null });
    const r = await runSiteTechnician("org1", "inc1", { now });
    expect(r).toMatchObject({ provider: "rules", taskUpdated: false });
    expect(db.task.findFirst).not.toHaveBeenCalled();
    expect(notify.mock.calls[0]![0]).toMatchObject({ event: "team_report", severity: "critical" });
    await runSiteTechnician("org1", "inc1", { now, announce: false });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an issue that is no longer open", async () => {
    db.incident.findFirst.mockResolvedValue(null);
    expect(await runSiteTechnician("org1", "gone", { now })).toMatchObject({ skipped: "no longer open", runId: null });
    expect(ai.aiStructured).not.toHaveBeenCalled();
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ Client Health */

const fine: HealthFacts = {
  client: "Polar Insulation",
  status: "Active",
  clientForDays: 40,
  monthlyValue: 800,
  searchClicks: { last7Days: 30, previous7Days: 16 },
  visits: { last7Days: 180, previous7Days: 131 },
  work: { openTasks: 4, lateTasks: 0, oldestLateDays: 0, blockedTasks: 0, completedInLast30Days: 6 },
  site: { openIssues: 0, criticalIssues: 0, oldestIssueDays: 0 },
  invoices: { unpaid: 0, overdue: 0, oldestOverdueDays: 0, overdueAmount: 0, lastPaidOn: "2026-12-01" },
  reports: { lastSentMonth: null, draftsWaiting: 1, oldestDraftDays: 4 },
};

describe("Client Health: the rules", () => {
  it("finds nothing wrong with a client that is delivered to, paid up and steady", () => {
    expect(healthSignals(fine)).toEqual([]);
    expect(overallLevel([])).toBe("ok");
  });

  it("an overdue invoice is a watch, and a risk once it is a month late", () => {
    const late = (days: number) => healthSignals({ ...fine, invoices: { unpaid: 1, overdue: 1, oldestOverdueDays: days, overdueAmount: 800, lastPaidOn: null } });
    expect(late(5)).toEqual([{ area: "money", level: "watch", evidence: "1 invoice is past due, the oldest by 5 days." }]);
    expect(late(30)[0]).toMatchObject({ area: "money", level: "risk" });
    expect(healthSignals({ ...fine, invoices: null })).toEqual([]);
  });

  it("a critical website issue is a risk; an old one is a watch; a fresh one is nothing", () => {
    expect(healthSignals({ ...fine, site: { openIssues: 2, criticalIssues: 1, oldestIssueDays: 1 } })[0]).toMatchObject({ area: "site", level: "risk" });
    expect(healthSignals({ ...fine, site: { openIssues: 3, criticalIssues: 0, oldestIssueDays: 19 } })).toEqual([
      { area: "site", level: "watch", evidence: "3 website issues are open, the oldest for 19 days." },
    ]);
    expect(healthSignals({ ...fine, site: { openIssues: 1, criticalIssues: 0, oldestIssueDays: 13 } })).toEqual([]);
  });

  it("late work is a watch, and a risk at three late tasks or one two weeks late", () => {
    const work = (lateTasks: number, oldestLateDays: number, blockedTasks = 0) => healthSignals({ ...fine, work: { ...fine.work, lateTasks, oldestLateDays, blockedTasks } });
    expect(work(1, 3)).toEqual([{ area: "work", level: "watch", evidence: "1 task is late." }]);
    expect(work(0, 0, 2)).toEqual([{ area: "work", level: "watch", evidence: "2 tasks are blocked." }]);
    expect(work(3, 2)[0]).toMatchObject({ level: "risk", evidence: "3 tasks are late, the oldest by 2 days." });
    expect(work(1, 14)[0]).toMatchObject({ level: "risk" });
  });

  it("nothing finished in a month is a watch, but not for a client added last week", () => {
    const idle = { ...fine.work, completedInLast30Days: 0 };
    expect(healthSignals({ ...fine, work: idle })).toEqual([{ area: "work", level: "watch", evidence: "No task was completed for this client in the last 30 days." }]);
    expect(healthSignals({ ...fine, clientForDays: 8, work: idle })).toEqual([]);
  });

  it("a report draft left a week is a watch; no report ever sent after 75 days is a risk", () => {
    expect(DRAFT_DAYS_WATCH).toBe(7);
    expect(healthSignals({ ...fine, reports: { lastSentMonth: null, draftsWaiting: 1, oldestDraftDays: 7 } })[0]).toMatchObject({ area: "reports", level: "watch" });
    expect(healthSignals({ ...fine, clientForDays: 80, reports: { lastSentMonth: null, draftsWaiting: 0, oldestDraftDays: 0 } })[0]).toMatchObject({ area: "reports", level: "risk" });
    expect(healthSignals({ ...fine, clientForDays: 80, reports: { lastSentMonth: "2026-11", draftsWaiting: 0, oldestDraftDays: 0 } })).toEqual([]);
  });

  it("a halving of traffic is a watch only when there was enough traffic to halve, and never a risk", () => {
    const visits = (last7Days: number, previous7Days: number) => healthSignals({ ...fine, visits: { last7Days, previous7Days } });
    expect(visits(15, 43)).toEqual([{ area: "traffic", level: "watch", evidence: "Website visits fell from 43 to 15 week on week." }]);
    expect(visits(22, 43)).toEqual([]);
    expect(visits(2, 20)).toEqual([]);
    expect(healthSignals({ ...fine, searchClicks: { last7Days: 6, previous7Days: 15 } })[0]).toMatchObject({ area: "traffic", level: "watch" });
    expect(healthSignals({ ...fine, searchClicks: { last7Days: 0, previous7Days: 9 } })).toEqual([]);
    expect(overallLevel(visits(1, 400))).toBe("watch");
  });

  it("one risk makes the client at risk; watches alone make it a watch", () => {
    expect(overallLevel([{ area: "site", level: "watch", evidence: "x" }, { area: "work", level: "watch", evidence: "y" }])).toBe("watch");
    expect(overallLevel([{ area: "site", level: "watch", evidence: "x" }, { area: "money", level: "risk", evidence: "y" }])).toBe("risk");
  });

  it("says what it does not measure, and never claims to know how the client feels", () => {
    expect(notMeasured(fine)).toEqual(["How the client feels is not measured: nobody has recorded a call, a complaint or a satisfaction score."]);
    expect(notMeasured({ ...fine, invoices: null, visits: null, searchClicks: null })).toHaveLength(4);
    expect(CLIENT_HEALTH_SYSTEM).toContain("The level and the signals are already decided");
    expect(CLIENT_HEALTH_SYSTEM).toContain("Never say the client is happy, unhappy");
    expect(CLIENT_HEALTH_SYSTEM).toContain("Never suggest an email that goes out by itself");
    expect(healthPrompt(fine, [], "ok")).toContain("Level set by the rules: Fine");
    // Lesson from the live trial: given every fact, the model commented on the ones that were not signals.
    const prompt = healthPrompt({ ...fine, site: { openIssues: 3, criticalIssues: 0, oldestIssueDays: 19 } }, [{ area: "site", level: "watch", evidence: "3 website issues are open, the oldest for 19 days." }], "watch");
    expect(prompt).toContain("3 website issues are open, the oldest for 19 days.");
    expect(prompt).not.toContain("completedInLast30Days");
    expect(prompt).not.toContain("draftsWaiting");
    expect(CLIENT_HEALTH_SYSTEM).toContain("write about the signals only");
    expect(CLIENT_HEALTH_SYSTEM).toContain("never say to close, dismiss or mark it");
  });

  it("words it from the signals when Claude is not connected, and tidies Claude's wording", () => {
    const signals = healthSignals({ ...fine, site: { openIssues: 3, criticalIssues: 0, oldestIssueDays: 19 }, work: { ...fine.work, lateTasks: 1, oldestLateDays: 2 } });
    const w = ruleHealth(fine, signals, "watch");
    expect(w.headline).toBe("Polar Insulation: watch. 3 website issues are open, the oldest for 19 days.");
    expect(w.actions).toEqual(["Fix the open website issue, or tell the client what is being done about it.", "Finish or reassign the late and blocked tasks."]);
    expect(ruleHealth(fine, [], "ok")).toMatchObject({ headline: "Polar Insulation: nothing measured is wrong this week.", actions: [] });
    expect(tidyHealth({ headline: "**Polar**  fine", summary: "ok", actions: ["a", "b", "c", "d", " "] })).toEqual({ headline: "Polar fine", summary: "ok", actions: ["a", "b", "c"] });
  });

  it("tells the owner about a client at risk every week, and otherwise only when the level changed", () => {
    expect(worthTelling("risk", "risk")).toBe(true);
    expect(worthTelling("watch", null)).toBe(true);
    expect(worthTelling("ok", null)).toBe(false);
    expect(worthTelling("watch", "watch")).toBe(false);
    expect(worthTelling("ok", "watch")).toBe(true);
    expect(worthTelling("watch", "ok")).toBe(true);
  });
});

describe("Client Health: one client", () => {
  beforeEach(() => {
    resetDatabase();
    db.client.findFirst.mockResolvedValue({ status: "Active", contractStart: null, createdAt: d("2026-10-28T09:00:00Z"), monthlyValue: null });
  });

  it("a client with nothing wrong is recorded as fine without calling Claude or sending anything", async () => {
    db.task.count.mockResolvedValue(4);
    const r = await runClientHealth(client, { now });
    expect(r).toMatchObject({ level: "ok", provider: "rules", taskCreated: false });
    expect(ai.aiStructured).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    const saved = db.agentRun.create.mock.calls[0]![0].data;
    expect(saved).toMatchObject({ agent: "client_health", clientId: "c1", period: "2026-12-07", tasksCreated: 0 });
    expect(saved.output).toMatchObject({ level: "ok", signals: [] });
    expect(saved.facts).toMatchObject({ clientForDays: 40, monthlyValue: null, invoices: null, searchClicks: null, visits: null });
  });

  it("reads late work, old issues, overdue invoices and waiting drafts from the tool's own records", async () => {
    db.task.findMany.mockResolvedValue([
      { status: "Backlog", dueDate: d("2026-11-20T00:00:00Z") },
      { status: "Blocked", dueDate: null },
      { status: "InProgress", dueDate: d("2026-12-20T00:00:00Z") },
    ]);
    db.task.count.mockResolvedValueOnce(2).mockResolvedValue(0);
    db.incident.findMany.mockResolvedValue([{ severity: "WARNING", firstSeenAt: d("2026-11-18T09:00:00Z") }]);
    db.invoice.findMany.mockResolvedValue([
      { status: "Open", dueAt: d("2026-11-01T00:00:00Z"), paidAt: null, amount: 800 },
      { status: "Paid", dueAt: d("2026-10-01T00:00:00Z"), paidAt: d("2026-10-03T00:00:00Z"), amount: 800 },
    ]);
    db.report.findMany.mockResolvedValue([{ month: "2026-11", status: "Draft", createdAt: d("2026-11-28T09:00:00Z") }]);
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: { headline: "Big Bend Gutters: an invoice is 36 days past due.", summary: "An invoice is overdue and a task is late.", actions: ["Follow up the invoice."] }, tokensUsed: 900, costEstimate: 0.0006 });

    const r = await runClientHealth(client, { now });

    expect(r).toMatchObject({ level: "risk", provider: "anthropic", taskCreated: true });
    const saved = db.agentRun.create.mock.calls[0]![0].data;
    expect(saved.facts).toMatchObject({
      work: { openTasks: 3, lateTasks: 1, oldestLateDays: 17, blockedTasks: 1, completedInLast30Days: 2 },
      site: { openIssues: 1, criticalIssues: 0, oldestIssueDays: 19 },
      invoices: { unpaid: 1, overdue: 1, oldestOverdueDays: 36, overdueAmount: 800, lastPaidOn: "2026-10-03" },
      reports: { lastSentMonth: null, draftsWaiting: 1, oldestDraftDays: 9 },
    });
    expect(saved.output.signals.map((s: { area: string; level: string }) => `${s.area}:${s.level}`)).toEqual(["money:risk", "site:watch", "work:risk", "reports:watch"]);

    // One check-in task, from measured facts; the client's status is left alone.
    const task = db.task.create.mock.calls[0]![0].data;
    expect(task).toMatchObject({ clientId: "c1", title: "Check in with Big Bend Gutters", serviceType: "Retention", priority: "High" });
    expect(task.description).toContain(HEALTH_TASK_MARK);
    expect(task.description).toContain("- 1 invoice is past due, the oldest by 36 days.");
    expect(notify.mock.calls[0]![0]).toMatchObject({ event: "team_report", severity: "warning" });
    expect(notify.mock.calls[0]![0].title).toContain("Client Health (At risk)");
  });

  it("does not add a second check-in task, and stays quiet when the level has not changed", async () => {
    db.incident.findMany.mockResolvedValue([{ severity: "WARNING", firstSeenAt: d("2026-11-18T09:00:00Z") }]);
    db.task.count.mockResolvedValue(3);
    db.agentRun.findFirst.mockResolvedValue({ output: { level: "watch" } });
    const r = await runClientHealth(client, { now });
    expect(r).toMatchObject({ level: "watch", provider: "rules", taskCreated: false });
    expect(db.task.create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    db.incident.findMany.mockResolvedValue([{ severity: "CRITICAL", firstSeenAt: d("2026-12-07T08:00:00Z") }]);
    const risk = await runClientHealth(client, { now });
    expect(risk).toMatchObject({ level: "risk", taskCreated: false });
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ Content Planner */

const content: ContentFacts = {
  client: "Polar Insulation",
  services: ["Spray foam insulation", "Crawl space encapsulation"],
  locations: ["Panama City, FL"],
  period: { startDate: "2026-11-06", endDate: "2026-12-03" },
  sites: [
    {
      site: "polarinsulation.us",
      queriesNearPageOne: [
        { query: "crawl space encapsulation panama city", avgPosition: 11.4, impressions: 240, clicks: 3 },
        { query: "crawl space insulation", avgPosition: 18.2, impressions: 83, clicks: 0 },
      ],
      otherQueries: [{ query: "crawl space vapor barrier panama city", avgPosition: 31, impressions: 40, clicks: 0 }],
      topPages: [
        { page: "https://polarinsulation.us/crawl-space-encapsulation/", clicks: 4, impressions: 610, avgPosition: 14.2 },
        { page: "https://polarinsulation.us/", clicks: 30, impressions: 2100, avgPosition: 9.1 },
      ],
    },
  ],
  alreadyPlanned: [{ title: "Attic insulation guide", targetKeyword: "attic insulation panama city", status: "Brief" }],
};

const planned: ContentPlan = {
  headline: "Polar Insulation: improve the crawl space encapsulation page (position 11.4, 240 impressions).",
  worth_writing: true,
  reason: "",
  brief: {
    title: "Crawl Space Encapsulation in Panama City",
    target_keyword: "Crawl Space Encapsulation Panama City",
    secondary_keywords: ["crawl space insulation", "crawl space vapor barrier panama city", "cheap crawl space repair", "crawl space encapsulation panama city"],
    why: "It averages position 11.4 with 240 impressions over the 28 days.",
    page_advice: "improve_existing_page",
    existing_page: "https://polarinsulation.us/crawl-space-encapsulation/",
    search_intent: "Someone looking for a local company to encapsulate a crawl space.",
    heading_structure: ["What crawl space encapsulation is", "Signs a crawl space needs it", "How the work is done"],
    faq_questions: ["How long does crawl space encapsulation take?"],
    internal_links: ["https://polarinsulation.us/", "https://polarinsulation.us/made-up-page/"],
    schema_recommendation: "Service schema with the areas served.",
    local_notes: "Mention Panama City, FL.",
  },
};

describe("Content Planner: what it chooses from", () => {
  it("keeps queries at position 8 to 20 with enough impressions, most impressions first", () => {
    const { near, other } = splitQueries([
      { query: "on page one", position: 4.2, impressions: 900, clicks: 40 },
      { query: "close", position: 11.44, impressions: 240, clicks: 3 },
      { query: "closer", position: 8, impressions: 300, clicks: 9 },
      { query: "edge", position: 20, impressions: 10, clicks: 0 },
      { query: "too rare", position: 12, impressions: 9, clicks: 0 },
      { query: "far", position: 20.1, impressions: 500, clicks: 0 },
    ]);
    expect(near.map((q) => q.query)).toEqual(["closer", "close", "edge"]);
    expect(near[1]).toEqual({ query: "close", avgPosition: 11.4, impressions: 240, clicks: 3 });
    expect(other.map((q) => q.query)).toEqual(["on page one", "far", "too rare"]);
  });

  it("is told to copy keywords from the facts, that it has not read the site, and to write nothing rather than force a brief", () => {
    expect(CONTENT_PLANNER_SYSTEM).toContain('must be copied exactly from "queriesNearPageOne"');
    expect(CONTENT_PLANNER_SYSTEM).toContain("You have not read the website");
    expect(CONTENT_PLANNER_SYSTEM).toContain("Do not force a brief");
    expect(CONTENT_PLANNER_SYSTEM).toContain("no promise of a ranking");
    // Lessons from the live trial: the reason was said twice, and "free estimate" appeared in an outline.
    expect(CONTENT_PLANNER_SYSTEM).toContain('do not repeat them in "why"');
    expect(CONTENT_PLANNER_SYSTEM).toContain("free estimates or other offers");
    expect(contentPlannerPrompt(content)).toContain('"alreadyPlanned"');
  });
});

describe("Content Planner: the brief is held against the facts", () => {
  it("keeps the keyword as the facts spell it, and only related terms and pages that are in the facts", () => {
    const c = checkBrief(planned, content);
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.site).toBe("polarinsulation.us");
    expect(c.evidence).toEqual({ query: "crawl space encapsulation panama city", avgPosition: 11.4, impressions: 240, clicks: 3 });
    expect(c.brief.target_keyword).toBe("crawl space encapsulation panama city");
    expect(c.brief.secondary_keywords).toEqual(["crawl space insulation", "crawl space vapor barrier panama city"]);
    expect(c.brief.internal_links).toEqual(["https://polarinsulation.us/"]);
    expect(c.brief.existing_page).toBe("https://polarinsulation.us/crawl-space-encapsulation/");
    expect(c.brief.page_advice).toBe("improve_existing_page");
  });

  it("drops a brief whose keyword is not a query the site is close to page one for", () => {
    const c = checkBrief({ ...planned, brief: { ...planned.brief, target_keyword: "best insulation company in florida" } }, content);
    expect(c).toEqual({ ok: false, reason: 'The suggested keyword "best insulation company in florida" is not among the queries the site is close to page one for, so the brief was dropped.' });
    expect(checkBrief({ ...planned, brief: { ...planned.brief, target_keyword: "crawl space vapor barrier panama city" } }, content).ok).toBe(false);
  });

  it("drops a brief aimed at a query too rarely searched to be worth a day's work", () => {
    expect(MIN_TARGET_IMPRESSIONS).toBe(25);
    const rare: ContentFacts = { ...content, sites: [{ ...content.sites[0]!, queriesNearPageOne: [{ query: "best gutter guards florida", avgPosition: 9.7, impressions: 12, clicks: 0 }] }] };
    expect(hasTarget(rare)).toBe(false);
    expect(hasTarget(content)).toBe(true);
    expect(checkBrief({ ...planned, brief: { ...planned.brief, target_keyword: "best gutter guards florida" } }, rare)).toEqual({
      ok: false,
      reason: '"best gutter guards florida" had only 12 impressions in 28 days, under the 25 a brief needs, so the brief was dropped.',
    });
  });

  it("does not count a search for the business's own name as a topic", () => {
    expect(isBrandQuery("new vision gutters", "New Vision Gutters")).toBe(true);
    expect(isBrandQuery("newvisiongutters tallahassee", "New Vision Gutters")).toBe(true);
    expect(isBrandQuery("commercial gutter repair", "New Vision Gutters")).toBe(false);
    expect(isBrandQuery("insulation company near me", "Insulation Company")).toBe(true);
    expect(isBrandQuery("abc", "ABC")).toBe(false);
  });

  it("drops a brief for something already planned, waiting or turned down", () => {
    const again = { ...content, alreadyPlanned: [{ title: "x", targetKeyword: "Crawl space encapsulation Panama City", status: "Turned down" }] };
    expect(checkBrief(planned, again)).toMatchObject({ ok: false, reason: '"crawl space encapsulation panama city" is already planned, so the brief was dropped.' });
  });

  it("does not say to improve a page it cannot name", () => {
    const c = checkBrief({ ...planned, brief: { ...planned.brief, existing_page: "https://polarinsulation.us/some-page-it-imagined/" } }, content);
    expect(c.ok && c.brief.existing_page).toBe("");
    expect(c.ok && c.brief.page_advice).toBe("check_first");
  });

  it("accepts that nothing is worth writing", () => {
    expect(checkBrief({ ...planned, worth_writing: false, reason: "Every query is too rare to justify a page." }, content)).toEqual({ ok: false, reason: "Every query is too rare to justify a page." });
  });

  it("shows the owner the evidence first, and says nothing is published", () => {
    const c = checkBrief(planned, content);
    if (!c.ok) throw new Error("expected a brief");
    const body = briefText(c.brief, c.evidence, content, c.site);
    expect(body.startsWith('Why this: "crawl space encapsulation panama city" averaged position 11.4 with 240 impressions and 3 clicks on polarinsulation.us, 2026-11-06 to 2026-12-03.')).toBe(true);
    expect(body).toContain("What to do: Improve the existing page: https://polarinsulation.us/crawl-space-encapsulation/.");
    expect(body).toContain("Proposed outline:\n- What crawl space encapsulation is");
    expect(body).toContain("It has not read the site");
    expect(body).toContain("nothing is published");
  });
});

describe("Content Planner: one client", () => {
  const polar = { id: "c2", organizationId: "org1", businessName: "Polar Insulation" };
  beforeEach(() => {
    resetDatabase();
    db.client.findFirst.mockResolvedValue({ id: "c2", targetServices: ["Crawl space encapsulation"], targetLocations: ["Panama City, FL"], servicePurchased: null });
    db.gscProperty.findMany.mockResolvedValue([{ id: "p1", siteUrl: "sc-domain:polarinsulation.us", periodEnd: d("2026-12-03T00:00:00Z") }]);
    db.gscMetric.findMany.mockResolvedValue([
      { propertyId: "p1", dimension: "page", key: "https://polarinsulation.us/", clicks: 30, impressions: 2100, position: 9.1 },
      { propertyId: "p1", dimension: "page", key: "https://polarinsulation.us/crawl-space-encapsulation/", clicks: 4, impressions: 610, position: 14.2 },
      { propertyId: "p1", dimension: "query", key: "crawl space encapsulation panama city", clicks: 3, impressions: 240, position: 11.4 },
      { propertyId: "p1", dimension: "query", key: "crawl space insulation", clicks: 0, impressions: 83, position: 18.2 },
      { propertyId: "p1", dimension: "query", key: "crawl space vapor barrier panama city", clicks: 0, impressions: 40, position: 31 },
      { propertyId: "p1", dimension: "query", key: "polar insulation reviews", clicks: 2, impressions: 60, position: 9.5 },
    ]);
  });

  it("puts a checked brief in Review & Approvals and nothing in the Content Pipeline", async () => {
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: planned, tokensUsed: 5200, costEstimate: 0.004 });
    const r = await runContentPlanner(polar, { now });

    expect(r).toMatchObject({ ok: true, provider: "anthropic", approvalId: "appr1" });
    expect(r.headline).toBe('Polar Insulation: write "Crawl Space Encapsulation in Panama City" (position 11.4, 240 impressions for "crawl space encapsulation panama city")');
    const approval = db.approvalRequest.create.mock.calls[0]![0].data;
    expect(approval).toMatchObject({ organizationId: "org1", kind: "content", entityType: "Client", entityId: "c2", title: "Content brief → Polar Insulation: Crawl Space Encapsulation in Panama City" });
    expect(approval.payload).toMatchObject({ source: PLANNER_SOURCE, clientId: "c2", target_keyword: "crawl space encapsulation panama city", site: "polarinsulation.us" });
    expect(approval.body).toContain("averaged position 11.4 with 240 impressions");
    expect(db.contentItem.create).not.toHaveBeenCalled();
    expect(db.agentRun.create.mock.calls[0]![0].data).toMatchObject({ agent: "content_planner", clientId: "c2", period: "2026-11-06..2026-12-03", provider: "anthropic" });
    expect(db.agentRun.create.mock.calls[0]![0].data.output).toMatchObject({ approvalId: "appr1" });
    expect(notify.mock.calls[0]![0]).toMatchObject({ event: "team_report", path: "/approvals" });
    // The facts Claude was given hold the client's own services and locations, and the 28-day period.
    const sent = JSON.parse(String(ai.aiStructured.mock.calls[0]![1]).split("\n")[1]!) as ContentFacts;
    expect(sent).toMatchObject({ services: ["Crawl space encapsulation"], locations: ["Panama City, FL"], period: { startDate: "2026-11-06", endDate: "2026-12-03" } });
    expect(sent.sites[0]!.queriesNearPageOne.map((q) => q.query)).toEqual(["crawl space encapsulation panama city", "crawl space insulation"]);
  });

  it("writes nothing when the model's keyword is not in the data, and records why", async () => {
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: { ...planned, brief: { ...planned.brief, target_keyword: "insulation near me" } } });
    const r = await runContentPlanner(polar, { now });
    expect(r.approvalId).toBeNull();
    expect(r.skipped).toContain("is not among the queries");
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(db.agentRun.create.mock.calls[0]![0].data.output.skipped).toContain("so the brief was dropped");
  });

  it("writes no brief without Claude, without a query close to page one, or while two briefs still wait", async () => {
    expect((await runContentPlanner(polar, { now })).skipped).toContain("needs Claude");
    expect(db.approvalRequest.create).not.toHaveBeenCalled();

    db.approvalRequest.count.mockResolvedValue(MAX_WAITING_BRIEFS);
    const waiting = await runContentPlanner(polar, { now });
    expect(waiting.headline).toBe("Polar Insulation: 2 content briefs are still waiting for your yes or no");
    expect(ai.aiStructured).toHaveBeenCalledTimes(1);

    db.gscMetric.findMany.mockResolvedValue([{ propertyId: "p1", dimension: "query", key: "polar insulation", clicks: 20, impressions: 60, position: 1.2 }]);
    expect((await runContentPlanner(polar, { now })).headline).toBe("Polar Insulation: no query is close to page one yet");

    db.gscProperty.findMany.mockResolvedValue([]);
    expect((await runContentPlanner(polar, { now })).skipped).toContain("No synced Search Console property");
    expect(ai.aiStructured).toHaveBeenCalledTimes(1);
  });

  it("counts a brief that is waiting or was turned down as already planned", async () => {
    db.approvalRequest.findMany.mockResolvedValue([{ status: "REJECTED", payload: { source: PLANNER_SOURCE, title: "Crawl space page", target_keyword: "crawl space encapsulation panama city" } }]);
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: planned });
    const r = await runContentPlanner(polar, { now });
    expect(r.skipped).toContain("is already planned");
    const sent = JSON.parse(String(ai.aiStructured.mock.calls[0]![1]).split("\n")[1]!) as ContentFacts;
    expect(sent.alreadyPlanned).toEqual([{ title: "Crawl space page", targetKeyword: "crawl space encapsulation panama city", status: "Turned down" }]);
  });

  it("a yes puts the brief in the Content Pipeline at the Brief stage; other approvals are not touched", async () => {
    const payload = { ...planned.brief, target_keyword: "crawl space encapsulation panama city", source: PLANNER_SOURCE, clientId: "c2" };
    const outcome = await acceptPlannedBrief({ id: "appr1", organizationId: "org1", kind: "content", payload });
    expect(outcome).toBe("Approved — the brief is in the Content Pipeline, ready to be written. Nothing was published");
    expect(db.contentItem.create.mock.calls[0]![0].data).toMatchObject({
      organizationId: "org1",
      clientId: "c2",
      title: "Crawl Space Encapsulation in Panama City",
      targetKeyword: "crawl space encapsulation panama city",
      status: "Brief",
      location: "Panama City, FL",
    });
    expect(db.client.findFirst.mock.calls.at(-1)![0].where).toEqual({ id: "c2", organizationId: "org1" });

    expect(await acceptPlannedBrief({ id: "a2", organizationId: "org1", kind: "content", payload: { title: "Written by a person" } })).toBeNull();
    expect(await acceptPlannedBrief({ id: "a3", organizationId: "org1", kind: "custom", payload })).toBeNull();
    expect(db.contentItem.create).toHaveBeenCalledTimes(1);
  });
});

describe("the daily brief: which of the other agents' work it is told", () => {
  it("every issue note, a client that is not fine, and a brief that was written", () => {
    expect(worthBriefing("site_technician", {})).toBe(true);
    expect(worthBriefing("client_health", { level: "ok" })).toBe(false);
    expect(worthBriefing("client_health", { level: "watch" })).toBe(true);
    expect(worthBriefing("client_health", { level: "risk" })).toBe(true);
    expect(worthBriefing("content_planner", { skipped: "nothing" })).toBe(false);
    expect(worthBriefing("content_planner", { approvalId: "appr1" })).toBe(true);
    expect(worthBriefing("seo_analyst", {})).toBe(false);
  });
});
