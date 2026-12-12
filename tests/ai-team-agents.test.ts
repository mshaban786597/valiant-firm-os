import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  incident: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  incidentEvent: { create: vi.fn() },
  monitorCheck: { findMany: vi.fn() },
  task: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn(), create: vi.fn() },
  agentRun: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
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
const checks = vi.hoisted(() => ({ runMonitorCheck: vi.fn(), recordCheckResult: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ai/llm-json", () => ai);
vi.mock("@/lib/notifications/dispatch", () => ({ notify }));
vi.mock("@/lib/monitoring/runner", () => ({ runMonitorCheck: checks.runMonitorCheck }));
vi.mock("@/lib/monitoring/incidents", () => ({ recordCheckResult: checks.recordCheckResult }));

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
  ALREADY_WINNING_POSITION,
  CONTENT_PLANNER_SYSTEM,
  MAX_OPTIONS,
  PLANNER_SOURCE,
  PLANNER_TASK_MARK,
  checkPlan,
  contentPlannerPrompt,
  highImpressionQueries,
  isBrandQuery,
  optionNumbers,
  optionText,
  planHeadline,
  ruleContentPlan,
  sameTopic,
  type ContentFacts,
  type ContentPlan,
} from "@/lib/team/content-plan";
import { acceptPlannedBrief, decidePlanOption, runContentPlanner } from "@/lib/team/content-planner";
import { worthBriefing } from "@/lib/team/daily";
import { MAX_STEPS, SITE_TECHNICIAN_SYSTEM, TECHNICIAN_MARK, planNote, rulePlan, technicianPrompt, tidyPlan, type FixPlan, type IssueFacts } from "@/lib/team/site-fix";
import { CRITICAL_AFTER_MINUTES, OTHER_AFTER_MINUTES, incidentPeriod, pickIncident, runSiteTechnician } from "@/lib/team/site-technician";
import { CHECKER_MARK, CLOSE_AFTER_HOURS, checkerHeadline, runTaskChecker, settleTask, taskVerdict, type LinkedIssue } from "@/lib/team/task-check";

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
  client: "New Vision Gutters",
  services: [],
  locations: ["Tallahassee, FL"],
  period: { startDate: "2026-11-06", endDate: "2026-12-03" },
  sites: [
    {
      site: "newvisiongutters.com",
      highImpressionQueries: [
        { query: "how to remodel gutter", avgPosition: 5.8, impressions: 7930, clicks: 2 },
        { query: "replace gutters", avgPosition: 63.4, impressions: 206, clicks: 0 },
        { query: "gutter leak repair", avgPosition: 43, impressions: 193, clicks: 0 },
        { query: "replacing gutters", avgPosition: 64.6, impressions: 104, clicks: 0 },
        { query: "gutter cleaning tallahassee fl", avgPosition: 34, impressions: 82, clicks: 0 },
        { query: "gutter cleaning tallahassee", avgPosition: 33.4, impressions: 39, clicks: 0 },
      ],
      topPages: [
        { page: "https://newvisiongutters.com/how-to-replace-gutter/", clicks: 2, impressions: 8400, avgPosition: 6.1 },
        { page: "https://newvisiongutters.com/fix-leaky-gutters/", clicks: 0, impressions: 300, avgPosition: 41 },
      ],
    },
  ],
  alreadyPlanned: [{ title: "Leaky gutters", targetKeyword: "gutter leak repair", status: "Brief" }],
};

const topic = (over: Partial<ContentPlan["topics"][number]>): ContentPlan["topics"][number] => ({
  title: "How to Remodel or Replace Gutters",
  target_keyword: "How To Remodel Gutter",
  secondary_keywords: ["replace gutters", "replacing gutters", "gutter remodel cost"],
  why: "The page already sits just off the top three for this.",
  page_advice: "improve_existing_page",
  existing_page: "https://newvisiongutters.com/how-to-replace-gutter/",
  search_intent: "Someone deciding whether to replace their gutters.",
  heading_structure: ["When gutters need replacing", "Remodel or replace"],
  faq_questions: ["How long do gutters last?"],
  ...over,
});

const planned: ContentPlan = {
  headline: "New Vision Gutters: the gutter remodel page, 7,930 impressions.",
  topics: [
    topic({}),
    topic({ title: "Gutter Cleaning in Tallahassee", target_keyword: "gutter cleaning tallahassee fl", secondary_keywords: ["gutter cleaning tallahassee"], page_advice: "new_page", existing_page: "" }),
  ],
};

describe("Content Planner: what it plans from", () => {
  it("takes the queries shown most often, leaving out the brand, the rare and what already ranks in the top three", () => {
    const rows = [
      { query: "gutter guards", position: 1, impressions: 50, clicks: 20 },
      { query: "discount gutters", position: 49.2, impressions: 47, clicks: 0 },
      { query: "gutter cleaning tallahassee fl", position: 34.12, impressions: 83, clicks: 0 },
      { query: "gutter cleaners tallahassee", position: 35.8, impressions: 34, clicks: 0 },
      { query: "seamless gutters brunswick", position: 70.5, impressions: 9, clicks: 0 },
      { query: "third place", position: 3, impressions: 500, clicks: 9 },
      { query: "fourth place", position: 3.1, impressions: 20, clicks: 1 },
    ];
    expect(highImpressionQueries(rows, "Discount Gutters")).toEqual([
      { query: "gutter cleaning tallahassee fl", avgPosition: 34.1, impressions: 83, clicks: 0 },
      { query: "gutter cleaners tallahassee", avgPosition: 35.8, impressions: 34, clicks: 0 },
      { query: "fourth place", avgPosition: 3.1, impressions: 20, clicks: 1 },
    ]);
    expect(ALREADY_WINNING_POSITION).toBe(3);
  });

  it("does not count a search for the business's own name as a topic", () => {
    expect(isBrandQuery("new vision gutters", "New Vision Gutters")).toBe(true);
    expect(isBrandQuery("newvisiongutters tallahassee", "New Vision Gutters")).toBe(true);
    expect(isBrandQuery("commercial gutter repair", "New Vision Gutters")).toBe(false);
    expect(isBrandQuery("abc", "ABC")).toBe(false);
  });

  it("knows when two queries are the same page", () => {
    expect(sameTopic("gutter cleaning tallahassee fl", "gutter cleaning tallahassee")).toBe(true);
    expect(sameTopic("replace gutters", "replace gutter")).toBe(true);
    expect(sameTopic("gutter cleaning tallahassee", "gutter repair tallahassee")).toBe(false);
    expect(sameTopic("gutter installation", "gutter installation brunswick")).toBe(true);
    expect(sameTopic("fl", "gutters")).toBe(false);
  });

  it("is told to start from the most impressions, copy keywords from the facts, and that it has not read the site", () => {
    expect(CONTENT_PLANNER_SYSTEM).toContain("start from the top of the list");
    expect(CONTENT_PLANNER_SYSTEM).toContain('must be copied exactly from "highImpressionQueries"');
    expect(CONTENT_PLANNER_SYSTEM).toContain("You have not read the website");
    expect(CONTENT_PLANNER_SYSTEM).toContain("free estimates or other offers");
    expect(CONTENT_PLANNER_SYSTEM).toContain("No promise of a ranking");
    expect(contentPlannerPrompt(content)).toContain('"alreadyPlanned"');
  });
});

describe("Content Planner: the plan is held against the facts", () => {
  it("keeps each option's keyword as the facts spell it, with its real numbers, most impressions first", () => {
    const options = checkPlan({ ...planned, topics: [...planned.topics].reverse() }, content);
    expect(options.map((o) => o.target_keyword)).toEqual(["how to remodel gutter", "gutter cleaning tallahassee fl"]);
    expect(options[0]).toMatchObject({
      site: "newvisiongutters.com",
      evidence: { query: "how to remodel gutter", avgPosition: 5.8, impressions: 7930, clicks: 2 },
      secondary_keywords: ["replace gutters", "replacing gutters"],
      totalImpressions: 7930 + 206 + 104,
      existing_page: "https://newvisiongutters.com/how-to-replace-gutter/",
      page_advice: "improve_existing_page",
      decision: null,
    });
    expect(options[1]).toMatchObject({ totalImpressions: 82 + 39, page_advice: "check_first" });
  });

  it("drops a topic whose keyword is not in the data, is already planned, or repeats another option", () => {
    const plan: ContentPlan = {
      headline: "x",
      topics: [
        topic({ target_keyword: "best gutter company in florida" }),
        topic({ target_keyword: "gutter leak repair", secondary_keywords: [] }),
        topic({}),
        topic({ title: "Replacing gutters", target_keyword: "replace gutters", secondary_keywords: [] }),
        topic({ title: "Again", target_keyword: "how to remodel gutter" }),
      ],
    };
    expect(checkPlan(plan, content).map((o) => o.target_keyword)).toEqual(["how to remodel gutter"]);
    expect(checkPlan({ headline: "x", topics: [topic({ title: "  " })] }, content)).toEqual([]);
  });

  it("never says to write a new page: it cannot see every page, so the writer checks first", () => {
    const [o] = checkPlan({ headline: "x", topics: [topic({ page_advice: "new_page", existing_page: "" })] }, content);
    expect(o!.page_advice).toBe("check_first");
    expect(CONTENT_PLANNER_SYSTEM).toContain("Never say that a page does not exist");
  });

  it("only names a page on the site the query was seen on", () => {
    const two: ContentFacts = { ...content, sites: [...content.sites, { site: "othersite.us", highImpressionQueries: [{ query: "gutter guards apalachicola", avgPosition: 12.9, impressions: 15, clicks: 0 }], topPages: [] }] };
    const [o] = checkPlan({ headline: "x", topics: [topic({ target_keyword: "gutter guards apalachicola", secondary_keywords: [] })] }, two);
    expect(o).toMatchObject({ site: "othersite.us", existing_page: "", page_advice: "check_first" });
  });

  it("does not say to improve a page it cannot name, and offers at most five options", () => {
    const [o] = checkPlan({ headline: "x", topics: [topic({ existing_page: "https://newvisiongutters.com/a-page-it-imagined/" })] }, content);
    expect(o).toMatchObject({ existing_page: "", page_advice: "check_first" });

    const many: ContentFacts = { ...content, alreadyPlanned: [], sites: [{ ...content.sites[0]!, highImpressionQueries: Array.from({ length: 9 }, (_, i) => ({ query: `topic number ${i}`, avgPosition: 12, impressions: 100 - i, clicks: 0 })) }] };
    const nine = { headline: "x", topics: Array.from({ length: 9 }, (_, i) => topic({ title: `T${i}`, target_keyword: `topic number ${i}`, secondary_keywords: [], existing_page: "" })) };
    expect(checkPlan(nine, many)).toHaveLength(MAX_OPTIONS);
  });

  it("without Claude it lists the top queries with their numbers, same-topic queries folded together, planned ones left out", () => {
    const options = ruleContentPlan(content);
    expect(options.map((o) => [o.target_keyword, o.totalImpressions])).toEqual([
      ["how to remodel gutter", 7930],
      ["replace gutters", 206 + 104],
      ["gutter cleaning tallahassee fl", 82 + 39],
    ]);
    expect(options[0]).toMatchObject({ title: "How To Remodel Gutter", page_advice: "check_first", heading_structure: [], why: "The site already averages position 5.8 for this, so a better page can move it up." });
    expect(options[1]!.why).toBe("The site is shown for this but averages position 63.4, so it needs a stronger page or a new one.");
    expect(options[1]!.secondary_keywords).toEqual(["replacing gutters"]);
    expect(ruleContentPlan({ ...content, sites: [{ ...content.sites[0]!, highImpressionQueries: [] }] })).toEqual([]);
  });

  it("writes the option for the writer with the evidence first, and names the best idea in one line", () => {
    const options = checkPlan(planned, content);
    const body = optionText(options[0]!, content.period, "anthropic");
    expect(body.startsWith('Why this: "how to remodel gutter" was shown 7930 times at average position 5.8, with 2 clicks, on newvisiongutters.com, 2026-11-06 to 2026-12-03.')).toBe(true);
    expect(body).toContain("What to do: Improve the existing page: https://newvisiongutters.com/how-to-replace-gutter/.");
    expect(body).toContain("Proposed outline:\n- When gutters need replacing");
    expect(body).toContain("It has not read the site");
    expect(body).toContain(PLANNER_TASK_MARK);
    expect(optionText(ruleContentPlan(content)[0]!, content.period, "rules")).toContain("by the built-in rules: the numbers only, no outline");
    expect(planHeadline("New Vision Gutters", options)).toBe('New Vision Gutters: 2 content ideas, the biggest "how to remodel gutter": 7,930 impressions, position 5.8; with 2 related searches, 8,240 impressions');
    expect(optionNumbers(ruleContentPlan({ ...content, alreadyPlanned: [{ title: "x", targetKeyword: "replace gutters", status: "Brief" }] })[0]!)).toBe('"how to remodel gutter": 7,930 impressions, position 5.8');
    expect(planHeadline("X", [])).toBe("X: no content worth planning this week");
  });
});

describe("Content Planner: one client", () => {
  const nvg = { id: "c2", organizationId: "org1", businessName: "New Vision Gutters" };
  beforeEach(() => {
    resetDatabase();
    db.client.findFirst.mockResolvedValue({ id: "c2", targetServices: [], targetLocations: ["Tallahassee, FL"], servicePurchased: "Local SEO" });
    db.gscProperty.findMany.mockResolvedValue([{ id: "p1", siteUrl: "sc-domain:newvisiongutters.com", periodEnd: d("2026-12-03T00:00:00Z") }]);
    db.gscMetric.findMany.mockResolvedValue([
      { propertyId: "p1", dimension: "page", key: "https://newvisiongutters.com/how-to-replace-gutter/", clicks: 2, impressions: 8400, position: 6.1 },
      { propertyId: "p1", dimension: "query", key: "how to remodel gutter", clicks: 2, impressions: 7930, position: 5.8 },
      { propertyId: "p1", dimension: "query", key: "replace gutters", clicks: 0, impressions: 206, position: 63.4 },
      { propertyId: "p1", dimension: "query", key: "replacing gutters", clicks: 0, impressions: 104, position: 64.6 },
      { propertyId: "p1", dimension: "query", key: "gutter cleaning tallahassee fl", clicks: 0, impressions: 82, position: 34 },
      { propertyId: "p1", dimension: "query", key: "gutter cleaning tallahassee", clicks: 0, impressions: 39, position: 33.4 },
      { propertyId: "p1", dimension: "query", key: "new vision gutters", clicks: 9, impressions: 36, position: 10 },
    ]);
  });

  it("stores a plan of options from the highest-impression queries and creates nothing else", async () => {
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: planned, tokensUsed: 6100, costEstimate: 0.004 });
    const r = await runContentPlanner(nvg, { now });

    expect(r).toMatchObject({ ok: true, provider: "anthropic", options: 2 });
    expect(r.headline).toBe('New Vision Gutters: 2 content ideas, the biggest "how to remodel gutter": 7,930 impressions, position 5.8; with 2 related searches, 8,240 impressions');
    const saved = db.agentRun.create.mock.calls[0]![0].data;
    expect(saved).toMatchObject({ agent: "content_planner", clientId: "c2", period: "2026-11-06..2026-12-03", provider: "anthropic" });
    expect(saved.output.options.map((o: { target_keyword: string; decision: null }) => [o.target_keyword, o.decision])).toEqual([
      ["how to remodel gutter", null],
      ["gutter cleaning tallahassee fl", null],
    ]);
    // A plan is only options: no approval, no content item, no task until the owner picks.
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
    expect(db.contentItem.create).not.toHaveBeenCalled();
    expect(db.task.create).not.toHaveBeenCalled();
    expect(notify.mock.calls[0]![0].body).toContain('1. How to Remodel or Replace Gutters\n   "how to remodel gutter": 7,930 impressions, position 5.8; with 2 related searches, 8,240 impressions');
    // Claude was given the client's own service and location, and no brand query.
    const sent = JSON.parse(String(ai.aiStructured.mock.calls[0]![1]).split("\n")[1]!) as ContentFacts;
    expect(sent).toMatchObject({ services: ["Local SEO"], locations: ["Tallahassee, FL"] });
    expect(sent.sites[0]!.highImpressionQueries.map((q) => q.query)).toEqual(["how to remodel gutter", "replace gutters", "replacing gutters", "gutter cleaning tallahassee fl", "gutter cleaning tallahassee"]);
  });

  it("still makes a plan when Claude is not connected or none of its topics are in the data", async () => {
    const plain = await runContentPlanner(nvg, { now });
    expect(plain).toMatchObject({ provider: "rules", options: 3 });
    expect(db.agentRun.create.mock.calls[0]![0].data.output.options[0]).toMatchObject({ target_keyword: "how to remodel gutter", totalImpressions: 7930 });

    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: { headline: "x", topics: [topic({ target_keyword: "gutters near me" })] }, tokensUsed: 5000, costEstimate: 0.003 });
    const invented = await runContentPlanner(nvg, { now });
    expect(invented).toMatchObject({ provider: "rules", options: 3 });
    expect(db.agentRun.create.mock.calls[1]![0].data).toMatchObject({ provider: "rules", tokensUsed: 5000 });
  });

  it("says why there is no plan: no search data, or no query seen often enough", async () => {
    db.gscMetric.findMany.mockResolvedValue([{ propertyId: "p1", dimension: "query", key: "gutters", clicks: 0, impressions: 6, position: 40 }]);
    expect((await runContentPlanner(nvg, { now })).headline).toBe("New Vision Gutters: no query has enough impressions yet");
    db.gscProperty.findMany.mockResolvedValue([]);
    expect((await runContentPlanner(nvg, { now })).skipped).toContain("No synced Search Console property");
    expect(ai.aiStructured).not.toHaveBeenCalled();
  });

  it("does not offer again what is in the pipeline or what the owner turned down", async () => {
    db.contentItem.findMany.mockResolvedValue([{ title: "Gutter remodel", targetKeyword: "how to remodel gutter", status: "Draft" }]);
    db.agentRun.findMany.mockResolvedValue([{ output: { options: [{ title: "Cleaning", target_keyword: "gutter cleaning tallahassee fl", decision: "dismissed" }, { title: "Open", target_keyword: "replace gutters", decision: null }] } }]);
    const r = await runContentPlanner(nvg, { now });
    expect(r).toMatchObject({ provider: "rules", options: 1 });
    expect(db.agentRun.create.mock.calls[0]![0].data.output.options.map((o: { target_keyword: string }) => o.target_keyword)).toEqual(["replace gutters"]);
  });
});

describe("Content Planner: the owner's choice on an option", () => {
  const options = () => checkPlan(planned, content);
  beforeEach(() => {
    resetDatabase();
    db.agentRun.findFirst.mockResolvedValue({ id: "run9", clientId: "c2", provider: "anthropic", output: { options: options(), period: content.period } });
    db.agentRun.update.mockResolvedValue({});
    db.client.findFirst.mockResolvedValue({ id: "c2", targetLocations: ["Tallahassee, FL"] });
  });

  it('"Write this" puts the idea in the Content Pipeline with a writing task, and marks the option', async () => {
    const r = await decidePlanOption("org1", "run9", 0, "add", "user1");
    expect(r).toEqual({ ok: true, message: '"How to Remodel or Replace Gutters" is in the Content Pipeline and has a writing task in Delivery.' });
    expect(db.contentItem.create.mock.calls[0]![0].data).toMatchObject({ organizationId: "org1", clientId: "c2", title: "How to Remodel or Replace Gutters", targetKeyword: "how to remodel gutter", status: "Brief", location: "Tallahassee, FL" });
    const task = db.task.create.mock.calls[0]![0].data;
    expect(task).toMatchObject({ clientId: "c2", title: "Write: How to Remodel or Replace Gutters", serviceType: "Content", priority: "Medium" });
    expect(task.description).toContain("was shown 7930 times at average position 5.8");
    expect(db.agentRun.update.mock.calls[0]![0].data.output.options.map((o: { decision: string | null }) => o.decision)).toEqual(["added", null]);
    expect(db.agentRun.findFirst.mock.calls[0]![0].where).toEqual({ id: "run9", organizationId: "org1", agent: "content_planner" });
  });

  it('"Not this" only records the choice, so the idea is not offered again', async () => {
    const r = await decidePlanOption("org1", "run9", 1, "dismiss", "user1");
    expect(r.message).toBe('"Gutter Cleaning in Tallahassee" will not be offered again.');
    expect(db.contentItem.create).not.toHaveBeenCalled();
    expect(db.task.create).not.toHaveBeenCalled();
    expect(db.agentRun.update.mock.calls[0]![0].data.output.options.map((o: { decision: string | null }) => o.decision)).toEqual([null, "dismissed"]);
  });

  it("an option is decided once, and a missing one is refused", async () => {
    const decided = options();
    decided[0]!.decision = "added";
    db.agentRun.findFirst.mockResolvedValue({ id: "run9", clientId: "c2", provider: "anthropic", output: { options: decided } });
    expect(await decidePlanOption("org1", "run9", 0, "add")).toEqual({ ok: false, message: "That option is already in the Content Pipeline." });
    expect(await decidePlanOption("org1", "run9", 7, "add")).toMatchObject({ ok: false });
    db.agentRun.findFirst.mockResolvedValue(null);
    expect(await decidePlanOption("org1", "someone-elses-run", 0, "add")).toMatchObject({ ok: false });
    expect(db.contentItem.create).not.toHaveBeenCalled();
  });

  it("an approval the first version asked for still becomes a pipeline item on a yes; other approvals are not touched", async () => {
    const payload = { title: "Crawl Space Encapsulation", target_keyword: "crawl space encapsulation panama city", source: PLANNER_SOURCE, clientId: "c2" };
    expect(await acceptPlannedBrief({ id: "appr1", organizationId: "org1", kind: "content", payload })).toContain("in the Content Pipeline");
    expect(db.contentItem.create.mock.calls[0]![0].data).toMatchObject({ clientId: "c2", targetKeyword: "crawl space encapsulation panama city", status: "Brief" });
    expect(await acceptPlannedBrief({ id: "a2", organizationId: "org1", kind: "content", payload: { title: "Written by a person" } })).toBeNull();
    expect(await acceptPlannedBrief({ id: "a3", organizationId: "org1", kind: "custom", payload })).toBeNull();
    expect(db.contentItem.create).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ Task Checker */

describe("Task Checker: what it does with a task", () => {
  const at = (iso: string) => d(iso);
  const issue = (over: Partial<LinkedIssue>): LinkedIssue => ({ status: "RESOLVED", resolvedAt: at("2026-12-05T10:00:00Z"), lastSeenAt: at("2026-12-05T09:00:00Z"), checkStatus: "ok", lastCheckAt: at("2026-12-07T04:00:00Z"), ...over });
  const task = (status: string, updated = "2026-12-01T00:00:00Z") => ({ status, updatedAt: at(updated) });

  it("leaves alone a task that did not come from a check", () => {
    expect(taskVerdict(task("QA"), [], now)).toBe("not_checkable");
  });

  it("closes a task once every issue behind it has recovered and stayed recovered two hours", () => {
    expect(CLOSE_AFTER_HOURS).toBe(2);
    expect(taskVerdict(task("QA"), [issue({})], now)).toBe("close");
    expect(taskVerdict(task("Backlog"), [issue({}), issue({})], now)).toBe("close");
    expect(taskVerdict(task("QA"), [issue({ resolvedAt: at("2026-12-07T07:30:00Z") })], now)).toBe("wait");
    expect(taskVerdict(task("QA"), [issue({}), issue({ status: "OPEN", resolvedAt: null })], now)).toBe("wait");
    // The issue recovered, but the check has failed again since and nothing newer tracks it yet: not done.
    expect(taskVerdict(task("QA"), [issue({ checkStatus: "fail" })], now)).toBe("wait");
  });

  it("closes an old task when its issue recovered and then came back under a newer task, so one problem is not listed twice", () => {
    expect(taskVerdict(task("QA"), [issue({ checkStatus: "fail", cameBack: true })], now)).toBe("close");
    expect(taskVerdict(task("QA"), [issue({ checkStatus: "fail", cameBack: true }), issue({ checkStatus: "fail" })], now)).toBe("wait");
    // The newer task itself still has its open issue.
    expect(taskVerdict(task("Backlog"), [issue({ status: "OPEN", resolvedAt: null, checkStatus: "fail", cameBack: false })], now)).toBe("wait");
  });

  it("opens a task again when it was marked done and the check failed after that", () => {
    const open = issue({ status: "OPEN", resolvedAt: null, lastSeenAt: at("2026-12-06T22:15:00Z"), checkStatus: "fail", lastCheckAt: at("2026-12-06T22:15:00Z") });
    expect(taskVerdict(task("Completed", "2026-12-06T12:00:00Z"), [open], now)).toBe("reopen");
  });

  it("runs the check when a task was marked done and no check has run since, then waits for the result", () => {
    const open = issue({ status: "OPEN", resolvedAt: null, lastSeenAt: at("2026-12-05T22:15:00Z"), checkStatus: "fail", lastCheckAt: at("2026-12-05T22:15:00Z") });
    expect(taskVerdict(task("Completed", "2026-12-06T12:00:00Z"), [open], now)).toBe("check_now");
    expect(taskVerdict(task("Completed", "2026-12-05T12:00:00Z"), [{ ...open, lastSeenAt: at("2026-12-05T09:00:00Z"), checkStatus: "unknown" }], now)).toBe("wait");
    expect(taskVerdict(task("Completed"), [issue({})], now)).toBe("wait");
  });

  it("says what it did in one line", () => {
    expect(checkerHeadline({ closed: ["a", "b"], reopened: [], confirmed: [] })).toBe("Closed 2 tasks whose issues have recovered");
    expect(checkerHeadline({ closed: ["a"], reopened: ["b"], confirmed: ["c"] })).toBe("1 task was marked done but the check still fails; closed 1 task whose issues have recovered; confirmed 1 task by a fresh check");
  });
});

describe("Task Checker: one pass", () => {
  const monitor = { id: "m1", name: "Big Bend Gutters — Security headers", lastStatus: "ok", lastCheckAt: d("2026-12-07T04:00:00Z") };
  const linked = (taskId: string, over: Record<string, unknown> = {}) => ({ id: `inc-${taskId}`, taskId, status: "RESOLVED", resolvedAt: d("2026-12-05T10:00:00Z"), lastSeenAt: d("2026-12-05T09:00:00Z"), title: "Big Bend Gutters — Security headers: Missing HSTS", monitorId: "m1", monitor, ...over });
  const row = (id: string, status: string, updated = "2026-12-01T00:00:00Z") => ({ id, title: `Investigate: ${id}`, status, updatedAt: d(updated), description: "Automated incident.", client: { businessName: "Big Bend Gutters" } });

  beforeEach(() => {
    resetDatabase();
    db.task.updateMany.mockResolvedValue({ count: 1 });
    checks.runMonitorCheck.mockReset();
    checks.recordCheckResult.mockReset().mockResolvedValue({});
  });

  it("closes the tasks whose checks pass, with a note, and tells the owner once", async () => {
    db.incident.findMany
      .mockResolvedValueOnce([{ taskId: "t1" }, { taskId: "t2" }])
      .mockResolvedValueOnce([linked("t1"), linked("t2", { status: "OPEN", resolvedAt: null, monitorId: "m2" })])
      .mockResolvedValueOnce([{ monitorId: "m2", taskId: "t2" }]);
    db.task.findMany.mockResolvedValue([row("t1", "QA"), row("t2", "Backlog")]);

    const r = await runTaskChecker("org1", { now });

    expect(r).toEqual({ closed: ["Investigate: t1 (Big Bend Gutters)"], reopened: [], confirmed: [] });
    const update = db.task.updateMany.mock.calls[0]![0];
    expect(update.where).toEqual({ id: "t1", status: { not: "Completed" } });
    expect(update.data.status).toBe("Completed");
    expect(update.data.description).toBe(`Automated incident.\n\n${CHECKER_MARK} (2026-12-07): closed automatically. The check has passed since 2026-12-05.`);
    expect(checks.runMonitorCheck).not.toHaveBeenCalled();
    expect(db.agentRun.create.mock.calls[0]![0].data).toMatchObject({ agent: "task_checker", provider: "rules", headline: "Closed 1 task whose issues have recovered" });
    expect(notify.mock.calls[0]![0]).toMatchObject({ event: "team_report", severity: "info", path: "/delivery" });
  });

  it("closes the old task of an issue that recovered and came back, and leaves the newer task open", async () => {
    const failing = { ...monitor, lastStatus: "fail" };
    db.incident.findMany
      .mockResolvedValueOnce([{ taskId: "old" }, { taskId: "new" }])
      .mockResolvedValueOnce([linked("old", { monitor: failing }), linked("new", { status: "OPEN", resolvedAt: null, monitor: failing })])
      .mockResolvedValueOnce([{ monitorId: "m1", taskId: "new" }]);
    db.task.findMany.mockResolvedValue([row("old", "QA"), row("new", "Backlog")]);

    const r = await runTaskChecker("org1", { now });

    expect(r.closed).toEqual(["Investigate: old (Big Bend Gutters)"]);
    expect(db.task.updateMany).toHaveBeenCalledTimes(1);
    expect(db.task.updateMany.mock.calls[0]![0].where.id).toBe("old");
    expect(db.task.updateMany.mock.calls[0]![0].data.description).toContain("This issue recovered on 2026-12-05. It has come back since and is tracked in a newer task.");
    // The lookup for returned issues is scoped to the organization and to open issues that have a task.
    expect(db.incident.findMany.mock.calls[2]![0].where).toMatchObject({ organizationId: "org1", monitorId: { in: ["m1"] }, taskId: { not: null } });
  });

  it("opens a task again, and warns, when it was marked done but its check failed afterwards", async () => {
    db.incident.findMany.mockResolvedValueOnce([{ taskId: "t3" }]).mockResolvedValueOnce([linked("t3", { status: "OPEN", resolvedAt: null, lastSeenAt: d("2026-12-06T22:15:00Z"), monitor: { ...monitor, lastStatus: "fail" } })]);
    db.task.findMany.mockResolvedValue([row("t3", "Completed", "2026-12-06T12:00:00Z")]);

    const r = await runTaskChecker("org1", { now });

    expect(r.reopened).toEqual(["Investigate: t3 (Big Bend Gutters)"]);
    const update = db.task.update.mock.calls[0]![0];
    expect(update.data.status).toBe("InProgress");
    expect(update.data.description).toContain("opened again. It was marked done, but the check failed again on 2026-12-06: Big Bend Gutters — Security headers: Missing HSTS");
    expect(notify.mock.calls[0]![0]).toMatchObject({ severity: "warning" });
    expect(notify.mock.calls[0]![0].body).toContain("Marked done but the check still fails, so opened again:");
  });

  it("runs the check for a task marked done since the last check: a pass confirms it, a fail opens it again, and only one check is run per pass", async () => {
    const stale = { ...monitor, lastStatus: "fail", lastCheckAt: d("2026-12-05T22:15:00Z") };
    const open = (id: string) => linked(id, { status: "OPEN", resolvedAt: null, lastSeenAt: d("2026-12-05T22:15:00Z"), monitor: stale });
    db.incident.findMany.mockResolvedValueOnce([{ taskId: "t4" }, { taskId: "t5" }]).mockResolvedValueOnce([open("t4"), open("t5")]);
    db.task.findMany.mockResolvedValue([row("t4", "Completed", "2026-12-06T12:00:00Z"), row("t5", "Completed", "2026-12-06T12:00:00Z")]);
    checks.runMonitorCheck.mockResolvedValue({ status: "ok", detail: "All headers present" });

    const passed = await runTaskChecker("org1", { now });
    expect(passed.confirmed).toEqual(["Investigate: t4 (Big Bend Gutters)"]);
    expect(checks.runMonitorCheck).toHaveBeenCalledTimes(1);
    expect(checks.recordCheckResult).toHaveBeenCalledWith(stale, { status: "ok", detail: "All headers present" }, { trigger: "manual" });

    db.incident.findMany.mockResolvedValueOnce([{ taskId: "t4" }]).mockResolvedValueOnce([open("t4")]);
    db.task.findMany.mockResolvedValue([row("t4", "Completed", "2026-12-06T12:00:00Z")]);
    checks.runMonitorCheck.mockResolvedValue({ status: "fail", detail: "Missing HSTS" });
    const failed = await runTaskChecker("org1", { now });
    expect(failed.reopened).toEqual(["Investigate: t4 (Big Bend Gutters)"]);
    expect(db.task.update.mock.calls.at(-1)![0].data.description).toContain("the check still fails: Missing HSTS");
  });

  it("does nothing, and says nothing, when no task needs it", async () => {
    db.incident.findMany.mockResolvedValueOnce([]);
    expect(await runTaskChecker("org1", { now })).toEqual({ closed: [], reopened: [], confirmed: [] });
    db.incident.findMany.mockResolvedValueOnce([{ taskId: "t6" }]).mockResolvedValueOnce([linked("t6", { status: "OPEN", resolvedAt: null })]);
    db.task.findMany.mockResolvedValue([row("t6", "Backlog")]);
    await runTaskChecker("org1", { now });
    expect(db.agentRun.create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("Task Checker: the owner's options on one task", () => {
  const monitor = { id: "m1", name: "Security headers", lastStatus: "fail", lastCheckAt: d("2026-12-06T22:15:00Z") };
  const openIssue = { id: "inc1", taskId: "t1", status: "OPEN", resolvedAt: null, lastSeenAt: d("2026-12-06T22:15:00Z"), title: "Security headers: Missing HSTS", monitorId: "m1", monitor };
  const row = (status: string) => ({ id: "t1", title: "Investigate: Security headers", status, updatedAt: d("2026-12-01T00:00:00Z"), description: null, client: { businessName: "Big Bend Gutters" } });

  beforeEach(() => {
    resetDatabase();
    checks.runMonitorCheck.mockReset();
    checks.recordCheckResult.mockReset().mockResolvedValue({});
    db.task.findFirst.mockResolvedValue(row("Backlog"));
    db.incident.findMany.mockResolvedValue([openIssue]);
    db.incident.count.mockResolvedValue(0);
  });

  it('"Mark done" on a task from a check runs the check: a fail leaves the task open and says what the check saw', async () => {
    checks.runMonitorCheck.mockResolvedValue({ status: "fail", detail: "Missing HSTS; Missing X-Frame-Options" });
    const r = await settleTask("org1", "t1", "done", "user1", now);
    expect(r).toEqual({ outcome: "failed", message: "Not done yet. The check still fails: Missing HSTS; Missing X-Frame-Options" });
    expect(db.task.update).not.toHaveBeenCalled();
  });

  it("a pass closes the task, with the check as the reason", async () => {
    checks.runMonitorCheck.mockResolvedValue({ status: "ok", detail: "All headers present" });
    const r = await settleTask("org1", "t1", "check", "user1", now);
    expect(r).toEqual({ outcome: "passed", message: 'The check passes now, so "Investigate: Security headers" is closed.' });
    expect(db.task.update.mock.calls[0]![0].data).toMatchObject({ status: "Completed" });
    expect(db.task.update.mock.calls[0]![0].data.description).toContain("closed. The check was run and passed.");
    expect(checks.recordCheckResult).toHaveBeenCalledTimes(1);

    db.incident.count.mockResolvedValue(1);
    expect((await settleTask("org1", "t1", "check", "user1", now)).message).toContain("1 other issue is still open");
  });

  it("a check that could not be run changes nothing", async () => {
    checks.runMonitorCheck.mockResolvedValue({ status: "unknown" });
    expect(await settleTask("org1", "t1", "done", "user1", now)).toMatchObject({ outcome: "unknown" });
    expect(db.task.update).not.toHaveBeenCalled();
  });

  it("a task with no check behind it is closed on the owner's word, and cannot be checked by machine", async () => {
    db.incident.findMany.mockResolvedValue([]);
    expect(await settleTask("org1", "t1", "check", "user1", now)).toMatchObject({ outcome: "no_check" });
    expect(db.task.update).not.toHaveBeenCalled();
    expect(await settleTask("org1", "t1", "done", "user1", now)).toEqual({ outcome: "done", message: '"Investigate: Security headers" is marked done.' });
    expect(db.task.update.mock.calls[0]![0].data).toEqual({ status: "Completed" });
    expect(checks.runMonitorCheck).not.toHaveBeenCalled();
  });

  it("only reaches a task of the caller's own organization", async () => {
    db.task.findFirst.mockResolvedValue(null);
    expect(await settleTask("org1", "t-other", "done", "user1", now)).toMatchObject({ outcome: "not_found" });
    expect(db.task.findFirst.mock.calls[0]![0].where).toEqual({ id: "t-other", organizationId: "org1" });
  });
});

describe("the daily brief: which of the other agents' work it is told", () => {
  it("every issue note, a client that is not fine, and a brief that was written", () => {
    expect(worthBriefing("site_technician", {})).toBe(true);
    expect(worthBriefing("client_health", { level: "ok" })).toBe(false);
    expect(worthBriefing("client_health", { level: "watch" })).toBe(true);
    expect(worthBriefing("client_health", { level: "risk" })).toBe(true);
    expect(worthBriefing("content_planner", { skipped: "nothing" })).toBe(false);
    expect(worthBriefing("content_planner", { options: [] })).toBe(false);
    expect(worthBriefing("content_planner", { options: [{ title: "x" }] })).toBe(true);
    expect(worthBriefing("task_checker", { closed: ["a"] })).toBe(true);
    expect(worthBriefing("seo_analyst", {})).toBe(false);
  });
});
