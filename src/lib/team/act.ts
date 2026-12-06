import { InvoiceStatus, LeadStatus, Prisma, TaskPriority } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { can, type Action } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import {
  PENDING_MINUTES,
  centsFrom,
  dayFrom,
  dollars,
  matchClient,
  planPayment,
  type OpenInvoice,
  type PaymentOp,
  type PendingAction,
  type PendingData,
  type RawAction,
} from "@/lib/team/actions";

/**
 * The Assistant's actions, with the database: turning what Claude understood
 * into a proposal the owner can read, and saving it when they say yes.
 *
 * A proposal is checked twice: when it is made (the client exists, the
 * amount and the day are sane, the person may do this) and again when it is
 * confirmed (still theirs, still in time, and the invoices it touches are
 * as they were).
 */

const NEEDS: Record<PendingData["kind"], Action> = { record_payment: "invoice.write", add_task: "task.write", add_lead: "lead.write" };
const NOT_ALLOWED: Record<PendingData["kind"], string> = {
  record_payment: "Your role cannot record payments.",
  add_task: "Your role cannot add tasks.",
  add_lead: "Your role cannot add leads.",
};

export type Prepared = { ok: true; pending: PendingAction } | { ok: false; problem: string };

const clean = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

async function openInvoices(organizationId: string, clientId: string): Promise<OpenInvoice[]> {
  const rows = await prisma.invoice.findMany({
    where: { organizationId, clientId, status: InvoiceStatus.Open },
    select: { id: true, totalCents: true, amount: true, discountRate: true, taxRate: true, createdAt: true, _count: { select: { lineItems: true } } },
    orderBy: { createdAt: "asc" },
    take: 100,
  });
  return rows.map((r) => ({
    id: r.id,
    // Older invoices carry only the decimal amount.
    cents: r.totalCents > 0 ? r.totalCents : Math.round(Number(r.amount) * 100),
    simple: r.discountRate === 0 && r.taxRate === 0 && r._count.lineItems <= 1,
    createdAt: r.createdAt,
  }));
}

/**
 * Check what Claude understood and turn it into a proposal. Returns null
 * when there is nothing to do, a problem to tell the owner when it cannot be
 * done as said, or the proposal to show them.
 */
export async function prepareAction(organizationId: string, raw: RawAction, user: { id: string | null; role: string | null | undefined }, now: Date = new Date()): Promise<Prepared | null> {
  if (raw.type === "none") return null;
  if (!can(user.role, NEEDS[raw.type])) return { ok: false, problem: NOT_ALLOWED[raw.type] };
  const base = { status: "pending" as const, expiresAt: new Date(now.getTime() + PENDING_MINUTES * 60_000).toISOString(), askedBy: user.id };

  if (raw.type === "add_lead") {
    const business = clean(raw.business, 160);
    if (!business) return { ok: false, problem: "What is the business called? Say its name and, if you know them, its city and phone number." };
    const city = clean(raw.city, 80);
    const twin = await prisma.lead.findFirst({
      where: { organizationId, isDemo: false, businessName: { equals: business, mode: "insensitive" }, ...(city ? { city: { equals: city, mode: "insensitive" } } : {}) },
      select: { id: true },
    });
    if (twin) return { ok: false, problem: `A lead called "${business}"${city ? ` in ${city}` : ""} is already in the tool.` };
    const email = EMAIL.test(raw.email.trim()) ? raw.email.trim().toLowerCase() : null;
    const data: PendingData = {
      kind: "add_lead",
      business,
      city,
      state: clean(raw.state, 40),
      niche: clean(raw.niche, 80),
      phone: clean(raw.phone, 40) || null,
      email,
      website: clean(raw.website, 200) || null,
    };
    const lines = [
      `Business: ${business}`,
      ...(city || data.state ? [`Place: ${[city, data.state].filter(Boolean).join(", ")}`] : []),
      ...(data.niche ? [`Kind of business: ${data.niche}`] : []),
      ...(data.phone ? [`Phone: ${data.phone}`] : []),
      ...(email ? [`Email: ${email}`] : []),
      ...(data.website ? [`Website: ${data.website}`] : []),
    ];
    return {
      ok: true,
      pending: { ...base, data, title: "Add a lead", lines, warning: raw.email.trim() && !email ? `"${clean(raw.email, 80)}" is not an email address, so no email is saved.` : "It is added to Leads, not scored yet. No email is sent." },
    };
  }

  const clients = await prisma.client.findMany({ where: { organizationId, isDemo: false }, select: { id: true, businessName: true } });
  const found = matchClient(raw.client, clients);
  if ("problem" in found) return { ok: false, problem: found.problem };
  const client = found.client;

  if (raw.type === "add_task") {
    const title = clean(raw.task_title, 190);
    if (!title) return { ok: false, problem: "What should the task say?" };
    const dueDate = raw.due_date.trim() ? futureDay(raw.due_date, now) : null;
    if (raw.due_date.trim() && !dueDate) return { ok: false, problem: `"${clean(raw.due_date, 40)}" is not a date I can use for the due date. Say the day again.` };
    const data: PendingData = { kind: "add_task", clientId: client.id, client: client.businessName, title, details: clean(raw.task_details, 1500), dueDate, priority: raw.priority };
    return {
      ok: true,
      pending: {
        ...base,
        data,
        title: `Add a task for ${client.businessName}`,
        lines: [`Task: ${title}`, ...(data.details ? [`Details: ${data.details}`] : []), `Priority: ${raw.priority}${dueDate ? `, due ${dueDate}` : ", no due date"}`],
        warning: null,
      },
    };
  }

  // record_payment
  const paidCents = centsFrom(raw.amount);
  if (!paidCents) return { ok: false, problem: "How much did they pay? I need the amount as a number." };
  const day = dayFrom(raw.date, now);
  if (!day) return { ok: false, problem: "Which day was it received? It has to be today or an earlier day within the last year." };
  let remainingCents: number | null = null;
  if (raw.remaining_given) {
    if (raw.remaining === 0) remainingCents = 0;
    else {
      remainingCents = centsFrom(raw.remaining);
      if (!remainingCents) return { ok: false, problem: "How much is still owed? I could not use that amount." };
    }
  }
  const plan = planPayment(await openInvoices(organizationId, client.id), paidCents, remainingCents, day);
  const data: PendingData = { kind: "record_payment", clientId: client.id, client: client.businessName, paidCents, remainingCents, day, ops: plan.ops };
  return {
    ok: true,
    pending: { ...base, data, title: `Record a payment of ${dollars(paidCents)} from ${client.businessName}`, lines: plan.lines, warning: plan.warning },
  };
}

/** A due date: a real day, from yesterday up to two years ahead. */
function futureDay(text: string, now: Date): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(at).toISOString().slice(0, 10) !== text.trim()) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return at >= today - 86_400_000 && at <= today + 730 * 86_400_000 ? text.trim() : null;
}

export interface ActResult {
  ok: boolean;
  message: string;
}

const noon = (day: string) => new Date(`${day}T12:00:00Z`);
const invoiceRow = (organizationId: string, clientId: string, cents: number, status: InvoiceStatus, day: string, line: string, note: string): Prisma.InvoiceCreateInput => ({
  organization: { connect: { id: organizationId } },
  client: { connect: { id: clientId } },
  amount: new Prisma.Decimal((cents / 100).toFixed(2)),
  status,
  subtotalCents: cents,
  totalCents: cents,
  issuedAt: noon(day),
  ...(status === InvoiceStatus.Paid ? { paidAt: noon(day) } : {}),
  notes: note,
  lineItems: { create: [{ organizationId, description: line, quantity: 1, unitCents: cents, sortOrder: 0 }] },
});

type InvoiceWriter = Pick<typeof prisma, "invoice">;

/**
 * The invoice changes of one confirmed payment, in order, on the given
 * database handle (the tool's own, or a transaction's).
 */
export function paymentWrites(db: InvoiceWriter, organizationId: string, d: Extract<PendingData, { kind: "record_payment" }>, note: string): Prisma.PrismaPromise<unknown>[] {
  return d.ops.map((o) => {
    if (o.op === "mark_paid") return db.invoice.update({ where: { id: o.invoiceId }, data: { status: InvoiceStatus.Paid, paidAt: noon(d.day) } });
    if (o.op === "reduce") {
      return db.invoice.update({
        where: { id: o.invoiceId },
        data: {
          amount: new Prisma.Decimal((o.toCents / 100).toFixed(2)),
          subtotalCents: o.toCents,
          totalCents: o.toCents,
          lineItems: { updateMany: { where: {}, data: { quantity: 1, unitCents: o.toCents } } },
        },
      });
    }
    return db.invoice.create({
      data: invoiceRow(organizationId, d.clientId, o.cents, o.op === "add_paid" ? InvoiceStatus.Paid : InvoiceStatus.Open, d.day, o.op === "add_paid" ? "Payment received" : "Balance still owed", note),
    });
  });
}

/**
 * The owner's answer to a proposal. "confirm" saves exactly what was shown;
 * "cancel" drops it. Either way the proposal is settled once.
 */
export async function decideAction(organizationId: string, runId: string, decision: "confirm" | "cancel", user: { id: string | null; role: string | null | undefined }, now: Date = new Date()): Promise<ActResult> {
  const run = await prisma.agentRun.findFirst({ where: { id: runId, organizationId, agent: "assistant" }, select: { id: true, output: true } });
  const output = (run?.output ?? {}) as { pendingAction?: PendingAction; question?: string };
  const pending = output.pendingAction;
  if (!run || !pending) return { ok: false, message: "There is nothing waiting to be confirmed." };
  if (pending.status !== "pending") return { ok: false, message: pending.status === "done" ? "That was already saved." : "That was cancelled." };
  if (pending.askedBy && pending.askedBy !== user.id) return { ok: false, message: "Only the person who asked can confirm this." };
  const settle = (status: "done" | "cancelled", result: string) =>
    prisma.agentRun.update({ where: { id: run.id }, data: { output: { ...output, pendingAction: { ...pending, status, result } } as unknown as Prisma.InputJsonValue } });

  if (decision === "cancel") {
    await settle("cancelled", "Cancelled by the owner.");
    return { ok: true, message: "Cancelled. Nothing was saved." };
  }
  if (new Date(pending.expiresAt).getTime() < now.getTime()) {
    await settle("cancelled", "Expired before it was confirmed.");
    return { ok: false, message: "That waited too long to be confirmed. Say it again." };
  }
  const d = pending.data;
  if (!can(user.role, NEEDS[d.kind])) return { ok: false, message: NOT_ALLOWED[d.kind] };
  const said = output.question ? ` From: "${clean(output.question, 300)}"` : "";
  const note = `Recorded by the Assistant on ${now.toISOString().slice(0, 10)}, confirmed by the owner.${said}`;

  let message: string;
  let entity: { name: string; id: string | null };

  if (d.kind === "add_task") {
    const task = await prisma.task.create({
      data: {
        organizationId,
        clientId: d.clientId,
        title: d.title,
        description: `${d.details ? `${d.details}\n\n` : ""}${note}`,
        serviceType: "General",
        priority: TaskPriority[d.priority],
        dueDate: d.dueDate ? noon(d.dueDate) : null,
      },
      select: { id: true },
    });
    message = `Added the task "${d.title}" for ${d.client}. It is in Delivery.`;
    entity = { name: "Task", id: task.id };
  } else if (d.kind === "add_lead") {
    const lead = await prisma.lead.create({
      data: { organizationId, businessName: d.business, niche: d.niche, city: d.city, state: d.state, phone: d.phone, email: d.email, websiteUrl: d.website, source: "assistant", status: LeadStatus.Raw },
      select: { id: true },
    });
    message = `Added ${d.business} to Leads.`;
    entity = { name: "Lead", id: lead.id };
  } else {
    // The invoices this touches must be as they were when the proposal was made.
    const touched = d.ops.filter((o): o is Extract<PaymentOp, { invoiceId: string }> => "invoiceId" in o);
    if (touched.length) {
      const now_ = await openInvoices(organizationId, d.clientId);
      const stale = touched.some((o) => now_.find((i) => i.id === o.invoiceId)?.cents !== (o.op === "reduce" ? o.fromCents : o.cents));
      if (stale) {
        await settle("cancelled", "The client's invoices changed before it was confirmed.");
        return { ok: false, message: `${d.client}'s invoices changed since I showed you this, so nothing was saved. Say it again.` };
      }
    }
    // All of it or none of it.
    await prisma.$transaction(paymentWrites(prisma, organizationId, d, note));
    message = `Recorded ${dollars(d.paidCents)} from ${d.client}, received on ${d.day}. It is on Billing.`;
    entity = { name: "Invoice", id: null };
  }

  await settle("done", message);
  await writeAuditLog({
    organizationId,
    userId: user.id,
    action: `assistant.${d.kind}`,
    entity: entity.name,
    entityId: entity.id,
    meta: { runId: run.id, ...(d.kind === "record_payment" ? { clientId: d.clientId, paidCents: d.paidCents, remainingCents: d.remainingCents, ops: d.ops.map((o) => o.op) } : {}) },
  });
  return { ok: true, message };
}
