import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  task: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
  agentRun: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  aiLog: { create: vi.fn() },
  organization: { findMany: vi.fn() },
  client: { findMany: vi.fn() },
}));
const ai = vi.hoisted(() => ({ aiStructured: vi.fn() }));
const factsMod = vi.hoisted(() => ({ gatherSeoFacts: vi.fn() }));
const notify = vi.hoisted(() => vi.fn());
const daily = vi.hoisted(() => ({ runTeamLead: vi.fn(), runAccountManager: vi.fn() }));
const technician = vi.hoisted(() => ({ nextIncidentForTechnician: vi.fn(), runSiteTechnician: vi.fn(), incidentPeriod: (id: string) => `incident:${id}` }));
const healthRun = vi.hoisted(() => ({ runClientHealth: vi.fn() }));
const planner = vi.hoisted(() => ({ runContentPlanner: vi.fn() }));
const checker = vi.hoisted(() => ({ runTaskChecker: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ai/llm-json", () => ai);
vi.mock("@/lib/team/seo-facts", () => factsMod);
vi.mock("@/lib/notifications/dispatch", () => ({ notify }));
vi.mock("@/lib/team/daily", () => daily);
vi.mock("@/lib/team/site-technician", () => technician);
vi.mock("@/lib/team/client-health-run", () => healthRun);
vi.mock("@/lib/team/content-planner", () => planner);
vi.mock("@/lib/team/task-check", () => checker);

import { MAX_BRIEF_LINES, bigChange, briefMessage, briefPrompt, ruleBrief, stuckCountsForBrief, stuckForBrief, tidyBrief, type BriefFacts } from "@/lib/team/brief";
import { TEAM, teamAgent } from "@/lib/team/roster";
import { MAX_ACTIONS, ruleSeoAnalysis, seoAnalysisSchema, seoAnalystPrompt, tidyAnalysis, type SeoFacts } from "@/lib/team/seo-analysis";
import { ANALYST_TASK_MARK, MAX_OPEN_ANALYST_TASKS, actionsToCreate, runSeoAnalyst } from "@/lib/team/seo-analyst";
import { ANALYST_EVERY_DAYS, EMPTY_TICK, TICK_MAX_PIECES, dailyDue, nextAnalystClient, runTeamTick, tickLine } from "@/lib/team/tick";
import { KIND_LABEL, reviewWork } from "@/lib/team/work-review";

const d = (iso: string) => new Date(iso);
const now = d("2026-12-06T09:00:00Z");

const facts: SeoFacts = {
  client: "Polar Insulation",
  period: { last7Days: { startDate: "2026-11-27", endDate: "2026-12-03" }, previous7Days: { startDate: "2026-11-20", endDate: "2026-11-26" } },
  search: [
    {
      site: "polarinsulation.us",
      last7Days: { clicks: 30, impressions: 3943, avgPosition: 14.4 },
      previous7Days: { clicks: 16, impressions: 2201, avgPosition: 13.2 },
      last28Days: { clicks: 71, impressions: 9985 },
      topQueriesLast7Days: [{ query: "crawl space insulation", clicksLast7Days: 0, impressionsLast7Days: 83, avgPositionLast7Days: 20.5 }],
      biggestMovesUp: [{ query: "insulation contractor panhandle", positionLast7Days: 16.3, positionPrevious7Days: 46.7, positionsGained: 30.5, impressionsLast28Days: 19 }],
      biggestMovesDown: [
        { query: "home air sealing gainesville fl", positionLast7Days: 81, positionPrevious7Days: 44, positionsGained: -37, impressionsLast28Days: 5 },
        { query: "crawl space encapsulation panama city", positionLast7Days: 47.3, positionPrevious7Days: 10.7, positionsGained: -36.6, impressionsLast28Days: 24 },
      ],
      queryMovement: { reportedInLast28Days: 629, movedUp: 53, movedDown: 57, noChange: 15, newThisWeek: 253, notSeenThisWeek: 251 },
    },
  ],
  analytics: [
    {
      property: "Polar Insulation",
      last7Days: { sessions: 180, users: 154, keyEvents: 0 },
      previous7Days: { sessions: 131, users: 119, keyEvents: 0 },
      organicSearchSessionsLast7Days: 44,
      topChannelsLast7Days: [{ channel: "Paid Search", sessions: 68 }],
    },
  ],
  siteIssues: [{ issue: "Security headers: Missing HSTS", severity: "WARNING", openDays: 19 }],
  openSeoTasks: [],
};

describe("the team", () => {
  it("has eleven scheduled agents and the Assistant, each saying when it works, how it decides and what still needs a person", () => {
    expect(TEAM.map((a) => a.id)).toEqual(["seo_analyst", "team_lead", "account_manager", "report_writer", "sales_agent", "researcher", "email_writer", "site_technician", "content_planner", "client_health", "task_checker", "assistant"]);
    for (const a of TEAM) {
      expect(a.schedule.length).toBeGreaterThan(10);
      expect(a.how.length).toBeGreaterThan(10);
      expect(a.needsYou.length).toBeGreaterThan(5);
    }
    expect(teamAgent("team_lead")!.how).toContain("no model");
    expect(teamAgent("nobody")).toBeUndefined();
  });
});

describe("SEO Analyst: what it is told and what it may answer", () => {
  it("gives Claude the facts and names every key it must return", () => {
    const prompt = seoAnalystPrompt(facts);
    expect(prompt).toContain('"client":"Polar Insulation"');
    expect(prompt).toContain('"last7Days":{"clicks":30');
    for (const key of ["headline", "summary", "findings", "actions", "data_gaps"]) expect(prompt).toContain(`- ${key}:`);
    expect(prompt).toContain("Do not invent");
  });

  it("accepts an analysis of the right shape and refuses an impact or priority it does not know", () => {
    const good = { headline: "h", summary: "s", findings: [{ title: "t", evidence: "e", impact: "good" }], actions: [{ title: "a", why: "w", priority: "High" }], data_gaps: [] };
    expect(seoAnalysisSchema.safeParse(good).success).toBe(true);
    expect(seoAnalysisSchema.safeParse({ ...good, findings: [{ title: "t", evidence: "e", impact: "great" }] }).success).toBe(false);
    expect(seoAnalysisSchema.safeParse({ ...good, actions: [{ title: "a", why: "w", priority: "Urgent" }] }).success).toBe(false);
  });

  it("keeps the lists inside their limits whoever wrote them", () => {
    const many = tidyAnalysis({
      headline: "  a   headline ",
      summary: "s",
      findings: Array.from({ length: 12 }, (_, i) => ({ title: `f${i}`, evidence: "e", impact: "neutral" as const })),
      actions: [{ title: " ", why: "empty", priority: "Low" as const }, ...Array.from({ length: 9 }, (_, i) => ({ title: `a${i}`, why: "w", priority: "Low" as const }))],
      data_gaps: ["", "gap"],
    });
    expect(many.headline).toBe("a headline");
    expect(many.findings).toHaveLength(6);
    expect(many.actions).toHaveLength(MAX_ACTIONS);
    expect(many.actions[0]!.title).toBe("a0");
    expect(many.data_gaps).toEqual(["gap"]);
  });
});

describe("SEO Analyst: the built-in rules", () => {
  it("report the clicks, the largest move that has enough impressions, and the oldest open issue", () => {
    const a = ruleSeoAnalysis(facts);
    expect(a.headline).toBe("Polar Insulation: 30 search clicks in the last 7 days (+14 on the 7 before)");
    expect(a.findings[0]!.evidence).toBe("30 clicks against 16 in the 7 days before (+14). Impressions 3943 against 2201.");
    // The 37-position drop has 5 impressions: too few to mention. The one with 24 is used.
    expect(a.findings.map((f) => f.title)).toContain('"crawl space encapsulation panama city" moved down');
    expect(a.findings.map((f) => f.title).join(" ")).not.toContain("gainesville");
    expect(a.actions.map((x) => x.title)).toEqual(['Review the page that ranks for "crawl space encapsulation panama city"', "Fix: Security headers: Missing HSTS"]);
    expect(a.summary).toContain("built-in rules");
  });

  it("say what is not measured instead of writing zeros", () => {
    const a = ruleSeoAnalysis({ ...facts, search: [], analytics: [], siteIssues: [] });
    expect(a.headline).toBe("Polar Insulation: search is not measured yet");
    expect(a.findings).toEqual([]);
    expect(a.actions).toEqual([]);
    expect(a.data_gaps).toHaveLength(2);
  });

  it("do not ask again for an issue that already has an open task", () => {
    const a = ruleSeoAnalysis({ ...facts, openSeoTasks: ["Fix: Security headers: Missing HSTS"] });
    expect(a.actions.map((x) => x.title)).not.toContain("Fix: Security headers: Missing HSTS");
  });
});

describe("SEO Analyst: which actions become tasks", () => {
  const actions = [
    { title: "Rewrite the crawl space page title", why: "w", priority: "High" as const },
    { title: "Fix the slow hero image", why: "w", priority: "Medium" as const },
    { title: "Add FAQ to the attic page", why: "w", priority: "Low" as const },
  ];
  it("adds at most two per run", () => {
    expect(actionsToCreate(actions, [], 0).map((a) => a.title)).toEqual(["Rewrite the crawl space page title", "Fix the slow hero image"]);
  });
  it("never repeats an open task, whatever the capitals", () => {
    expect(actionsToCreate(actions, ["rewrite the crawl space page TITLE "], 0).map((a) => a.title)).toEqual(["Fix the slow hero image", "Add FAQ to the attic page"]);
  });
  it("stops once six of its tasks are waiting for the client", () => {
    expect(actionsToCreate(actions, [], MAX_OPEN_ANALYST_TASKS)).toEqual([]);
    expect(actionsToCreate(actions, [], MAX_OPEN_ANALYST_TASKS - 1)).toHaveLength(1);
  });
});

describe("SEO Analyst: one run", () => {
  const client = { id: "c1", organizationId: "org1", businessName: "Polar Insulation" };
  const analysis = {
    headline: "Clicks nearly doubled",
    summary: "Clicks went from 16 to 30.",
    findings: [{ title: "Clicks up", evidence: "30 vs 16", impact: "good" as const }],
    actions: [{ title: "Improve the crawl space page", why: "It fell from 10.7 to 47.3.", priority: "Medium" as const }],
    data_gaps: [],
  };
  beforeEach(() => {
    vi.clearAllMocks();
    factsMod.gatherSeoFacts.mockResolvedValue(facts);
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: analysis, tokensUsed: 3200, costEstimate: 0.0007 });
    db.task.findMany.mockResolvedValue([]);
    db.task.count.mockResolvedValue(0);
    db.task.create.mockResolvedValue({});
    db.agentRun.create.mockResolvedValue({ id: "run1" });
    db.aiLog.create.mockResolvedValue({});
    notify.mockResolvedValue([]);
  });

  it("stores the analysis with the facts it was given, adds the task and tells the owner", async () => {
    const r = await runSeoAnalyst(client, { now });
    expect(r).toEqual({ ok: true, runId: "run1", headline: "Clicks nearly doubled", provider: "anthropic", tasksCreated: 1 });

    const task = db.task.create.mock.calls[0]![0].data;
    expect(task).toMatchObject({ clientId: "c1", title: "Improve the crawl space page", serviceType: "SEO", priority: "Medium" });
    expect(task.description).toContain(ANALYST_TASK_MARK);
    expect(task.description).toContain("2026-11-27 to 2026-12-03");

    const run = db.agentRun.create.mock.calls[0]![0].data;
    expect(run).toMatchObject({ agent: "seo_analyst", clientId: "c1", period: "2026-11-27..2026-12-03", provider: "anthropic", tasksCreated: 1, status: "ok" });
    expect(run.facts).toEqual(facts);
    expect(run.output.tasksCreated).toEqual(["Improve the crawl space page"]);

    const sent = notify.mock.calls[0]![0];
    expect(sent.event).toBe("team_report");
    expect(sent.title).toBe("SEO Analyst, Clicks nearly doubled");
    expect(sent.body).toContain("- Improve the crawl space page (task added)");
  });

  it("uses the built-in rules when Claude gives nothing, and says so in the record", async () => {
    ai.aiStructured.mockResolvedValue(null);
    const r = await runSeoAnalyst(client, { now });
    expect(r.provider).toBe("rules");
    expect(r.headline).toContain("30 search clicks");
    expect(db.agentRun.create.mock.calls[0]![0].data.provider).toBe("rules");
  });

  it("asked for by hand, it sends no message", async () => {
    await runSeoAnalyst(client, { now, announce: false });
    expect(notify).not.toHaveBeenCalled();
    expect(db.agentRun.create).toHaveBeenCalledTimes(1);
  });

  it("with no data source linked it records that and creates nothing", async () => {
    factsMod.gatherSeoFacts.mockResolvedValue(null);
    const r = await runSeoAnalyst(client, { now });
    expect(r.skipped).toBe("no data source linked");
    expect(ai.aiStructured).not.toHaveBeenCalled();
    expect(db.task.create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("Team Lead: what counts as stuck", () => {
  const task = (title: string, status: string, over: Partial<{ dueDate: Date | null; createdAt: Date; updatedAt: Date }> = {}) => ({
    title,
    client: "Polar Insulation",
    status,
    dueDate: over.dueDate ?? null,
    createdAt: over.createdAt ?? d("2026-12-05T00:00:00Z"),
    updatedAt: over.updatedAt ?? d("2026-12-05T00:00:00Z"),
  });

  it("lists late, blocked, unchecked and untouched work, with how long each has waited", () => {
    const r = reviewWork({
      now,
      tasks: [
        task("Late one", "InProgress", { dueDate: d("2026-12-01T00:00:00Z") }),
        task("Due tomorrow", "InProgress", { dueDate: d("2026-12-07T00:00:00Z") }),
        task("Blocked one", "Blocked", { updatedAt: d("2026-12-02T09:00:00Z") }),
        task("Checked yesterday", "QA", { updatedAt: d("2026-12-05T09:00:00Z") }),
        task("Waiting a week for a check", "QA", { updatedAt: d("2026-11-29T09:00:00Z") }),
        task("New backlog", "Backlog", { createdAt: d("2026-12-01T00:00:00Z") }),
        task("Old backlog", "Backlog", { createdAt: d("2026-11-01T00:00:00Z") }),
        task("Finished", "Completed", { dueDate: d("2026-11-01T00:00:00Z") }),
      ],
      approvals: [
        { title: "Outreach email to Acme", createdAt: d("2026-11-20T00:00:00Z") },
        { title: "Fresh approval", createdAt: d("2026-12-06T00:00:00Z") },
      ],
      reportDrafts: [{ client: "Polar Insulation", month: "2026-11", createdAt: d("2026-12-03T00:45:00Z") }],
      unscoredLeads: 2,
    });
    expect(r.items.map((i) => `${i.kind}:${i.title}:${i.days}`)).toEqual([
      "overdue_task:Late one:5",
      "blocked_task:Blocked one:4",
      "approval_waiting:Outreach email to Acme:16",
      "report_to_review:2026-11 report:3",
      "waiting_for_check:Waiting a week for a check:7",
      "stale_task:Old backlog:35",
      "lead_unscored:2 leads have no score:0",
    ]);
    expect(r.counts).toMatchObject({ overdue_task: 1, blocked_task: 1, approval_waiting: 1, report_to_review: 1, waiting_for_check: 1, stale_task: 1, lead_unscored: 1 });
    expect(r.headline).toBe(
      "Stuck: 1 late task, 1 blocked task, 1 waiting for your yes or no, 1 report draft to read, 1 done, waiting to be checked, 1 task nobody started, 2 leads have no score",
    );
  });

  it("says so when nothing is stuck", () => {
    const r = reviewWork({ now, tasks: [task("Due tomorrow", "InProgress", { dueDate: d("2026-12-07T00:00:00Z") })], approvals: [], reportDrafts: [], unscoredLeads: 0 });
    expect(r.items).toEqual([]);
    expect(r.headline).toBe("Nothing is stuck");
  });
});

describe("Account Manager: the daily brief", () => {
  const brief: BriefFacts = {
    date: "2026-12-06",
    sites: { openIssues: 15, criticalIssues: 0, openedInLast24Hours: ["New Vision Gutters — Page speed: LCP 16.7s"], resolvedInLast24Hours: [], checksPassing: 129, checksTotal: 144 },
    stuckCounts: [{ what: KIND_LABEL.overdue_task, count: 1 }],
    stuck: [{ what: KIND_LABEL.overdue_task, item: "Late one", client: "Polar Insulation", daysStuck: 5 }],
    stuckTotal: 1,
    approvalsWaiting: 17,
    reportDraftsToRead: 5,
    leads: { total: 29, addedInLast24Hours: 0, notScored: 0 },
    searchClicks: [
      { client: "Polar Insulation", last7Days: 30, previous7Days: 16 },
      { client: "Big Bend Gutters", last7Days: 3, previous7Days: 1 },
    ],
    visits: [{ client: "New Vision Gutters", last7Days: 165, previous7Days: 82 }],
    seoAnalyst: [{ client: "Polar Insulation", headline: "Clicks nearly doubled", tasksAdded: 1 }],
    otherAgents: [

      { agent: "Site Technician", client: "Big Bend Gutters", did: "bigbendgutters.com is missing the HSTS header, most likely because the host does not send it." },

      { agent: "Client Health", client: "Discount Gutters", did: "Discount Gutters: website visits fell from 43 to 15 week on week." },

    ],
    automations: [{ name: "Monthly report due", runs: 5, failed: 1 }],
  };

  it("only calls a traffic change big when it is at least 10 and at least a third", () => {
    expect(bigChange(30, 16)).toBe(true);
    expect(bigChange(3, 1)).toBe(false);
    expect(bigChange(105, 100)).toBe(false);
    expect(bigChange(100, 60)).toBe(true);
  });

  it("the built-in rules lead with what needs the owner and leave small changes out", () => {
    const b = ruleBrief(brief);
    expect(b.headline).toBe("3 things need you today; 15 site issues open.");
    expect(b.decisions).toEqual([
      "17 items are waiting for your yes or no in Review & Approvals.",
      "5 report drafts are waiting to be read in Reports.",
      "Late task: Late one (Polar Insulation), 5 days.",
    ]);
    expect(b.lines).toContain("New site issue: New Vision Gutters — Page speed: LCP 16.7s.");
    expect(b.lines).toContain("15 site issues are open; 129 of 144 checks passing.");
    expect(b.lines).toContain("Polar Insulation: 30 search clicks in the last 7 days against 16 the week before.");
    expect(b.lines.join(" ")).not.toContain("Big Bend Gutters");
    expect(b.lines).toContain("Automation failed: Monthly report due.");
  });

  it("sums up the Site Technician's notes in one line and passes on the other agents' findings", () => {
    const b = ruleBrief(brief);
    expect(b.lines).toContain("Site Technician: 1 website issue now has a fix note in Delivery.");
    expect(b.lines).toContain("Client Health, Discount Gutters: website visits fell from 43 to 15 week on week.");
    expect(briefPrompt(brief)).toContain('"otherAgents"');
  });

  it("says nothing needs the owner on a quiet morning", () => {
    const quiet = ruleBrief({
      ...brief,
      sites: { ...brief.sites, openIssues: 0, openedInLast24Hours: [] },
      stuck: [],
      approvalsWaiting: 0,
      reportDraftsToRead: 0,
      searchClicks: [],
      visits: [],
      seoAnalyst: [],
      otherAgents: [],
      automations: [],
    });
    expect(quiet.headline).toBe("Nothing new needs you today.");
    expect(quiet.decisions).toEqual([]);
    expect(quiet.lines).toEqual(["No open site issues; 129 of 144 checks passing."]);
  });

  it("is one message: the lines, then what needs the owner", () => {
    const m = briefMessage(tidyBrief({ headline: "Two things need you", lines: ["a", "b"], decisions: ["approve x"] }));
    expect(m).toEqual({ title: "Two things need you", body: "- a\n- b\n\nNeeds you:\n- approve x" });
    expect(briefMessage(tidyBrief({ headline: "h", lines: ["a"], decisions: [] })).body).toBe("- a");
  });

  it("keeps a long brief short and passes the Team Lead's items in plain words", () => {
    expect(tidyBrief({ headline: "h", lines: Array.from({ length: 20 }, (_, i) => `l${i}`), decisions: [] }).lines).toHaveLength(MAX_BRIEF_LINES);
    expect(stuckForBrief([{ kind: "overdue_task", title: "Late one", client: "Polar", days: 5, path: "/delivery" }])).toEqual([
      { what: "Late task", item: "Late one", client: "Polar", daysStuck: 5 },
    ]);
    expect(briefPrompt(brief)).toContain('"approvalsWaiting":17');
  });

  it("gives the brief a few of each kind of stuck work, not seventeen of one, and the real totals beside them", () => {
    const item = (kind: "approval_waiting" | "stale_task", n: number) => ({ kind, title: `${kind} ${n}`, client: null, days: 20 - n, path: "/x" });
    const items = [...Array.from({ length: 17 }, (_, n) => item("approval_waiting", n)), item("stale_task", 0), item("stale_task", 1)];
    const picked = stuckForBrief(items);
    expect(picked.filter((p) => p.what === "Waiting for your yes or no")).toHaveLength(3);
    expect(picked.filter((p) => p.what === "Task nobody started")).toHaveLength(2);
    expect(stuckCountsForBrief({ approval_waiting: 17, stale_task: 2, overdue_task: 0 })).toEqual([
      { what: "Waiting for your yes or no", count: 17 },
      { what: "Task nobody started", count: 2 },
    ]);
  });
});

describe("the team's schedule", () => {
  it("the morning's work runs once a day, from 04:00 UTC", () => {
    expect(dailyDue(d("2026-12-06T03:59:00Z"), null)).toBe(false);
    expect(dailyDue(d("2026-12-06T04:00:00Z"), null)).toBe(true);
    expect(dailyDue(d("2026-12-06T04:15:00Z"), d("2026-12-06T04:00:05Z"))).toBe(false);
    expect(dailyDue(d("2026-12-07T04:00:00Z"), d("2026-12-06T04:00:05Z"))).toBe(true);
  });

  it("the analyst takes never-analysed clients first, then whoever has waited longest", () => {
    const run = (clientId: string, iso: string, status = "ok") => ({ clientId, status, createdAt: d(iso) });
    expect(nextAnalystClient(now, ["a", "b", "c"], [run("a", "2026-12-05T00:00:00Z")])).toBe("b");
    expect(nextAnalystClient(now, ["a", "b"], [run("a", "2026-11-20T00:00:00Z"), run("b", "2026-11-25T00:00:00Z")])).toBe("a");
    expect(ANALYST_EVERY_DAYS).toBe(7);
  });

  it("nobody is due inside the week, and a failed client waits most of a day before another try", () => {
    const run = (clientId: string, iso: string, status = "ok") => ({ clientId, status, createdAt: d(iso) });
    expect(nextAnalystClient(now, ["a"], [run("a", "2026-12-01T00:00:00Z")])).toBeNull();
    expect(nextAnalystClient(now, ["a"], [run("a", "2026-12-06T08:00:00Z", "failed")])).toBeNull();
    expect(nextAnalystClient(now, ["a"], [run("a", "2026-12-05T08:00:00Z", "failed")])).toBe("a");
    // An old success followed by a fresh failure: the failure decides.
    expect(nextAnalystClient(now, ["a"], [run("a", "2026-11-01T00:00:00Z"), run("a", "2026-12-06T08:30:00Z", "failed")])).toBeNull();
  });
});

const ONE = { maxPieces: 1 };

describe("the team's share of a scheduler tick", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.organization.findMany.mockResolvedValue([{ id: "org1" }]);
    db.client.findMany.mockResolvedValue([{ id: "c1", organizationId: "org1", businessName: "Polar Insulation" }]);
    db.agentRun.findMany.mockResolvedValue([]);
    db.agentRun.create.mockResolvedValue({ id: "run1" });
    db.aiLog.create.mockResolvedValue({});
    db.task.findMany.mockResolvedValue([]);
    db.task.count.mockResolvedValue(0);
    factsMod.gatherSeoFacts.mockResolvedValue(facts);
    ai.aiStructured.mockResolvedValue(null);
    notify.mockResolvedValue([]);
    daily.runTeamLead.mockResolvedValue({ items: [], counts: {}, headline: "Nothing is stuck" });
    daily.runAccountManager.mockResolvedValue({});
    technician.nextIncidentForTechnician.mockReset().mockResolvedValue(null);
    technician.runSiteTechnician.mockReset().mockResolvedValue({});
    healthRun.runClientHealth.mockReset().mockResolvedValue({});
    planner.runContentPlanner.mockReset().mockResolvedValue({});
    checker.runTaskChecker.mockReset().mockResolvedValue({ closed: [], reopened: [], confirmed: [] });
  });

  const briefDone = () => db.agentRun.findFirst.mockResolvedValue({ createdAt: d("2026-12-06T04:00:05Z") });
  const doneThisWeek = (...agents: string[]) => db.agentRun.findMany.mockResolvedValue(agents.map((agent) => ({ agent, clientId: "c1", status: "ok", createdAt: d("2026-12-04T00:00:00Z") })));

  it("a critical website issue gets its note before the weekly work", async () => {
    briefDone();
    technician.nextIncidentForTechnician.mockImplementation(async (_org: string, o: { criticalOnly?: boolean }) => (o.criticalOnly ? "inc-critical" : "inc-other"));
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, issueNotes: 1 });
    expect(technician.runSiteTechnician).toHaveBeenCalledWith("org1", "inc-critical", { now });
    expect(factsMod.gatherSeoFacts).not.toHaveBeenCalled();
  });

  it("any other open issue gets its note only after the weekly work for every client", async () => {
    briefDone();
    technician.nextIncidentForTechnician.mockImplementation(async (_org: string, o: { criticalOnly?: boolean }) => (o.criticalOnly ? null : "inc-other"));
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, analysed: 1 });
    doneThisWeek("seo_analyst");
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, healthChecks: 1 });
    doneThisWeek("seo_analyst", "client_health");
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, contentPlans: 1 });
    expect(technician.runSiteTechnician).not.toHaveBeenCalled();

    doneThisWeek("seo_analyst", "client_health", "content_planner");
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, issueNotes: 1 });
    expect(technician.runSiteTechnician).toHaveBeenCalledWith("org1", "inc-other", { now });
  });

  it("does several pieces of work in one tick, up to the most a tick may do, so a backlog clears quickly", async () => {
    briefDone();
    doneThisWeek("seo_analyst", "client_health", "content_planner");
    technician.nextIncidentForTechnician.mockImplementation(async (_org: string, o: { criticalOnly?: boolean }) => (o.criticalOnly ? null : "inc-next"));
    expect(await runTeamTick(now)).toEqual({ ...EMPTY_TICK, issueNotes: TICK_MAX_PIECES });
    expect(TICK_MAX_PIECES).toBe(4);
    technician.runSiteTechnician.mockClear();
    expect(await runTeamTick(now, { budgetMs: 0 })).toEqual(EMPTY_TICK);
    expect(technician.runSiteTechnician).not.toHaveBeenCalled();
  });

  it("checks the tasks first on every tick, and counts what the Task Checker closed or reopened", async () => {
    briefDone();
    doneThisWeek("seo_analyst", "client_health", "content_planner");
    checker.runTaskChecker.mockResolvedValue({ closed: ["a", "b"], reopened: ["c"], confirmed: [] });
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, tasksChecked: 3 });
    expect(checker.runTaskChecker).toHaveBeenCalledWith("org1", { now });

    checker.runTaskChecker.mockRejectedValue(new Error("db down"));
    expect(await runTeamTick(now, ONE)).toEqual(EMPTY_TICK);
    expect(db.agentRun.create.mock.calls[0]![0].data).toMatchObject({ agent: "task_checker", status: "failed", error: "db down" });
  });

  it("the owner's Run the team now works on one organization and leaves the brief to its own button", async () => {
    db.agentRun.findFirst.mockResolvedValue(null);
    expect(await runTeamTick(now, { organizationId: "org7", skipBrief: true, maxPieces: 1 })).toEqual({ ...EMPTY_TICK, analysed: 1 });
    expect(db.organization.findMany).not.toHaveBeenCalled();
    expect(daily.runAccountManager).not.toHaveBeenCalled();
    expect(checker.runTaskChecker).toHaveBeenCalledWith("org7", { now });
  });

  it("after the analyst it checks one client's health, and plans content only after that", async () => {
    briefDone();
    doneThisWeek("seo_analyst");
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, healthChecks: 1 });
    expect(healthRun.runClientHealth).toHaveBeenCalledWith({ id: "c1", organizationId: "org1", businessName: "Polar Insulation" }, { now });
    expect(planner.runContentPlanner).not.toHaveBeenCalled();

    doneThisWeek("seo_analyst", "client_health");
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, contentPlans: 1 });
    expect(planner.runContentPlanner).toHaveBeenCalledTimes(1);

    doneThisWeek("seo_analyst", "client_health", "content_planner");
    expect(await runTeamTick(now, ONE)).toEqual(EMPTY_TICK);
  });

  it("a note, a health check or a content plan that fails is recorded as failed", async () => {
    briefDone();
    doneThisWeek("seo_analyst");
    healthRun.runClientHealth.mockRejectedValue(new Error("db down"));
    expect(await runTeamTick(now, ONE)).toEqual(EMPTY_TICK);
    expect(db.agentRun.create.mock.calls[0]![0].data).toMatchObject({ agent: "client_health", clientId: "c1", status: "failed", error: "db down" });

    doneThisWeek("seo_analyst", "client_health");
    planner.runContentPlanner.mockRejectedValue(new Error("no reply"));
    expect(await runTeamTick(now, ONE)).toEqual(EMPTY_TICK);
    expect(db.agentRun.create.mock.calls[1]![0].data).toMatchObject({ agent: "content_planner", clientId: "c1", status: "failed", error: "no reply" });

    doneThisWeek("seo_analyst", "client_health", "content_planner");
    technician.nextIncidentForTechnician.mockImplementation(async (_org: string, o: { criticalOnly?: boolean }) => (o.criticalOnly ? null : "inc-9"));
    technician.runSiteTechnician.mockRejectedValue(new Error("timeout"));
    expect(await runTeamTick(now, ONE)).toEqual(EMPTY_TICK);
    expect(db.agentRun.create.mock.calls[2]![0].data).toMatchObject({ agent: "site_technician", period: "incident:inc-9", status: "failed", error: "timeout" });
  });

  it("writes one log line for what it did, and none for a tick with nothing to do", () => {
    expect(tickLine(EMPTY_TICK)).toBeNull();
    expect(tickLine({ ...EMPTY_TICK, briefSent: 1 })).toBe("AI team: 1 daily brief");
    expect(tickLine({ ...EMPTY_TICK, issueNotes: 3, healthChecks: 1, contentPlans: 2, analysed: 1, tasksChecked: 12 })).toBe(
      "AI team: 1 client analysed, 1 client health check, 2 content plans, 3 website issue notes, 12 tasks checked",
    );
  });

  it("in the morning it writes the brief and leaves the analyst for the next tick", async () => {
    db.agentRun.findFirst.mockResolvedValue(null);
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, briefSent: 1 });
    expect(daily.runTeamLead).toHaveBeenCalledTimes(1);
    expect(daily.runAccountManager).toHaveBeenCalledTimes(1);
    expect(factsMod.gatherSeoFacts).not.toHaveBeenCalled();
  });

  it("once the brief is out it analyses one client", async () => {
    db.agentRun.findFirst.mockResolvedValue({ createdAt: d("2026-12-06T04:00:05Z") });
    expect(await runTeamTick(now, ONE)).toEqual({ ...EMPTY_TICK, analysed: 1 });
    expect(daily.runAccountManager).not.toHaveBeenCalled();
    expect(factsMod.gatherSeoFacts).toHaveBeenCalledTimes(1);
  });

  it("a brief that fails is recorded as failed, so it is not retried every 15 minutes", async () => {
    db.agentRun.findFirst.mockResolvedValue(null);
    daily.runAccountManager.mockRejectedValue(new Error("db down"));
    expect(await runTeamTick(now, ONE)).toEqual(EMPTY_TICK);
    expect(db.agentRun.create.mock.calls[0]![0].data).toMatchObject({ agent: "account_manager", status: "failed", error: "db down" });
  });

  it("an analysis that fails is recorded as failed for that client", async () => {
    db.agentRun.findFirst.mockResolvedValue({ createdAt: d("2026-12-06T04:00:05Z") });
    factsMod.gatherSeoFacts.mockRejectedValue(new Error("no connection"));
    expect(await runTeamTick(now, ONE)).toEqual(EMPTY_TICK);
    expect(db.agentRun.create.mock.calls[0]![0].data).toMatchObject({ agent: "seo_analyst", clientId: "c1", status: "failed", error: "no connection" });
  });

  it("does nothing before 04:00 UTC when every client was seen by every weekly agent this week", async () => {
    db.agentRun.findFirst.mockResolvedValue({ createdAt: d("2026-12-05T04:00:05Z") });
    doneThisWeek("seo_analyst", "client_health", "content_planner");
    expect(await runTeamTick(d("2026-12-06T02:00:00Z"), ONE)).toEqual(EMPTY_TICK);
    expect(daily.runTeamLead).not.toHaveBeenCalled();
    expect(factsMod.gatherSeoFacts).not.toHaveBeenCalled();
  });
});
