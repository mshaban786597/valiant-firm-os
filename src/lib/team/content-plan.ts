import { z } from "zod";

/**
 * The Content Planner, without a database: the search facts it is given for
 * one client, what it must return, the instructions Claude gets, and the
 * checks its answer has to pass before it becomes a brief for the owner.
 *
 * It plans one piece of content a week from queries that already show the
 * site just off the first page. It has not read the site's pages, so the
 * outline it proposes is a starting point to be checked, not a description
 * of what exists.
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
    /** Queries where the site's average position is 8 to 20: close enough for a better page to matter. */
    queriesNearPageOne: QueryFact[];
    /** The site's other queries with the most impressions, for context and for related terms. */
    otherQueries: QueryFact[];
    /** The pages Search Console reports for the site, most impressions first. */
    topPages: { page: string; clicks: number; impressions: number; avgPosition: number }[];
  }[];
  /** Content already in the pipeline, waiting for a decision, or turned down. */
  alreadyPlanned: { title: string; targetKeyword: string; status: string }[];
}

export const NEAR_FROM = 8;
export const NEAR_TO = 20;
/** A query seen fewer times than this in 28 days is not listed as close to page one. */
export const MIN_QUERY_IMPRESSIONS = 10;
/** A brief's target keyword needs at least this many impressions in 28 days: fewer is not worth someone's day. */
export const MIN_TARGET_IMPRESSIONS = 25;
export const MAX_NEAR_QUERIES = 30;
export const MAX_OTHER_QUERIES = 20;
export const MAX_PAGES = 12;

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Split a site's 28-day queries into the ones just off page one and the rest, most impressions first. */
export function splitQueries(rows: { query: string; position: number; impressions: number; clicks: number }[]): { near: QueryFact[]; other: QueryFact[] } {
  const fact = (r: (typeof rows)[number]): QueryFact => ({ query: r.query, avgPosition: round1(r.position), impressions: r.impressions, clicks: r.clicks });
  const byImpressions = [...rows].sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query));
  const isNear = (r: (typeof rows)[number]) => r.position >= NEAR_FROM && r.position <= NEAR_TO && r.impressions >= MIN_QUERY_IMPRESSIONS;
  return {
    near: byImpressions.filter(isNear).slice(0, MAX_NEAR_QUERIES).map(fact),
    other: byImpressions.filter((r) => !isNear(r)).slice(0, MAX_OTHER_QUERIES).map(fact),
  };
}

/** Is there anything the planner may target: a query close to page one with enough impressions? */
export function hasTarget(facts: ContentFacts): boolean {
  return facts.sites.some((s) => s.queriesNearPageOne.some((q) => q.impressions >= MIN_TARGET_IMPRESSIONS));
}

/**
 * Is the query the business's own name? People who search the name are
 * looking for the business, not for a page to be written.
 */
export function isBrandQuery(query: string, businessName: string): boolean {
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const name = squash(businessName);
  return name.length >= 4 && squash(query).includes(name);
}

export const PAGE_ADVICE = ["improve_existing_page", "new_page", "check_first"] as const;

export const contentPlanSchema = z.object({
  headline: z.string(),
  worth_writing: z.boolean(),
  reason: z.string(),
  brief: z.object({
    title: z.string(),
    target_keyword: z.string(),
    secondary_keywords: z.array(z.string()),
    why: z.string(),
    page_advice: z.enum(PAGE_ADVICE),
    existing_page: z.string(),
    search_intent: z.string(),
    heading_structure: z.array(z.string()),
    faq_questions: z.array(z.string()),
    internal_links: z.array(z.string()),
    schema_recommendation: z.string(),
    local_notes: z.string(),
  }),
});

export type ContentPlan = z.infer<typeof contentPlanSchema>;
export type ContentBrief = ContentPlan["brief"];

export const CONTENT_PLANNER_SYSTEM = `You plan content at Valiant Firm, a small agency that runs local service businesses' websites. Once a week, for one client, you are given 28 days of Search Console figures and you choose the one piece of content most worth writing next, and write its brief.

How to choose:
- Pick from "queriesNearPageOne": the site already shows at position 8 to 20 for these, so a better page can move it onto page one. The target keyword needs at least ${MIN_TARGET_IMPRESSIONS} impressions; among those, prefer the most impressions and a topic that fits what the business does. Closely related queries belong in one brief: one is the target keyword, the others are secondary keywords.
- The target keyword must be copied exactly from "queriesNearPageOne". Secondary keywords must be copied exactly from the query lists.
- Never choose a topic that is in "alreadyPlanned", whatever its status: it is in the pipeline, waiting for a decision, or was turned down.
- If nothing in the list is worth a page (too few impressions, off-topic for the services, all already planned), set worth_writing to false and say why. Do not force a brief.

What you know and do not know:
- You have not read the website. You know which page addresses Search Console reports, not what is on them. "existing_page" is one address copied exactly from "topPages" when its address plainly matches the topic; otherwise leave it empty and set page_advice to "check_first". Never say what a page contains or lacks.
- The outline is a proposal for the writer. Do not put facts about the business in it (prices, free estimates or other offers, years in business, licences, guarantees, staff, places it serves beyond the locations given). FAQ entries are questions only, with no answers.
- The target keyword's own position and impressions are shown to the owner beside the brief, so do not repeat them in "why". "why" says in one or two sentences what else supports the choice: the related queries with their numbers, or the page that already ranks for it, copied from the facts. No other numbers, and no promise of a ranking or of traffic.
- "internal_links" names pages from "topPages" by their address that could link to this content. Leave it empty when none fits.
- Plain sentences, no markdown.`;

export const CONTENT_PLANNER_OUTPUT_RULES = `Return one JSON object with exactly these keys:
- headline: one sentence under 140 characters: what to write for this client and the number behind it, or that nothing is worth writing this week
- worth_writing: true or false
- reason: when worth_writing is false, one or two sentences on why; otherwise an empty string
- brief: an object with exactly these keys (all strings empty and all arrays empty when worth_writing is false):
  - title: a working title for the page
  - target_keyword: copied exactly from queriesNearPageOne
  - secondary_keywords: array of at most 8, copied exactly from the query lists
  - why: one or two sentences on what else supports the choice, without repeating the target keyword's own numbers
  - page_advice: one of ${PAGE_ADVICE.join(", ")}
  - existing_page: an address copied exactly from topPages, or an empty string
  - search_intent: one sentence on what the searcher wants
  - heading_structure: array of at most 10 headings, in order
  - faq_questions: array of at most 6 questions
  - internal_links: array of at most 5 page addresses from topPages
  - schema_recommendation: one short sentence
  - local_notes: one or two sentences on the local angle, using only the locations given
Use only the facts given above.`;

export function contentPlannerPrompt(facts: ContentFacts): string {
  return `Search facts for one client (JSON):\n${JSON.stringify(facts)}\n\n${CONTENT_PLANNER_OUTPUT_RULES}`;
}

const text = (s: string, max: number) => s.replace(/[*_`#]+/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export type CheckedBrief = { ok: true; brief: ContentBrief; evidence: QueryFact; site: string } | { ok: false; reason: string };

/**
 * Hold the model's brief against the facts. The target keyword has to be a
 * query the site really is just off page one for, and not one already
 * planned; anything else it names (related terms, pages) is kept only when
 * it is in the facts. A brief that fails is not shown to the owner.
 */
export function checkBrief(plan: ContentPlan, facts: ContentFacts): CheckedBrief {
  if (!plan.worth_writing) return { ok: false, reason: text(plan.reason, 400) || "Nothing was worth writing this week." };
  const b = plan.brief;
  let evidence: QueryFact | undefined;
  let site = "";
  for (const s of facts.sites) {
    const hit = s.queriesNearPageOne.find((q) => same(q.query, b.target_keyword));
    if (hit && (!evidence || hit.impressions > evidence.impressions)) {
      evidence = hit;
      site = s.site;
    }
  }
  if (!evidence) return { ok: false, reason: `The suggested keyword "${text(b.target_keyword, 120)}" is not among the queries the site is close to page one for, so the brief was dropped.` };
  if (evidence.impressions < MIN_TARGET_IMPRESSIONS) {
    return { ok: false, reason: `"${evidence.query}" had only ${evidence.impressions} impressions in 28 days, under the ${MIN_TARGET_IMPRESSIONS} a brief needs, so the brief was dropped.` };
  }
  if (facts.alreadyPlanned.some((p) => same(p.targetKeyword, evidence.query))) {
    return { ok: false, reason: `"${evidence.query}" is already planned, so the brief was dropped.` };
  }
  const title = text(b.title, 160);
  if (!title) return { ok: false, reason: "The brief had no title, so it was dropped." };

  const known = facts.sites.flatMap((s) => [...s.queriesNearPageOne, ...s.otherQueries]).map((q) => q.query);
  const pages = facts.sites.flatMap((s) => s.topPages.map((p) => p.page));
  const existing = pages.find((p) => p === b.existing_page.trim()) ?? "";
  const secondary: string[] = [];
  for (const k of b.secondary_keywords) {
    const hit = known.find((q) => same(q, k));
    if (hit && !same(hit, evidence.query) && !secondary.includes(hit)) secondary.push(hit);
  }
  return {
    ok: true,
    site,
    evidence,
    brief: {
      title,
      target_keyword: evidence.query,
      secondary_keywords: secondary.slice(0, 8),
      why: text(b.why, 500),
      // Improving a page needs a page: without a known address the writer checks first.
      page_advice: b.page_advice === "improve_existing_page" && !existing ? "check_first" : b.page_advice,
      existing_page: existing,
      search_intent: text(b.search_intent, 300),
      heading_structure: b.heading_structure.map((h) => text(h, 160)).filter(Boolean).slice(0, 10),
      faq_questions: b.faq_questions.map((q) => text(q, 200)).filter(Boolean).slice(0, 6),
      internal_links: Array.from(new Set(b.internal_links.map((l) => l.trim()).filter((l) => pages.includes(l)))).slice(0, 5),
      schema_recommendation: text(b.schema_recommendation, 300),
      local_notes: text(b.local_notes, 400),
    },
  };
}

const ADVICE_TEXT: Record<ContentBrief["page_advice"], string> = {
  improve_existing_page: "Improve the existing page",
  new_page: "Write a new page",
  check_first: "Check first whether a page already covers this; improve it if so, otherwise write a new one",
};

const bullets = (items: string[]) => items.map((s) => `- ${s}`).join("\n");

/** The brief as the owner reads it in Review & Approvals: the evidence first, then the proposal. */
export function briefText(brief: ContentBrief, evidence: QueryFact, facts: ContentFacts, site: string): string {
  const parts = [
    `Why this: "${evidence.query}" averaged position ${evidence.avgPosition} with ${evidence.impressions} impressions and ${evidence.clicks} clicks on ${site}, ${facts.period.startDate} to ${facts.period.endDate}. ${brief.why}`,
    `What to do: ${ADVICE_TEXT[brief.page_advice]}${brief.existing_page ? `: ${brief.existing_page}` : ""}.`,
    `Target keyword: ${brief.target_keyword}`,
  ];
  if (brief.secondary_keywords.length) parts.push(`Related searches to cover: ${brief.secondary_keywords.join(", ")}`);
  if (brief.search_intent) parts.push(`What the searcher wants: ${brief.search_intent}`);
  if (brief.heading_structure.length) parts.push(`Proposed outline:\n${bullets(brief.heading_structure)}`);
  if (brief.faq_questions.length) parts.push(`Questions to answer:\n${bullets(brief.faq_questions)}`);
  if (brief.internal_links.length) parts.push(`Pages that could link to it:\n${bullets(brief.internal_links)}`);
  if (brief.schema_recommendation) parts.push(`Schema: ${brief.schema_recommendation}`);
  if (brief.local_notes) parts.push(`Local angle: ${brief.local_notes}`);
  parts.push(
    "Written by the Content Planner from Search Console figures. It has not read the site, so check the outline against the real page and the business's facts. Approving puts this brief in the Content Pipeline; nothing is published.",
  );
  return parts.join("\n\n");
}

/** In the payload of every approval the planner asks for, so they can be found and counted. */
export const PLANNER_SOURCE = "content_planner";
/** With this many of its briefs still waiting for a yes or no for a client, the planner adds no more. */
export const MAX_WAITING_BRIEFS = 2;
