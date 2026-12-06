import { z } from "zod";

/**
 * The Site Technician, without a database: what it is told about one open
 * website issue, what it must return, the instructions Claude gets, and the
 * plain note the built-in rules write when Claude is not available.
 *
 * It reads what the monitoring checks recorded. It has not opened the site,
 * the server or the code, so everything it writes is a plan to check and
 * carry out, never a claim that something was fixed.
 */

export interface IssueFacts {
  client: string | null;
  /** The address the check looks at. */
  site: string;
  check: { name: string; kind: string; runsEveryMinutes: number };
  /** The issue as the check reported it. */
  issue: string;
  severity: string;
  openDays: number;
  /** How many times the check has failed since the issue opened. */
  timesSeen: number;
  /** The check's most recent results, newest first. */
  latestResults: { at: string; passed: boolean; statusCode: number | null; responseMs: number | null; detail: string | null }[];
  /** Other issues open on the same site, which may share a cause. */
  otherOpenIssuesOnThisSite: string[];
  /** Notes people left on the issue. */
  notes: string[];
}

export const WHO = ["developer", "hosting", "content", "owner"] as const;
export const EFFORT = ["minutes", "an hour or two", "half a day or more"] as const;

export const fixPlanSchema = z.object({
  headline: z.string(),
  likely_cause: z.string(),
  how_to_confirm: z.array(z.string()),
  fix_steps: z.array(z.string()),
  who: z.enum(WHO),
  effort: z.enum(EFFORT),
  if_left: z.string(),
  cannot_tell: z.array(z.string()),
});

export type FixPlan = z.infer<typeof fixPlanSchema>;

export const MAX_STEPS = 5;

export const SITE_TECHNICIAN_SYSTEM = `You are the site technician at Valiant Firm, a small agency that looks after local service businesses' websites. For one open website issue you write a short note for whoever picks up the task: what is most likely wrong, how to confirm it, and how to fix it.

How to work:
- You are given what an automated check recorded. You have not opened the website, its server, its hosting panel or its code, and you do not know what the site is built with unless the check's result says so. Never state what a page, a plugin, a theme or a server setting contains, and do not assume WordPress: no "theme" or "plugin" unless the check names one. Write "likely" for a cause, and make the first step a way to confirm it.
- Use the check's own detail first: when it names the cause (a missing header, a slow element, an expired certificate), work from that and do not invent a second cause.
- Numbers and names come only from the facts. Do not add scores, sizes, times or file names that are not there.
- Steps are things a person does, one action each, in order, at most ${MAX_STEPS}. Where the right step depends on how the site is built, say so and give the usual place to look (the hosting panel, the site's settings, the server configuration) instead of guessing a file name.
- A change to DNS, hosting, redirects or security settings can take a site down. Say to test it and how to undo it.
- When the latest results show the check passing again, say the issue may already be gone and that the first step is to run the check again.
- "who" is who should do it: developer (code or server change), hosting (the hosting company or panel), content (text or images), owner (a decision or an account only the agency owner has).
- Say what you cannot tell from the check alone. Plain sentences, no markdown.`;

export const SITE_TECHNICIAN_OUTPUT_RULES = `Return one JSON object with exactly these keys:
- headline: one sentence under 140 characters: the site, what is wrong and the most likely reason
- likely_cause: one or two sentences
- how_to_confirm: array of at most 3 short steps that confirm the cause before anything is changed
- fix_steps: array of at most ${MAX_STEPS} short steps, in order
- who: one of ${WHO.join(", ")}
- effort: one of ${EFFORT.join(", ")}
- if_left: one sentence on what happens if nobody fixes it
- cannot_tell: array of short strings, what the check alone does not show; empty when nothing
Use only the facts given above.`;

export function technicianPrompt(facts: IssueFacts): string {
  return `One open website issue (JSON):\n${JSON.stringify(facts)}\n\n${SITE_TECHNICIAN_OUTPUT_RULES}`;
}

const text = (s: string, max: number) => s.replace(/[*_`#]+/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const list = (items: string[], max: number, each: number) =>
  items
    .map((s) => text(s, each).replace(/^\d+[.)]\s*/, ""))
    .filter(Boolean)
    .slice(0, max);

export function tidyPlan(p: FixPlan): FixPlan {
  return {
    headline: text(p.headline, 200),
    likely_cause: text(p.likely_cause, 500),
    how_to_confirm: list(p.how_to_confirm, 3, 300),
    fix_steps: list(p.fix_steps, MAX_STEPS, 300),
    who: p.who,
    effort: p.effort,
    if_left: text(p.if_left, 300),
    cannot_tell: list(p.cannot_tell, 4, 200),
  };
}

/**
 * What the built-in rules write when Claude is not connected: no diagnosis,
 * only what the check said and the safe first steps. It says so.
 */
export function rulePlan(f: IssueFacts): FixPlan {
  const last = f.latestResults[0];
  const recovered = !!last && last.passed;
  return {
    headline: `${f.site}: ${f.issue}`.slice(0, 200),
    likely_cause: recovered
      ? "The latest check passed, so the issue may already be gone. Claude was not available, so no cause is suggested."
      : `The check "${f.check.name}" reports: ${last?.detail ?? f.issue}. Claude was not available, so no cause is suggested.`,
    how_to_confirm: ["Run the check again from Monitoring and read its result.", `Open ${f.site} in a browser and look for the problem the check describes.`],
    fix_steps: [],
    who: "developer",
    effort: "an hour or two",
    if_left: f.severity === "CRITICAL" ? "The site may stay unusable for visitors." : "The issue stays open and keeps being reported.",
    cannot_tell: ["What is causing it: no diagnosis was written."],
  };
}

/** The mark that starts the technician's note in a task, so a task is never annotated twice. */
export const TECHNICIAN_MARK = "Site Technician's note";

const numbered = (items: string[]) => items.map((s, i) => `${i + 1}. ${s}`).join("\n");

/** The note as it is added to the task: plain text, read by the person who picks the task up. */
export function planNote(plan: FixPlan, day: string, provider: "anthropic" | "rules"): string {
  const parts = [`${TECHNICIAN_MARK} (${day})`, `Likely cause: ${plan.likely_cause}`];
  if (plan.how_to_confirm.length) parts.push(`Confirm first:\n${numbered(plan.how_to_confirm)}`);
  if (plan.fix_steps.length) parts.push(`Fix:\n${numbered(plan.fix_steps)}`);
  parts.push(`Who: ${plan.who}. Effort: ${plan.effort}.`, `If left: ${plan.if_left}`);
  if (plan.cannot_tell.length) parts.push(`Not known from the check: ${plan.cannot_tell.join(" ")}`);
  parts.push(
    provider === "anthropic"
      ? "Written by Claude from the monitoring check's results, not from the site itself. Confirm before changing anything."
      : "Written by the built-in rules from the monitoring check's results.",
  );
  return parts.join("\n\n");
}
