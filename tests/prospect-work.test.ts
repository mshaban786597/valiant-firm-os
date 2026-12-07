import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  lead: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  suppression: { findFirst: vi.fn() },
  approvalRequest: { count: vi.fn() },
  prospectTarget: { upsert: vi.fn() },
  client: { findMany: vi.fn() },
}));
const researcher = vi.hoisted(() => ({
  runResearcher: vi.fn(),
  nextLeadToResearch: vi.fn(),
  researchBacklog: vi.fn(),
  latestResearch: vi.fn(),
  leadPeriod: (id: string) => `lead:${id}`,
  OPEN_LEAD_STATUSES: ["Raw", "Qualified", "OutreachQueue"],
}));
const writer = vi.hoisted(() => ({ runEmailWriter: vi.fn(), nextLeadForEmail: vi.fn(), emailBacklog: vi.fn() }));
const runs = vi.hoisted(() => ({ saveAgentRun: vi.fn() }));
const agent = vi.hoisted(() => ({ runProspecting: vi.fn() }));
const search = vi.hoisted(() => ({ resolveSerpProvider: vi.fn() }));
const analyst = vi.hoisted(() => ({ runSeoAnalyst: vi.fn() }));
const health = vi.hoisted(() => ({ runClientHealth: vi.fn() }));
const planner = vi.hoisted(() => ({ runContentPlanner: vi.fn() }));
const technician = vi.hoisted(() => ({ nextIncidentForTechnician: vi.fn(), runSiteTechnician: vi.fn() }));
const tick = vi.hoisted(() => ({ runTeamTick: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/team/researcher", () => researcher);
vi.mock("@/lib/team/email-writer", () => writer);
vi.mock("@/lib/team/runs", () => runs);
vi.mock("@/lib/prospecting/agent", () => agent);
vi.mock("@/lib/prospecting/run-target", () => search);
vi.mock("@/lib/team/seo-analyst", () => analyst);
vi.mock("@/lib/team/client-health-run", () => health);
vi.mock("@/lib/team/content-planner", () => planner);
vi.mock("@/lib/team/site-technician", () => technician);
vi.mock("@/lib/team/tick", () => tick);

import { NO_ACTION, type RawAction } from "@/lib/team/actions";
import { AGENT_SAID, RUNNABLE_AGENTS, startAgent } from "@/lib/team/dispatch";
import { draftForLead, findProspects, oneProspectPiece, prospectLine, prospectStatus, prospectTick, reviewLeadNow, runProspectWork, workOnProspectsNow, type ProspectWork } from "@/lib/team/prospect-work";

const now = new Date("2026-12-07T09:00:00Z");
const founder = { id: "user1", role: "FOUNDER" };
const act = (over: Partial<RawAction>): RawAction => ({ ...NO_ACTION, type: "run_agent", ...over });
const fresh = (): ProspectWork => ({ researched: 0, emailsWritten: 0 });
const written = { ok: true, approvalId: "a1", subject: "Your home page on a phone", created: true, writer: "claude", runId: "r2", headline: "Acme Roofing: email written" };

beforeEach(() => {
  for (const group of [db, { researcher }, { writer }, { runs }, { agent }, { search }, { analyst }, { health }, { planner }, { technician }, { tick }]) {
    for (const table of Object.values(group)) for (const fn of Object.values(table)) if (typeof fn === "function" && "mockReset" in fn) (fn as ReturnType<typeof vi.fn>).mockReset();
  }
  researcher.runResearcher.mockResolvedValue({ ok: true, runId: "r1", headline: "Acme Roofing: slow on a phone", provider: "anthropic" });
  researcher.nextLeadToResearch.mockResolvedValue(null);
  researcher.researchBacklog.mockResolvedValue(0);
  researcher.latestResearch.mockResolvedValue(null);
  writer.runEmailWriter.mockResolvedValue(written);
  writer.nextLeadForEmail.mockResolvedValue(null);
  writer.emailBacklog.mockResolvedValue(0);
  runs.saveAgentRun.mockResolvedValue("run-id");
  db.lead.findUnique.mockResolvedValue({ email: "office@acmeroofing.com" });
  db.lead.findMany.mockResolvedValue([{ organizationId: "org1" }]);
  db.lead.count.mockResolvedValue(0);
  db.suppression.findFirst.mockResolvedValue(null);
  db.approvalRequest.count.mockResolvedValue(0);
});

describe("one lead at a time: review, then the email", () => {
  it("reviews the next waiting lead and writes its email when the lead has an address", async () => {
    researcher.nextLeadToResearch.mockResolvedValue("l1");
    const done = fresh();
    expect(await oneProspectPiece("org1", now, done)).toBe(true);
    expect(researcher.runResearcher).toHaveBeenCalledWith("org1", "l1", { now, userId: undefined, force: false });
    expect(writer.runEmailWriter).toHaveBeenCalledWith("org1", "l1", { now, requestedBy: undefined });
    expect(done).toEqual({ researched: 1, emailsWritten: 1 });
  });

  it("writes no email for a lead whose site publishes no address, or whose review failed", async () => {
    researcher.nextLeadToResearch.mockResolvedValue("l1");
    db.lead.findUnique.mockResolvedValue({ email: null });
    const noAddress = fresh();
    await oneProspectPiece("org1", now, noAddress);
    expect(noAddress).toEqual({ researched: 1, emailsWritten: 0 });
    expect(writer.runEmailWriter).not.toHaveBeenCalled();

    researcher.runResearcher.mockResolvedValue({ ok: false, runId: "r1", headline: "could not be read", provider: "rules", skipped: "site unreachable" });
    const failed = fresh();
    expect(await oneProspectPiece("org1", now, failed)).toBe(true);
    expect(failed).toEqual({ researched: 0, emailsWritten: 0 });
    expect(writer.runEmailWriter).not.toHaveBeenCalled();
  });

  it("with no review waiting, writes for the next reviewed lead; with nothing waiting, does nothing", async () => {
    writer.nextLeadForEmail.mockResolvedValue("l2");
    const done = fresh();
    expect(await oneProspectPiece("org1", now, done)).toBe(true);
    expect(researcher.runResearcher).not.toHaveBeenCalled();
    expect(done).toEqual({ researched: 0, emailsWritten: 1 });

    writer.nextLeadForEmail.mockResolvedValue(null);
    expect(await oneProspectPiece("org1", now, fresh())).toBe(false);
  });

  it("records why an email was not written, so the same lead is not tried again at once", async () => {
    writer.nextLeadForEmail.mockResolvedValue("l2");
    writer.runEmailWriter.mockResolvedValue({ ok: false, reason: "suppressed", headline: "Acme Roofing is on the do-not-email list, so no email was written." });
    const done = fresh();
    await oneProspectPiece("org1", now, done);
    expect(done.emailsWritten).toBe(0);
    expect(runs.saveAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agent: "email_writer", period: "lead:l2", status: "ok", output: { leadId: "l2", skipped: "suppressed" } }));

    runs.saveAgentRun.mockClear();
    writer.runEmailWriter.mockRejectedValue(new Error("database is down"));
    await oneProspectPiece("org1", now, fresh());
    expect(runs.saveAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agent: "email_writer", status: "failed", error: "database is down" }));

    // "Nothing worth writing about" is already recorded by the writer itself.
    runs.saveAgentRun.mockClear();
    writer.runEmailWriter.mockReset().mockResolvedValue({ ok: false, reason: "nothing_to_say", headline: "no problem worth writing about" });
    await oneProspectPiece("org1", now, fresh());
    expect(runs.saveAgentRun).not.toHaveBeenCalled();
  });

  it("works on the leads just asked about first, and stops starting new ones when the time is used", async () => {
    researcher.nextLeadToResearch.mockResolvedValueOnce("l9").mockResolvedValue(null);
    const done = await runProspectWork("org1", { budgetMs: 60_000, first: ["l1", "l2"], now });
    expect(researcher.runResearcher.mock.calls.map((c) => c[1])).toEqual(["l1", "l2", "l9"]);
    expect(done).toEqual({ researched: 3, emailsWritten: 3 });

    researcher.runResearcher.mockClear();
    expect(await runProspectWork("org1", { budgetMs: 0, first: ["l1"], now })).toEqual({ researched: 0, emailsWritten: 0 });
    expect(researcher.runResearcher).not.toHaveBeenCalled();
    // "Only the new ones": nothing from the backlog is taken.
    researcher.nextLeadToResearch.mockResolvedValue("l9");
    await runProspectWork("org1", { budgetMs: 60_000, first: ["l1"], maxLeads: 0, now });
    expect(researcher.runResearcher.mock.calls.map((c) => c[1])).toEqual(["l1"]);
  });
});

describe("the scheduler's share", () => {
  it("takes one lead per call, from the first organization that has one, and never throws", async () => {
    db.lead.findMany.mockResolvedValue([{ organizationId: "org1" }, { organizationId: "org2" }]);
    researcher.nextLeadToResearch.mockImplementation(async (org: string) => (org === "org2" ? "l5" : null));
    expect(await prospectTick(now)).toEqual({ researched: 1, emailsWritten: 1 });
    expect(researcher.runResearcher).toHaveBeenCalledTimes(1);
    expect(researcher.runResearcher.mock.calls[0]![0]).toBe("org2");
    expect(db.lead.findMany.mock.calls[0]![0].where).toMatchObject({ isDemo: false, websiteUrl: { not: null } });

    db.lead.findMany.mockRejectedValue(new Error("connection lost"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await prospectTick(now)).toEqual({ researched: 0, emailsWritten: 0 });
    quiet.mockRestore();
  });

  it("says what it did in one line, and nothing when it did nothing", () => {
    expect(prospectLine({ researched: 1, emailsWritten: 1 })).toBe("Prospects: 1 prospect reviewed, 1 outreach email drafted for approval");
    expect(prospectLine({ researched: 3, emailsWritten: 0 })).toBe("Prospects: 3 prospects reviewed");
    expect(prospectLine({ researched: 0, emailsWritten: 0 })).toBeNull();
  });

  it("counts what is waiting for this organization only", async () => {
    researcher.researchBacklog.mockResolvedValue(4);
    writer.emailBacklog.mockResolvedValue(2);
    db.lead.count.mockResolvedValue(25);
    db.approvalRequest.count.mockResolvedValue(17);
    expect(await prospectStatus("org1")).toEqual({ toReview: 4, toWrite: 2, reviewed: 25, draftsWaiting: 17 });
    expect(db.approvalRequest.count.mock.calls[0]![0].where).toMatchObject({ organizationId: "org1", kind: "outreach_email", status: "PENDING" });
  });
});

describe("asked for by hand: one lead's email", () => {
  const lead = { businessName: "Acme Roofing", websiteUrl: "https://acmeroofing.com", email: "office@acmeroofing.com" };

  it("writes at once when the website already has a review", async () => {
    db.lead.findFirst.mockResolvedValue(lead);
    researcher.latestResearch.mockResolvedValue({ runId: "r1", createdAt: now, provider: "anthropic", output: {} });
    const r = await draftForLead("org1", "l1", "user1", now);
    expect(r).toEqual({ ok: true, approvalId: "a1", message: 'The Email Writer wrote an outreach email for Acme Roofing: "Your home page on a phone". It is waiting in Review & Approvals; nothing was sent.' });
    expect(writer.runEmailWriter).toHaveBeenCalledWith("org1", "l1", { now, requestedBy: "user1" });
    expect(db.lead.findFirst.mock.calls[0]![0].where).toEqual({ id: "l1", organizationId: "org1" });
  });

  it("reviews the website first, after the answer, when it has not been reviewed", async () => {
    db.lead.findFirst.mockResolvedValue(lead);
    const r = await draftForLead("org1", "l1", "user1", now);
    expect(r.ok).toBe(true);
    expect(r.message).toContain("The Researcher is reviewing Acme Roofing's website now");
    expect(r.message).toContain("nothing is sent");
    expect(writer.runEmailWriter).not.toHaveBeenCalled();
    await r.background!();
    expect(writer.runEmailWriter).toHaveBeenCalledWith("org1", "l1", { now, requestedBy: "user1", research: true });
  });

  it("uses the plain template for a lead with no website, and says when there is no address to send to", async () => {
    db.lead.findFirst.mockResolvedValue({ businessName: "Acme Roofing", websiteUrl: null, email: null });
    writer.runEmailWriter.mockResolvedValue({ ...written, writer: "template" });
    const r = await draftForLead("org1", "l1", "user1", now);
    expect(r.background).toBeUndefined();
    expect(r.message).toContain("Drafted from the template,");
    expect(r.message).toContain("The lead has no email address yet");
    expect(researcher.latestResearch).not.toHaveBeenCalled();
  });

  it("writes nothing for an address that asked not to be emailed, or a lead that is gone", async () => {
    db.lead.findFirst.mockResolvedValue(lead);
    db.suppression.findFirst.mockResolvedValue({ id: "s1" });
    expect(await draftForLead("org1", "l1", "user1", now)).toEqual({ ok: false, message: "Acme Roofing is on the do-not-email list, so no email was drafted." });
    expect(db.suppression.findFirst.mock.calls[0]![0].where).toEqual({ organizationId: "org1", email: "office@acmeroofing.com" });
    expect(writer.runEmailWriter).not.toHaveBeenCalled();

    db.lead.findFirst.mockResolvedValue(null);
    expect(await draftForLead("org1", "gone", "user1", now)).toEqual({ ok: false, message: "That lead is no longer in Leads." });
  });

  it("passes on the writer's own reason when it would not write", async () => {
    db.lead.findFirst.mockResolvedValue(lead);
    researcher.latestResearch.mockResolvedValue({ runId: "r1", createdAt: now, provider: "anthropic", output: {} });
    writer.runEmailWriter.mockResolvedValue({ ok: false, reason: "already_decided", headline: "Acme Roofing already has an approved email, so it was not rewritten." });
    expect(await draftForLead("org1", "l1", "user1", now)).toEqual({ ok: false, message: "Acme Roofing already has an approved email, so it was not rewritten." });
  });
});

describe("asked for by hand: a review, or the whole backlog", () => {
  it("reviews a lead again when asked, in the background, and only where there is a website", async () => {
    db.lead.findFirst.mockResolvedValue({ businessName: "Acme Roofing", websiteUrl: "https://acmeroofing.com" });
    const r = await reviewLeadNow("org1", "l1", "user1");
    expect(r.ok).toBe(true);
    expect(researcher.runResearcher).not.toHaveBeenCalled();
    await r.background!();
    expect(researcher.runResearcher).toHaveBeenCalledWith("org1", "l1", { userId: "user1", force: true });
    expect(writer.runEmailWriter).not.toHaveBeenCalled();

    const both = await reviewLeadNow("org1", "l1", "user1", { thenEmail: true });
    await both.background!();
    expect(writer.runEmailWriter).toHaveBeenCalledTimes(1);

    db.lead.findFirst.mockResolvedValue({ businessName: "Acme Roofing", websiteUrl: null });
    expect(await reviewLeadNow("org1", "l1", "user1")).toMatchObject({ ok: false, message: expect.stringContaining("has no website") });
  });

  it("a failure in the background is swallowed and logged, never thrown at the request", async () => {
    db.lead.findFirst.mockResolvedValue({ businessName: "Acme Roofing", websiteUrl: "https://acmeroofing.com" });
    researcher.runResearcher.mockRejectedValue(new Error("boom"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await reviewLeadNow("org1", "l1", "user1");
    await expect(r.background!()).resolves.toBeUndefined();
    expect(quiet).toHaveBeenCalled();
    quiet.mockRestore();
  });

  it("starts on the waiting leads, or says that none is waiting", async () => {
    expect(await workOnProspectsNow("org1", "user1")).toMatchObject({ ok: true, message: expect.stringContaining("No lead is waiting") });
    expect((await workOnProspectsNow("org1", "user1")).background).toBeUndefined();

    researcher.researchBacklog.mockResolvedValue(4);
    writer.emailBacklog.mockResolvedValue(1);
    const r = await workOnProspectsNow("org1", "user1");
    expect(r.message).toContain("4 leads are waiting for a review and 1 reviewed lead is waiting for an email");
    expect(r.message).toContain("nothing is sent");
    researcher.nextLeadToResearch.mockResolvedValueOnce("l1").mockResolvedValue(null);
    await r.background!();
    expect(researcher.runResearcher).toHaveBeenCalledWith("org1", "l1", { now: expect.any(Date), userId: "user1", force: false });
  });
});

describe("finding new prospects", () => {
  const input = { organizationId: "org1", niche: "Roofing", keyword: "roof repair", city: "Tampa", state: "FL", userId: "user1" };

  beforeEach(() => {
    search.resolveSerpProvider.mockResolvedValue({ name: "ubersuggest", search: vi.fn() });
    db.prospectTarget.upsert.mockResolvedValue({ id: "t1" });
  });

  it("saves the search, adds what it finds, and hands back the reviews as work for afterwards", async () => {
    agent.runProspecting.mockResolvedValue({ status: "ok", resultsSeen: 40, added: [{ leadId: "l1", businessName: "Acme Roofing" }, { leadId: "l2", businessName: "Best Roofing" }], skipped: {} });
    const r = await findProspects(input);
    expect(r.ok).toBe(true);
    expect(r.added).toEqual(["Acme Roofing", "Best Roofing"]);
    expect(r.message).toContain("added 2 new prospects to Leads: Acme Roofing, Best Roofing");
    expect(r.message).toContain("nothing is sent");
    expect(db.prospectTarget.upsert.mock.calls[0]![0]).toMatchObject({ where: { organizationId_keyword_city_state: { organizationId: "org1", keyword: "roof repair", city: "Tampa", state: "FL" } }, update: { active: true } });
    expect(agent.runProspecting).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org1", keyword: "roof repair", targetId: "t1", maxNew: 8 }));
    expect(runs.saveAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agent: "sales_agent", status: "ok" }));

    expect(researcher.runResearcher).not.toHaveBeenCalled();
    researcher.nextLeadToResearch.mockResolvedValue("backlog-lead");
    await r.background!();
    // Only the new leads; the backlog stays with the schedule.
    expect(researcher.runResearcher.mock.calls.map((c) => c[1])).toEqual(["l1", "l2"]);
  });

  it("says so when nothing new was found, when the search failed, and when no search provider is connected", async () => {
    agent.runProspecting.mockResolvedValue({ status: "ok", resultsSeen: 40, added: [], skipped: {} });
    const none = await findProspects(input);
    expect(none).toMatchObject({ ok: true, added: [] });
    expect(none.message).toContain("no new low-ranking business found");
    expect(none.background).toBeUndefined();

    agent.runProspecting.mockResolvedValue({ status: "error", resultsSeen: 0, added: [], skipped: {}, error: "The search provider did not answer." });
    expect(await findProspects(input)).toEqual({ ok: false, added: [], message: "The search provider did not answer." });
    expect(runs.saveAgentRun).toHaveBeenLastCalledWith(expect.objectContaining({ agent: "sales_agent", status: "failed" }));

    search.resolveSerpProvider.mockResolvedValue(null);
    agent.runProspecting.mockClear();
    expect(await findProspects(input)).toMatchObject({ ok: false, message: expect.stringContaining("Connect Ubersuggest") });
    expect(agent.runProspecting).not.toHaveBeenCalled();
  });
});

describe("the Assistant putting an agent to work", () => {
  const clients = [{ id: "c1", organizationId: "org1", businessName: "Polar Insulation" }];
  const leads = [{ id: "l1", businessName: "Acme Roofing", city: "Tampa", email: "office@acmeroofing.com" }];

  beforeEach(() => {
    db.client.findMany.mockResolvedValue(clients);
    db.lead.findFirst.mockResolvedValue({ businessName: "Acme Roofing", websiteUrl: "https://acmeroofing.com", email: "office@acmeroofing.com" });
  });

  it("is refused for a role that may not, and asks which agent when the name is not one of the team", async () => {
    expect(await startAgent("org1", act({ agent: "researcher" }), { id: "u2", role: "VIEWER" }, now)).toMatchObject({ status: "not_allowed" });
    expect(await startAgent("org1", act({ agent: "accountant" }), founder, now)).toMatchObject({ status: "problem", detail: expect.stringContaining("Which one?") });
    expect(researcher.runResearcher).not.toHaveBeenCalled();
    expect(RUNNABLE_AGENTS).toEqual(["researcher", "email_writer", "seo_analyst", "client_health", "content_planner", "report_writer", "site_technician", "team"]);
  });

  it("starts the Researcher on the waiting leads, or says that nothing is waiting", async () => {
    expect(await startAgent("org1", act({ agent: "researcher" }), founder, now)).toMatchObject({ status: "nothing" });
    researcher.researchBacklog.mockResolvedValue(3);
    const r = await startAgent("org1", act({ agent: "Researcher" }), founder, now);
    expect(r.status).toBe("started");
    expect(typeof r.background).toBe("function");
    expect(researcher.runResearcher).not.toHaveBeenCalled();
  });

  it("works on the one lead that was named, and asks when the name fits none", async () => {
    db.lead.findMany.mockResolvedValue(leads);
    const review = await startAgent("org1", act({ agent: "researcher", lead: "Acme Roofing" }), founder, now);
    expect(review.status).toBe("started");
    await review.background!();
    expect(researcher.runResearcher).toHaveBeenCalledWith("org1", "l1", { now: expect.any(Date), userId: "user1", force: true });
    expect(writer.runEmailWriter).toHaveBeenCalledTimes(1);

    // The Email Writer for a reviewed lead writes at once.
    researcher.latestResearch.mockResolvedValue({ runId: "r1", createdAt: now, provider: "anthropic", output: {} });
    expect(await startAgent("org1", act({ agent: "email_writer", lead: "Acme Roofing" }), founder, now)).toMatchObject({ status: "drafted", detail: expect.stringContaining("nothing was sent") });

    db.lead.findMany.mockResolvedValue([]);
    expect(await startAgent("org1", act({ agent: "researcher", lead: "Nobody Inc" }), founder, now)).toEqual({ status: "problem", detail: 'There is no lead called "Nobody Inc" in the tool.' });
  });

  it("runs a client's agent for the client that was named, without sending a message, and asks when none was", async () => {
    const r = await startAgent("org1", act({ agent: "seo_analyst", client: "Polar Insulation" }), founder, now);
    expect(r).toMatchObject({ status: "started", detail: "The SEO Analyst is analysing Polar Insulation." });
    expect(analyst.runSeoAnalyst).not.toHaveBeenCalled();
    await r.background!();
    expect(analyst.runSeoAnalyst).toHaveBeenCalledWith(clients[0], { announce: false });

    await (await startAgent("org1", act({ agent: "client_health", client: "Polar" }), founder, now)).background!();
    expect(health.runClientHealth).toHaveBeenCalledWith(clients[0], { announce: false });
    await (await startAgent("org1", act({ agent: "content_planner", client: "Polar" }), founder, now)).background!();
    expect(planner.runContentPlanner).toHaveBeenCalledWith(clients[0], { announce: false });

    expect(await startAgent("org1", act({ agent: "seo_analyst" }), founder, now)).toMatchObject({ status: "problem", detail: expect.stringContaining("Which client") });
    expect(db.client.findMany.mock.calls[0]![0].where).toEqual({ organizationId: "org1", isDemo: false });
  });

  it("starts the Site Technician only when an issue has no note, and the whole team on what is due", async () => {
    technician.nextIncidentForTechnician.mockResolvedValue(null);
    expect(await startAgent("org1", act({ agent: "site_technician" }), founder, now)).toEqual({ status: "nothing", detail: "Every open website issue already has a note." });
    technician.nextIncidentForTechnician.mockResolvedValue("i1");
    await (await startAgent("org1", act({ agent: "site_technician" }), founder, now)).background!();
    expect(technician.runSiteTechnician).toHaveBeenCalledWith("org1", "i1", { announce: false });

    const team = await startAgent("org1", act({ agent: "team" }), founder, now);
    expect(team.status).toBe("started");
    await team.background!();
    // The brief is not sent from here: it has its own command.
    expect(tick.runTeamTick).toHaveBeenCalledWith(expect.any(Date), expect.objectContaining({ organizationId: "org1", skipBrief: true }));
  });

  it("has a sentence for each outcome in each language, and none of them claims an email was sent", () => {
    for (const status of ["started", "drafted", "nothing", "not_allowed"] as const) {
      for (const language of ["english", "roman_urdu", "urdu_script"] as const) expect(AGENT_SAID[status][language].length).toBeGreaterThan(10);
    }
    expect(AGENT_SAID.started.english).toContain("only becomes a draft");
    expect(AGENT_SAID.drafted.roman_urdu).toContain("Kuch bheja nahi gaya");
  });
});
