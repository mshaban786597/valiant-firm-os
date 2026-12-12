import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  approvalRequest: { findMany: vi.fn(), findFirst: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  outreachSend: { findFirst: vi.fn() },
  lead: { findMany: vi.fn() },
  client: { findMany: vi.fn() },
  agentRun: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn(), count: vi.fn(), findMany: vi.fn() },
  auditLog: { create: vi.fn() },
  aiLog: { create: vi.fn() },
}));
const engine = vi.hoisted(() => ({ startSequence: vi.fn(), processDueSends: vi.fn(), providerFor: vi.fn(), recipientAllowed: vi.fn(), liveSendingEnabled: vi.fn() }));
const work = vi.hoisted(() => ({ draftForLead: vi.fn(), findProspects: vi.fn() }));
const search = vi.hoisted(() => ({ resolveSerpProvider: vi.fn() }));
const planner = vi.hoisted(() => ({ acceptPlannedBrief: vi.fn(), decidePlanOption: vi.fn() }));
const checker = vi.hoisted(() => ({ settleTask: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/outreach/engine", () => engine);
vi.mock("@/lib/team/prospect-work", () => work);
vi.mock("@/lib/prospecting/run-target", () => search);
vi.mock("@/lib/team/content-planner", () => planner);
vi.mock("@/lib/team/task-check", () => checker);

import { decideApproval } from "@/lib/approvals/decide";
import { decideAction, prepareAction } from "@/lib/team/act";
import { ACTION_RULES, NO_ACTION, TELEGRAM_ACTION_RULES, pickByName, type PendingAction, type RawAction } from "@/lib/team/actions";

const now = new Date("2026-12-07T09:00:00Z");
const founder = { id: "user1", role: "FOUNDER" };
const act = (over: Partial<RawAction>): RawAction => ({ ...NO_ACTION, ...over });
const outreach = (id: string, name: string) => ({ id, title: `Outreach email → ${name}`, kind: "outreach_email", payload: { to: `office@${name.toLowerCase().replace(/[^a-z]/g, "")}.com`, subject: `A question about ${name}'s website`, body: "Hello..." } });
const waiting = [outreach("a1", "PRO Roofing"), outreach("a2", "Best Choice Roofing"), outreach("a3", "Sentinel Fencing"), { id: "a4", title: "Fix: add security headers", kind: "fix", payload: null }];

function reset() {
  for (const group of [db, { engine }, { work }, { search }, { planner }, { checker }]) for (const table of Object.values(group)) for (const fn of Object.values(table)) (fn as ReturnType<typeof vi.fn>).mockReset();
  db.approvalRequest.findMany.mockResolvedValue(waiting);
  db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
  db.approvalRequest.update.mockResolvedValue({});
  db.auditLog.create.mockResolvedValue({});
  db.agentRun.update.mockResolvedValue({});
  db.client.findMany.mockResolvedValue([{ id: "c1", businessName: "Polar Insulation" }]);
  engine.liveSendingEnabled.mockReturnValue(false);
  engine.providerFor.mockReturnValue(null);
  engine.recipientAllowed.mockReturnValue(false);
  engine.startSequence.mockResolvedValue({ created: 3 });
  planner.acceptPlannedBrief.mockResolvedValue(null);
}

describe("picking one thing by its name", () => {
  const items = ["Outreach email → PRO Roofing", "Outreach email → Best Choice Roofing", "Fix: add security headers"];
  it("takes the exact name, or the only one that contains what was said, and never guesses", () => {
    expect(pickByName("outreach email → pro roofing", items, (s) => s)).toEqual({ item: items[0] });
    expect(pickByName("Best Choice", items, (s) => s)).toEqual({ item: items[1] });
    expect(pickByName("roofing", items, (s) => s)).toEqual({ many: [items[0], items[1]] });
    expect(pickByName("Sunshine", items, (s) => s)).toEqual({ none: true });
    expect(pickByName("  ", items, (s) => s)).toEqual({ none: true });
  });
});

describe("the rules Claude is given for outreach and approvals", () => {
  it("one named item at a time, drafts never sent, and Telegram can do none of it", () => {
    expect(ACTION_RULES).toContain("One item at a time");
    expect(ACTION_RULES).toContain("The draft goes to Review & Approvals; nothing is sent");
    expect(ACTION_RULES).toContain("sending an email to a client or a prospect yourself");
    expect(TELEGRAM_ACTION_RULES).not.toContain("decide_approval");
    expect(TELEGRAM_ACTION_RULES).not.toContain("draft_outreach");
  });
});

describe("a yes or no to one waiting item, by voice", () => {
  beforeEach(reset);

  it("proposes approving the one named email, showing who it goes to and that nothing is sent while sending is off", async () => {
    const p = await prepareAction("org1", act({ type: "decide_approval", approval: "Outreach email → Best Choice Roofing", decision: "approve" }), founder, now);
    expect(p).toMatchObject({
      ok: true,
      pending: {
        title: "Approve: Outreach email → Best Choice Roofing",
        lines: ["To: office@bestchoiceroofing.com", "Subject: A question about Best Choice Roofing's website"],
        data: { kind: "decide_approval", approvalId: "a2", decision: "approve" },
      },
    });
    expect(p?.ok && p.pending.warning).toContain("Outreach sending is switched off: approving schedules this email, and nothing is sent now.");
    expect(db.approvalRequest.findMany.mock.calls[0]![0].where).toEqual({ organizationId: "org1", status: "PENDING" });
  });

  it("refuses to approve an outreach email by voice when sending is switched on, but still lets it be rejected", async () => {
    engine.liveSendingEnabled.mockReturnValue(true);
    expect(await prepareAction("org1", act({ type: "decide_approval", approval: "Sentinel Fencing", decision: "approve" }), founder, now)).toEqual({
      ok: false,
      problem: 'Outreach sending is switched on, so approving "Outreach email → Sentinel Fencing" would send the email. Read it and approve it on the Review & Approvals page.',
    });
    const reject = await prepareAction("org1", act({ type: "decide_approval", approval: "Sentinel Fencing", decision: "reject" }), founder, now);
    expect(reject).toMatchObject({ ok: true, pending: { title: "Reject: Outreach email → Sentinel Fencing", warning: "Rejecting sends nothing and changes nothing else." } });
    // Something that is not an email can be approved either way.
    expect(await prepareAction("org1", act({ type: "decide_approval", approval: "security headers", decision: "approve" }), founder, now)).toMatchObject({ ok: true, pending: { lines: ["Kind: fix"], warning: null } });
  });

  it("asks which one when the words fit several or none, and never approves them all", async () => {
    expect(await prepareAction("org1", act({ type: "decide_approval", approval: "Roofing", decision: "approve" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("More than one waiting item matches") });
    expect(await prepareAction("org1", act({ type: "decide_approval", approval: "all", decision: "approve" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("Which waiting item do you mean?") });
    expect(await prepareAction("org1", act({ type: "decide_approval", approval: "", decision: "approve" }), founder, now)).toMatchObject({ ok: false });
    db.approvalRequest.findMany.mockResolvedValue([]);
    expect(await prepareAction("org1", act({ type: "decide_approval", approval: "PRO Roofing", decision: "approve" }), founder, now)).toEqual({ ok: false, problem: "Nothing is waiting in Review & Approvals." });
  });

  it("is not offered to a role that may not decide", async () => {
    expect(await prepareAction("org1", act({ type: "decide_approval", approval: "PRO Roofing", decision: "approve" }), { id: "u2", role: "SALES" }, now)).toEqual({ ok: false, problem: "Your role cannot approve or reject." });
  });

  const stored = (pending: PendingAction) => db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { question: "PRO Roofing wali email approve kar do", pendingAction: pending } });
  const proposal = async (decision: "approve" | "reject") => {
    const p = await prepareAction("org1", act({ type: "decide_approval", approval: "PRO Roofing", decision }), founder, now);
    if (!p?.ok) throw new Error("expected a proposal");
    return p.pending;
  };

  it("on a yes goes through the same decision as the page's button: scheduled, not sent, while sending is off", async () => {
    stored(await proposal("approve"));
    db.approvalRequest.findUniqueOrThrow.mockResolvedValue({ id: "a1", organizationId: "org1", kind: "outreach_email", entityId: "lead1", isDemo: false, payload: waiting[0]!.payload });
    const r = await decideAction("org1", "run1", "confirm", founder, now);

    expect(r).toEqual({ ok: true, message: '"Outreach email → PRO Roofing": Approved — scheduled, not sent: real outreach sending is switched off.' });
    expect(db.approvalRequest.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: "a1", organizationId: "org1", status: "PENDING" }, data: { status: "APPROVED", decidedBy: "user1", decisionNote: "Decided through the Assistant" } });
    expect(engine.startSequence).toHaveBeenCalledTimes(1);
    // Nothing is handed to the sender: sending is off.
    expect(engine.processDueSends).not.toHaveBeenCalled();
    // Recorded once, by the decision itself, under the person who confirmed.
    expect(db.auditLog.create.mock.calls.map((c) => [c[0].data.action, c[0].data.userId])).toEqual([["approval.approved", "user1"]]);
  });

  it("on a yes to reject: marks it rejected and starts nothing", async () => {
    stored(await proposal("reject"));
    db.approvalRequest.findUniqueOrThrow.mockResolvedValue({ id: "a1", organizationId: "org1", kind: "outreach_email", entityId: "lead1", isDemo: false, payload: waiting[0]!.payload });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: true, message: 'Rejected "Outreach email → PRO Roofing". Nothing was sent or changed.' });
    expect(db.approvalRequest.updateMany.mock.calls[0]![0].data.status).toBe("REJECTED");
    expect(engine.startSequence).not.toHaveBeenCalled();
  });

  it("says so when someone decided it in the meantime, and does nothing twice", async () => {
    stored(await proposal("approve"));
    db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    db.approvalRequest.findFirst.mockResolvedValue({ status: "REJECTED" });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: '"Outreach email → PRO Roofing" was already rejected.' });
    expect(engine.startSequence).not.toHaveBeenCalled();

    stored(await proposal("approve"));
    db.approvalRequest.findFirst.mockResolvedValue(null);
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: "That item is no longer in Review & Approvals." });
  });
});

describe("the decision itself (the page's button and the Assistant share it)", () => {
  beforeEach(reset);
  const row = (kind: string, payload: unknown = null) => ({ id: "a1", organizationId: "org1", kind, entityId: "lead1", isDemo: false, payload });

  it("sends the first email only when a sender is on and the address is allowed", async () => {
    db.approvalRequest.findUniqueOrThrow.mockResolvedValue(row("outreach_email", { to: "muhammad@valiantfirm.com", subject: "s", body: "b" }));
    engine.providerFor.mockReturnValue({ name: "resend" });
    expect((await decideApproval({ organizationId: "org1", id: "a1", decision: "APPROVED", userId: "user1" })).ok && engine.processDueSends).not.toHaveBeenCalled();

    engine.recipientAllowed.mockReturnValue(true);
    db.outreachSend.findFirst.mockResolvedValue({ status: "sent", provider: "resend", providerMessageId: "m1", cancelReason: null });
    const sent = await decideApproval({ organizationId: "org1", id: "a1", decision: "APPROVED", userId: "user1" });
    expect(sent).toMatchObject({ ok: true, outcome: "Email accepted by resend (ref m1) for muhammad@valiantfirm.com; 2 follow-ups scheduled" });
    expect(engine.processDueSends).toHaveBeenCalledTimes(1);
  });

  it("an email with no address, a fix and a plain request each get their own truthful outcome", async () => {
    db.approvalRequest.findUniqueOrThrow.mockResolvedValue(row("outreach_email", {}));
    expect(await decideApproval({ organizationId: "org1", id: "a1", decision: "APPROVED", userId: "user1" })).toMatchObject({ outcome: "Approved — not sent: the lead has no email address" });
    expect(engine.startSequence).not.toHaveBeenCalled();
    db.approvalRequest.findUniqueOrThrow.mockResolvedValue(row("fix"));
    expect(await decideApproval({ organizationId: "org1", id: "a1", decision: "APPROVED", userId: "user1" })).toMatchObject({ outcome: "Approved — ready to execute" });
    db.approvalRequest.findUniqueOrThrow.mockResolvedValue(row("custom"));
    expect(await decideApproval({ organizationId: "org1", id: "a1", decision: "APPROVED", userId: "user1" })).toMatchObject({ outcome: "Approved" });
    expect(await decideApproval({ organizationId: "org1", id: "a1", decision: "REJECTED", userId: "user1" })).toMatchObject({ outcome: "Rejected — nothing was sent or changed" });
  });

  it("decides a request once, and only inside its own organization", async () => {
    db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    db.approvalRequest.findFirst.mockResolvedValue({ status: "APPROVED" });
    expect(await decideApproval({ organizationId: "org1", id: "a1", decision: "REJECTED", userId: "user1" })).toEqual({ ok: false, status: 409, error: "Already approved" });
    db.approvalRequest.findFirst.mockResolvedValue(null);
    expect(await decideApproval({ organizationId: "org2", id: "a1", decision: "APPROVED", userId: "user1" })).toEqual({ ok: false, status: 404, error: "Not found" });
    expect(db.approvalRequest.findFirst.mock.calls.at(-1)![0].where).toEqual({ id: "a1", organizationId: "org2" });
  });
});

describe("an outreach draft for a lead, by voice", () => {
  beforeEach(() => {
    reset();
    db.lead.findMany.mockResolvedValue([
      { id: "l1", businessName: "Sentinel Fencing", city: "Tallahassee", email: "office@sentinelfencing.com" },
      { id: "l2", businessName: "Sentinel Roofing", city: "Tallahassee", email: null },
    ]);
  });

  it("proposes a draft for the named lead and says that nothing is sent", async () => {
    const p = await prepareAction("org1", act({ type: "draft_outreach", lead: "Sentinel Fencing" }), founder, now);
    expect(p).toMatchObject({
      ok: true,
      pending: { title: "Draft an outreach email for Sentinel Fencing", lines: ["Lead: Sentinel Fencing, Tallahassee", "Email on the lead: office@sentinelfencing.com"], data: { kind: "draft_outreach", leadId: "l1" } },
    });
    expect(p?.ok && p.pending.warning).toContain("Nothing is sent.");
    expect(db.lead.findMany.mock.calls[0]![0].where).toMatchObject({ organizationId: "org1", isDemo: false });
    const noEmail = await prepareAction("org1", act({ type: "draft_outreach", lead: "Sentinel Roofing" }), founder, now);
    expect(noEmail?.ok && noEmail.pending.lines[1]).toContain("no email address");
  });

  it("asks which lead when two fit, and says when there is none", async () => {
    expect(await prepareAction("org1", act({ type: "draft_outreach", lead: "Sentinel" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("More than one lead matches") });
    db.lead.findMany.mockResolvedValue([]);
    expect(await prepareAction("org1", act({ type: "draft_outreach", lead: "Acme" }), founder, now)).toEqual({ ok: false, problem: 'There is no lead called "Acme" in the tool.' });
    expect(await prepareAction("org1", act({ type: "draft_outreach" }), founder, now)).toMatchObject({ ok: false });
  });

  it("on a yes puts the draft in Review & Approvals and reports what really happened", async () => {
    const p = await prepareAction("org1", act({ type: "draft_outreach", lead: "Sentinel Fencing" }), founder, now);
    if (!p?.ok) throw new Error("expected a proposal");
    const stored = () => db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { pendingAction: p.pending } });

    // The lead has a review: the Email Writer writes at once.
    stored();
    const written = 'The Email Writer wrote an outreach email for Sentinel Fencing: "A question about your website". It is waiting in Review & Approvals; nothing was sent.';
    work.draftForLead.mockResolvedValue({ ok: true, approvalId: "a9", message: written });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: true, message: written });
    expect(work.draftForLead).toHaveBeenCalledWith("org1", "l1", "user1", now);

    // No review yet: the review and the email go on after the answer, and are not run here.
    stored();
    const background = vi.fn();
    work.draftForLead.mockResolvedValue({ ok: true, message: "The Researcher is reviewing Sentinel Fencing's website now.", background });
    const started = await decideAction("org1", "run1", "confirm", founder, now);
    expect(started).toMatchObject({ ok: true, message: "The Researcher is reviewing Sentinel Fencing's website now." });
    expect(started.background).toBe(background);
    expect(background).not.toHaveBeenCalled();

    stored();
    work.draftForLead.mockResolvedValue({ ok: false, message: "Sentinel Fencing is on the do-not-email list, so no email was drafted." });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: "Sentinel Fencing is on the do-not-email list, so no email was drafted." });
  });
});

describe("finding new prospects, by voice", () => {
  beforeEach(() => {
    search.resolveSerpProvider.mockReset().mockResolvedValue({ name: "ubersuggest", search: vi.fn() });
    work.findProspects.mockReset();
    db.agentRun.update.mockResolvedValue({});
    db.auditLog.create.mockResolvedValue({});
  });

  it("proposes the search it understood, and asks for what is missing", async () => {
    const p = await prepareAction("org1", act({ type: "find_prospects", keyword: "roof repair", niche: "Roofing", city: "Tampa", state: "FL" }), founder, now);
    expect(p).toMatchObject({
      ok: true,
      pending: { title: 'Find new prospects: "roof repair" in Tampa, FL', lines: ["Google search: roof repair", "Place: Tampa, FL", "Kind of business: Roofing"], data: { kind: "find_prospects", keyword: "roof repair", niche: "Roofing", city: "Tampa", state: "FL" } },
    });
    expect(p?.ok && p.pending.warning).toContain("nothing is sent");

    // The kind of business stands in for the search when only that was said.
    expect(await prepareAction("org1", act({ type: "find_prospects", niche: "Fencing", city: "Ocala", state: "FL" }), founder, now)).toMatchObject({ ok: true, pending: { data: { keyword: "fencing", niche: "Fencing" } } });
    expect(await prepareAction("org1", act({ type: "find_prospects", city: "Tampa", state: "FL" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("What kind of business") });
    expect(await prepareAction("org1", act({ type: "find_prospects", keyword: "roof repair" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("Which city and state") });
  });

  it("says so when no search provider is connected, and refuses a role that may not add leads", async () => {
    search.resolveSerpProvider.mockResolvedValue(null);
    expect(await prepareAction("org1", act({ type: "find_prospects", keyword: "roof repair", city: "Tampa", state: "FL" }), founder, now)).toMatchObject({ ok: false, problem: expect.stringContaining("Connect Ubersuggest") });
    expect(await prepareAction("org1", act({ type: "find_prospects", keyword: "roof repair", city: "Tampa", state: "FL" }), { id: "u2", role: "VIEWER" }, now)).toEqual({ ok: false, problem: "Your role cannot add leads." });
  });

  it("on a yes runs the search, says what it found, and hands back the reviews as work for afterwards", async () => {
    const p = await prepareAction("org1", act({ type: "find_prospects", keyword: "roof repair", niche: "Roofing", city: "Tampa", state: "FL" }), founder, now);
    if (!p?.ok) throw new Error("expected a proposal");
    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { pendingAction: p.pending } });
    const background = vi.fn();
    work.findProspects.mockResolvedValue({ ok: true, added: ["Acme Roofing", "Best Roofing"], message: "Searched and added 2 new prospects to Leads: Acme Roofing, Best Roofing.", background });

    const r = await decideAction("org1", "run1", "confirm", founder, now);
    expect(r).toMatchObject({ ok: true, message: "Searched and added 2 new prospects to Leads: Acme Roofing, Best Roofing." });
    expect(r.background).toBe(background);
    expect(background).not.toHaveBeenCalled();
    expect(work.findProspects).toHaveBeenCalledWith({ organizationId: "org1", niche: "Roofing", keyword: "roof repair", city: "Tampa", state: "FL", userId: "user1" });
    expect(db.auditLog.create.mock.calls.at(-1)![0].data).toMatchObject({ action: "assistant.find_prospects" });

    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { pendingAction: p.pending } });
    work.findProspects.mockResolvedValue({ ok: false, added: [], message: "The search did not run." });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: "The search did not run." });
  });

  it("is described to the model with the rule that nothing is sent, and is not offered in Telegram", () => {
    expect(ACTION_RULES).toContain("find_prospects");
    expect(ACTION_RULES).toContain("run_agent");
    expect(TELEGRAM_ACTION_RULES).not.toContain("find_prospects");
    expect(TELEGRAM_ACTION_RULES).not.toContain("run_agent");
  });
});

describe("choosing a content idea, by voice", () => {
  beforeEach(() => {
    reset();
    db.agentRun.findFirst.mockResolvedValue({
      id: "plan1",
      output: {
        options: [
          { title: "Attic Insulation Removal Service", target_keyword: "attic insulation removal service", secondary_keywords: ["a", "b"], totalImpressions: 311, evidence: { impressions: 171, avgPosition: 15.3 }, decision: null },
          { title: "Already in the pipeline", target_keyword: "spray foam", secondary_keywords: [], totalImpressions: 281, evidence: { impressions: 105, avgPosition: 24 }, decision: "added" },
          { title: "Loose Fill Insulation Types", target_keyword: "loose fill insulation", secondary_keywords: [], totalImpressions: 112, evidence: { impressions: 112, avgPosition: 26.9 }, decision: null },
        ],
      },
    });
  });

  it("proposes the named idea with its numbers, and passes its place in the plan on a yes", async () => {
    const p = await prepareAction("org1", act({ type: "pick_content", client: "Polar Insulation", idea: "loose fill" }), founder, now);
    expect(p).toMatchObject({
      ok: true,
      pending: { title: "Write this content for Polar Insulation", lines: ["Idea: Loose Fill Insulation Types", '"loose fill insulation": 112 impressions, position 26.9'], data: { kind: "pick_content", runId: "plan1", index: 2 } },
    });
    if (!p?.ok) return;
    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { pendingAction: p.pending } });
    planner.decidePlanOption.mockResolvedValue({ ok: true, message: '"Loose Fill Insulation Types" is in the Content Pipeline and has a writing task in Delivery.' });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: true, message: '"Loose Fill Insulation Types" is in the Content Pipeline and has a writing task in Delivery.' });
    expect(planner.decidePlanOption).toHaveBeenCalledWith("org1", "plan1", 2, "add", "user1");
  });

  it("does not offer an idea that was already chosen, and lists the ones waiting when the name does not fit", async () => {
    expect(await prepareAction("org1", act({ type: "pick_content", client: "Polar Insulation", idea: "Already in the pipeline" }), founder, now)).toEqual({
      ok: false,
      problem: 'Which content idea for Polar Insulation? The ones waiting are: "Attic Insulation Removal Service", "Loose Fill Insulation Types".',
    });
    db.agentRun.findFirst.mockResolvedValue(null);
    expect(await prepareAction("org1", act({ type: "pick_content", client: "Polar Insulation", idea: "anything" }), founder, now)).toEqual({ ok: false, problem: "Polar Insulation has no content idea waiting to be picked." });
  });
});
