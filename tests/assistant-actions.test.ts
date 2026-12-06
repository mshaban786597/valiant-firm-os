import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  client: { findMany: vi.fn() },
  lead: { findFirst: vi.fn(), create: vi.fn() },
  task: { create: vi.fn() },
  invoice: { findMany: vi.fn(), update: vi.fn(), create: vi.fn() },
  agentRun: { findFirst: vi.fn(), update: vi.fn() },
  auditLog: { create: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { decideAction, prepareAction } from "@/lib/team/act";
import { ACTION_RULES, NO_ACTION, PENDING_MINUTES, actionSchema, centsFrom, dayFrom, dollars, matchClient, planPayment, yesOrNo, type OpenInvoice, type PendingAction, type RawAction } from "@/lib/team/actions";
import { serverVoiceStatus, synthesizeSpeech } from "@/lib/team/voice";

const now = new Date("2026-12-07T09:00:00Z");
const founder = { id: "user1", role: "FOUNDER" };
const clients = [
  { id: "c1", businessName: "Polar Insulation" },
  { id: "c2", businessName: "Big Bend Gutters" },
  { id: "c3", businessName: "New Vision Gutters" },
];
const act = (over: Partial<RawAction>): RawAction => ({ ...NO_ACTION, ...over });
const invoice = (id: string, cents: number, over: Partial<OpenInvoice> = {}): OpenInvoice => ({ id, cents, simple: true, createdAt: new Date("2026-11-01T00:00:00Z"), ...over });

describe("Assistant actions: reading what was said", () => {
  it("takes an amount only when it is a sensible sum of money", () => {
    expect(centsFrom(500)).toBe(50000);
    expect(centsFrom(1200.5)).toBe(120050);
    expect(centsFrom(0)).toBeNull();
    expect(centsFrom(-20)).toBeNull();
    expect(centsFrom(Number.NaN)).toBeNull();
    expect(centsFrom(50_000_000)).toBeNull();
    expect(dollars(50000)).toBe("$500");
    expect(dollars(120050)).toBe("$1,200.50");
  });

  it("takes a day only when it is a real one, not ahead of today and not long ago", () => {
    expect(dayFrom("2026-12-07", now)).toBe("2026-12-07");
    expect(dayFrom("2026-12-05", now)).toBe("2026-12-05");
    expect(dayFrom("2026-12-08", now)).toBe("2026-12-08");
    expect(dayFrom("2026-12-09", now)).toBeNull();
    expect(dayFrom("2025-10-01", now)).toBeNull();
    expect(dayFrom("2026-02-30", now)).toBeNull();
    expect(dayFrom("5 December", now)).toBeNull();
    expect(dayFrom("", now)).toBeNull();
  });

  it("finds the client the owner named, and does not guess between two", () => {
    expect(matchClient("polar insulation", clients)).toEqual({ client: clients[0] });
    expect(matchClient("Polar", clients)).toEqual({ client: clients[0] });
    expect(matchClient("Big Bend", clients)).toEqual({ client: clients[1] });
    expect(matchClient("Gutters", clients)).toEqual({ problem: '"Gutters" could be Big Bend Gutters or New Vision Gutters. Say the full name.' });
    expect(matchClient("Acme Roofing", clients)).toEqual({ problem: 'There is no client called "Acme Roofing". The clients are: Polar Insulation, Big Bend Gutters, New Vision Gutters.' });
    expect(matchClient("", clients)).toMatchObject({ problem: expect.stringContaining("Which client") });
  });

  it("hears a plain yes or no in English, Roman Urdu and Urdu, and nothing else", () => {
    for (const yes of ["haan", "Haan.", "ji haan", "yes", "Confirm", "theek hai", "ok", "ہاں", "جی ہاں۔", "kar do"]) expect(yesOrNo(yes)).toBe("yes");
    for (const no of ["nahi", "No", "cancel", "rehne do", "نہیں"]) expect(yesOrNo(no)).toBe("no");
    for (const other of ["haan lekin 600 the", "yes and add a task too", "Polar ne 500 bheje", "", "what is left?"]) expect(yesOrNo(other)).toBeNull();
  });

  it("tells Claude to ask for a yes, never to claim it saved, and never to work out an amount", () => {
    expect(ACTION_RULES).toContain("nothing is saved until the owner confirms it on the screen");
    expect(ACTION_RULES).toContain("Never say it is done, saved or added");
    expect(ACTION_RULES).toContain("Never compute, round or guess an amount");
    expect(ACTION_RULES).toContain("A question is not an instruction");
    expect(ACTION_RULES).toContain("Leads from a file are uploaded on the Leads page");
    expect(actionSchema.safeParse(NO_ACTION).success).toBe(true);
    expect(actionSchema.safeParse({ ...NO_ACTION, type: "approve_outreach" }).success).toBe(false);
  });
});

describe("Assistant actions: where a payment goes", () => {
  it("with no open invoice: the payment becomes a paid invoice, and what is still owed an open one", () => {
    const plan = planPayment([], 50000, 120000, "2026-12-05");
    expect(plan.ops).toEqual([{ op: "add_paid", cents: 50000 }, { op: "add_open", cents: 120000 }]);
    expect(plan.lines).toEqual(["Add a paid invoice of $500, received on 2026-12-05.", "Add an open invoice of $1,200 for what is still owed."]);
    expect(plan.warning).toBeNull();
    expect(planPayment([], 50000, null, "2026-12-05").ops).toEqual([{ op: "add_paid", cents: 50000 }]);
    expect(planPayment([], 50000, 0, "2026-12-05").ops).toEqual([{ op: "add_paid", cents: 50000 }]);
  });

  it("a payment that equals an open invoice marks that invoice paid, and adds nothing", () => {
    const plan = planPayment([invoice("a", 170000), invoice("b", 50000)], 50000, null, "2026-12-05");
    expect(plan.ops).toEqual([{ op: "mark_paid", invoiceId: "b", cents: 50000 }]);
    expect(plan.lines).toEqual(["Mark the open invoice of $500 as paid on 2026-12-05."]);
  });

  it("a part payment lowers the open invoice by that much and records the payment", () => {
    const plan = planPayment([invoice("a", 170000)], 50000, 120000, "2026-12-05");
    expect(plan.ops).toEqual([{ op: "reduce", invoiceId: "a", fromCents: 170000, toCents: 120000 }, { op: "add_paid", cents: 50000 }]);
    expect(plan.lines[1]).toBe("Lower the open invoice of $1,700 to $1,200, which is what is left of it.");
    expect(plan.warning).toBeNull();
  });

  it("says so when what the owner said is owed does not match the tool's invoices, and adjusts nothing for it", () => {
    const plan = planPayment([invoice("a", 170000)], 50000, 100000, "2026-12-05");
    expect(plan.ops.map((o) => o.op)).toEqual(["reduce", "add_paid"]);
    expect(plan.warning).toBe("You said $1,000 is still owed, but the tool's open invoices will show $1,200. Nothing is adjusted for the difference: correct it on Billing if needed.");
  });

  it("does not guess which invoice to lower: an invoice with tax or several lines, or a payment larger than any, is left alone with a warning", () => {
    const complex = planPayment([invoice("a", 170000, { simple: false })], 50000, null, "2026-12-05");
    expect(complex.ops).toEqual([{ op: "add_paid", cents: 50000 }]);
    expect(complex.warning).toContain("open invoices in the tool ($1,700 in all) are left as they are");
    expect(planPayment([invoice("a", 30000)], 50000, null, "2026-12-05").ops).toEqual([{ op: "add_paid", cents: 50000 }]);
  });

  it("lowers the oldest invoice that is big enough", () => {
    const plan = planPayment([invoice("new", 90000, { createdAt: new Date("2026-12-01T00:00:00Z") }), invoice("old", 80000, { createdAt: new Date("2026-10-01T00:00:00Z") })], 20000, null, "2026-12-05");
    expect(plan.ops[0]).toEqual({ op: "reduce", invoiceId: "old", fromCents: 80000, toCents: 60000 });
  });
});

function reset() {
  for (const table of Object.values(db)) {
    if (typeof table === "function") (table as ReturnType<typeof vi.fn>).mockReset();
    else for (const fn of Object.values(table)) (fn as ReturnType<typeof vi.fn>).mockReset();
  }
  db.client.findMany.mockResolvedValue(clients);
  db.invoice.findMany.mockResolvedValue([]);
  db.lead.findFirst.mockResolvedValue(null);
  db.auditLog.create.mockResolvedValue({});
  db.agentRun.update.mockResolvedValue({});
  db.$transaction.mockResolvedValue([]);
  db.task.create.mockResolvedValue({ id: "task1" });
  db.lead.create.mockResolvedValue({ id: "lead1" });
  db.invoice.create.mockReturnValue("create-op");
  db.invoice.update.mockReturnValue("update-op");
}

describe("Assistant actions: the proposal", () => {
  beforeEach(reset);

  it("does nothing when nothing was asked for", async () => {
    expect(await prepareAction("org1", NO_ACTION, founder, now)).toBeNull();
    expect(db.client.findMany).not.toHaveBeenCalled();
  });

  it("turns 'Polar paid 500 on the 5th, 1200 is left' into what will be saved, with the client it found", async () => {
    const p = await prepareAction("org1", act({ type: "record_payment", client: "polar", amount: 500, remaining: 1200, remaining_given: true, date: "2026-12-05" }), founder, now);
    expect(p).toMatchObject({ ok: true });
    if (!p?.ok) return;
    expect(p.pending).toMatchObject({
      title: "Record a payment of $500 from Polar Insulation",
      lines: ["Add a paid invoice of $500, received on 2026-12-05.", "Add an open invoice of $1,200 for what is still owed."],
      warning: null,
      status: "pending",
      askedBy: "user1",
      data: { kind: "record_payment", clientId: "c1", paidCents: 50000, remainingCents: 120000, day: "2026-12-05" },
    });
    expect(new Date(p.pending.expiresAt).getTime() - now.getTime()).toBe(PENDING_MINUTES * 60_000);
    // The client's open invoices are read for this organization and this client only.
    expect(db.invoice.findMany.mock.calls[0]![0].where).toEqual({ organizationId: "org1", clientId: "c1", status: "Open" });
    expect(db.client.findMany.mock.calls[0]![0].where).toEqual({ organizationId: "org1", isDemo: false });
  });

  it("asks instead of guessing: unknown client, two possible clients, no amount, a day in the future", async () => {
    const pay = (over: Partial<RawAction>) => prepareAction("org1", act({ type: "record_payment", client: "Polar Insulation", amount: 500, date: "2026-12-05", ...over }), founder, now);
    expect(await pay({ client: "Acme" })).toMatchObject({ ok: false, problem: expect.stringContaining('no client called "Acme"') });
    expect(await pay({ client: "Gutters" })).toMatchObject({ ok: false, problem: expect.stringContaining("Say the full name") });
    expect(await pay({ amount: 0 })).toEqual({ ok: false, problem: "How much did they pay? I need the amount as a number." });
    expect(await pay({ date: "2027-01-15" })).toMatchObject({ ok: false, problem: expect.stringContaining("Which day") });
    expect(await pay({ remaining_given: true, remaining: -5 })).toMatchObject({ ok: false, problem: expect.stringContaining("still owed") });
  });

  it("proposes a task with its client, priority and due date", async () => {
    const p = await prepareAction("org1", act({ type: "add_task", client: "Big Bend Gutters", task_title: "  Fix the   contact form ", task_details: "It does not send.", due_date: "2026-12-10", priority: "High" }), founder, now);
    expect(p).toMatchObject({ ok: true, pending: { title: "Add a task for Big Bend Gutters", lines: ["Task: Fix the contact form", "Details: It does not send.", "Priority: High, due 2026-12-10"], data: { kind: "add_task", clientId: "c2", dueDate: "2026-12-10" } } });
    expect(await prepareAction("org1", act({ type: "add_task", client: "Big Bend Gutters", task_title: "" }), founder, now)).toEqual({ ok: false, problem: "What should the task say?" });
    expect(await prepareAction("org1", act({ type: "add_task", client: "Big Bend Gutters", task_title: "Call", due_date: "next friday" }), founder, now)).toMatchObject({ ok: false });
  });

  it("proposes a lead with only what was said, and refuses one that is already there", async () => {
    const p = await prepareAction("org1", act({ type: "add_lead", business: "Sunshine Roofing", city: "Tallahassee", state: "FL", phone: "850 555 0100", email: "not an email" }), founder, now);
    expect(p).toMatchObject({ ok: true, pending: { title: "Add a lead", lines: ["Business: Sunshine Roofing", "Place: Tallahassee, FL", "Phone: 850 555 0100"], data: { kind: "add_lead", email: null, website: null } } });
    expect(p?.ok && p.pending.warning).toBe('"not an email" is not an email address, so no email is saved.');
    expect(db.lead.findFirst.mock.calls[0]![0].where).toMatchObject({ organizationId: "org1", businessName: { equals: "Sunshine Roofing", mode: "insensitive" } });

    db.lead.findFirst.mockResolvedValue({ id: "there" });
    expect(await prepareAction("org1", act({ type: "add_lead", business: "Sunshine Roofing", city: "Tallahassee" }), founder, now)).toEqual({ ok: false, problem: 'A lead called "Sunshine Roofing" in Tallahassee is already in the tool.' });
    expect(await prepareAction("org1", act({ type: "add_lead" }), founder, now)).toMatchObject({ ok: false });
  });

  it("does not propose what the person's role may not do", async () => {
    const staff = { id: "user2", role: "STAFF" };
    expect(await prepareAction("org1", act({ type: "record_payment", client: "Polar Insulation", amount: 500, date: "2026-12-05" }), staff, now)).toEqual({ ok: false, problem: "Your role cannot record payments." });
    expect(await prepareAction("org1", act({ type: "add_task", client: "Polar Insulation", task_title: "Call the client" }), staff, now)).toMatchObject({ ok: true });
  });
});

describe("Assistant actions: the owner's yes or no", () => {
  beforeEach(reset);

  const pendingOf = async (raw: RawAction): Promise<PendingAction> => {
    const p = await prepareAction("org1", raw, founder, now);
    if (!p?.ok) throw new Error("expected a proposal");
    return p.pending;
  };
  const stored = (pending: PendingAction) => db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { question: "Polar ne 5 tareekh ko 500 bheje, 1200 rehte hain", pendingAction: pending } });
  const settled = () => db.agentRun.update.mock.calls.at(-1)![0].data.output.pendingAction;

  it("a yes saves the payment exactly as it was shown, in one transaction", async () => {
    stored(await pendingOf(act({ type: "record_payment", client: "Polar Insulation", amount: 500, remaining: 1200, remaining_given: true, date: "2026-12-05" })));
    const r = await decideAction("org1", "run1", "confirm", founder, now);

    expect(r).toEqual({ ok: true, message: "Recorded $500 from Polar Insulation, received on 2026-12-05. It is on Billing." });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$transaction.mock.calls[0]![0]).toEqual(["create-op", "create-op"]);
    const [paid, owed] = db.invoice.create.mock.calls.map((c) => c[0].data);
    expect(paid).toMatchObject({ status: "Paid", subtotalCents: 50000, totalCents: 50000, paidAt: new Date("2026-12-05T12:00:00Z"), client: { connect: { id: "c1" } }, organization: { connect: { id: "org1" } } });
    expect(paid.amount.toString()).toBe("500");
    expect(paid.notes).toContain("confirmed by the owner");
    expect(paid.notes).toContain("Polar ne 5 tareekh ko 500 bheje");
    expect(paid.lineItems.create[0]).toMatchObject({ description: "Payment received", unitCents: 50000 });
    expect(owed).toMatchObject({ status: "Open", totalCents: 120000 });
    expect(owed).not.toHaveProperty("paidAt");
    expect(settled()).toMatchObject({ status: "done", result: r.message });
    expect(db.auditLog.create.mock.calls[0]![0].data).toMatchObject({ action: "assistant.record_payment", userId: "user1" });
    expect(db.agentRun.findFirst.mock.calls[0]![0].where).toEqual({ id: "run1", organizationId: "org1", agent: "assistant" });
  });

  it("marks an open invoice paid, or lowers it, when that is what was shown", async () => {
    db.invoice.findMany.mockResolvedValue([{ id: "inv1", totalCents: 170000, amount: 1700, discountRate: 0, taxRate: 0, createdAt: new Date("2026-11-01T00:00:00Z"), _count: { lineItems: 1 } }]);
    stored(await pendingOf(act({ type: "record_payment", client: "Polar Insulation", amount: 500, date: "2026-12-05" })));
    await decideAction("org1", "run1", "confirm", founder, now);
    const lowered = db.invoice.update.mock.calls[0]![0];
    expect(lowered.where).toEqual({ id: "inv1" });
    expect(lowered.data).toMatchObject({ subtotalCents: 120000, totalCents: 120000 });
    expect(lowered.data.amount.toString()).toBe("1200");
    expect(db.$transaction.mock.calls[0]![0]).toEqual(["update-op", "create-op"]);

    reset();
    db.invoice.findMany.mockResolvedValue([{ id: "inv1", totalCents: 50000, amount: 500, discountRate: 0, taxRate: 0, createdAt: new Date("2026-11-01T00:00:00Z"), _count: { lineItems: 1 } }]);
    stored(await pendingOf(act({ type: "record_payment", client: "Polar Insulation", amount: 500, date: "2026-12-05" })));
    await decideAction("org1", "run1", "confirm", founder, now);
    expect(db.invoice.update.mock.calls[0]![0]).toEqual({ where: { id: "inv1" }, data: { status: "Paid", paidAt: new Date("2026-12-05T12:00:00Z") } });
    expect(db.invoice.create).not.toHaveBeenCalled();
  });

  it("saves nothing when the invoices changed between the proposal and the yes", async () => {
    db.invoice.findMany.mockResolvedValue([{ id: "inv1", totalCents: 170000, amount: 1700, discountRate: 0, taxRate: 0, createdAt: new Date("2026-11-01T00:00:00Z"), _count: { lineItems: 1 } }]);
    stored(await pendingOf(act({ type: "record_payment", client: "Polar Insulation", amount: 500, date: "2026-12-05" })));
    db.invoice.findMany.mockResolvedValue([{ id: "inv1", totalCents: 90000, amount: 900, discountRate: 0, taxRate: 0, createdAt: new Date("2026-11-01T00:00:00Z"), _count: { lineItems: 1 } }]);
    const r = await decideAction("org1", "run1", "confirm", founder, now);
    expect(r).toEqual({ ok: false, message: "Polar Insulation's invoices changed since I showed you this, so nothing was saved. Say it again." });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(settled().status).toBe("cancelled");
  });

  it("a yes adds the task or the lead; a lead is added unscored and nothing is sent", async () => {
    stored(await pendingOf(act({ type: "add_task", client: "Big Bend Gutters", task_title: "Fix the contact form", due_date: "2026-12-10", priority: "High" })));
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: true, message: 'Added the task "Fix the contact form" for Big Bend Gutters. It is in Delivery.' });
    expect(db.task.create.mock.calls[0]![0].data).toMatchObject({ organizationId: "org1", clientId: "c2", title: "Fix the contact form", priority: "High", dueDate: new Date("2026-12-10T12:00:00Z"), serviceType: "General" });

    stored(await pendingOf(act({ type: "add_lead", business: "Sunshine Roofing", city: "Tallahassee", state: "FL", email: "Info@Sunshine.com" })));
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: true, message: "Added Sunshine Roofing to Leads." });
    expect(db.lead.create.mock.calls[0]![0].data).toMatchObject({ organizationId: "org1", businessName: "Sunshine Roofing", city: "Tallahassee", state: "FL", email: "info@sunshine.com", source: "assistant", status: "Raw" });
    expect(db.lead.create.mock.calls[0]![0].data).not.toHaveProperty("emailConsentAt");
  });

  it("a no saves nothing, and a proposal is settled only once", async () => {
    const pending = await pendingOf(act({ type: "add_task", client: "Big Bend Gutters", task_title: "Fix the contact form" }));
    stored(pending);
    expect(await decideAction("org1", "run1", "cancel", founder, now)).toEqual({ ok: true, message: "Cancelled. Nothing was saved." });
    expect(db.task.create).not.toHaveBeenCalled();
    expect(settled().status).toBe("cancelled");

    stored({ ...pending, status: "done" });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: "That was already saved." });
    stored({ ...pending, status: "cancelled" });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: "That was cancelled." });
    expect(db.task.create).not.toHaveBeenCalled();
  });

  it("refuses a yes that comes too late, from someone else, from a role that may not, or for nothing", async () => {
    const pending = await pendingOf(act({ type: "record_payment", client: "Polar Insulation", amount: 500, date: "2026-12-05" }));
    stored(pending);
    expect(await decideAction("org1", "run1", "confirm", founder, new Date(now.getTime() + 31 * 60_000))).toEqual({ ok: false, message: "That waited too long to be confirmed. Say it again." });
    stored(pending);
    expect(await decideAction("org1", "run1", "confirm", { id: "someone-else", role: "FOUNDER" }, now)).toEqual({ ok: false, message: "Only the person who asked can confirm this." });
    stored(pending);
    expect(await decideAction("org1", "run1", "confirm", { id: "user1", role: "STAFF" }, now)).toEqual({ ok: false, message: "Your role cannot record payments." });
    db.agentRun.findFirst.mockResolvedValue({ id: "run1", output: { question: "What is left?" } });
    expect(await decideAction("org1", "run1", "confirm", founder, now)).toEqual({ ok: false, message: "There is nothing waiting to be confirmed." });
    db.agentRun.findFirst.mockResolvedValue(null);
    expect(await decideAction("org1", "another-orgs-run", "confirm", founder, now)).toMatchObject({ ok: false });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe("the server's voice (Google Text-to-Speech)", () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const google = { GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "voice-test@example.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }) };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const withTts = (reply: () => Response) =>
    vi.fn(async (url: string | URL | Request) => (String(url).includes("oauth2.googleapis.com") ? json({ access_token: "token-9", expires_in: 3600 }) : reply())) as unknown as typeof fetch;

  it("is off without the Google service account", async () => {
    expect(await synthesizeSpeech("ہو گیا", "urdu_script", {})).toMatchObject({ ok: false, kind: "not_configured" });
    expect(await serverVoiceStatus({})).toBe("not_configured");
  });

  it("asks for Urdu or English speech as MP3 and returns the audio", async () => {
    const fetchImpl = withTts(() => json({ audioContent: "QUJD" }));
    expect(await synthesizeSpeech("17 چیزیں منظوری کے انتظار میں ہیں۔", "urdu_script", google, fetchImpl)).toEqual({ ok: true, audioBase64: "QUJD", mime: "audio/mpeg" });
    const call = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[0]).includes("texttospeech.googleapis.com"))!;
    const body = JSON.parse(call[1].body);
    expect(body).toMatchObject({ input: { text: "17 چیزیں منظوری کے انتظار میں ہیں۔" }, voice: { languageCode: "ur-IN" }, audioConfig: { audioEncoding: "MP3" } });
    expect(call[1].headers.authorization).toBe("Bearer token-9");

    const english = withTts(() => json({ audioContent: "QUJD" }));
    await synthesizeSpeech("x".repeat(5000), "english", google, english);
    const sent = JSON.parse((english as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[0]).includes("texttospeech"))![1].body);
    expect(sent.voice.languageCode).toBe("en-US");
    expect(sent.input.text).toHaveLength(1200);
  });

  it("says when the API is switched off, and reports that as its status", async () => {
    const off = withTts(() => json({ error: { code: 403, message: "Cloud Text-to-Speech API has not been used in project 1 before or it is disabled.", details: [{ reason: "SERVICE_DISABLED" }] } }, 403));
    expect(await synthesizeSpeech("Done.", "english", google, off)).toMatchObject({ ok: false, kind: "disabled" });
    expect(await serverVoiceStatus(google, off)).toBe("disabled");
    expect(await serverVoiceStatus(google, withTts(() => json({ voices: [] })))).toBe("ready");
    expect(await serverVoiceStatus(google, withTts(() => json({}, 500)))).toBe("unknown");
    expect(await synthesizeSpeech("Done.", "english", google, withTts(() => json({})))).toMatchObject({ ok: false, kind: "error" });
  });
});
