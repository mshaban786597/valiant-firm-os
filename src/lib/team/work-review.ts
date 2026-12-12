/**
 * The Team Lead's rules, without a database: given the open work, say what is
 * stuck. Nothing here is a judgement call by a model; each kind has a plain
 * threshold, so the owner can predict what will be listed.
 */

export type StuckKind = "overdue_task" | "blocked_task" | "stale_task" | "waiting_for_check" | "approval_waiting" | "report_to_review" | "lead_unscored";

export interface StuckItem {
  kind: StuckKind;
  /** What it is, in the words the tool already uses for it. */
  title: string;
  client: string | null;
  /** How long it has been stuck, in whole days. */
  days: number;
  /** Where to open it. */
  path: string;
  /** The task behind the item, when it is a task, so the page can offer its options. */
  taskId?: string;
}

export interface WorkInput {
  now: Date;
  tasks: { id?: string; title: string; client: string; status: string; dueDate: Date | null; createdAt: Date; updatedAt: Date }[];
  approvals: { title: string; createdAt: Date }[];
  reportDrafts: { client: string; month: string; createdAt: Date }[];
  unscoredLeads: number;
}

/** A task with a due date that has passed. */
export const OVERDUE_AFTER_DAYS = 0;
/** A task still in the backlog, with no due date, this long after it was made. */
export const STALE_AFTER_DAYS = 14;
/** Finished work waiting this long for someone to check and close it. */
export const CHECK_AFTER_DAYS = 3;
/** Something waiting this long for a yes or a no. */
export const APPROVAL_AFTER_DAYS = 2;
/** A report draft waiting this long to be read. */
export const REPORT_AFTER_DAYS = 2;

const DAY = 86_400_000;
const days = (from: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY));

export const KIND_LABEL: Record<StuckKind, string> = {
  overdue_task: "Late task",
  blocked_task: "Blocked task",
  stale_task: "Task nobody started",
  waiting_for_check: "Done, waiting to be checked",
  approval_waiting: "Waiting for your yes or no",
  report_to_review: "Report draft to read",
  lead_unscored: "Leads not scored",
};

export interface WorkReview {
  items: StuckItem[];
  counts: Record<StuckKind, number>;
  headline: string;
}

export function reviewWork(input: WorkInput): WorkReview {
  const { now } = input;
  const items: StuckItem[] = [];

  for (const t of input.tasks) {
    if (t.status === "Completed") continue;
    if (t.status === "Blocked") {
      items.push({ kind: "blocked_task", title: t.title, client: t.client, days: days(t.updatedAt, now), path: "/delivery", taskId: t.id });
    } else if (t.status === "QA") {
      if (days(t.updatedAt, now) >= CHECK_AFTER_DAYS) {
        items.push({ kind: "waiting_for_check", title: t.title, client: t.client, days: days(t.updatedAt, now), path: "/delivery", taskId: t.id });
      }
    } else if (t.dueDate && t.dueDate.getTime() < now.getTime() - OVERDUE_AFTER_DAYS * DAY) {
      items.push({ kind: "overdue_task", title: t.title, client: t.client, days: days(t.dueDate, now), path: "/delivery", taskId: t.id });
    } else if (!t.dueDate && t.status === "Backlog" && days(t.createdAt, now) >= STALE_AFTER_DAYS) {
      items.push({ kind: "stale_task", title: t.title, client: t.client, days: days(t.createdAt, now), path: "/delivery", taskId: t.id });
    }
  }
  for (const a of input.approvals) {
    if (days(a.createdAt, now) >= APPROVAL_AFTER_DAYS) {
      items.push({ kind: "approval_waiting", title: a.title, client: null, days: days(a.createdAt, now), path: "/approvals" });
    }
  }
  for (const r of input.reportDrafts) {
    if (days(r.createdAt, now) >= REPORT_AFTER_DAYS) {
      items.push({ kind: "report_to_review", title: `${r.month} report`, client: r.client, days: days(r.createdAt, now), path: "/reports" });
    }
  }
  if (input.unscoredLeads > 0) {
    items.push({ kind: "lead_unscored", title: `${input.unscoredLeads} ${input.unscoredLeads === 1 ? "lead has" : "leads have"} no score`, client: null, days: 0, path: "/leads" });
  }

  // Longest stuck first, within the order the owner should look: late and blocked work before the rest.
  const order: StuckKind[] = ["overdue_task", "blocked_task", "approval_waiting", "report_to_review", "waiting_for_check", "stale_task", "lead_unscored"];
  items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.days - a.days);

  const counts = {} as Record<StuckKind, number>;
  order.forEach((k) => (counts[k] = items.filter((i) => i.kind === k).length));

  const parts = order.filter((k) => counts[k] > 0 && k !== "lead_unscored").map((k) => `${counts[k]} ${KIND_LABEL[k].toLowerCase()}`);
  const headline = parts.length === 0 && counts.lead_unscored === 0 ? "Nothing is stuck" : `Stuck: ${[...parts, ...(counts.lead_unscored ? [items.find((i) => i.kind === "lead_unscored")!.title] : [])].join(", ")}`;
  return { items, counts, headline };
}
