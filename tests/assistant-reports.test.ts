import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  client: { findMany: vi.fn() },
  site: { findMany: vi.fn() },
  gscProperty: { findMany: vi.fn() },
  gscMetric: { findMany: vi.fn() },
  ga4Property: { findMany: vi.fn() },
  task: { findMany: vi.fn(), groupBy: vi.fn() },
  approvalRequest: { findMany: vi.fn(), count: vi.fn() },
  report: { findMany: vi.fn() },
  incident: { findMany: vi.fn(), groupBy: vi.fn(), count: vi.fn() },
  lead: { findMany: vi.fn(), findFirst: vi.fn() },
  invoice: { findMany: vi.fn(), count: vi.fn() },
  monitor: { findMany: vi.fn() },
  monitorCheck: { findMany: vi.fn() },
  agentRun: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn() },
  aiLog: { create: vi.fn() },
  auditLog: { create: vi.fn() },
  notificationLog: { createMany: vi.fn() },
}));
const ai = vi.hoisted(() => ({ aiStructured: vi.fn() }));
const daily = vi.hoisted(() => ({ reviewOpenWork: vi.fn(), gatherBriefFacts: vi.fn(), runTeamLead: vi.fn(), runAccountManager: vi.fn() }));
const checker = vi.hoisted(() => ({ settleTask: vi.fn() }));
const prospects = vi.hoisted(() => ({
  gatherProspectFacts: vi.fn(async () => ({ prospects: { waitingForReview: 0, waitingForEmail: 0, reviewedTotal: 0, outreachDraftsWaiting: 0, latestReviews: [] }, team: [] })),
}));
const office = vi.hoisted(() => {
  const none = { monthlyReports: [], reportsToSendWhenFinal: [], websiteFixes: { claudeCode: "Not connected yet", openIssuesWithNoFixWritten: 0, fixesWaitingForYourYes: [], approvedWaitingForClaudeCode: [], changedButCheckNotPassedYet: [] } };
  return { NO_OFFICE_FACTS: none, gatherOfficeFacts: vi.fn(async () => none) };
});

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/team/office-facts", () => office);
vi.mock("@/lib/ai/llm-json", () => ai);
vi.mock("@/lib/team/daily", () => daily);
vi.mock("@/lib/team/task-check", () => checker);
vi.mock("@/lib/team/prospect-facts", () => prospects);

import { decideAction, prepareAction } from "@/lib/team/act";
import { NO_ACTION, type RawAction } from "@/lib/team/actions";
import { answerQuestion } from "@/lib/team/ask";
import { deliverFile } from "@/lib/team/deliver";
import { loadReport, siteSpeeds } from "@/lib/team/report-data";
import { PAGE_WIDTH, REPORT_KINDS, REPORT_LABEL, columns, hostOf, isReportKind, reportFile, reportOutcome, speedFromDetail, type ReportTable } from "@/lib/team/reports";
import type { BriefFacts } from "@/lib/team/brief";

const now = new Date("2026-12-07T09:00:00Z");
const founder = { id: "user1", role: "FOUNDER" };
const act = (over: Partial<RawAction>): RawAction => ({ ...NO_ACTION, ...over });
const SLOW = "Performance 51/100 · LCP 13.3s · CLS 0. Slow: The largest element, the <section> element, is shown late. Also: Reduce unused JavaScript (Est savings of 269 KiB).";

const today: BriefFacts = {
  date: "2026-12-07",
  sites: { openIssues: 2, criticalIssues: 0, openedInLast24Hours: [], resolvedInLast24Hours: [], checksPassing: 10, checksTotal: 12 },
  stuckCounts: [],
  stuck: [],
  stuckTotal: 0,
  approvalsWaiting: 0,
  reportDraftsToRead: 0,
  leads: { total: 0, addedInLast24Hours: 0, notScored: 0 },
  searchClicks: [],
  visits: [],
  seoAnalyst: [],
  otherAgents: [],
  automations: [],
};

function reset() {
  for (const table of Object.values(db)) for (const fn of Object.values(table)) (fn as ReturnType<typeof vi.fn>).mockReset();
  for (const t of [db.client, db.site, db.gscProperty, db.gscMetric, db.ga4Property, db.task, db.approvalRequest, db.report, db.incident, db.lead, db.invoice, db.monitor, db.monitorCheck, db.agentRun]) t.findMany.mockResolvedValue([]);
  db.task.groupBy.mockResolvedValue([]);
  db.incident.groupBy.mockResolvedValue([]);
  db.incident.count.mockResolvedValue(0);
  db.approvalRequest.count.mockResolvedValue(0);
  db.invoice.count.mockResolvedValue(0);
  db.agentRun.findFirst.mockResolvedValue(null);
  db.agentRun.count.mockResolvedValue(0);
  db.agentRun.create.mockResolvedValue({ id: "run-1" });
  db.agentRun.update.mockResolvedValue({});
  db.aiLog.create.mockResolvedValue({});
  db.auditLog.create.mockResolvedValue({});
  db.notificationLog.createMany.mockResolvedValue({ count: 1 });
  db.client.findMany.mockResolvedValue([
    { id: "c1", businessName: "Discount Gutters", status: "Active", monthlyValue: null },
    { id: "c2", businessName: "Polar Insulation", status: "Active", monthlyValue: 1700 },
  ]);
  db.monitor.findMany.mockResolvedValue([
    { id: "m1", target: "https://www.discountgutters.net/", lastStatus: "fail", lastCheckAt: new Date("2026-12-06T18:45:00Z"), client: { businessName: "Discount Gutters" } },
    { id: "m2", target: "polarinsulation.us", lastStatus: "ok", lastCheckAt: new Date("2026-12-06T18:45:00Z"), client: { businessName: "Polar Insulation" } },
    { id: "m3", target: "https://jemwindows.com", lastStatus: "fail", lastCheckAt: new Date("2026-12-06T18:45:00Z"), client: null },
  ]);
  db.monitorCheck.findMany.mockResolvedValue([
    { monitorId: "m1", detail: SLOW },
    { monitorId: "m2", detail: "Performance 92/100 · LCP 2.1s · CLS 0" },
    { monitorId: "m3", detail: "Performance 61/100 · LCP 15.1s · CLS 0. Slow: The largest element, the background video, loads late." },
  ]);
  ai.aiStructured.mockReset();
  daily.reviewOpenWork.mockReset().mockResolvedValue({ items: [], counts: {}, headline: "" });
  daily.gatherBriefFacts.mockReset().mockResolvedValue(today);
  daily.runTeamLead.mockReset().mockResolvedValue({ items: [], counts: {}, headline: "" });
  daily.runAccountManager.mockReset().mockResolvedValue({});
  checker.settleTask.mockReset();
}

describe("reports: the pieces", () => {
  it("reads the score, the load time and the cause out of a page-speed result", () => {
    expect(speedFromDetail(SLOW)).toEqual({ score: 51, lcpSeconds: 13.3, cause: "The largest element, the <section> element, is shown late. Also: Reduce unused JavaScript (Est savings of 269 KiB)." });
    expect(speedFromDetail("Performance 92/100 · LCP 2.1s · CLS 0")).toEqual({ score: 92, lcpSeconds: 2.1, cause: "" });
    expect(speedFromDetail("PageSpeed returned no performance score")).toEqual({ score: null, lcpSeconds: null, cause: "" });
    expect(speedFromDetail(null)).toEqual({ score: null, lcpSeconds: null, cause: "" });
  });

  it("names a site by its host and makes a table's columns fill the page", () => {
    expect(hostOf("https://www.discountgutters.net/pricing")).toBe("discountgutters.net");
    expect(hostOf("polarinsulation.us")).toBe("polarinsulation.us");
    const cols = columns([["Website", 118], ["Score", 36, "right"], ["Cause", 10]]);
    expect(cols.reduce((n, c) => n + c.width, 0)).toBe(PAGE_WIDTH);
    expect(cols[1]).toEqual({ header: "Score", width: 36, align: "right" });
  });

  it("knows which reports exist", () => {
    expect(REPORT_KINDS).toContain("slow_sites");
    expect(isReportKind("slow_sites")).toBe(true);
    expect(isReportKind("payroll")).toBe(false);
    expect(Object.keys(REPORT_LABEL)).toEqual([...REPORT_KINDS]);
  });

  it("makes a real PDF or Excel file from the same rows", () => {
    const table: ReportTable = {
      kind: "slow_sites",
      title: "Slow websites",
      subtitle: ["Two of three.", "Made now."],
      sections: [{ heading: "Slow websites", columns: columns([["Website", 200], ["Score", 60, "right"], ["Cause", 10]]), rows: [["discountgutters.net", "51", "Hero section shown late"]], emptyText: "None." }],
      count: 1,
    };
    const pdf = reportFile(table, "pdf", "2026-12-07");
    expect(pdf).toMatchObject({ name: "slow-websites_2026-12-07.pdf", mime: "application/pdf" });
    expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.bytes.subarray(-6).toString("latin1")).toContain("%%EOF");
    const xlsx = reportFile(table, "excel", "2026-12-07");
    expect(xlsx.name).toBe("slow-websites_2026-12-07.xlsx");
    expect(xlsx.bytes.subarray(0, 2).toString("latin1")).toBe("PK");
  });

  it("says what happened to the file in the language of the conversation, and never more than happened", () => {
    const base = { label: "Slow websites", count: 2, format: "pdf" as const };
    expect(reportOutcome("english", { ...base, telegram: "sent", downloadHere: true })).toBe('The PDF "Slow websites" is ready, with 2 rows. Sent to your Telegram. You can also open it from the button below.');
    expect(reportOutcome("roman_urdu", { ...base, telegram: "sent", email: "failed", downloadHere: false })).toBe('"Slow websites" ki PDF tayar hai, is mein 2 lines hain. Telegram par bhej di hai. email par nahi bheji ja saki.');
    expect(reportOutcome("english", { ...base, count: 1, email: "not_set_up", downloadHere: false })).toBe('The PDF "Slow websites" is ready, with 1 row. Email is not set up, so it was not sent there.');
    const urdu = reportOutcome("urdu_script", { ...base, format: "excel", telegram: "sent", downloadHere: true });
    expect(urdu).toContain("ایکسل");
    expect(urdu).toContain("ٹیلی گرام پر بھیج دی ہے۔");
    expect(reportOutcome("english", { ...base, downloadHere: true })).not.toContain("Sent");
  });
});

describe("reports: the rows, from the tool's own records", () => {
  beforeEach(reset);

  it("lists the websites whose page-speed check fails, slowest first, and the ones that pass", async () => {
    const speeds = await siteSpeeds("org1");
    expect(speeds.map((s) => [s.site, s.slow, s.score])).toEqual([
      ["discountgutters.net", true, 51],
      ["jemwindows.com", true, 61],
      ["polarinsulation.us", false, 92],
    ]);
    expect(db.monitor.findMany.mock.calls[0]![0].where).toMatchObject({ organizationId: "org1", isDemo: false, enabled: true, environment: "production", type: "PAGE_SPEED" });

    const r = await loadReport("org1", "slow_sites", "", now);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.table.count).toBe(2);
    expect(r.table.subtitle[0]).toContain("2 of 3 checked");
    expect(r.table.subtitle[0]).toBe("Websites whose latest page-speed check failed: 2 of 3 checked.");
    expect(r.table.sections.map((s) => s.heading)).toEqual(["Slow websites", "What each check says is slow", "Websites that pass"]);
    expect(r.table.sections[0]!.rows[0]).toEqual(["discountgutters.net", "Discount Gutters", "51", "13.3s", "2026-12-06"]);
    expect(r.table.sections[0]!.rows[1]!.slice(0, 2)).toEqual(["jemwindows.com", "-"]);
    expect(r.table.sections[1]!.rows[0]).toEqual(["discountgutters.net", "The largest element, the <section> element, is shown late. Also: Reduce unused JavaScript (Est savings of 269 KiB)."]);
    expect(r.table.sections[2]!.rows).toEqual([["polarinsulation.us", "Polar Insulation", "92", "2.1s", "2026-12-06"]]);
    // No line under the title is longer than the page can show.
    for (const line of r.table.subtitle) expect(line.length).toBeLessThanOrEqual(110);
    expect(r.table.sections[0]!.columns.reduce((n, c) => n + c.width, 0)).toBe(PAGE_WIDTH);
  });

  it("narrows a report to the client the owner named, and does not guess an unknown one", async () => {
    const one = await loadReport("org1", "slow_sites", "polar", now);
    expect(one.ok && one.table.title).toBe("Slow websites for Polar Insulation");
    expect(db.monitor.findMany.mock.calls[0]![0].where.clientId).toBe("c2");
    expect(await loadReport("org1", "open_tasks", "Acme", now)).toEqual({ ok: false, problem: 'There is no client called "Acme". The clients are: Discount Gutters, Polar Insulation.' });
  });

  it("builds every kind of report for the right organization, with an honest empty line", async () => {
    for (const kind of REPORT_KINDS) {
      const r = await loadReport("org1", kind, "", now);
      if (kind === "monthly_report") {
        // One client's report: with no client named, the owner is asked which.
        expect(r.ok, kind).toBe(false);
        continue;
      }
      expect(r.ok, kind).toBe(true);
      if (!r.ok) continue;
      expect(r.table.sections[0]!.columns.reduce((n, c) => n + c.width, 0), kind).toBe(PAGE_WIDTH);
      expect(r.table.sections[0]!.emptyText, kind).toBeTruthy();
      expect(reportFile(r.table, "pdf", "2026-12-07").bytes.length, kind).toBeGreaterThan(400);
    }
    for (const t of [db.incident, db.task, db.approvalRequest, db.lead, db.agentRun]) expect(t.findMany.mock.calls[0]![0].where.organizationId).toBe("org1");
  });

  it("puts tasks, health and content ideas in their columns", async () => {
    db.task.findMany.mockResolvedValue([{ title: "Fix the contact form", status: "Backlog", priority: "High", dueDate: new Date("2026-12-12T12:00:00Z"), createdAt: new Date("2026-12-01T09:00:00Z"), client: { businessName: "Polar Insulation" } }]);
    const tasks = await loadReport("org1", "open_tasks", "", now);
    expect(tasks.ok && tasks.table.sections[0]!.rows).toEqual([["Polar Insulation", "Fix the contact form", "Backlog", "High", "2026-12-12", "6"]]);

    db.agentRun.findMany.mockResolvedValue([
      { agent: "client_health", clientId: "c1", output: { level: "watch", signals: [{ area: "site", level: "watch", evidence: "2 website issues are open, the oldest for 19 days." }] }, createdAt: new Date("2026-12-06T18:46:00Z") },
      { agent: "content_planner", clientId: "c2", output: { options: [{ title: "Attic Insulation Removal", target_keyword: "attic insulation removal service", totalImpressions: 311, evidence: { avgPosition: 15.3 }, decision: null }] }, createdAt: new Date("2026-12-06T19:00:00Z") },
    ]);
    const health = await loadReport("org1", "client_health", "", now);
    expect(health.ok && health.table.sections[0]!.rows).toEqual([
      ["Discount Gutters", "Watch", "2 website issues are open, the oldest for 19 days.", "2026-12-06"],
      ["Polar Insulation", "Not checked", "-", "-"],
    ]);
    const plan = await loadReport("org1", "content_plan", "", now);
    expect(plan.ok && plan.table.sections[0]!.rows).toEqual([["Polar Insulation", "Attic Insulation Removal", "attic insulation removal service", "311", "15.3", "To pick"]]);
    const overview = await loadReport("org1", "clients", "", now);
    expect(overview.ok && overview.table.sections[0]!.rows[1]).toEqual(["Polar Insulation", "Active", "$1,700", "-", "-", "0", "0", "Not checked"]);
  });
});

describe("reports: sending the file to the owner", () => {
  const file = { name: "slow-websites_2026-12-07.pdf", mime: "application/pdf", bytes: Buffer.from("%PDF-1.4 test") };
  const env = { TELEGRAM_BOT_TOKEN: "123:tok", TELEGRAM_CHAT_ID: "5550001", RESEND_API_KEY: "re_test", ALERT_EMAIL_TO: "owner@example.com", ALERT_EMAIL_FROM: "Valiant OS <alerts@example.com>" };
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  beforeEach(reset);

  it("sends it as a document to the alerts chat and as an attachment to the alerts inbox, and to nobody else", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => (String(url).includes("telegram") ? ok({ ok: true, result: {} }) : ok({ id: "email_1" }))) as unknown as typeof fetch;
    const sent = await deliverFile("org1", file, { title: "Slow websites", text: "2 of 3 checked." }, { telegram: true, email: true }, env, fetchImpl);
    expect(sent).toEqual({ telegram: "sent", email: "sent" });

    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const tg = calls.find((c) => String(c[0]).includes("telegram"))!;
    expect(tg[0]).toBe("https://api.telegram.org/bot123:tok/sendDocument");
    const form = tg[1].body as FormData;
    expect(form.get("chat_id")).toBe("5550001");
    expect((form.get("document") as File).name).toBe("slow-websites_2026-12-07.pdf");
    const mail = JSON.parse(calls.find((c) => String(c[0]).includes("resend"))![1].body);
    expect(mail.to).toEqual(["owner@example.com"]);
    expect(mail.attachments).toEqual([{ filename: "slow-websites_2026-12-07.pdf", content: file.bytes.toString("base64") }]);
    expect(db.notificationLog.createMany.mock.calls[0]![0].data.map((d: { channel: string; status: string; event: string }) => [d.channel, d.status, d.event])).toEqual([
      ["telegram", "sent", "team_report"],
      ["email", "sent", "team_report"],
    ]);
  });

  it("reports a channel that is not set up or that refused, without throwing", async () => {
    const refuse = vi.fn(async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect(await deliverFile("org1", file, { title: "x", text: "y" }, { telegram: true, email: true }, { TELEGRAM_BOT_TOKEN: "123:tok", TELEGRAM_CHAT_ID: "1" }, refuse)).toEqual({ telegram: "failed", email: "not_set_up" });
    const broken = vi.fn(async () => { throw new Error("https://api.telegram.org/bot123:tok/sendDocument failed"); }) as unknown as typeof fetch;
    expect(await deliverFile("org1", file, { title: "x", text: "y" }, { telegram: true, email: false }, env, broken)).toEqual({ telegram: "failed" });
    expect(await deliverFile("org1", file, { title: "x", text: "y" }, { telegram: false, email: false }, env, refuse)).toEqual({});
  });
});

describe("the Assistant: asked for a report", () => {
  const realFetch = globalThis.fetch;
  const sent: string[] = [];
  beforeEach(() => {
    reset();
    sent.length = 0;
    process.env.TELEGRAM_BOT_TOKEN = "123:tok";
    process.env.TELEGRAM_CHAT_ID = "5550001";
    delete process.env.RESEND_API_KEY;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      sent.push(String(url).split("/").pop()!);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = realFetch;
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_CHAT_ID;
    };
  });

  const understood = (over: Partial<RawAction>) =>
    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: { answer: "Do websites slow hain: discountgutters.net aur jemwindows.com.", language: "roman_urdu", action: act({ type: "send_report", report: "slow_sites", format: "pdf", deliver: "telegram", ...over }) } });

  it("in the app: makes the PDF, sends it to Telegram, says so itself, and offers the file for download; nothing waits for a yes", async () => {
    understood({});
    const r = await answerQuestion({ organizationId: "org1", question: "Slow websites ki list PDF mein bhejo", channel: "app_voice", actor: founder, now });
    expect(r.answer).toBe('Do websites slow hain: discountgutters.net aur jemwindows.com. "Slow websites" ki PDF tayar hai, is mein 2 lines hain. Telegram par bhej di hai. Neeche wale button se bhi khol sakte hain.');
    expect(r.file).toEqual({ kind: "slow_sites", format: "pdf", client: "", name: "slow-websites_2026-12-07.pdf" });
    expect(r.pending).toBeNull();
    expect(sent).toEqual(["sendDocument"]);
    expect(db.agentRun.create.mock.calls[0]![0].data.output.report).toMatchObject({ kind: "slow_sites", delivered: { telegram: "sent" } });
    // The data it answers from now includes each site's speed.
    const told = JSON.parse(String(ai.aiStructured.mock.calls[0]![1]).split("\n")[1]!);
    expect(told.siteSpeed[0]).toEqual({ site: "discountgutters.net", client: "Discount Gutters", score: 51, loadSeconds: 13.3, slow: true, checkedOn: "2026-12-06" });
  });

  it("says plainly when the place asked for is not set up, and 'here' sends nothing", async () => {
    understood({ deliver: "email", format: "excel" });
    const mail = await answerQuestion({ organizationId: "org1", question: "Email me the slow sites as Excel", channel: "app_text", actor: founder, now });
    expect(mail.answer).toContain("email set nahi hai, is liye wahan nahi gayi.");
    expect(mail.file?.name).toBe("slow-websites_2026-12-07.xlsx");
    expect(sent).toEqual([]);

    understood({ deliver: "here" });
    const here = await answerQuestion({ organizationId: "org1", question: "Slow sites ki PDF dikhao", channel: "app_text", actor: founder, now });
    expect(here.answer).not.toContain("bhej di");
    expect(sent).toEqual([]);
  });

  it("in Telegram: the file comes back into the chat, and nothing can be added from there", async () => {
    understood({ deliver: "here" });
    const r = await answerQuestion({ organizationId: "org1", question: "Slow websites ki PDF bhejo", channel: "telegram_text", now });
    expect(sent).toEqual(["sendDocument"]);
    expect(r.answer).toContain("Telegram par bhej di hai.");
    expect(r.file).toBeNull();

    ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: { answer: "Polar ne 500 bheje. Confirm?", language: "roman_urdu", action: act({ type: "record_payment", client: "Polar Insulation", amount: 500, date: "2026-12-07" }) } });
    const pay = await answerQuestion({ organizationId: "org1", question: "Polar ne 500 bheje", channel: "telegram_text", now });
    expect(pay.pending).toBeNull();
    expect(db.agentRun.create.mock.calls.at(-1)![0].data.output).not.toHaveProperty("pendingAction");
  });

  it("asks which report when the one named does not exist, and sends nothing with nobody signed in", async () => {
    understood({ report: "payroll" });
    const r = await answerQuestion({ organizationId: "org1", question: "Payroll ki report bhejo", channel: "app_text", actor: founder, now });
    expect(r.answer).toContain("I can send these reports: Slow websites, Open website issues");
    expect(r.file).toBeNull();
    understood({});
    const anon = await answerQuestion({ organizationId: "org1", question: "Slow websites ki PDF bhejo", channel: "app_text", now });
    expect(anon.file).toBeNull();
    expect(sent).toEqual([]);
  });
});

describe("the Assistant: asked for the daily brief now", () => {
  beforeEach(reset);
  const asked = () => ai.aiStructured.mockResolvedValue({ provider: "anthropic", value: { answer: "Aaj ka brief tayar kar raha hoon.", language: "roman_urdu", action: act({ type: "send_brief" }) } });

  it("writes and sends it at once in the app, and says what really happened", async () => {
    asked();
    const r = await answerQuestion({ organizationId: "org1", question: "Aaj ka brief bhejo", channel: "app_voice", actor: founder, now });
    expect(r.answer).toBe("Aaj ka brief tayar kar raha hoon. Daily brief aap ke alert channels par bhej diya hai.");
    expect(daily.runTeamLead).toHaveBeenCalledWith("org1", now);
    expect(daily.runAccountManager).toHaveBeenCalledTimes(1);
    expect(r.pending).toBeNull();

    asked();
    daily.runAccountManager.mockRejectedValue(new Error("no reply"));
    const failed = await answerQuestion({ organizationId: "org1", question: "Aaj ka brief bhejo", channel: "app_voice", actor: founder, now });
    expect(failed.answer).toBe("Brief abhi nahi likha ja saka.");
  });

  it("is refused for a role that may not, and is never run from Telegram or without a login", async () => {
    asked();
    const staff = await answerQuestion({ organizationId: "org1", question: "Aaj ka brief bhejo", channel: "app_text", actor: { id: "u2", role: "STAFF" }, now });
    expect(staff.answer).toBe("Aap ke role ko brief bhejne ki ijazat nahi.");
    asked();
    await answerQuestion({ organizationId: "org1", question: "Aaj ka brief bhejo", channel: "telegram_text", now });
    asked();
    await answerQuestion({ organizationId: "org1", question: "Aaj ka brief bhejo", channel: "app_text", now });
    expect(daily.runAccountManager).not.toHaveBeenCalled();
  });
});

describe("the Assistant: told a task is done", () => {
  beforeEach(() => {
    reset();
    db.task.findMany.mockResolvedValue([
      { id: "t1", title: "Fix the contact form" },
      { id: "t2", title: "Investigate: Polar Insulation — Security headers" },
      { id: "t3", title: "Investigate: Polar Insulation — Page speed" },
    ]);
  });

  it("finds the task by its title for that client and proposes closing it", async () => {
    const p = await prepareAction("org1", act({ type: "complete_task", client: "Polar Insulation", task_title: "fix the contact form" }), founder, now);
    expect(p).toMatchObject({ ok: true, pending: { title: "Mark a task done for Polar Insulation", lines: ["Task: Fix the contact form"], warning: null, data: { kind: "complete_task", taskId: "t1" } } });
    expect(db.task.findMany.mock.calls[0]![0].where).toMatchObject({ organizationId: "org1", clientId: "c2", status: { not: "Completed" } });

    db.incident.count.mockResolvedValue(1);
    const fromCheck = await prepareAction("org1", act({ type: "complete_task", client: "Polar Insulation", task_title: "Security headers" }), founder, now);
    expect(fromCheck?.ok && fromCheck.pending.warning).toContain("the check is run first");
  });

  it("asks which one when the words fit two tasks or none", async () => {
    expect(await prepareAction("org1", act({ type: "complete_task", client: "Polar Insulation", task_title: "Investigate" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("More than one open task") });
    expect(await prepareAction("org1", act({ type: "complete_task", client: "Polar Insulation", task_title: "Write the blog post" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("Which task for Polar Insulation is done?") });
    db.task.findMany.mockResolvedValue([]);
    expect(await prepareAction("org1", act({ type: "complete_task", client: "Polar Insulation", task_title: "anything" }), founder, now)).toEqual({ ok: false, problem: "Polar Insulation has no open task." });
  });

  it("on a yes closes it the same way the Mark done button does, and reports a check that still fails", async () => {
    const p = await prepareAction("org1", act({ type: "complete_task", client: "Polar Insulation", task_title: "Fix the contact form" }), founder, now);
    if (!p?.ok) throw new Error("expected a proposal");
    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { question: "contact form wala task ho gaya", pendingAction: p.pending } });

    checker.settleTask.mockResolvedValue({ outcome: "done", message: '"Fix the contact form" is marked done.' });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: true, message: '"Fix the contact form" is marked done.' });
    expect(checker.settleTask).toHaveBeenCalledWith("org1", "t1", "done", "user1", now);

    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { pendingAction: p.pending } });
    checker.settleTask.mockResolvedValue({ outcome: "failed", message: "Not done yet. The check still fails: Missing HSTS" });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: "Not done yet. The check still fails: Missing HSTS" });
    expect(db.agentRun.update.mock.calls.at(-1)![0].data.output.pendingAction.status).toBe("cancelled");
  });
});
