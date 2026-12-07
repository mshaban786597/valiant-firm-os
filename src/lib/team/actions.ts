import { z } from "zod";
import { REPORT_GUIDE } from "@/lib/team/report-kinds";

/**
 * What the Assistant may add to the tool when the owner tells it to, without
 * a database: the shape Claude fills in, the instructions it gets, and the
 * rules that turn "the client paid this much, this much is left" into
 * invoice changes.
 *
 * Nothing here is saved by the model. What it understood is shown to the
 * owner, and only their confirmation saves it: a voice can be misheard, and
 * these are money and client records.
 */

export const ACTION_TYPES = ["none", "record_payment", "add_task", "add_lead", "complete_task", "decide_approval", "draft_outreach", "pick_content", "send_brief", "send_report", "find_prospects", "run_agent", "watch_report", "set_report_status"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** One flat object, so the model's reply always has the same keys; the fields a type does not use are left empty. */
export const actionSchema = z.object({
  type: z.enum(ACTION_TYPES),
  client: z.string(),
  amount: z.number(),
  remaining: z.number(),
  remaining_given: z.boolean(),
  date: z.string(),
  task_title: z.string(),
  task_details: z.string(),
  due_date: z.string(),
  priority: z.enum(["Low", "Medium", "High"]),
  business: z.string(),
  city: z.string(),
  state: z.string(),
  niche: z.string(),
  phone: z.string(),
  email: z.string(),
  website: z.string(),
  report: z.string(),
  format: z.enum(["pdf", "excel"]),
  deliver: z.enum(["here", "telegram", "email", "both"]),
  approval: z.string(),
  decision: z.enum(["approve", "reject"]),
  lead: z.string(),
  idea: z.string(),
  keyword: z.string(),
  agent: z.string(),
  month: z.string(),
  report_status: z.enum(["Draft", "QA", "Sent"]),
});

export type RawAction = z.infer<typeof actionSchema>;

export const NO_ACTION: RawAction = {
  type: "none",
  client: "",
  amount: 0,
  remaining: 0,
  remaining_given: false,
  date: "",
  task_title: "",
  task_details: "",
  due_date: "",
  priority: "Medium",
  business: "",
  city: "",
  state: "",
  niche: "",
  phone: "",
  email: "",
  website: "",
  report: "",
  format: "pdf",
  deliver: "here",
  approval: "",
  // Only read for decide_approval; the harmless one is the default.
  decision: "reject",
  lead: "",
  idea: "",
  keyword: "",
  agent: "",
  month: "",
  // Only read for set_report_status; the harmless one is the default.
  report_status: "Draft",
};

const REPORT_RULES = `- send_report: the owner asks for a list or a report as a file (a PDF, an Excel sheet, "send me", "email me", "bhej do"). report is one of these names:
${REPORT_GUIDE}
  format is "excel" when they ask for Excel or a sheet, otherwise "pdf". deliver is "email" when they say email, "telegram" when they say Telegram, "both" when they say both, and "telegram" when they name no place. client is a client's name copied exactly from the data when they want it for one client, otherwise empty. For monthly_report, client is needed (ask which client when none was named) and month is the month they named as YYYY-MM, or empty for that client's newest report.
  The file is made and sent by the tool straight away, without a confirmation: it only goes to the owner's own Telegram chat and alerts inbox. In "answer", say in one or two sentences what the report shows, with the main number from the data. Do not say that you are sending it, will send it or have sent it: the tool adds what happened itself, after your answer. If no report in the list fits what they asked for, set type "none" and say which reports you can send.
- watch_report: the owner wants a client's monthly report given to them once it is final, ready or done ("report jab final ho mujhe dena", "jab report tayar ho bhej dena", "send me Polar's report when it is finished"). client is the client's name copied exactly from the data, and only when the owner named that client in this question or earlier in this conversation: never pick one for them. If they named none, still set type "watch_report" and leave client empty: the tool asks which client. month is YYYY-MM when they named a month, otherwise empty. deliver is "telegram" or "email" only when the owner named that one, otherwise "both". It is always a PDF: never ask how or where they want it. The tool does this straight away, without a confirmation: a report that is already final is sent now; a draft is sent now and the final file follows by itself the moment the report is marked final; a report not written yet is waited for. In "answer", say in one short sentence whose report you understood, and ask nothing. The tool replaces it with what really happened, and never sends the owner to the Reports page.`;

export const ACTION_RULES = `What you can add to the tool, when the owner tells you to and only then. You fill in "action"; nothing is saved until the owner confirms it on the screen.
- record_payment: a client paid money. client is the client's name copied exactly from the data. amount is the money received, as a number. date is the day it was received as YYYY-MM-DD. Today is "ownerDate" in the data (the owner's own date, which can be a day ahead of the UTC time in "asOf"): use it when no day was said or they said "aaj" or "today", and the day before it for "kal" or "yesterday". remaining is how much the owner said is still owed, and remaining_given is true only when they said it.
- add_task: client (copied exactly from the data), task_title (short, starting with a verb), task_details (only what they said beyond the title; empty when there was nothing more), due_date as YYYY-MM-DD counted from "ownerDate" or empty, priority.
- add_lead: a business that might become a client. business, city, state, niche, phone, email, website: what was said, and empty for what was not.
- complete_task: the owner says a task is done. client is copied exactly from the data, and task_title is the task's title copied exactly from "openTasks" in the data. If you cannot tell which task they mean, set type "none" and ask.
- decide_approval: the owner says yes or no to ONE item waiting in Review & Approvals (an outreach email, a fix). approval is the item's name copied exactly from "waitingForApproval" in the data; decision is "approve" or "reject". One item at a time: for "approve all" or several at once, set type "none" and say that each one is approved by name, or on the Review & Approvals page.
- draft_outreach: the owner wants an outreach email drafted for a lead. lead is the business name they said. The Email Writer writes it from the Researcher's review of that business's website. The draft goes to Review & Approvals; nothing is sent.
- find_prospects: the owner wants new potential clients found ("naye clients dhundo", "Tampa mein roofers dhundo", "find fence companies in Ocala"). keyword is the Google search to look in, the way a customer would type it, without the place ("roof repair", "fence company"). niche is the kind of business ("Roofing"). city and state are the place; state is the two letters when it is in the United States ("FL"). If the kind of business or the city was not said, set type "none" and ask for exactly that. On their yes the tool searches Google for it, adds the businesses that rank below the first page to Leads, the Researcher reviews each website (ranking, speed, SEO, design) and the Email Writer drafts an email for each. Nothing is sent.
- run_agent: the owner tells one of the team to work now ("researcher ko kaam par lagao", "leads ki websites check karo", "email writer se emails likhwao", "SEO analyst se Polar ka analysis karwao", "team ko kaam par lagao"). agent is one of: researcher (reviews leads' websites: Google ranking, speed, SEO problems, how dated the design is, and finds the email address), email_writer (writes each lead's outreach email from that review), seo_analyst, client_health, content_planner, report_writer (writes one client's monthly report for last month from Google's numbers: "Polar ki report banao") (these four work on one client: client is its name copied exactly from the data, and if no client was named set type "none" and ask which), site_technician (writes the note for an open website issue), team (everything that is due). For researcher and email_writer, lead is the business name when they named one lead, and empty when they mean the leads that are waiting. This starts straight away, without a confirmation, and goes on in the background: it writes only inside the tool, and an email only ever becomes a draft in Review & Approvals. In "answer", say in one sentence which agent you are putting to work and on what. Do not say it is finished and do not say what it found: the tool adds what happened itself.
- pick_content: the owner wants one of the Content Planner's ideas written ("ye wala likhwa do", "write the attic one", "is par content banao"). You do not write the content: picking the idea puts it in the Content Pipeline with a writing task, and that is what they are asking for. client is copied exactly from the data, and idea is the idea's title copied exactly from that client's "contentIdeasToPick". If no idea there fits what they said, set type "none" and name the ideas that are waiting. When they name an idea and say to write it, that is the instruction: fill in pick_content now and do not ask whether they want it.
- set_report_status: the owner says a client's monthly report is final, checked, ready, or was sent to the client ("Polar ki report final kar do", "report check ho gayi", "mark Polar's report as sent"). client is copied exactly from the data, month is YYYY-MM when they named one and empty otherwise. report_status is "QA" when they say it is final, checked, ready or approved, "Sent" only when they say it was sent or given to the client or should be shown to the client, and "Draft" when they want it moved back. This needs the owner's confirmation.
- send_brief: the owner asks for the daily brief now. It is written and sent to the owner's alert channels straight away, without a confirmation. In "answer", say in one sentence that the brief is being prepared; the tool adds whether it went.
${REPORT_RULES}
Rules for actions:
- A question is not an instruction: "how much did Polar pay?" is answered from the data with type "none".
- For record_payment, add_task, add_lead, complete_task, decide_approval, draft_outreach, pick_content, find_prospects and set_report_status: in "answer", say in one or two sentences what you understood (who, how much, which day) and ask the owner to confirm. Never say it is done, saved or added: it is not, until they confirm.
- Use only what the owner said. Never compute, round or guess an amount, and never pick a client they did not name. If the client is unclear or not in the data, or the amount is missing, set type "none" and ask for exactly that in the answer.
- Never send the owner to a page to download, open or read something you can send as a file. A list or a report is sent with send_report, a client's monthly report with send_report (monthly_report) or watch_report.
- A change to a website is not made by you. Claude Code makes website fixes from the owner's computer: it writes a fix for each open issue, the owner approves it (decide_approval works for a fix), and Claude Code then makes the change. "websiteFixes" in the data says what is waiting and whether Claude Code has come for its work lately. If fixes are approved and waiting, say that they are done when the owner opens Claude Code and says "do the website fixes".
- Anything else the owner wants done that is not in this list (sending an email to a client or a prospect yourself, approving several things at once, uploading a file of leads, changing an invoice) is type "none": say in one sentence that you cannot do that by voice yet, name the page where it is done, and offer the nearest thing in this list that you can do. Leads from a file are uploaded on the Leads page.
- When the owner did not ask for anything to be added, type is "none" and every other field of action is empty or zero.`;

/** Where nobody is signed in: answers only. */
export const NO_ACTIONS_HERE = `You cannot add, change or send anything from here. Set action.type to "none" and leave its other fields empty. If the owner asks for that, say it is done in the app, by typing or speaking to the Assistant there.`;

/** Where the Assistant is being asked: decides what it may do besides answering. */
export type ActionMode = "app" | "telegram" | "none";

/** Telegram: reports can be sent to the chat, but nothing is added or changed from there. */
export const TELEGRAM_ACTION_RULES = `From here you can do two things besides answering: send a report as a file into this chat (send_report), and send a client's monthly report when it is final (watch_report). You fill in "action".
${REPORT_RULES}
You cannot add or change anything from here: no payment, task or lead. If the owner asks for that, set action.type to "none" and say that it is done in the app, by typing or speaking to the Assistant there. When no report was asked for, type is "none" and every other field of action is empty or zero.`;

/* ------------------------------------------------------------------ helpers */

/** "$1,200" or "$1,200.50". */
export function dollars(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

/** A sensible amount of money said out loud: positive, not absurd, whole cents. Null otherwise. */
export function centsFrom(amount: number): number | null {
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return null;
  return Math.round(amount * 100);
}

/** A day the owner could mean: a real date, not in the future, not more than about a year back. Null otherwise. */
export function dayFrom(text: string, now: Date): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(at).toISOString().slice(0, 10) !== text.trim()) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  // One day of grace: the owner's evening can already be tomorrow in UTC, or today there and yesterday here.
  if (at > today + 86_400_000 || at < today - 400 * 86_400_000) return null;
  return text.trim();
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * The one item of a list the owner named: its exact name first, otherwise
 * the only one whose name contains what was said. Null when nothing was
 * said; "many" or "none" when it cannot be told, never a guess.
 */
export function pickByName<T>(said: string, items: T[], nameOf: (item: T) => string): { item: T } | { many: T[] } | { none: true } {
  const want = squash(said);
  if (!want) return { none: true };
  const exact = items.filter((i) => squash(nameOf(i)) === want);
  if (exact.length === 1) return { item: exact[0]! };
  const near = exact.length > 1 ? exact : items.filter((i) => squash(nameOf(i)).includes(want));
  if (near.length === 1) return { item: near[0]! };
  return near.length > 1 ? { many: near } : { none: true };
}

/**
 * The client the owner named. An exact name wins; otherwise the one client
 * whose name contains what was said (or the other way round). More than one
 * candidate, or none, is not guessed.
 */
export function matchClient<T extends { businessName: string }>(said: string, clients: T[]): { client: T } | { problem: string } {
  const want = squash(said);
  const names = clients.map((c) => c.businessName).join(", ");
  if (!want) return { problem: `Which client is this for? The clients are: ${names}.` };
  const exact = clients.filter((c) => squash(c.businessName) === want);
  if (exact.length === 1) return { client: exact[0]! };
  const near = clients.filter((c) => squash(c.businessName).includes(want) || want.includes(squash(c.businessName)));
  if (near.length === 1) return { client: near[0]! };
  if (near.length > 1) return { problem: `"${said}" could be ${near.map((c) => c.businessName).join(" or ")}. Say the full name.` };
  return { problem: `There is no client called "${said}". The clients are: ${names}.` };
}

/* ------------------------------------------------------------------ payments */

export interface OpenInvoice {
  id: string;
  cents: number;
  /** One line or none, no discount, no tax: its amount can be lowered without redoing its sums. */
  simple: boolean;
  createdAt: Date;
}

export type PaymentOp =
  | { op: "mark_paid"; invoiceId: string; cents: number }
  | { op: "reduce"; invoiceId: string; fromCents: number; toCents: number }
  | { op: "add_paid"; cents: number }
  | { op: "add_open"; cents: number };

export interface PaymentPlan {
  ops: PaymentOp[];
  /** What will be saved, one line each, in the words shown to the owner. */
  lines: string[];
  /** What the owner should know before confirming, when the tool's own figures do not match what they said. */
  warning: string | null;
}

/**
 * Where a payment goes. The tool has invoices, not a ledger, so:
 *  - no open invoice: the payment becomes a paid invoice, and what is still
 *    owed (when the owner said it) becomes an open one;
 *  - the payment equals an open invoice: that invoice is marked paid;
 *  - the payment is part of a simple open invoice: that invoice is lowered
 *    by the payment, and the payment becomes a paid invoice;
 *  - anything else: the payment is recorded and the open invoices are left
 *    alone, with a warning, because lowering the wrong one would be a guess.
 */
export function planPayment(open: OpenInvoice[], paidCents: number, remainingCents: number | null, day: string): PaymentPlan {
  const oldest = [...open].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const total = oldest.reduce((n, i) => n + i.cents, 0);

  if (oldest.length === 0) {
    const ops: PaymentOp[] = [{ op: "add_paid", cents: paidCents }];
    const lines = [`Add a paid invoice of ${dollars(paidCents)}, received on ${day}.`];
    if (remainingCents && remainingCents > 0) {
      ops.push({ op: "add_open", cents: remainingCents });
      lines.push(`Add an open invoice of ${dollars(remainingCents)} for what is still owed.`);
    }
    return { ops, lines, warning: null };
  }

  const differs = (after: number) =>
    remainingCents !== null && remainingCents !== after
      ? `You said ${dollars(remainingCents)} is still owed, but the tool's open invoices will show ${dollars(after)}. Nothing is adjusted for the difference: correct it on Billing if needed.`
      : null;

  const same = oldest.find((i) => i.cents === paidCents);
  if (same) {
    return {
      ops: [{ op: "mark_paid", invoiceId: same.id, cents: same.cents }],
      lines: [`Mark the open invoice of ${dollars(same.cents)} as paid on ${day}.`],
      warning: differs(total - paidCents),
    };
  }

  const part = oldest.find((i) => i.simple && i.cents > paidCents);
  if (part) {
    return {
      ops: [
        { op: "reduce", invoiceId: part.id, fromCents: part.cents, toCents: part.cents - paidCents },
        { op: "add_paid", cents: paidCents },
      ],
      lines: [`Add a paid invoice of ${dollars(paidCents)}, received on ${day}.`, `Lower the open invoice of ${dollars(part.cents)} to ${dollars(part.cents - paidCents)}, which is what is left of it.`],
      warning: differs(total - paidCents),
    };
  }

  return {
    ops: [{ op: "add_paid", cents: paidCents }],
    lines: [`Add a paid invoice of ${dollars(paidCents)}, received on ${day}.`],
    warning: `The client's open invoices in the tool (${dollars(total)} in all) are left as they are, because this payment does not match one of them. Check them on Billing.`,
  };
}

/* ------------------------------------------------------------------ what is kept until the owner answers */

export type PendingData =
  | { kind: "record_payment"; clientId: string; client: string; paidCents: number; remainingCents: number | null; day: string; ops: PaymentOp[] }
  | { kind: "add_task"; clientId: string; client: string; title: string; details: string; dueDate: string | null; priority: "Low" | "Medium" | "High" }
  | { kind: "add_lead"; business: string; city: string; state: string; niche: string; phone: string | null; email: string | null; website: string | null }
  | { kind: "complete_task"; taskId: string; client: string; title: string }
  | { kind: "decide_approval"; approvalId: string; title: string; decision: "approve" | "reject" }
  | { kind: "draft_outreach"; leadId: string; business: string }
  | { kind: "find_prospects"; keyword: string; niche: string; city: string; state: string }
  | { kind: "set_report_status"; reportId: string; client: string; month: string; from: string; to: "Draft" | "QA" | "Sent" }
  | { kind: "pick_content"; runId: string; index: number; client: string; title: string };

export interface PendingAction {
  data: PendingData;
  /** What will be saved, as shown to the owner. */
  title: string;
  lines: string[];
  warning: string | null;
  status: "pending" | "done" | "cancelled";
  /** ISO time after which it can no longer be confirmed. */
  expiresAt: string;
  /** Who asked: only they can confirm it. */
  askedBy: string | null;
  result?: string;
}

/** How long a proposal waits for its yes. */
export const PENDING_MINUTES = 30;

/** Did the owner just say yes or no? Used when they answer a proposal by voice instead of pressing a button. */
export function yesOrNo(text: string): "yes" | "no" | null {
  const t = text.trim().toLowerCase().replace(/[.!?،۔]+$/g, "").trim();
  if (/^(yes|yeah|yep|confirm|confirmed|ok|okay|do it|save it|haan|han|haa|ha|ji|ji haan|jee haan|theek hai|thik hai|kar do|kar dein|save kar do|ہاں|جی|جی ہاں|ٹھیک ہے|کر دو|کر دیں)$/.test(t)) return "yes";
  if (/^(no|nope|cancel|stop|don't|do not|nahi|nahin|na|rehne do|mat karo|cancel kar do|نہیں|رہنے دو|مت کرو)$/.test(t)) return "no";
  return null;
}
