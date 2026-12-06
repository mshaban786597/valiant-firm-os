import { z } from "zod";

/**
 * Client Health, without a database: the measured facts about one client,
 * the fixed rules that turn them into signals and a level, the instructions
 * Claude gets for the wording, and the plain wording the built-in rules use.
 *
 * The level is decided by the rules below, never by a model, so the owner
 * can predict it. Only things the tool measures are used: there is no
 * satisfaction score, because nobody recorded one.
 */

export interface HealthFacts {
  client: string;
  status: string;
  /** Days since the contract started, or since the client was added when no start date is recorded. */
  clientForDays: number;
  monthlyValue: number | null;
  /** Search clicks: the last 7 days of data against the 7 before. Null when no Search Console property is linked. */
  searchClicks: { last7Days: number; previous7Days: number } | null;
  /** Website sessions: the last 7 days against the 7 before. Null when no Analytics property is linked. */
  visits: { last7Days: number; previous7Days: number } | null;
  work: { openTasks: number; lateTasks: number; oldestLateDays: number; blockedTasks: number; completedInLast30Days: number };
  site: { openIssues: number; criticalIssues: number; oldestIssueDays: number };
  /** Null when no invoice was ever recorded for this client in the tool. */
  invoices: { unpaid: number; overdue: number; oldestOverdueDays: number; overdueAmount: number; lastPaidOn: string | null } | null;
  reports: { lastSentMonth: string | null; draftsWaiting: number; oldestDraftDays: number };
}

export type HealthLevel = "ok" | "watch" | "risk";
export type HealthArea = "traffic" | "work" | "site" | "money" | "reports";

export interface HealthSignal {
  area: HealthArea;
  level: Exclude<HealthLevel, "ok">;
  /** The measured reason, with its numbers. */
  evidence: string;
}

export const LEVEL_LABEL: Record<HealthLevel, string> = { ok: "Fine", watch: "Watch", risk: "At risk" };

// The thresholds. One week on a small site proves little, so traffic alone never makes a client "at risk".
export const TRAFFIC_DROP = 0.5;
export const MIN_VISITS_BEFORE = 30;
export const MIN_CLICKS_BEFORE = 15;
export const LATE_TASKS_RISK = 3;
export const LATE_DAYS_RISK = 14;
export const ISSUE_DAYS_WATCH = 14;
export const OVERDUE_DAYS_RISK = 30;
export const DRAFT_DAYS_WATCH = 7;
export const NO_REPORT_AFTER_DAYS = 75;
export const NOTHING_DONE_AFTER_DAYS = 30;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const dropped = (now: number, before: number, min: number) => before >= min && now <= before * (1 - TRAFFIC_DROP);

/** The signals for one client, in the order they matter. Empty when nothing measured is wrong. */
export function healthSignals(f: HealthFacts): HealthSignal[] {
  const out: HealthSignal[] = [];

  if (f.invoices && f.invoices.overdue > 0) {
    out.push({
      area: "money",
      level: f.invoices.oldestOverdueDays >= OVERDUE_DAYS_RISK ? "risk" : "watch",
      evidence: `${plural(f.invoices.overdue, "invoice is", "invoices are")} past due, the oldest by ${plural(f.invoices.oldestOverdueDays, "day", "days")}.`,
    });
  }

  if (f.site.criticalIssues > 0) {
    out.push({ area: "site", level: "risk", evidence: `${plural(f.site.criticalIssues, "critical website issue is", "critical website issues are")} open.` });
  } else if (f.site.openIssues > 0 && f.site.oldestIssueDays >= ISSUE_DAYS_WATCH) {
    out.push({ area: "site", level: "watch", evidence: `${plural(f.site.openIssues, "website issue is", "website issues are")} open, the oldest for ${f.site.oldestIssueDays} days.` });
  }

  if (f.work.lateTasks >= LATE_TASKS_RISK || (f.work.lateTasks > 0 && f.work.oldestLateDays >= LATE_DAYS_RISK)) {
    out.push({ area: "work", level: "risk", evidence: `${plural(f.work.lateTasks, "task is", "tasks are")} late, the oldest by ${plural(f.work.oldestLateDays, "day", "days")}.` });
  } else if (f.work.lateTasks > 0 || f.work.blockedTasks > 0) {
    const parts = [f.work.lateTasks ? `${plural(f.work.lateTasks, "task is", "tasks are")} late` : "", f.work.blockedTasks ? `${plural(f.work.blockedTasks, "task is", "tasks are")} blocked` : ""].filter(Boolean);
    out.push({ area: "work", level: "watch", evidence: `${parts.join(" and ")}.` });
  }
  if (f.work.completedInLast30Days === 0 && f.clientForDays >= NOTHING_DONE_AFTER_DAYS) {
    out.push({ area: "work", level: "watch", evidence: "No task was completed for this client in the last 30 days." });
  }

  if (f.reports.lastSentMonth === null && f.clientForDays >= NO_REPORT_AFTER_DAYS) {
    out.push({ area: "reports", level: "risk", evidence: `No monthly report has been sent in ${f.clientForDays} days as a client.` });
  } else if (f.reports.draftsWaiting > 0 && f.reports.oldestDraftDays >= DRAFT_DAYS_WATCH) {
    out.push({ area: "reports", level: "watch", evidence: `${plural(f.reports.draftsWaiting, "report draft has", "report drafts have")} waited ${f.reports.oldestDraftDays} days to be read and sent.` });
  }

  if (f.visits && dropped(f.visits.last7Days, f.visits.previous7Days, MIN_VISITS_BEFORE)) {
    out.push({ area: "traffic", level: "watch", evidence: `Website visits fell from ${f.visits.previous7Days} to ${f.visits.last7Days} week on week.` });
  }
  if (f.searchClicks && dropped(f.searchClicks.last7Days, f.searchClicks.previous7Days, MIN_CLICKS_BEFORE)) {
    out.push({ area: "traffic", level: "watch", evidence: `Search clicks fell from ${f.searchClicks.previous7Days} to ${f.searchClicks.last7Days} week on week.` });
  }
  return out;
}

export function overallLevel(signals: HealthSignal[]): HealthLevel {
  if (signals.some((s) => s.level === "risk")) return "risk";
  return signals.length > 0 ? "watch" : "ok";
}

/** What the tool does not measure for this client, so the level is not read as more than it is. */
export function notMeasured(f: HealthFacts): string[] {
  const out: string[] = [];
  if (!f.invoices) out.push("No invoice is recorded for this client, so payment is not checked.");
  if (!f.searchClicks) out.push("No Search Console property is linked.");
  if (!f.visits) out.push("No Analytics property is linked.");
  out.push("How the client feels is not measured: nobody has recorded a call, a complaint or a satisfaction score.");
  return out;
}

export const healthSchema = z.object({
  headline: z.string(),
  summary: z.string(),
  actions: z.array(z.string()),
});

export type HealthWords = z.infer<typeof healthSchema>;
export const MAX_HEALTH_ACTIONS = 3;

export const CLIENT_HEALTH_SYSTEM = `You look after client retention at Valiant Firm, a small agency that runs local service businesses' websites. Once a week, for one client, you are given measured facts, the warning signals fixed rules found in them, and the level those rules set. You write the wording for the agency owner.

How to work:
- The level and the signals are already decided. Do not change, soften or strengthen them, and do not add a signal of your own. You are given the signals and nothing else that was measured, so write about the signals only: do not say that other things are fine, on track or going well.
- Every number comes from the signals.
- A website issue closes by itself when its check passes again. Say to fix it; never say to close, dismiss or mark it.
- You know nothing about how the client feels: no calls, emails or complaints are recorded. Never say the client is happy, unhappy, frustrated or about to leave. Say what the agency has or has not delivered and what is overdue.
- Actions are things the agency does itself (finish the late task, read and send the report, fix the open issue, call the client). At most ${MAX_HEALTH_ACTIONS}, the most useful first, one line each, each tied to a signal. Never suggest an email that goes out by itself. With no signal, the list is empty.
- Say what is wrong in plain words. Do not write about "the rules", "signals" or "the level being set"; the owner sees the level beside your text.
- Plain sentences, no markdown, no greeting.`;

export const CLIENT_HEALTH_OUTPUT_RULES = `Return one JSON object with exactly these keys:
- headline: one sentence under 140 characters that starts with the client's name and gives the main reason for the level
- summary: two or three sentences for the owner
- actions: array of at most ${MAX_HEALTH_ACTIONS} short strings; empty when there is no signal
Use only the signals given above.`;

export function healthPrompt(facts: HealthFacts, signals: HealthSignal[], level: HealthLevel): string {
  // Only the signals go to the model. Given every measured fact it comments on the ones that are not signals.
  const about = { client: facts.client, clientForDays: facts.clientForDays, notMeasured: notMeasured(facts) };
  return `The client (JSON):\n${JSON.stringify(about)}\n\nSignals found by the rules (JSON):\n${JSON.stringify(signals)}\n\nLevel set by the rules: ${LEVEL_LABEL[level]}\n\n${CLIENT_HEALTH_OUTPUT_RULES}`;
}

export function tidyHealth(w: HealthWords): HealthWords {
  const text = (s: string, max: number) => s.replace(/[*_`#]+/g, "").replace(/\s+/g, " ").trim().slice(0, max);
  return {
    headline: text(w.headline, 200),
    summary: text(w.summary, 700),
    actions: w.actions.map((a) => text(a, 300)).filter(Boolean).slice(0, MAX_HEALTH_ACTIONS),
  };
}

const ACTION_FOR: Record<HealthArea, string> = {
  money: "Follow up the overdue invoice.",
  site: "Fix the open website issue, or tell the client what is being done about it.",
  work: "Finish or reassign the late and blocked tasks.",
  reports: "Read the report draft and send it.",
  traffic: "Look at where the traffic fell on the Analytics and SEO pages before telling the client.",
};

/** The wording the built-in rules write when Claude is not connected: the signals as they are. */
export function ruleHealth(f: HealthFacts, signals: HealthSignal[], level: HealthLevel): HealthWords {
  if (signals.length === 0) {
    return { headline: `${f.client}: nothing measured is wrong this week.`, summary: "No late work, no old website issue, no overdue invoice and no large fall in traffic.", actions: [] };
  }
  const areas = Array.from(new Set(signals.map((s) => s.area)));
  return {
    headline: `${f.client}: ${LEVEL_LABEL[level].toLowerCase()}. ${signals[0]!.evidence}`.slice(0, 200),
    summary: signals.map((s) => s.evidence).join(" "),
    actions: areas.slice(0, MAX_HEALTH_ACTIONS).map((a) => ACTION_FOR[a]),
  };
}

/** In the task the agent adds for a client at risk, so it is added once. */
export const HEALTH_TASK_MARK = "Suggested by Client Health";

/** Is a message worth sending: the client is at risk, or the level is not what it was last week. */
export function worthTelling(level: HealthLevel, previous: HealthLevel | null): boolean {
  if (level === "risk") return true;
  return previous === null ? level !== "ok" : previous !== level;
}
