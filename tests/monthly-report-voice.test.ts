import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  client: { findMany: vi.fn() },
  report: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  assistantWatch: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  agentRun: { findFirst: vi.fn(), update: vi.fn() },
  auditLog: { create: vi.fn() },
  lead: { findMany: vi.fn(), findFirst: vi.fn() },
}));
const deliver = vi.hoisted(() => ({ deliverFile: vi.fn() }));
const drafts = vi.hoisted(() => ({
  draftMonthlyReport: vi.fn(),
  previousPeriod: (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7),
}));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/team/deliver", () => deliver);
vi.mock("@/lib/reports/monthly-draft", () => drafts);
vi.mock("@/lib/team/task-check", () => ({ settleTask: vi.fn() }));

import { wrapLines } from "@/lib/documents/pdf";
import { cleanMonth, isFinal, monthLabel, monthlyReportTable, type MonthlyReportRow } from "@/lib/reports/monthly-file";
import { decideAction, prepareAction } from "@/lib/team/act";
import { NO_ACTION, type RawAction } from "@/lib/team/actions";
import { startAgent } from "@/lib/team/dispatch";
import { loadReport } from "@/lib/team/report-data";
import { PAGE_WIDTH, reportFile } from "@/lib/team/reports";
import { clientWasSaid, whoseReport, reportWhenFinal, settleWatches, waitingReportRequests, watchLine, watchSentence, WATCH_ATTEMPTS, WATCH_DAYS } from "@/lib/team/watches";

const now = new Date("2026-12-07T09:00:00Z");
const founder = { id: "user1", role: "FOUNDER" };
const act = (over: Partial<RawAction>): RawAction => ({ ...NO_ACTION, ...over });
const clients = [
  { id: "c1", businessName: "Big Bend Gutters" },
  { id: "c2", businessName: "Polar Insulation" },
];

const report = (over: Partial<MonthlyReportRow> & { id?: string } = {}) => ({
  id: "rep1",
  month: "2026-11",
  status: "Draft",
  version: 1,
  organicSessions: 1240,
  organicLeads: 9,
  keywordGrowth: null,
  backlinkGrowth: null,
  gbpCalls: 31,
  gbpViews: 2210,
  contentPublished: 2,
  tasksCompleted: 6,
  issuesFixed: 1,
  reportSummary: "Visits from Google rose in November.\n\nThe attic insulation page moved to the first page for two searches.",
  nextMonthPlan: "Publish the crawl space page and fix the slow home page on phones.",
  evidence: { notes: ["Keyword growth is not recorded: no rank tracker is connected."] },
  client: { businessName: "Polar Insulation" },
  ...over,
});

beforeEach(() => {
  for (const table of Object.values(db)) for (const fn of Object.values(table)) fn.mockReset();
  deliver.deliverFile.mockReset();
  drafts.draftMonthlyReport.mockReset();
  db.client.findMany.mockResolvedValue(clients);
  db.report.findFirst.mockResolvedValue(null);
  db.assistantWatch.findFirst.mockResolvedValue(null);
  db.assistantWatch.findMany.mockResolvedValue([]);
  db.assistantWatch.create.mockResolvedValue({ id: "w1" });
  db.assistantWatch.updateMany.mockResolvedValue({ count: 1 });
  deliver.deliverFile.mockResolvedValue({ telegram: "sent", email: "not_set_up" });
});

describe("a monthly report as a file", () => {
  it("names months and tells a final report from a draft", () => {
    expect(monthLabel("2026-11")).toBe("November 2026");
    expect(monthLabel("last month")).toBe("last month");
    expect(cleanMonth(" 2026-11 ")).toBe("2026-11");
    expect(cleanMonth("2026-13")).toBe("");
    expect(cleanMonth("November")).toBe("");
    expect([isFinal("Draft"), isFinal("QA"), isFinal("Sent")]).toEqual([false, true, true]);
  });

  it("breaks running text into lines that fit, keeping paragraphs apart", () => {
    const lines = wrapLines("One two three four five six seven eight nine ten.\n\nSecond paragraph.", 120);
    expect(lines.length).toBeGreaterThan(3);
    expect(lines).toContain("");
    expect(lines.at(-1)).toBe("Second paragraph.");
    expect(lines.join(" ").replace(/\s+/g, " ")).toBe("One two three four five six seven eight nine ten. Second paragraph.");
    expect(wrapLines("", 120)).toEqual([]);
  });

  it("holds only what the report holds: its numbers, summary, plan and notes", () => {
    const table = monthlyReportTable(report(), "Polar Insulation", now);
    expect(table.title).toBe("Polar Insulation: monthly report, November 2026");
    expect(table.subtitle[0]).toBe("Status: Draft, not checked yet. Version 1.");
    expect(table.fileBase).toBe("polar-insulation-report-2026-11");
    expect(table.sections.map((s) => s.heading)).toEqual(["Numbers for the month", "Summary", "Plan for next month", "Notes on the numbers"]);
    const numbers = table.sections[0]!;
    expect(numbers.columns.reduce((n, c) => n + c.width, 0)).toBe(PAGE_WIDTH);
    expect(numbers.rows[0]).toEqual(["Visits from Google search (organic sessions)", "1,240"]);
    // A number nobody recorded is said to be missing, never shown as a zero.
    expect(numbers.rows.find((r) => r[0] === "Keyword growth")).toEqual(["Keyword growth", "Not recorded"]);
    expect(table.count).toBe(7);

    const file = reportFile(table, "pdf", "2026-12-07");
    expect(file.name).toBe("polar-insulation-report-2026-11_2026-12-07.pdf");
    expect(file.bytes.length).toBeGreaterThan(800);

    const bare = monthlyReportTable(report({ reportSummary: null, nextMonthPlan: null, evidence: null }), "Polar Insulation", now);
    expect(bare.sections.map((s) => s.heading)).toEqual(["Numbers for the month", "Summary", "Plan for next month"]);
    expect(bare.sections[1]!.rows).toEqual([]);
    expect(bare.sections[1]!.emptyText).toBe("No summary has been written yet.");
    expect(reportFile(bare, "pdf", "2026-12-07").bytes.length).toBeGreaterThan(400);
  });

  it("is loaded for the named client and month, and says so when there is none", async () => {
    expect(await loadReport("org1", "monthly_report", "", now)).toMatchObject({ ok: false, problem: expect.stringContaining("Which client") });

    const none = await loadReport("org1", "monthly_report", "Polar", now, "2026-10");
    expect(none).toMatchObject({ ok: false, problem: expect.stringContaining("Polar Insulation has no monthly report for October 2026") });
    expect(db.report.findFirst.mock.calls[0]![0].where).toEqual({ organizationId: "org1", clientId: "c2", isDemo: false, kind: "monthly", month: "2026-10" });

    db.report.findFirst.mockResolvedValue(report({ status: "QA" }));
    const found = await loadReport("org1", "monthly_report", "Polar Insulation", now);
    expect(found.ok && found.table.subtitle[0]).toBe("Status: Final, checked. Version 1.");
    // No month said: the newest one.
    expect(db.report.findFirst.mock.calls[1]![0].where).toEqual({ organizationId: "org1", clientId: "c2", isDemo: false, kind: "monthly" });
    expect(db.report.findFirst.mock.calls[1]![0].orderBy).toEqual([{ month: "desc" }, { version: "desc" }]);
  });
});

describe('"send me the report when it is final"', () => {
  const asked = (over: Partial<RawAction> = {}) => reportWhenFinal("org1", act({ type: "watch_report", client: "Polar", ...over }), "roman_urdu", now, "user1");

  it("asks which client when the name fits none", async () => {
    expect(await reportWhenFinal("org1", act({ type: "watch_report" }), "english", now, "user1")).toEqual({ ok: false, localized: true, problem: "Whose report should I send you when it is final? The clients are: Big Bend Gutters, Polar Insulation." });
    expect(await reportWhenFinal("org1", act({ type: "watch_report", client: "Acme" }), "english", now, "user1")).toMatchObject({ ok: false, problem: expect.stringContaining('no client called "Acme"') });
    expect(new Set((["english", "roman_urdu", "urdu_script"] as const).map((l) => whoseReport(l, ["Polar Insulation"]))).size).toBe(3);
    expect(db.assistantWatch.create).not.toHaveBeenCalled();
    expect(deliver.deliverFile).not.toHaveBeenCalled();
  });

  it("never takes a client the owner did not name", async () => {
    expect(clientWasSaid("Polar Insulation", ["Report jab final ho mujhe dena"])).toBe(false);
    expect(clientWasSaid("Polar Insulation", ["jab final ho mujhe dena", "Polar ki report kahan tak hai"])).toBe(true);
    // Misheard by the microphone, and a name spoken in Urdu, still count as named.
    expect(clientWasSaid("Polar Insulation", ["Poler ki report jab final ho bhej dena"])).toBe(true);
    expect(clientWasSaid("Polar Insulation", ["پولر کی رپورٹ جب فائنل ہو مجھے دینا"])).toBe(true);

    db.report.findFirst.mockResolvedValue(report());
    const guessed = await reportWhenFinal("org1", act({ type: "watch_report", client: "Polar Insulation" }), "roman_urdu", now, "user1", ["Report jab final ho mujhe dena"]);
    expect(guessed).toEqual({ ok: false, localized: true, problem: "Kis client ki report final hone par aap ko bhejun? Clients yeh hain: Big Bend Gutters, Polar Insulation." });
    expect(deliver.deliverFile).not.toHaveBeenCalled();
    expect(db.assistantWatch.create).not.toHaveBeenCalled();

    const named = await reportWhenFinal("org1", act({ type: "watch_report", client: "Polar Insulation" }), "roman_urdu", now, "user1", ["Polar ki report jab final ho mujhe dena"]);
    expect(named).toMatchObject({ ok: true, state: "draft_sent_watching" });

    // It took the wrong client, but the owner had said exactly one client's full name: that one is used.
    const other = await reportWhenFinal("org1", act({ type: "watch_report", client: "Polar Insulation" }), "roman_urdu", now, "user1", ["jab final ho to mujhe bhej dena", "Big Bend Gutters ki report kahan tak pohanchi?"]);
    expect(other).toMatchObject({ ok: true, client: "Big Bend Gutters" });
    expect(db.report.findFirst.mock.calls.at(-1)![0].where.clientId).toBe("c1");
  });

  it("sends a final report at once and remembers nothing", async () => {
    db.report.findFirst.mockResolvedValue(report({ status: "QA" }));
    const r = await asked();
    expect(r).toMatchObject({ ok: true, state: "sent_final", client: "Polar Insulation", month: "2026-11", file: { kind: "monthly_report", format: "pdf", month: "2026-11" } });
    expect(r.ok && r.outcome).toBe("Polar Insulation ki November 2026 ki report pehle se final hai, is liye file abhi aap ko bhej di hai.");
    expect(deliver.deliverFile).toHaveBeenCalledTimes(1);
    expect(deliver.deliverFile.mock.calls[0]![3]).toEqual({ telegram: true, email: true });
    expect(db.assistantWatch.create).not.toHaveBeenCalled();
  });

  it("sends a draft now and remembers to send the final one, once", async () => {
    db.report.findFirst.mockResolvedValue(report());
    const r = await asked({ deliver: "telegram" });
    expect(r).toMatchObject({ ok: true, state: "draft_sent_watching" });
    expect(deliver.deliverFile.mock.calls[0]![3]).toEqual({ telegram: true, email: false });
    expect(db.assistantWatch.create.mock.calls[0]![0].data).toEqual({ organizationId: "org1", kind: "report_final", clientId: "c2", subject: "2026-11", deliver: "telegram", requestedBy: "user1" });
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);

    // Asked again while the first request still waits: no second one.
    db.assistantWatch.findFirst.mockResolvedValue({ id: "w1" });
    await asked();
    expect(db.assistantWatch.create).toHaveBeenCalledTimes(1);

    // The draft could not be delivered: it says so, and still waits for the final one.
    deliver.deliverFile.mockResolvedValue({ telegram: "failed", email: "not_set_up" });
    const failed = await asked();
    expect(failed).toMatchObject({ ok: true, state: "draft_watching" });
    expect(failed.ok && failed.outcome).toContain("Draft abhi nahi bheja ja saka");
  });

  it("remembers a report that is not written yet, for last month or the month that was said", async () => {
    const r = await asked();
    expect(r).toMatchObject({ ok: true, state: "none_watching", month: "2026-11", file: null });
    expect(r.ok && r.outcome).toBe("Polar Insulation ki November 2026 ki report abhi likhi nahi gayi. Jaise hi final hogi, file khud aap ke paas aa jayegi.");
    expect(deliver.deliverFile).not.toHaveBeenCalled();
    expect(db.assistantWatch.create.mock.calls[0]![0].data).toMatchObject({ subject: "2026-11", deliver: "both" });

    await asked({ month: "2026-12" });
    expect(db.assistantWatch.create.mock.calls[1]![0].data.subject).toBe("2026-12");
  });

  it("says the same thing in each language without claiming what did not happen", () => {
    for (const language of ["english", "roman_urdu", "urdu_script"] as const) {
      const all = (["sent_final", "draft_sent_watching", "draft_watching", "none_watching"] as const).map((state) => watchSentence(language, { client: "Polar Insulation", month: "2026-11", state, status: "QA" }));
      expect(new Set(all).size).toBe(4);
      for (const s of all) expect(s).toContain("Polar Insulation");
    }
    expect(watchSentence("english", { client: "Polar Insulation", month: "2026-11", state: "none_watching" })).not.toMatch(/sent to you now/);
  });
});

describe("the scheduler settling those requests", () => {
  const waiting = (over: Record<string, unknown> = {}) => ({ id: "w1", organizationId: "org1", kind: "report_final", clientId: "c2", subject: "2026-11", deliver: "both", status: "waiting", attempts: 0, createdAt: new Date("2026-12-05T09:00:00Z"), ...over });

  it("leaves a draft waiting and sends nothing", async () => {
    db.assistantWatch.findMany.mockResolvedValue([waiting()]);
    db.report.findFirst.mockResolvedValue(report());
    expect(await settleWatches(now)).toEqual({ sent: 0, waiting: 1 });
    expect(deliver.deliverFile).not.toHaveBeenCalled();
    expect(db.assistantWatch.updateMany).not.toHaveBeenCalled();
    expect(watchLine({ sent: 0, waiting: 1 })).toBeNull();
  });

  it("sends a report that became final, once, to the owner's own channels", async () => {
    db.assistantWatch.findMany.mockResolvedValue([waiting({ deliver: "email" })]);
    db.report.findFirst.mockResolvedValue(report({ status: "QA" }));
    expect(await settleWatches(now, "org1")).toEqual({ sent: 1, waiting: 0 });
    expect(db.assistantWatch.findMany.mock.calls[0]![0].where).toEqual({ kind: "report_final", status: "waiting", organizationId: "org1" });
    expect(db.report.findFirst.mock.calls[0]![0].where).toEqual({ organizationId: "org1", clientId: "c2", isDemo: false, kind: "monthly", month: "2026-11" });
    // Claimed before it is sent, so two ticks at once cannot both send it.
    expect(db.assistantWatch.updateMany.mock.calls[0]![0]).toEqual({ where: { id: "w1", status: "waiting" }, data: { status: "sending" } });
    expect(deliver.deliverFile.mock.calls[0]![0]).toBe("org1");
    expect(deliver.deliverFile.mock.calls[0]![3]).toEqual({ telegram: false, email: true });
    expect(db.assistantWatch.update.mock.calls[0]![0]).toMatchObject({ where: { id: "w1" }, data: { status: "done", attempts: 1, outcome: "Sent (Final, checked)" } });
    expect(watchLine({ sent: 1, waiting: 0 })).toContain("1 sent");

    // Another tick already claimed it: nothing is sent twice.
    deliver.deliverFile.mockClear();
    db.assistantWatch.updateMany.mockResolvedValue({ count: 0 });
    expect(await settleWatches(now)).toEqual({ sent: 0, waiting: 0 });
    expect(deliver.deliverFile).not.toHaveBeenCalled();
  });

  it("tries a failed delivery again on a later tick and gives up after the limit", async () => {
    db.report.findFirst.mockResolvedValue(report({ status: "Sent" }));
    deliver.deliverFile.mockResolvedValue({ telegram: "failed", email: "not_set_up" });
    db.assistantWatch.findMany.mockResolvedValue([waiting()]);
    expect(await settleWatches(now)).toEqual({ sent: 0, waiting: 1 });
    expect(db.assistantWatch.update.mock.calls[0]![0].data).toMatchObject({ status: "waiting", attempts: 1 });

    db.assistantWatch.findMany.mockResolvedValue([waiting({ attempts: WATCH_ATTEMPTS - 1 })]);
    deliver.deliverFile.mockRejectedValue(new Error("network"));
    expect(await settleWatches(now)).toEqual({ sent: 0, waiting: 0 });
    expect(db.assistantWatch.update.mock.calls[1]![0].data).toMatchObject({ status: "failed", attempts: WATCH_ATTEMPTS, doneAt: now });
  });

  it("drops a request no report ever satisfied", async () => {
    db.assistantWatch.findMany.mockResolvedValue([waiting({ createdAt: new Date(now.getTime() - (WATCH_DAYS + 1) * 86_400_000) })]);
    expect(await settleWatches(now)).toEqual({ sent: 0, waiting: 0 });
    expect(db.assistantWatch.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: "w1", status: "waiting" }, data: { status: "expired" } });
    expect(db.report.findFirst).not.toHaveBeenCalled();
  });

  it("lists what is still waiting, by client and month", async () => {
    expect(await waitingReportRequests("org1")).toEqual([]);
    db.assistantWatch.findMany.mockResolvedValue([waiting()]);
    db.client.findMany.mockResolvedValue([clients[1]]);
    expect(await waitingReportRequests("org1")).toEqual([{ client: "Polar Insulation", month: "November 2026", askedOn: "2026-12-05" }]);
  });
});

describe("changing a report's status by voice", () => {
  const ask = (over: Partial<RawAction>) => prepareAction("org1", act({ type: "set_report_status", client: "Polar", ...over }), founder, now);

  it("is never done at once: it becomes a proposal that says what the change means", async () => {
    db.report.findFirst.mockResolvedValue({ id: "rep1", month: "2026-11", status: "Draft" });
    const p = await ask({ report_status: "QA" });
    expect(p).toMatchObject({
      ok: true,
      pending: {
        title: "Change Polar Insulation's report for November 2026",
        lines: ["Now: Draft, not checked yet", "Becomes: Final, checked"],
        warning: expect.stringContaining("not shown to the client"),
        data: { kind: "set_report_status", reportId: "rep1", client: "Polar Insulation", month: "2026-11", from: "Draft", to: "QA" },
      },
    });
    expect(db.report.updateMany).not.toHaveBeenCalled();

    db.report.findFirst.mockResolvedValue({ id: "rep1", month: "2026-11", status: "QA" });
    const sent = await ask({ report_status: "Sent" });
    expect(sent?.ok && sent.pending.warning).toContain("shown to the client in their portal");
  });

  it("refuses a step the report cannot take, and a role that may not", async () => {
    expect(await ask({ report_status: "QA" })).toEqual({ ok: false, problem: "Polar Insulation has no monthly report in the tool yet." });
    db.report.findFirst.mockResolvedValue({ id: "rep1", month: "2026-11", status: "Draft" });
    expect(await ask({ report_status: "Sent" })).toMatchObject({ ok: false, problem: expect.stringContaining("It is marked final first") });
    expect(await ask({ report_status: "Draft" })).toMatchObject({ ok: false, problem: expect.stringContaining("is already draft") });
    db.report.findFirst.mockResolvedValue({ id: "rep1", month: "2026-11", status: "Sent" });
    expect(await ask({ report_status: "QA" })).toMatchObject({ ok: false, problem: expect.stringContaining("already sent to the client") });
    expect(await prepareAction("org1", act({ type: "set_report_status", client: "Polar", report_status: "QA" }), { id: "u2", role: "VIEWER" }, now)).toEqual({ ok: false, problem: "Your role cannot change a report." });
    // Asking for the file when final is started at once in ask.ts, not proposed.
    expect(await prepareAction("org1", act({ type: "watch_report", client: "Polar" }), founder, now)).toBeNull();
  });

  it("on a yes changes it only from the status that was shown, then sends what was asked for", async () => {
    db.report.findFirst.mockResolvedValue({ id: "rep1", month: "2026-11", status: "Draft" });
    const p = await ask({ report_status: "QA" });
    if (!p?.ok) throw new Error("expected a proposal");
    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { question: "Polar ki report final kar do", pendingAction: p.pending } });
    db.report.updateMany.mockResolvedValue({ count: 1 });
    db.assistantWatch.findMany.mockResolvedValue([{ id: "w1", organizationId: "org1", kind: "report_final", clientId: "c2", subject: "2026-11", deliver: "both", status: "waiting", attempts: 0, createdAt: new Date("2026-12-05T09:00:00Z") }]);
    db.report.findFirst.mockResolvedValue(report({ status: "QA" }));

    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: true, message: "Polar Insulation's report for November 2026 is now: final, checked. The file was sent to you, as you had asked." });
    expect(db.report.updateMany).toHaveBeenCalledWith({ where: { id: "rep1", organizationId: "org1", status: "Draft" }, data: { status: "QA" } });
    expect(db.auditLog.create.mock.calls[0]![0].data).toMatchObject({ action: "report.update", entityId: "rep1" });
    expect(deliver.deliverFile).toHaveBeenCalledTimes(1);

    // Someone changed it on the Reports page in the meantime: nothing is written.
    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { pendingAction: p.pending } });
    db.report.updateMany.mockResolvedValue({ count: 0 });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toMatchObject({ ok: false, message: expect.stringContaining("changed by someone else") });
  });
});

describe("the Report Writer put to work by the Assistant", () => {
  it("writes last month's report for the named client in the background", async () => {
    const r = await startAgent("org1", act({ type: "run_agent", agent: "report_writer", client: "Polar" }), founder, now);
    expect(r).toMatchObject({ status: "started", detail: "The Report Writer is writing Polar Insulation's report for November 2026." });
    expect(drafts.draftMonthlyReport).not.toHaveBeenCalled();
    await r.background!();
    expect(drafts.draftMonthlyReport).toHaveBeenCalledWith({ organizationId: "org1", clientId: "c2", period: "2026-11" }, { finalAttempt: true });
  });

  it("does not write one that exists, and asks which client when none was named", async () => {
    db.report.findFirst.mockResolvedValue({ status: "Draft" });
    const r = await startAgent("org1", act({ type: "run_agent", agent: "report_writer", client: "Polar Insulation" }), founder, now);
    expect(r).toMatchObject({ status: "problem", detail: expect.stringContaining("is already written (draft, not checked yet)") });
    expect(r.background).toBeUndefined();
    expect(await startAgent("org1", act({ type: "run_agent", agent: "report_writer" }), founder, now)).toMatchObject({ status: "problem", detail: expect.stringContaining("Which client") });
  });
});
