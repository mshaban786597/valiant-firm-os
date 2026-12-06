import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  lead: { findFirst: vi.fn(), update: vi.fn() },
  suppression: { findFirst: vi.fn() },
  approvalRequest: { findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
  outreachSend: { count: vi.fn(), createMany: vi.fn() },
  organization: { findUnique: vi.fn() },
}));
const ai = vi.hoisted(() => ({ aiStructured: vi.fn() }));
const researcher = vi.hoisted(() => ({
  latestResearch: vi.fn(),
  runResearcher: vi.fn(),
  recentFailures: vi.fn(),
  mayRetry: () => true,
  leadPeriod: (id: string) => `lead:${id}`,
  OPEN_LEAD_STATUSES: ["Raw", "Qualified", "OutreachQueue"],
}));
const runs = vi.hoisted(() => ({ saveAgentRun: vi.fn() }));
const audit = vi.hoisted(() => ({ writeAuditLog: vi.fn() }));
const log = vi.hoisted(() => ({ logAiEvent: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/ai/llm-json", () => ai);
vi.mock("@/lib/team/researcher", () => researcher);
vi.mock("@/lib/team/runs", () => runs);
vi.mock("@/lib/audit", () => audit);
vi.mock("@/lib/ai/log", () => log);

import { startSequence } from "@/lib/outreach/engine";
import { runEmailWriter } from "@/lib/team/email-writer";
import type { Dossier } from "@/lib/team/research";

const now = new Date("2026-12-07T09:00:00Z");
const lead = { id: "l1", organizationId: "org1", businessName: "Coastal Roofing Solutions", niche: "Roofing", city: "Tallahassee", state: "FL", websiteUrl: "https://coastalroofing.com", email: "office@coastalroofing.com", isDemo: false, outreachCategory: null, evidence: [] };

const SLOW = "In Google's speed test on a phone the home page scores 36 out of 100, and in that test it takes 7.1 seconds to show its main content";
const dossier: Dossier = {
  summary: "A family roofing company in Tallahassee.",
  services: ["Roof repair"],
  serviceArea: "Tallahassee",
  owner: { name: "Shawn Kellogg", quote: "Owner Shawn Kellogg started the company" },
  design: { verdict: "dated", looksLike: "A narrow fixed-width page.", observations: [] },
  problems: [
    { title: "The home page is slow on a phone", area: "speed", findingIds: ["speed.mobile_slow"], basis: "measured", why: "People leave before it shows", fix: "Compress the hero image" },
    { title: "There is no quote form", area: "conversion", findingIds: ["conversion.no_form"], basis: "unconfirmed", why: "x", fix: "y" },
  ],
  strengths: ["The service list is clear"],
  offer: "speed fixes",
  angle: "The speed score",
  fit: "strong",
  fitReason: "Slow and dated",
};
const review = (d: Dossier = dossier) => ({
  runId: "r1",
  createdAt: new Date("2026-12-06T10:00:00Z"),
  provider: "anthropic",
  output: {
    leadId: "l1",
    business: lead.businessName,
    website: "https://coastalroofing.com/",
    dossier: d,
    scores: { speedOnPhone: 36, speedOnDesktop: 71, googleSeoCheck: 83, accessibility: 70 },
    platform: "WordPress",
    pageBuilder: null,
    contact: { emails: [], phones: [], owner: null, contactForm: false, social: [] },
    findings: [
      { id: "speed.mobile_slow", area: "speed", severity: 3, basis: "measured", finding: SLOW, evidence: "", page: "" },
      { id: "conversion.no_form", area: "conversion", severity: 2, basis: "source", finding: "No contact or quote form was found in the source of the home or contact page", evidence: "", page: "" },
    ],
    ranking: [{ search: "roof repair", place: "Tallahassee, FL", position: 23, seenOn: "2026-12-01" }],
    pagesRead: [],
    gaps: [],
    emailAdded: false,
  },
});

const BODY = `Hi Shawn,

Google's speed test scores your home page 36 out of 100 on a phone, and in that test the main content takes 7.1 seconds to show.

For a roofer in Tallahassee that matters more than it sounds. Someone with a leak is searching on a phone, and a page that sits blank that long gets closed before your number shows. Your service list is clear once it loads, so the work is in getting people that far.

I work at Valiant Firm. We do local SEO, website rebuilds and speed fixes for local service businesses.

I wrote down exactly what I would change on the home page to make it load faster, in plain words. It is free and yours to use with whoever looks after the site.

Want me to send it over?`;
const claudeEmail = {
  subject: "Your home page on a phone",
  body: BODY,
  follow_up_1: "One more thing from the same look at the Coastal Roofing site: the page also looks like it was built some years ago, which can make people wonder if you are still taking jobs. The write-up covers that too.",
  follow_up_2: "Last note from me, Shawn. The write-up for the Coastal Roofing home page is still here if it is ever useful. I will not write again.",
  problems_used: ["p1"],
  why_this_angle: "The speed score is the most checkable thing on the site.",
};
const answer = (value: unknown) => ({ value, tokensUsed: 2100, costEstimate: 0.013, model: "claude-sonnet-5-5" });

beforeEach(() => {
  for (const group of [db, { ai }, { runs }, { audit }, { log }]) for (const table of Object.values(group)) for (const fn of Object.values(table)) (fn as ReturnType<typeof vi.fn>).mockReset();
  researcher.latestResearch.mockReset().mockResolvedValue(review());
  researcher.runResearcher.mockReset();
  db.lead.findFirst.mockResolvedValue(lead);
  db.lead.update.mockResolvedValue({});
  db.suppression.findFirst.mockResolvedValue(null);
  db.approvalRequest.findFirst.mockResolvedValue(null);
  db.approvalRequest.create.mockResolvedValue({ id: "a1" });
  db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
  db.outreachSend.count.mockResolvedValue(0);
  db.outreachSend.createMany.mockResolvedValue({ count: 3 });
  db.organization.findUnique.mockResolvedValue({ name: "Valiant Firm" });
  ai.aiStructured.mockResolvedValue(answer(claudeEmail));
  runs.saveAgentRun.mockResolvedValue("run-email");
  audit.writeAuditLog.mockResolvedValue(undefined);
  log.logAiEvent.mockResolvedValue(undefined);
  delete process.env.OUTREACH_BOOKING_URL;
  delete process.env.OUTREACH_POSTAL_ADDRESS;
  delete process.env.OUTREACH_SENDER_NAME;
});

describe("the Email Writer: one lead's email", () => {
  it("writes from the review, on the senior model, and leaves a draft for approval: nothing is scheduled or sent", async () => {
    const r = await runEmailWriter("org1", "l1", { now, requestedBy: "user1" });
    expect(r).toMatchObject({ ok: true, approvalId: "a1", subject: "Your home page on a phone", created: true, writer: "claude" });

    const made = db.approvalRequest.create.mock.calls[0]![0].data;
    expect(made).toMatchObject({ organizationId: "org1", kind: "outreach_email", entityType: "Lead", entityId: "l1", title: "Outreach email → Coastal Roofing Solutions", requestedBy: "user1" });
    // It is created waiting: no status is set, so the database's default (pending) applies.
    expect(made.status).toBeUndefined();
    expect(made.payload).toMatchObject({ to: "office@coastalroofing.com", subject: "Your home page on a phone", writer: "claude", followUps: [claudeEmail.follow_up_1, claudeEmail.follow_up_2] });
    expect(made.payload.body).toContain('Not interested? Reply "unsubscribe"');
    // What the approver reads: why, what it rests on, and that nothing is sent.
    expect(made.body).toContain("Written by the Email Writer from the Researcher's review of https://coastalroofing.com/ (2026-12-06).");
    expect(made.body).toContain(`measured: ${SLOW}`);
    expect(made.body).toContain("Follow-up 1");
    expect(made.body).toContain("Nothing is sent until you do.");
    expect(db.outreachSend.createMany).not.toHaveBeenCalled();

    expect(ai.aiStructured).toHaveBeenCalledTimes(1);
    expect(ai.aiStructured.mock.calls[0]![4]).toEqual({ model: "claude-sonnet-5-5" });
    // The writer is never shown the problem that could not be confirmed on the site.
    expect(ai.aiStructured.mock.calls[0]![1]).not.toContain("quote form");
    expect(runs.saveAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agent: "email_writer", period: "lead:l1", provider: "anthropic", costEstimate: 0.013 }));
    expect(audit.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "approval.request", entityId: "a1" }));
  });

  it("writes nothing for an address that asked not to be emailed", async () => {
    db.suppression.findFirst.mockResolvedValue({ id: "s1" });
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: false, reason: "suppressed" });
    expect(ai.aiStructured).not.toHaveBeenCalled();
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it("leaves a lead alone once its email was approved or anything was scheduled for it", async () => {
    db.approvalRequest.findFirst.mockResolvedValueOnce({ id: "approved" });
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: false, reason: "already_decided" });
    db.approvalRequest.findFirst.mockResolvedValue(null);
    db.outreachSend.count.mockResolvedValue(1);
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: false, reason: "already_decided" });
    expect(ai.aiStructured).not.toHaveBeenCalled();
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
    expect(db.approvalRequest.updateMany).not.toHaveBeenCalled();
  });

  it("replaces a draft that is still waiting, and backs off if a person decided it meanwhile", async () => {
    db.approvalRequest.findFirst.mockImplementation(async (q: { where: { status: string } }) => (q.where.status === "PENDING" ? { id: "waiting" } : null));
    const r = await runEmailWriter("org1", "l1", { now });
    expect(r).toMatchObject({ ok: true, approvalId: "waiting", created: false });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
    // Only while it is still pending.
    expect(db.approvalRequest.updateMany.mock.calls[0]![0].where).toEqual({ id: "waiting", status: "PENDING" });

    db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: false, reason: "already_decided" });
  });

  it("writes no email when the review found nothing it can stand behind", async () => {
    researcher.latestResearch.mockResolvedValue(review({ ...dossier, problems: [dossier.problems[1]!] }));
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: false, reason: "nothing_to_say" });
    expect(ai.aiStructured).not.toHaveBeenCalled();
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it("asks Claude once more when the draft fails the checks, then falls back to the plain template", async () => {
    const bad = { ...claudeEmail, body: BODY.replace("For a roofer in Tallahassee that matters more than it sounds.", "Studies show 53 percent of people leave. We guarantee results!") };
    ai.aiStructured.mockResolvedValueOnce(answer(bad)).mockResolvedValueOnce(answer(claudeEmail));
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: true, writer: "claude" });
    expect(ai.aiStructured).toHaveBeenCalledTimes(2);
    // The second request names what was wrong with the first.
    expect(ai.aiStructured.mock.calls[1]![1]).toContain("These numbers are not in the review: 53");
    expect(db.approvalRequest.create.mock.calls[0]![0].data.payload.body).not.toContain("guarantee");

    db.approvalRequest.create.mockClear();
    ai.aiStructured.mockReset().mockResolvedValue(answer(bad));
    const r = await runEmailWriter("org1", "l1", { now });
    expect(r).toMatchObject({ ok: true, writer: "template" });
    const made = db.approvalRequest.create.mock.calls[0]![0].data;
    expect(made.payload.body).not.toContain("guarantee");
    expect(made.payload.body).not.toContain("53 percent");
    expect(made.body).toContain("Written from the plain template, because the Email Writer's draft did not pass its checks twice.");
    expect(made.payload.followUps).toBeUndefined();
  });

  it("uses the plain template when Claude is not connected, and for a lead with no review", async () => {
    ai.aiStructured.mockResolvedValue(null);
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: true, writer: "template" });
    expect(db.approvalRequest.create.mock.calls[0]![0].data.body).toContain("because Claude is not connected");

    researcher.latestResearch.mockResolvedValue(null);
    db.approvalRequest.create.mockClear();
    ai.aiStructured.mockClear();
    expect(await runEmailWriter("org1", "l1", { now })).toMatchObject({ ok: true, writer: "template" });
    expect(ai.aiStructured).not.toHaveBeenCalled();
    expect(db.approvalRequest.create.mock.calls[0]![0].data.body).toContain("the Researcher has not reviewed this website yet");
  });

  it("reviews the website first when asked to, and reads only its own organization's lead", async () => {
    researcher.latestResearch.mockResolvedValueOnce(null).mockResolvedValue(review());
    researcher.runResearcher.mockResolvedValue({ ok: true });
    await runEmailWriter("org1", "l1", { now, requestedBy: "user1", research: true });
    expect(researcher.runResearcher).toHaveBeenCalledWith("org1", "l1", { now, userId: "user1" });
    expect(db.lead.findFirst.mock.calls[0]![0].where).toEqual({ id: "l1", organizationId: "org1" });

    db.lead.findFirst.mockResolvedValue(null);
    expect(await runEmailWriter("org1", "someone-elses", { now })).toMatchObject({ ok: false, reason: "lead_not_found" });
  });
});

describe("follow-ups written for one prospect", () => {
  it("are scheduled with the footer when the draft is approved, and fall back to the stock text when missing", async () => {
    await startSequence({ organizationId: "org1", leadId: "l1", toEmail: "office@coastalroofing.com", subject: "Your home page on a phone", body: "First email", isDemo: false, now, followUpBodies: [claudeEmail.follow_up_1] });
    const rows = db.outreachSend.createMany.mock.calls[0]![0].data as { step: number; subject: string; body: string }[];
    expect(rows.map((r) => r.step)).toEqual([0, 1, 2]);
    expect(rows[0]!.body).toBe("First email");
    expect(rows[1]!.subject).toBe("Re: Your home page on a phone");
    expect(rows[1]!.body.startsWith(claudeEmail.follow_up_1)).toBe(true);
    expect(rows[1]!.body).toContain('Not interested? Reply "unsubscribe"');
    // No second follow-up was written: the stock one is used, with its own footer.
    expect(rows[2]!.body).not.toContain(claudeEmail.follow_up_1);
    expect(rows[2]!.body).toContain("unsubscribe");
  });
});
