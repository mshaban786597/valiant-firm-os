import { z } from "zod";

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

export const ACTION_TYPES = ["none", "record_payment", "add_task", "add_lead"] as const;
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
};

export const ACTION_RULES = `What you can add to the tool, when the owner tells you to and only then. You fill in "action"; nothing is saved until the owner confirms it on the screen.
- record_payment: a client paid money. client is the client's name copied exactly from the data. amount is the money received, as a number. date is the day it was received as YYYY-MM-DD. Today is "ownerDate" in the data (the owner's own date, which can be a day ahead of the UTC time in "asOf"): use it when no day was said or they said "aaj" or "today", and the day before it for "kal" or "yesterday". remaining is how much the owner said is still owed, and remaining_given is true only when they said it.
- add_task: client (copied exactly from the data), task_title (short, starting with a verb), task_details (only what they said beyond the title; empty when there was nothing more), due_date as YYYY-MM-DD counted from "ownerDate" or empty, priority.
- add_lead: a business that might become a client. business, city, state, niche, phone, email, website: what was said, and empty for what was not.
Rules for actions:
- A question is not an instruction: "how much did Polar pay?" is answered from the data with type "none".
- In "answer", say in one or two sentences what you understood (who, how much, which day) and ask the owner to confirm. Never say it is done, saved or added: it is not, until they confirm.
- Use only what the owner said. Never compute, round or guess an amount, and never pick a client they did not name. If the client is unclear or not in the data, or the amount is missing, set type "none" and ask for exactly that in the answer.
- Anything else the owner wants added or changed (approving, sending an email, uploading a file of leads, editing a website) is type "none": say that it cannot be done by voice yet and name the page where they can do it. Leads from a file are uploaded on the Leads page.
- When the owner did not ask for anything to be added, type is "none" and every other field of action is empty or zero.`;

export const NO_ACTIONS_HERE = `You cannot add or change anything from here. Set action.type to "none" and leave its other fields empty. If the owner asks you to add something (a payment, a task, a lead), say that this is done in the app, by typing or speaking to the Assistant there.`;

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
  | { kind: "add_lead"; business: string; city: string; state: string; niche: string; phone: string | null; email: string | null; website: string | null };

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
