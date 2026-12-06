import { z } from "zod";

/**
 * The Content Planner, without a database: the search facts it is given for
 * one client, what it must return, the instructions Claude gets, the checks
 * its answer has to pass, and the plain plan the built-in rules write when
 * Claude is not available.
 *
 * Once a week it turns the queries people see the site for most often into a
 * content plan: a few options, most impressions first, for the owner to pick
 * from. It has not read the site's pages, so each outline is a starting
 * point to be checked, not a description of what exists.
 */

export interface QueryFact {
  query: string;
  avgPosition: number;
  impressions: number;
  clicks: number;
}

export interface ContentFacts {
  client: string;
  services: string[];
  locations: string[];
  /** The 28 days the figures cover. */
  period: { startDate: string; endDate: string };
  sites: {
    site: string;
    /** The queries the site was shown for most often, where it is not already in the top three. Most impressions first. */
    highImpressionQueries: QueryFact[];
    /** The pages Search Console reports for the site, most impressions first. */
    topPages: { page: string; clicks: number; impressions: number; avgPosition: number }[];
  }[];
  /** Content already in the pipeline, or an option the owner turned down. */
  alreadyPlanned: { title: string; targetKeyword: string; status: string }[];
}

/** A query the site already ranks in the top three for needs no new content. */
export const ALREADY_WINNING_POSITION = 3;
/** A query seen fewer times than this in 28 days is not offered as an option. */
export const MIN_QUERY_IMPRESSIONS = 10;
export const MAX_QUERIES = 40;
export const MAX_PAGES = 25;
/** How many options one plan offers. */
export const MAX_OPTIONS = 5;

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Is the query the business's own name? People who search the name are
 * looking for the business, not for a page to be written.
 */
export function isBrandQuery(query: string, businessName: string): boolean {
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const name = squash(businessName);
  return name.length >= 4 && squash(query).includes(name);
}

/** The queries worth planning for: seen often enough, not the brand, not already in the top three. Most impressions first. */
export function highImpressionQueries(rows: { query: string; position: number; impressions: number; clicks: number }[], businessName: string): QueryFact[] {
  return rows
    .filter((r) => r.impressions >= MIN_QUERY_IMPRESSIONS && r.position > ALREADY_WINNING_POSITION && !isBrandQuery(r.query, businessName))
    .sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query))
    .slice(0, MAX_QUERIES)
    .map((r) => ({ query: r.query, avgPosition: round1(r.position), impressions: r.impressions, clicks: r.clicks }));
}

export const PAGE_ADVICE = ["improve_existing_page", "new_page", "check_first"] as const;

const topicSchema = z.object({
  title: z.string(),
  target_keyword: z.string(),
  secondary_keywords: z.array(z.string()),
  why: z.string(),
  page_advice: z.enum(PAGE_ADVICE),
  existing_page: z.string(),
  search_intent: z.string(),
  heading_structure: z.array(z.string()),
  faq_questions: z.array(z.string()),
});

export const contentPlanSchema = z.object({
  headline: z.string(),
  topics: z.array(topicSchema),
});

export type ContentPlan = z.infer<typeof contentPlanSchema>;
export type ContentTopic = z.infer<typeof topicSchema>;

/** One option in a plan, as it is stored and shown: the topic, the numbers behind it, and what the owner decided. */
export interface PlanOption extends ContentTopic {
  site: string;
  evidence: QueryFact;
  /** Impressions of the target keyword and the related searches together. */
  totalImpressions: number;
  decision: "added" | "dismissed" | null;
}

export const CONTENT_PLANNER_SYSTEM = `You plan content at Valiant Firm, a small agency that runs local service businesses' websites. Once a week, for one client, you are given 28 days of Search Console figures and you write a content plan: the few pieces of content most worth writing, for the agency owner to choose from.

How to choose:
- Work from "highImpressionQueries": the queries the site was shown for most often and is not yet in the top three for. More impressions means more people to win, so start from the top of the list and work down.
- Group queries that mean the same thing into one topic: the one with the most impressions is the target keyword, the others are secondary keywords. Do not offer two topics that would be the same page.
- Offer up to ${MAX_OPTIONS} topics, most total impressions first. Fewer is fine when the list is short. Skip a query that has nothing to do with what the business does.
- The target keyword and every secondary keyword must be copied exactly from "highImpressionQueries".
- Never offer a topic that is in "alreadyPlanned", whatever its status.

What you know and do not know:
- You have not read the website. You know which page addresses Search Console reports, not what is on them, and only the site's most-shown pages are listed, so a page can exist that you cannot see. "existing_page" is one address copied exactly from "topPages" when its address plainly matches the topic; then page_advice is "improve_existing_page". Otherwise leave it empty and set page_advice to "check_first". Never say that a page does not exist, or what a page contains or lacks.
- A query at position 4 to 20 is already close: improving the page can move it up. A query far down (position 30 or worse) with many impressions usually needs a stronger or a new page. Say which it is in "why", with the query's own position.
- The target keyword's impressions are shown to the owner beside each option, so "why" does not repeat them. In one or two sentences it says what makes the topic worth it: how close the site is, the related queries with their numbers, or the page that already ranks. Numbers come only from the facts. No promise of a ranking or of traffic.
- The outline is a proposal for the writer. Do not put facts about the business in it (prices, free estimates or other offers, years in business, licences, guarantees, staff, places it serves beyond the locations given). FAQ entries are questions only, with no answers.
- Plain sentences, no markdown.`;

export const CONTENT_PLANNER_OUTPUT_RULES = `Return one JSON object with exactly these keys:
- headline: one sentence under 140 characters: the best topic for this client and the number behind it
- topics: array of at most ${MAX_OPTIONS} objects, most impressions first, each with exactly these keys:
  - title: a working title for the page
  - target_keyword: copied exactly from highImpressionQueries
  - secondary_keywords: array of at most 6, copied exactly from highImpressionQueries
  - why: one or two sentences
  - page_advice: "improve_existing_page" or "check_first"
  - existing_page: an address copied exactly from topPages, or an empty string
  - search_intent: one sentence on what the searcher wants
  - heading_structure: array of at most 6 headings, in order
  - faq_questions: array of at most 3 questions
Use only the facts given above.`;

export function contentPlannerPrompt(facts: ContentFacts): string {
  return `Search facts for one client (JSON):\n${JSON.stringify(facts)}\n\n${CONTENT_PLANNER_OUTPUT_RULES}`;
}

const text = (s: string, max: number) => s.replace(/[*_`#]+/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Words that do not change what a search is about. */
const FILLER = new Set(["fl", "ga", "al", "in", "the", "a", "of", "for", "near", "me", "and", "to"]);
/** A word without its ending, only for comparing: "replace" and "replacing", "cleaning" and "cleaners" come out the same. */
const stem = (w: string) => {
  const cut = w.replace(/(ing|ers|er|es|s|e)$/, "");
  return cut.length >= 3 ? cut : w;
};
const words = (q: string) => new Set(q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !FILLER.has(w)).map(stem));

/** Are two queries the same topic: every word of the shorter one is in the longer one ("gutter cleaning tallahassee" and "gutter cleaners tallahassee fl" are; "gutter repair tallahassee" is not). */
export function sameTopic(a: string, b: string): boolean {
  const A = words(a);
  const B = words(b);
  if (A.size === 0 || B.size === 0) return false;
  const [small, big] = A.size <= B.size ? [A, B] : [B, A];
  for (const w of Array.from(small)) if (!big.has(w)) return false;
  return true;
}

/**
 * Hold the model's plan against the facts and keep the options that stand.
 * A topic is dropped when its target keyword is not one of the stored
 * queries, is already planned, or repeats an earlier option. Related terms
 * and page addresses are kept only when they are in the facts.
 */
export function checkPlan(plan: ContentPlan, facts: ContentFacts): PlanOption[] {
  const all = facts.sites.flatMap((s) => s.highImpressionQueries.map((q) => ({ ...q, site: s.site })));
  const options: PlanOption[] = [];

  for (const t of plan.topics) {
    const evidence = all.filter((q) => same(q.query, t.target_keyword)).sort((a, b) => b.impressions - a.impressions)[0];
    const title = text(t.title, 160);
    if (!evidence || !title) continue;
    if (facts.alreadyPlanned.some((p) => same(p.targetKeyword, evidence.query))) continue;
    if (options.some((o) => same(o.target_keyword, evidence.query) || o.secondary_keywords.some((k) => same(k, evidence.query)))) continue;

    const secondary: QueryFact[] = [];
    for (const k of t.secondary_keywords) {
      const hit = all.find((q) => same(q.query, k));
      if (hit && !same(hit.query, evidence.query) && !secondary.some((s) => same(s.query, hit.query))) secondary.push(hit);
    }
    // A page to improve has to be on the site the query was seen on: a client can have two sites.
    const pages = facts.sites.find((s) => s.site === evidence.site)?.topPages.map((p) => p.page) ?? [];
    const existing = pages.find((p) => p === t.existing_page.trim()) ?? "";
    options.push({
      title,
      target_keyword: evidence.query,
      secondary_keywords: secondary.slice(0, 6).map((s) => s.query),
      why: text(t.why, 500),
      // Improving a page needs a page it can name, and it cannot know that no page exists: otherwise the writer checks first.
      page_advice: existing && t.page_advice === "improve_existing_page" ? "improve_existing_page" : "check_first",
      existing_page: existing,
      search_intent: text(t.search_intent, 300),
      heading_structure: t.heading_structure.map((h) => text(h, 160)).filter(Boolean).slice(0, 6),
      faq_questions: t.faq_questions.map((q) => text(q, 200)).filter(Boolean).slice(0, 3),
      site: evidence.site,
      evidence: { query: evidence.query, avgPosition: evidence.avgPosition, impressions: evidence.impressions, clicks: evidence.clicks },
      totalImpressions: evidence.impressions + secondary.slice(0, 6).reduce((n, s) => n + s.impressions, 0),
      decision: null,
    });
    if (options.length >= MAX_OPTIONS) break;
  }
  return options.sort((a, b) => b.totalImpressions - a.totalImpressions);
}

const titleCase = (q: string) => q.replace(/\b[a-z]/g, (c) => c.toUpperCase());

/**
 * The plan the built-in rules write when Claude is not connected or its plan
 * did not stand: the highest-impression queries as they are, same-topic
 * queries folded together, with no outline. It names the numbers and leaves
 * the judgement to the owner.
 */
export function ruleContentPlan(facts: ContentFacts): PlanOption[] {
  const all = facts.sites
    .flatMap((s) => s.highImpressionQueries.map((q) => ({ ...q, site: s.site })))
    .filter((q) => !facts.alreadyPlanned.some((p) => same(p.targetKeyword, q.query) || sameTopic(p.targetKeyword, q.query)))
    .sort((a, b) => b.impressions - a.impressions);
  const options: PlanOption[] = [];
  for (const q of all) {
    const group = options.find((o) => sameTopic(o.target_keyword, q.query));
    if (group) {
      if (group.secondary_keywords.length < 6 && !group.secondary_keywords.some((k) => same(k, q.query))) {
        group.secondary_keywords.push(q.query);
        group.totalImpressions += q.impressions;
      }
      continue;
    }
    if (options.length >= MAX_OPTIONS) continue;
    const close = q.avgPosition <= 20;
    options.push({
      title: titleCase(q.query),
      target_keyword: q.query,
      secondary_keywords: [],
      why: close
        ? `The site already averages position ${q.avgPosition} for this, so a better page can move it up.`
        : `The site is shown for this but averages position ${q.avgPosition}, so it needs a stronger page or a new one.`,
      page_advice: "check_first",
      existing_page: "",
      search_intent: "",
      heading_structure: [],
      faq_questions: [],
      site: q.site,
      evidence: { query: q.query, avgPosition: q.avgPosition, impressions: q.impressions, clicks: q.clicks },
      totalImpressions: q.impressions,
      decision: null,
    });
  }
  return options.sort((a, b) => b.totalImpressions - a.totalImpressions);
}

export const ADVICE_TEXT: Record<ContentTopic["page_advice"], string> = {
  improve_existing_page: "Improve the existing page",
  new_page: "Write a new page",
  check_first: "Check first whether a page already covers this; improve it if so, otherwise write a new one",
};

const bullets = (items: string[]) => items.map((s) => `- ${s}`).join("\n");

/** One option as the writer reads it in the task: the evidence first, then the proposal. */
export function optionText(o: PlanOption, period: ContentFacts["period"], provider: "anthropic" | "rules"): string {
  const parts = [
    `Why this: "${o.evidence.query}" was shown ${o.evidence.impressions} times at average position ${o.evidence.avgPosition}, with ${o.evidence.clicks} clicks, on ${o.site}, ${period.startDate} to ${period.endDate}. ${o.why}`,
    `What to do: ${ADVICE_TEXT[o.page_advice]}${o.existing_page ? `: ${o.existing_page}` : ""}.`,
    `Target keyword: ${o.target_keyword}`,
  ];
  if (o.secondary_keywords.length) parts.push(`Related searches to cover: ${o.secondary_keywords.join(", ")}`);
  if (o.search_intent) parts.push(`What the searcher wants: ${o.search_intent}`);
  if (o.heading_structure.length) parts.push(`Proposed outline:\n${bullets(o.heading_structure)}`);
  if (o.faq_questions.length) parts.push(`Questions to answer:\n${bullets(o.faq_questions)}`);
  parts.push(
    provider === "anthropic"
      ? `${PLANNER_TASK_MARK} from Search Console figures. It has not read the site, so check the outline against the real page and the business's facts. Nothing is published from here.`
      : `${PLANNER_TASK_MARK} from Search Console figures, by the built-in rules: the numbers only, no outline.`,
  );
  return parts.join("\n\n");
}

const num = (n: number) => n.toLocaleString("en-US");

/**
 * The numbers behind an option, said so they cannot be misread: the target
 * keyword's own impressions and position, and, when related searches are
 * folded in, how many there are and what they add up to together.
 */
export function optionNumbers(o: PlanOption): string {
  const own = `"${o.target_keyword}": ${num(o.evidence.impressions)} impressions, position ${o.evidence.avgPosition}`;
  const k = o.secondary_keywords.length;
  return k ? `${own}; with ${k} related ${k === 1 ? "search" : "searches"}, ${num(o.totalImpressions)} impressions` : own;
}

/** One line for a message or a headline: how many ideas, and the biggest with its numbers. */
export function planHeadline(client: string, options: PlanOption[]): string {
  const best = options[0];
  if (!best) return `${client}: no content worth planning this week`;
  const n = options.length;
  return `${client}: ${n} content ${n === 1 ? "idea" : "ideas"}, the biggest ${optionNumbers(best)}`;
}

/** In the payload of an approval the first version of the planner asked for. */
export const PLANNER_SOURCE = "content_planner";
/** In every task the planner's options become, so they can be told apart. */
export const PLANNER_TASK_MARK = "Suggested by the Content Planner";
