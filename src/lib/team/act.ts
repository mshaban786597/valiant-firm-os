import { ApprovalStatus, InvoiceStatus, LeadStatus, Prisma, TaskPriority, TaskStatus } from "@prisma/client";
import { decideApproval } from "@/lib/approvals/decide";
import { liveSendingEnabled } from "@/lib/outreach/engine";
import { resolveSerpProvider } from "@/lib/prospecting/run-target";
import { writeAuditLog } from "@/lib/audit";
import { can, type Action } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import {
  PENDING_MINUTES,
  centsFrom,
  dayFrom,
  dollars,
  matchClient,
  pickByName,
  planPayment,
  type OpenInvoice,
  type PaymentOp,
  type PendingAction,
  type PendingData,
  type RawAction,
} from "@/lib/team/actions";
import { optionNumbers } from "@/lib/team/content-plan";
import { decidePlanOption, type PlanOutput } from "@/lib/team/content-planner";
import { pickLead } from "@/lib/team/dispatch";
import { draftForLead, findProspects, type Background } from "@/lib/team/prospect-work";
import { settleTask } from "@/lib/team/task-check";
import { cleanMonth, monthLabel, STATUS_PLAIN } from "@/lib/reports/monthly-file";
import { REPORT_TRANSITIONS } from "@/lib/status";
import { settleWatches } from "@/lib/team/watches";

/**
 * The Assistant's actions, with the database: turning what Claude understood
 * into a proposal the owner can read, and saving it when they say yes.
 *
 * A proposal is checked twice: when it is made (the client exists, the
 * amount and the day are sane, the person may do this) and again when it is
 * confirmed (still theirs, still in time, and the invoices it touches are
 * as they were).
 */

const NEEDS: Record<PendingData["kind"], Action> = {
  record_payment: "invoice.write",
  add_task: "task.write",
  add_lead: "lead.write",
  complete_task: "task.write",
  decide_approval: "approval.decide",
  draft_outreach: "approval.request",
  pick_content: "task.write",
  find_prospects: "lead.write",
  set_report_status: "report.write",
};
const NOT_ALLOWED: Record<PendingData["kind"], string> = {
  record_payment: "Your role cannot record payments.",
  add_task: "Your role cannot add tasks.",
  add_lead: "Your role cannot add leads.",
  complete_task: "Your role cannot close tasks.",
  decide_approval: "Your role cannot approve or reject.",
  draft_outreach: "Your role cannot ask for an outreach draft.",
  pick_content: "Your role cannot add content to the pipeline.",
  find_prospects: "Your role cannot add leads.",
  set_report_status: "Your role cannot change a report.",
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
  // A report, the brief and an agent told to work are started at once (ask.ts); they are not proposals.
  if (raw.type === "none" || raw.type === "send_report" || raw.type === "send_brief" || raw.type === "run_agent" || raw.type === "watch_report") return null;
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

  if (raw.type === "decide_approval") {
    const waiting = await prisma.approvalRequest.findMany({
      where: { organizationId, status: ApprovalStatus.PENDING },
      select: { id: true, title: true, kind: true, payload: true },
      orderBy: { createdAt: "asc" },
      take: 300,
    });
    if (waiting.length === 0) return { ok: false, problem: "Nothing is waiting in Review & Approvals." };
    const picked = pickByName(raw.approval, waiting, (a) => a.title);
    if (!("item" in picked)) {
      const list = ("many" in picked ? picked.many : waiting).slice(0, 5).map((a) => `"${a.title}"`).join(", ");
      return { ok: false, problem: "many" in picked ? `More than one waiting item matches: ${list}. Say which one.` : `Which waiting item do you mean? They include: ${list}.` };
    }
    const item = picked.item;
    const outreach = item.kind === "outreach_email";
    const email = (item.payload ?? {}) as { to?: string; subject?: string };
    // With sending switched on, a yes sends an email to a prospect: that yes is given where the whole email can be read.
    if (raw.decision === "approve" && outreach && liveSendingEnabled()) {
      return { ok: false, problem: `Outreach sending is switched on, so approving "${item.title}" would send the email. Read it and approve it on the Review & Approvals page.` };
    }
    return {
      ok: true,
      pending: {
        ...base,
        data: { kind: "decide_approval", approvalId: item.id, title: item.title, decision: raw.decision },
        title: `${raw.decision === "approve" ? "Approve" : "Reject"}: ${item.title}`,
        lines: outreach ? [`To: ${email.to ?? "no email address on the lead"}`, `Subject: ${email.subject ?? "-"}`] : [`Kind: ${item.kind.replace(/_/g, " ")}`],
        warning:
          raw.decision === "reject"
            ? "Rejecting sends nothing and changes nothing else."
            : outreach
              ? "Outreach sending is switched off: approving schedules this email, and nothing is sent now. You have not been shown the email's text here: it is on the Review & Approvals page."
              : null,
      },
    };
  }

  if (raw.type === "draft_outreach") {
    const said = clean(raw.lead, 160);
    if (!said) return { ok: false, problem: "Which lead should the outreach email be drafted for?" };
    const found = await pickLead(organizationId, said);
    if ("problem" in found) return { ok: false, problem: found.problem };
    const lead = found.lead;
    return {
      ok: true,
      pending: {
        ...base,
        data: { kind: "draft_outreach", leadId: lead.id, business: lead.businessName },
        title: `Draft an outreach email for ${lead.businessName}`,
        lines: [`Lead: ${lead.businessName}${lead.city ? `, ${lead.city}` : ""}`, lead.email ? `Email on the lead: ${lead.email}` : "The lead has no email address, so the draft could not be sent even when approved."],
        warning: "The Email Writer writes it from the Researcher's review of the website (reviewed first if it has not been), and the draft goes to Review & Approvals. Nothing is sent.",
      },
    };
  }

  if (raw.type === "find_prospects") {
    const niche = clean(raw.niche, 80);
    const keyword = clean(raw.keyword, 120) || niche.toLowerCase();
    const city = clean(raw.city, 80);
    const state = clean(raw.state, 40);
    if (keyword.length < 2) return { ok: false, problem: "What kind of business should I look for? Say the kind of business and the city, for example roofers in Tampa, Florida." };
    if (city.length < 2 || state.length < 2) return { ok: false, problem: `Which city and state should I search "${keyword}" in?` };
    if (!(await resolveSerpProvider(organizationId))) {
      return { ok: false, problem: "No search provider is connected, so the tool cannot search Google by itself. Connect Ubersuggest on the Integrations page." };
    }
    return {
      ok: true,
      pending: {
        ...base,
        data: { kind: "find_prospects", keyword, niche: niche || keyword, city, state },
        title: `Find new prospects: "${keyword}" in ${city}, ${state}`,
        lines: [`Google search: ${keyword}`, `Place: ${city}, ${state}`, `Kind of business: ${niche || keyword}`],
        warning: "Up to 8 businesses that rank below the first page are added to Leads. The Researcher reviews each website and the Email Writer drafts an email for each. The drafts wait in Review & Approvals; nothing is sent. The search is saved and runs again each week.",
      },
    };
  }

  const clients = await prisma.client.findMany({ where: { organizationId, isDemo: false }, select: { id: true, businessName: true } });
  const found = matchClient(raw.client, clients);
  if ("problem" in found) return { ok: false, problem: found.problem };
  const client = found.client;

  if (raw.type === "set_report_status") {
    const wanted = cleanMonth(raw.month);
    const report = await prisma.report.findFirst({
      where: { organizationId, clientId: client.id, isDemo: false, kind: "monthly", ...(wanted ? { month: wanted } : {}) },
      orderBy: [{ month: "desc" }, { version: "desc" }],
      select: { id: true, month: true, status: true },
    });
    if (!report) return { ok: false, problem: `${client.businessName} has no monthly report${wanted ? ` for ${monthLabel(wanted)}` : ""} in the tool yet.` };
    const to = raw.report_status;
    if (report.status === to) return { ok: false, problem: `${client.businessName}'s report for ${monthLabel(report.month)} is already ${STATUS_PLAIN[to]!.toLowerCase()}.` };
    if (!REPORT_TRANSITIONS[report.status].includes(to)) {
      return {
        ok: false,
        problem:
          report.status === "Sent"
            ? `${client.businessName}'s report for ${monthLabel(report.month)} was already sent to the client, so it can no longer be changed.`
            : `${client.businessName}'s report for ${monthLabel(report.month)} is a draft. It is marked final first, and sent to the client after that.`,
      };
    }
    return {
      ok: true,
      pending: {
        ...base,
        data: { kind: "set_report_status", reportId: report.id, client: client.businessName, month: report.month, from: report.status, to },
        title: `Change ${client.businessName}'s report for ${monthLabel(report.month)}`,
        lines: [`Now: ${STATUS_PLAIN[report.status]}`, `Becomes: ${STATUS_PLAIN[to]}`],
        warning: to === "Sent" ? "A report marked as sent is shown to the client in their portal, and cannot be changed afterwards." : to === "QA" ? "Final means checked. It is not shown to the client until it is marked as sent." : null,
      },
    };
  }

  if (raw.type === "pick_content") {
    const run = await prisma.agentRun.findFirst({
      where: { organizationId, agent: "content_planner", clientId: client.id, status: "ok" },
      orderBy: { createdAt: "desc" },
      select: { id: true, output: true },
    });
    const options = ((run?.output ?? {}) as PlanOutput).options ?? [];
    const open = options.map((o, index) => ({ o, index })).filter((x) => !x.o.decision);
    if (!run || open.length === 0) return { ok: false, problem: `${client.businessName} has no content idea waiting to be picked.` };
    const picked = pickByName(raw.idea, open, (x) => x.o.title);
    if (!("item" in picked)) {
      return { ok: false, problem: `Which content idea for ${client.businessName}? The ones waiting are: ${open.map((x) => `"${x.o.title}"`).join(", ")}.` };
    }
    const { o, index } = picked.item;
    return {
      ok: true,
      pending: {
        ...base,
        data: { kind: "pick_content", runId: run.id, index, client: client.businessName, title: o.title },
        title: `Write this content for ${client.businessName}`,
        lines: [`Idea: ${o.title}`, optionNumbers(o)],
        warning: "It goes to the Content Pipeline with a writing task in Delivery. Nothing is published.",
      },
    };
  }

  if (raw.type === "complete_task") {
    const said = clean(raw.task_title, 190);
    const open = await prisma.task.findMany({
      where: { organizationId, clientId: client.id, isDemo: false, status: { not: TaskStatus.Completed } },
      select: { id: true, title: true },
      orderBy: { createdAt: "asc" },
      take: 300,
    });
    const lower = said.toLowerCase();
    const exact = open.filter((t) => t.title.toLowerCase() === lower);
    const near = exact.length ? exact : lower ? open.filter((t) => t.title.toLowerCase().includes(lower)) : [];
    if (near.length !== 1) {
      const list = (near.length ? near : open).slice(0, 5).map((t) => `"${t.title}"`).join(", ");
      return {
        ok: false,
        problem: open.length === 0 ? `${client.businessName} has no open task.` : near.length > 1 ? `More than one open task for ${client.businessName} matches: ${list}. Say which one.` : `Which task for ${client.businessName} is done? Open ones include: ${list}.`,
      };
    }
    const task = near[0]!;
    const fromCheck = (await prisma.incident.count({ where: { organizationId, taskId: task.id } })) > 0;
    return {
      ok: true,
      pending: {
        ...base,
        data: { kind: "complete_task", taskId: task.id, client: client.businessName, title: task.title },
        title: `Mark a task done for ${client.businessName}`,
        lines: [`Task: ${task.title}`],
        warning: fromCheck ? "This task came from a website check, so the check is run first and the task closes only if it passes." : null,
      },
    };
  }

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
  /** Work that goes on after the answer (a website review takes about a minute): the route runs it once it has answered. */
  background?: Background;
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

  if (d.kind === "complete_task") {
    // The same path as the "Mark done" button: a task that came from a check closes only if the check passes.
    const settled = await settleTask(organizationId, d.taskId, "done", user.id, now);
    const done = settled.outcome === "done" || settled.outcome === "passed";
    await settle(done ? "done" : "cancelled", settled.message);
    return { ok: done, message: settled.message };
  }

  if (d.kind === "decide_approval") {
    // The same path as the buttons in Review & Approvals, with every one of its locks.
    const decided = await decideApproval({ organizationId, id: d.approvalId, decision: d.decision === "approve" ? "APPROVED" : "REJECTED", userId: user.id, note: "Decided through the Assistant" });
    const text = decided.ok ? (d.decision === "approve" ? `"${d.title}": ${decided.outcome}.` : `Rejected "${d.title}". Nothing was sent or changed.`) : decided.status === 404 ? "That item is no longer in Review & Approvals." : `"${d.title}" was ${decided.error.toLowerCase()}.`;
    await settle(decided.ok ? "done" : "cancelled", text);
    return { ok: decided.ok, message: text };
  }

  if (d.kind === "draft_outreach") {
    // The Email Writer, from the Researcher's review; a lead not reviewed yet is reviewed first, after this answer.
    const drafted = await draftForLead(organizationId, d.leadId, user.id, now);
    await settle(drafted.ok ? "done" : "cancelled", drafted.message);
    return { ok: drafted.ok, message: drafted.message, ...(drafted.background ? { background: drafted.background } : {}) };
  }

  if (d.kind === "set_report_status") {
    // Only from the status it was shown with: someone may have changed it since.
    const changed = await prisma.report.updateMany({ where: { id: d.reportId, organizationId, status: d.from as "Draft" | "QA" | "Sent" }, data: { status: d.to } });
    if (changed.count === 0) {
      const text = "That report was changed by someone else in the meantime. Ask again to see where it stands.";
      await settle("cancelled", text);
      return { ok: false, message: text };
    }
    await writeAuditLog({ organizationId, userId: user.id, action: "report.update", entity: "Report", entityId: d.reportId, meta: { runId: run.id, via: "assistant", from: d.from, to: d.to } });
    // A report the owner asked to be sent "when final" goes out now, not on the next tick.
    const watch = d.to === "Draft" ? { sent: 0 } : await settleWatches(now, organizationId).catch(() => ({ sent: 0 }));
    const text = `${d.client}'s report for ${monthLabel(d.month)} is now: ${STATUS_PLAIN[d.to]!.toLowerCase()}.${watch.sent > 0 ? " The file was sent to you, as you had asked." : ""}`;
    await settle("done", text);
    return { ok: true, message: text };
  }

  if (d.kind === "find_prospects") {
    const found = await findProspects({ organizationId, niche: d.niche, keyword: d.keyword, city: d.city, state: d.state, userId: user.id });
    await settle(found.ok ? "done" : "cancelled", found.message);
    if (found.ok) {
      await writeAuditLog({ organizationId, userId: user.id, action: "assistant.find_prospects", entity: "ProspectTarget", entityId: null, meta: { runId: run.id, keyword: d.keyword, city: d.city, state: d.state, added: found.added.length } });
    }
    return { ok: found.ok, message: found.message, ...(found.background ? { background: found.background } : {}) };
  }

  if (d.kind === "pick_content") {
    const chosen = await decidePlanOption(organizationId, d.runId, d.index, "add", user.id);
    await settle(chosen.ok ? "done" : "cancelled", chosen.message);
    return chosen;
  }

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
