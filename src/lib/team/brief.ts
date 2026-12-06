import { z } from "zod";
import type { StuckItem } from "@/lib/team/work-review";
import { KIND_LABEL } from "@/lib/team/work-review";

/**
 * The Account Manager's morning brief, without a database: the facts it is
 * given, what it must return, the instructions Claude gets, and the plain
 * brief the built-in rules write when Claude is not available.
 */

export interface BriefFacts {
  /** The day the brief is for, YYYY-MM-DD (UTC). */
  date: string;
  sites: {
    openIssues: number;
    criticalIssues: number;
    openedInLast24Hours: string[];
    resolvedInLast24Hours: string[];
    checksPassing: number;
    checksTotal: number;
  };
  /** How much of each kind of work the Team Lead found stuck this morning. */
  stuckCounts: { what: string; count: number }[];
  /** Examples of it: the longest-waiting few of each kind, most urgent kind first. */
  stuck: { what: string; item: string; client: string | null; daysStuck: number }[];
  stuckTotal: number;
  approvalsWaiting: number;
  reportDraftsToRead: number;
  leads: { total: number; addedInLast24Hours: number; notScored: number };
  /** Search clicks per client: the last 7 days of data against the 7 before. */
  searchClicks: { client: string; last7Days: number; previous7Days: number }[];
  /** Website sessions per client: the last 7 days against the 7 before. */
  visits: { client: string; last7Days: number; previous7Days: number }[];
  /** What the SEO Analyst concluded in the last 24 hours. */
  seoAnalyst: { client: string; headline: string; tasksAdded: number }[];
  /** What the Site Technician, Client Health, the Content Planner and the Task Checker did in the last 24 hours. */
  otherAgents: { agent: string; client: string | null; did: string }[];
  /** Automations that ran in the last 24 hours. */
  automations: { name: string; runs: number; failed: number }[];
}

export const briefSchema = z.object({
  headline: z.string(),
  lines: z.array(z.string()),
  decisions: z.array(z.string()),
});

export type Brief = z.infer<typeof briefSchema>;

export const MAX_BRIEF_LINES = 8;
export const MAX_DECISIONS = 5;

export const ACCOUNT_MANAGER_SYSTEM = `You are the account manager at Valiant Firm, a small agency that looks after local service businesses' websites. Every morning you write the owner a short brief, read on a phone in under a minute: what happened since yesterday and which decisions are waiting for them.

How to work:
- Every number and name you write must be in the facts you are given. Never estimate or add outside knowledge.
- Lead with what needs the owner today. Leave out anything that is fine and unchanged; "nothing new on the sites" is one short line, not a list.
- These are small sites: a change of a few clicks or visits between two weeks is noise. Only mention a traffic change when it is large for that client, and give both numbers.
- A decision is something only the owner can do (approve or reject, read a report draft, reassign late work). Say what it is and where, in one line each. Each waiting thing appears once: do not give a count and then list the same items again. If nothing is waiting, the list is empty.
- "stuck" holds examples only; "stuckCounts" holds the real totals. Never present the examples as the full list.
- "otherAgents" is what the rest of the team did since yesterday. Notes on website issues are one line with their count, not a list. Mention a client Client Health found at risk, a content plan whose options are waiting to be picked on the AI Team page, and any task the Task Checker opened again because its check still fails.
- Plain sentences. No greetings, no sign-off, no advice the facts do not support.`;

export const ACCOUNT_MANAGER_OUTPUT_RULES = `Return one JSON object with exactly these keys:
- headline: one sentence, under 120 characters, the single most important thing this morning
- lines: array of at most ${MAX_BRIEF_LINES} short strings, each one fact the owner should know, most important first
- decisions: array of at most ${MAX_DECISIONS} short strings, each one thing waiting for the owner; empty when nothing is
Use only the facts given above. Do not invent numbers, names or events.`;

export function briefPrompt(facts: BriefFacts): string {
  return `This morning's facts (JSON):\n${JSON.stringify(facts)}\n\n${ACCOUNT_MANAGER_OUTPUT_RULES}`;
}

export function tidyBrief(b: Brief): Brief {
  const text = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);
  return {
    headline: text(b.headline, 200),
    lines: b.lines.map((l) => text(l, 300)).filter(Boolean).slice(0, MAX_BRIEF_LINES),
    decisions: b.decisions.map((d) => text(d, 300)).filter(Boolean).slice(0, MAX_DECISIONS),
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A change big enough to mention for a small site: at least 10 either way and at least a third. */
export function bigChange(now: number, before: number): boolean {
  const diff = Math.abs(now - before);
  return diff >= 10 && diff >= Math.max(now, before) / 3;
}

/** The brief the built-in rules write: the same facts, in a fixed order. */
export function ruleBrief(f: BriefFacts): Brief {
  const lines: string[] = [];
  const decisions: string[] = [];
  const s = f.sites;

  if (s.openedInLast24Hours.length) lines.push(`New site ${s.openedInLast24Hours.length === 1 ? "issue" : "issues"}: ${s.openedInLast24Hours.slice(0, 3).join("; ")}.`);
  if (s.resolvedInLast24Hours.length) lines.push(`Recovered: ${s.resolvedInLast24Hours.slice(0, 3).join("; ")}.`);
  lines.push(
    s.openIssues === 0
      ? `No open site issues; ${s.checksPassing} of ${s.checksTotal} checks passing.`
      : `${plural(s.openIssues, "site issue is", "site issues are")} open${s.criticalIssues ? ` (${s.criticalIssues} critical)` : ""}; ${s.checksPassing} of ${s.checksTotal} checks passing.`,
  );
  for (const c of f.searchClicks.filter((c) => bigChange(c.last7Days, c.previous7Days)).slice(0, 2)) {
    lines.push(`${c.client}: ${c.last7Days} search clicks in the last 7 days against ${c.previous7Days} the week before.`);
  }
  for (const v of f.visits.filter((v) => bigChange(v.last7Days, v.previous7Days)).slice(0, 2)) {
    lines.push(`${v.client}: ${v.last7Days} website sessions in the last 7 days against ${v.previous7Days} the week before.`);
  }
  for (const a of f.seoAnalyst.slice(0, 2)) lines.push(`SEO Analyst, ${a.headline}`);
  const technician = f.otherAgents.filter((a) => a.agent === "Site Technician").length;
  if (technician) lines.push(`Site Technician: ${plural(technician, "website issue now has", "website issues now have")} a fix note in Delivery.`);
  for (const a of f.otherAgents.filter((a) => a.agent !== "Site Technician").slice(0, 2)) lines.push(`${a.agent}, ${a.did}`);
  if (f.leads.addedInLast24Hours) lines.push(`${plural(f.leads.addedInLast24Hours, "new lead", "new leads")} since yesterday (${f.leads.total} in all).`);
  const failed = f.automations.filter((a) => a.failed > 0);
  if (failed.length) lines.push(`Automation failed: ${failed.map((a) => a.name).join("; ")}.`);

  if (f.approvalsWaiting) decisions.push(`${plural(f.approvalsWaiting, "item is", "items are")} waiting for your yes or no in Review & Approvals.`);
  if (f.reportDraftsToRead) decisions.push(`${plural(f.reportDraftsToRead, "report draft is", "report drafts are")} waiting to be read in Reports.`);
  for (const item of f.stuck.filter((i) => i.what === KIND_LABEL.overdue_task || i.what === KIND_LABEL.blocked_task).slice(0, 2)) {
    decisions.push(`${item.what}: ${item.item}${item.client ? ` (${item.client})` : ""}, ${plural(item.daysStuck, "day", "days")}.`);
  }
  if (f.leads.notScored) decisions.push(`${plural(f.leads.notScored, "lead has", "leads have")} no score yet.`);

  const headline = decisions.length
    ? `${plural(decisions.length, "thing needs", "things need")} you today; ${s.openIssues === 0 ? "no open site issues" : plural(s.openIssues, "site issue open", "site issues open")}.`
    : s.openedInLast24Hours.length
      ? `${plural(s.openedInLast24Hours.length, "new site issue", "new site issues")} since yesterday; nothing is waiting for you.`
      : "Nothing new needs you today.";
  return tidyBrief({ headline, lines, decisions });
}

/** The brief as one message for the alert channels. */
export function briefMessage(b: Brief): { title: string; body: string } {
  const body = [...b.lines.map((l) => `- ${l}`), ...(b.decisions.length ? ["", "Needs you:", ...b.decisions.map((d) => `- ${d}`)] : [])].join("\n");
  return { title: b.headline, body };
}

/**
 * The Team Lead's items as the brief is given them: up to three of each kind,
 * so seventeen waiting approvals do not crowd out one late task.
 */
export function stuckForBrief(items: StuckItem[], perKind = 3, limit = 12): BriefFacts["stuck"] {
  const taken: Record<string, number> = {};
  const out: BriefFacts["stuck"] = [];
  for (const i of items) {
    if (out.length >= limit) break;
    taken[i.kind] = (taken[i.kind] ?? 0) + 1;
    if (taken[i.kind]! > perKind) continue;
    out.push({ what: KIND_LABEL[i.kind], item: i.title, client: i.client, daysStuck: i.days });
  }
  return out;
}

/** How many of each kind are stuck, in the words the brief uses. */
export function stuckCountsForBrief(counts: Partial<Record<StuckItem["kind"], number>>): BriefFacts["stuckCounts"] {
  return (Object.keys(counts) as StuckItem["kind"][]).filter((k) => (counts[k] ?? 0) > 0).map((k) => ({ what: KIND_LABEL[k], count: counts[k]! }));
}
