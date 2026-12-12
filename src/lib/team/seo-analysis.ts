import { z } from "zod";

/**
 * The SEO Analyst's thinking, without a database: the shape of the facts it is
 * given, the shape of what it must return, the instructions Claude gets, and
 * the built-in rules that produce an analysis when Claude is not available.
 *
 * Every number in an analysis has to come from the facts. The facts are stored
 * with the run, so the owner can check any sentence against them.
 */

/** Search Console totals for one week. Average position is weighted by impressions; null when nothing was shown. */
export interface SearchWeek {
  clicks: number;
  impressions: number;
  avgPosition: number | null;
}

export interface RankMove {
  query: string;
  /** Average position in the last 7 days. */
  positionLast7Days: number;
  /** Average position in the 7 days before. */
  positionPrevious7Days: number;
  /** Positive = moved up (towards position 1). */
  positionsGained: number;
  /** How often the query was shown over the last 28 days: how much weight the move deserves. */
  impressionsLast28Days: number;
}

export interface SeoSiteFacts {
  site: string;
  last7Days: SearchWeek;
  previous7Days: SearchWeek;
  last28Days: { clicks: number; impressions: number };
  /** Each figure carries its own period, so it cannot be read as a 28-day number. */
  topQueriesLast7Days: { query: string; clicksLast7Days: number; impressionsLast7Days: number; avgPositionLast7Days: number }[];
  biggestMovesUp: RankMove[];
  biggestMovesDown: RankMove[];
  /**
   * Of the queries Search Console reported for this site in the last 28 days,
   * how many moved each way between the two weeks. Search Console leaves rare
   * queries out, so this is not every search the site appears for.
   */
  queryMovement: { reportedInLast28Days: number; movedUp: number; movedDown: number; noChange: number; newThisWeek: number; notSeenThisWeek: number };
}

/** Analytics totals for one week. */
export interface VisitsWeek {
  sessions: number;
  users: number;
  keyEvents: number;
}

export interface SeoAnalyticsFacts {
  property: string;
  last7Days: VisitsWeek;
  previous7Days: VisitsWeek;
  /** Sessions from organic search in the last 7 days; null when the channel list is not stored. */
  organicSearchSessionsLast7Days: number | null;
  topChannelsLast7Days: { channel: string; sessions: number }[];
}

export interface SeoFacts {
  client: string;
  /** The two weeks compared. Search Console is three days behind, so the last 7 days end three days ago. */
  period: { last7Days: { startDate: string; endDate: string }; previous7Days: { startDate: string; endDate: string } };
  search: SeoSiteFacts[];
  analytics: SeoAnalyticsFacts[];
  siteIssues: { issue: string; severity: string; openDays: number }[];
  /** SEO tasks already open for this client, so the same advice is not given twice. */
  openSeoTasks: string[];
}

export const seoAnalysisSchema = z.object({
  headline: z.string(),
  summary: z.string(),
  findings: z.array(z.object({ title: z.string(), evidence: z.string(), impact: z.enum(["good", "bad", "neutral"]) })),
  actions: z.array(z.object({ title: z.string(), why: z.string(), priority: z.enum(["High", "Medium", "Low"]) })),
  data_gaps: z.array(z.string()),
});

export type SeoAnalysis = z.infer<typeof seoAnalysisSchema>;

export const MAX_FINDINGS = 6;
export const MAX_ACTIONS = 4;

export const SEO_ANALYST_SYSTEM = `You are the SEO analyst at Valiant Firm, a small agency that looks after local service businesses' websites. Each week you read one client's search and traffic numbers and tell the agency owner, in plain English, what changed and what the team should do next. The owner is not technical and reads this on a phone.

How to work:
- Every number you write must be in the facts you are given. Never estimate, round up a trend, or bring in outside knowledge about the business or its competitors.
- These are small local sites. A change of a few clicks, or a position change on a query with a handful of impressions, is noise: say it is too small to read anything into, and do not build a finding or an action on it.
- Each figure's name says which days it covers (last7Days, previous7Days, last28Days). Say which days a figure covers whenever you quote it, in plain words: "in the last 7 days", "in the 7 days before", "in the last 28 days". A 7-day number must never be called a 28-day number.
- Write for a person, not a programmer: never put a field name from the facts in your text (no "last7Days", "keyEvents", "avgPosition", "queryMovement"). Say "key events" (the conversions set up in Analytics), "average position", "sessions".
- Position 1 is the top of Google; a lower number is better. queryMovement counts only the queries Search Console reported, which leaves rare queries out for privacy; it is not a tracked-keyword list.
- You have not seen the website. You know numbers, not pages: never say what a page contains or lacks (no "add a contact form", "the page has no call to action", "the title is too long"). If you think a page needs work, the action is to review it, and the reason is the number that made you look.
- Zero key events means either nobody converted or key events are not set up in Analytics. You cannot tell which, so say both and do not claim either.
- A finding states one thing that changed or matters, with the numbers that show it.
- An action is one concrete piece of work the agency can do on the client's own site or content (a page to improve, a title to rewrite, an issue to fix). Its title is the work itself; the tool turns it into a task, so do not write "open a task". No promises of results, nothing the agency cannot do, and never repeat a task that is already open.
- A data gap is something missing from the facts that stops you judging the week (no Analytics property, no key events set up). It is not a wish for more detail.
- If the facts are too thin to say anything useful, say so and give no actions. An honest "nothing to act on this week" is a good answer.`;

export const SEO_ANALYST_OUTPUT_RULES = `Return one JSON object with exactly these keys:
- headline: one sentence, under 140 characters, the most important thing this week
- summary: two to four sentences for the owner
- findings: array of at most ${MAX_FINDINGS} objects, each { title: string, evidence: string (the numbers from the facts), impact: "good" | "bad" | "neutral" }
- actions: array of at most ${MAX_ACTIONS} objects, each { title: string (the work, under 110 characters), why: string (the facts that call for it), priority: "High" | "Medium" | "Low" }; an empty array when nothing is worth doing
- data_gaps: array of strings naming what could not be measured (for example no Analytics property linked); empty when nothing is missing
Use only the facts given above. Do not invent numbers, rankings, competitors, audits or checks.`;

export function seoAnalystPrompt(facts: SeoFacts): string {
  return `Client facts (JSON):\n${JSON.stringify(facts)}\n\n${SEO_ANALYST_OUTPUT_RULES}`;
}

/** Keep the lists inside their limits and drop empty entries, whoever wrote the analysis. */
export function tidyAnalysis(a: SeoAnalysis): SeoAnalysis {
  const text = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);
  return {
    headline: text(a.headline, 200),
    summary: a.summary.trim().slice(0, 1500),
    findings: a.findings
      .map((f) => ({ title: text(f.title, 160), evidence: text(f.evidence, 500), impact: f.impact }))
      .filter((f) => f.title)
      .slice(0, MAX_FINDINGS),
    actions: a.actions
      .map((x) => ({ title: text(x.title, 160), why: text(x.why, 600), priority: x.priority }))
      .filter((x) => x.title)
      .slice(0, MAX_ACTIONS),
    data_gaps: a.data_gaps.map((g) => text(g, 240)).filter(Boolean).slice(0, 6),
  };
}

const total = (list: number[]) => list.reduce((n, v) => n + v, 0);
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

/** A move worth mentioning: enough impressions to mean something, and more than a nudge. */
function notable(m: RankMove): boolean {
  return m.impressionsLast28Days >= 10 && Math.abs(m.positionsGained) >= 2;
}

/**
 * The analysis the built-in rules write when Claude is not connected or its
 * reply is unusable. Plainer than Claude's, and built only from the facts.
 */
export function ruleSeoAnalysis(facts: SeoFacts): SeoAnalysis {
  const clicks = { now: total(facts.search.map((s) => s.last7Days.clicks)), previous: total(facts.search.map((s) => s.previous7Days.clicks)) };
  const impressions = {
    now: total(facts.search.map((s) => s.last7Days.impressions)),
    previous: total(facts.search.map((s) => s.previous7Days.impressions)),
  };
  const findings: SeoAnalysis["findings"] = [];
  const actions: SeoAnalysis["actions"] = [];
  const gaps: string[] = [];

  if (facts.search.length === 0) {
    gaps.push("No Search Console property is linked to this client, so search clicks and positions are not measured.");
  } else {
    const diff = clicks.now - clicks.previous;
    findings.push({
      title: `Search clicks: ${clicks.now} in the last 7 days`,
      evidence: `${clicks.now} clicks against ${clicks.previous} in the 7 days before (${signed(diff)}). Impressions ${impressions.now} against ${impressions.previous}.`,
      impact: Math.abs(diff) < 5 ? "neutral" : diff > 0 ? "good" : "bad",
    });
    const down = facts.search.flatMap((s) => s.biggestMovesDown.filter(notable)).sort((a, b) => a.positionsGained - b.positionsGained);
    const up = facts.search.flatMap((s) => s.biggestMovesUp.filter(notable)).sort((a, b) => b.positionsGained - a.positionsGained);
    if (down[0]) {
      findings.push({
        title: `"${down[0].query}" moved down`,
        evidence: `Position ${down[0].positionPrevious7Days} to ${down[0].positionLast7Days}; ${down[0].impressionsLast28Days} impressions in the last 28 days.`,
        impact: "bad",
      });
      actions.push({
        title: `Review the page that ranks for "${down[0].query}"`.slice(0, 160),
        why: `It moved from position ${down[0].positionPrevious7Days} to ${down[0].positionLast7Days} between the two weeks, with ${down[0].impressionsLast28Days} impressions in the last 28 days.`,
        priority: "Medium",
      });
    }
    if (up[0]) {
      findings.push({
        title: `"${up[0].query}" moved up`,
        evidence: `Position ${up[0].positionPrevious7Days} to ${up[0].positionLast7Days}; ${up[0].impressionsLast28Days} impressions in the last 28 days.`,
        impact: "good",
      });
    }
  }

  if (facts.analytics.length === 0) {
    gaps.push("No Analytics property is linked to this client, so visits and key events are not measured.");
  } else {
    const sessions = { now: total(facts.analytics.map((a) => a.last7Days.sessions)), previous: total(facts.analytics.map((a) => a.previous7Days.sessions)) };
    findings.push({
      title: `Visits: ${sessions.now} sessions in the last 7 days`,
      evidence: `${sessions.now} sessions against ${sessions.previous} in the 7 days before (${signed(sessions.now - sessions.previous)}).`,
      impact: "neutral",
    });
  }

  const worst = [...facts.siteIssues].sort((a, b) => b.openDays - a.openDays)[0];
  if (worst) {
    findings.push({
      title: `${facts.siteIssues.length} site ${facts.siteIssues.length === 1 ? "issue is" : "issues are"} open`,
      evidence: `Longest open: ${worst.issue} (${worst.openDays} days).`,
      impact: "bad",
    });
    const already = facts.openSeoTasks.some((t) => t.toLowerCase().includes(worst.issue.toLowerCase().slice(0, 30)));
    if (!already) {
      actions.push({ title: `Fix: ${worst.issue}`.slice(0, 160), why: `It has been open for ${worst.openDays} days.`, priority: worst.severity === "CRITICAL" ? "High" : "Medium" });
    }
  }

  const headline =
    facts.search.length === 0
      ? `${facts.client}: search is not measured yet`
      : `${facts.client}: ${clicks.now} search clicks in the last 7 days (${signed(clicks.now - clicks.previous)} on the 7 before)`;
  return tidyAnalysis({
    headline,
    summary:
      "Written by the built-in rules, not by Claude, so it only lists the largest changes. " +
      (findings.length ? "The findings below give the numbers." : "There was nothing measurable to report."),
    findings,
    actions,
    data_gaps: gaps,
  });
}
