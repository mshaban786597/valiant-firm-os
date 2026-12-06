import { z } from "zod";
import { AREA_LABEL, rankFindings, type Area, type Finding } from "@/lib/research/site-audit";

/**
 * The Researcher's thinking, without a database or a network: the facts it
 * is given about one prospect, what it is told to do with them, the shape of
 * its review, and the checks its review must pass.
 *
 * The measuring is done by code (the page source, Google's page test, the
 * search position). Claude does what code cannot: it looks at the pictures
 * of the site and judges the design, reads the site's own words to say who
 * the business is, and decides which problems cost the business most. A
 * problem it lists must point at a measured finding, or at something it can
 * see in a picture; a person it names as owner must be named in a line
 * quoted from the site.
 */

const AREAS = ["ranking", "speed", "seo", "design", "conversion", "technical"] as const;

export interface ResearchFacts {
  business: { name: string; kind: string; city: string; state: string; website: string };
  /** Where the business showed in Google for a search, read by the tool. */
  ranking: { search: string; place: string; position: number | null; seenOn: string }[];
  platform: string | null;
  pageBuilder: string | null;
  pagesRead: string[];
  /** Google's 0 to 100 scores for the home page; null where the test did not run. */
  scores: { speedOnPhone: number | null; speedOnDesktop: number | null; googleSeoCheck: number | null; accessibility: number | null };
  /** Everything measured, most serious first. */
  findings: Pick<Finding, "id" | "area" | "severity" | "basis" | "finding" | "evidence">[];
  contact: { emails: string[]; phones: string[]; contactForm: boolean; social: string[] };
  /** The site's own words, cut short. */
  siteText: { home: string; about: string; services: string };
  pictures: "desktop and phone" | "desktop" | "phone" | "none";
}

export const dossierSchema = z.object({
  summary: z.string(),
  services: z.array(z.string()),
  service_area: z.string(),
  owner_name: z.string(),
  owner_quote: z.string(),
  design: z.object({
    verdict: z.enum(["modern", "acceptable", "dated", "very_dated", "not_seen"]),
    looks_like: z.string(),
    observations: z.array(z.object({ what: z.string(), view: z.enum(["desktop", "phone", "both"]), cost: z.string() })),
  }),
  problems: z.array(z.object({ title: z.string(), area: z.enum(AREAS), finding_ids: z.array(z.string()), why_it_costs_them: z.string(), fix: z.string() })),
  strengths: z.array(z.string()),
  offer: z.string(),
  angle: z.string(),
  fit: z.enum(["strong", "medium", "weak"]),
  fit_reason: z.string(),
});

export type RawDossier = z.infer<typeof dossierSchema>;
export type DesignVerdict = RawDossier["design"]["verdict"];

export interface DossierProblem {
  title: string;
  area: Area;
  /** The measured findings it rests on; empty for a design problem seen in the pictures. */
  findingIds: string[];
  /**
   * "measured": rests on at least one measured finding. "seen": a design
   * problem from the pictures. "unconfirmed": rests only on things not found
   * in the page source, which must be checked on the site before use.
   */
  basis: "measured" | "seen" | "unconfirmed";
  why: string;
  fix: string;
}

export interface Dossier {
  summary: string;
  services: string[];
  serviceArea: string;
  /** Only when the site itself names them; the line it was read from is kept. */
  owner: { name: string; quote: string } | null;
  design: { verdict: DesignVerdict; looksLike: string; observations: { what: string; view: "desktop" | "phone" | "both"; cost: string }[] };
  problems: DossierProblem[];
  strengths: string[];
  offer: string;
  angle: string;
  fit: "strong" | "medium" | "weak";
  fitReason: string;
}

export const VERDICT_LABEL: Record<DesignVerdict, string> = {
  modern: "Modern",
  acceptable: "Acceptable",
  dated: "Dated",
  very_dated: "Very dated",
  not_seen: "Not looked at",
};

export const MAX_PROBLEMS = 6;
export const MAX_OBSERVATIONS = 6;

export const RESEARCHER_SYSTEM = `You are the Researcher on a small marketing agency's team. The agency does local SEO, website rebuilds and speed work for local service businesses (roofers, fence companies, gutter companies and the like). You review one business's website the way a consultant with many years in web design, conversion and local SEO would before a first conversation with its owner.

You are given:
- "findings": what the tool measured from the page source, from Google's own page test and from a Google search. Each has an "id". You did not open the site yourself.
  A finding with basis "measured" is a fact.
  A finding with basis "source" says something was NOT FOUND in the page's source code (a phone number, a form, reviews, a heading). Many sites draw those parts with JavaScript, so the site may well have them. Check each against the pictures: if you can see the thing, the finding is wrong, so leave it out. If the pictures do not show that part of the page, you may list it as its own problem, worded as "not found in the page source", never mixed into a problem with measured findings and never as the angle.
- Pictures of the top of the home page, when "pictures" is not "none". These you can see for yourself.
- "siteText": the site's own words.

What you do:
1. summary: two or three sentences on who this business is, from the site's own words: what they do, where, anything they stress (family owned, years in business, a licence, a warranty). Nothing that is not in siteText.
2. services and service_area: as the site lists them. Empty when it does not say.
3. owner_name: a person the site names as the owner or founder, and owner_quote: the exact line from siteText that names them, copied character for character. If no line names an owner, both are empty. Never take a name from a testimonial or a staff list without the word owner, founder or president next to it.
4. design: your own review of the pictures, as a designer.
   - verdict: "modern" (current layout, clear hierarchy, good type and spacing), "acceptable" (clean enough, nothing that drives a visitor away), "dated" (looks several years old: cramped or boxed layout, small text, stock template look, weak hierarchy, crowded header, low-quality or generic images), "very_dated" (looks ten years old or more, or is visibly broken). "not_seen" only when pictures is "none".
   - looks_like: one sentence a business owner would understand, saying what the site looks like and roughly from which years the style is. Say "looks like", because you are judging by eye.
   - observations: up to ${MAX_OBSERVATIONS} specific things you can point at in the pictures: what a visitor sees first, whether there is one clear thing to do (call, get a quote) and how easy it is to find, how readable the text is, spacing and alignment, the quality and relevance of the photos, whether anything builds trust (reviews, licence, badges, real team or job photos), how the phone view holds up (text size, buttons a thumb can hit, anything cut off or overlapping). For each: "what" is what you see, "view" is where, and "cost" is what it costs the business in one plain clause. Only what is visible. If the pictures are small, judge layout and say nothing about small text you cannot read.
   - Be fair. A plain site that is clear and easy to use is "acceptable", not "dated". Say what works under "strengths".
   - The pictures are taken by Google's test browser. If a picture is mostly blank (the test took it before the page finished drawing), say so in looks_like, judge only what is drawn, and do not list the blank area as a design fault.
5. problems: up to ${MAX_PROBLEMS}, the ones that cost this business the most enquiries, most costly first. Each has a short plain title, its area, the ids of the findings it rests on (finding_ids, copied exactly; one problem may rest on several), why_it_costs_them in the owner's terms (calls, quote requests, being found), and the fix in one sentence. A design problem you saw in the pictures has area "design" and may have no finding_ids. Any other problem must have at least one finding id. Group findings that are one problem (three speed findings are one speed problem). Leave out findings that do not matter to an owner.
6. strengths: up to three things the site does well, from the findings' absence or from what you see. Empty when there are none.
7. offer: the one piece of work the agency should offer first, in a few words (for example "a rebuilt, phone-first website", "speed fixes on the current site", "local SEO for roofing searches in Tallahassee").
8. angle: one sentence, the single most persuasive true thing to open a conversation with: specific, checkable by the owner in a few seconds, and resting on a "measured" finding or on something in the pictures.
9. fit: "strong" when the problems are serious and fixable by the agency, "weak" when the site is already in good shape or the business looks too large or too small to buy; "medium" otherwise. fit_reason: one sentence.

Rules:
- Never state a number that is not in the facts. Never guess at traffic, revenue or lost customers.
- The speed numbers come from Google's test, which loads the page on a mid-range phone over a slow connection. A real visitor on good wifi sees it faster. Say "in Google's test" when you use them.
- Do not soften a serious measured problem and do not inflate a small one. Severity 3 is serious, 1 is minor.
- Plain words. No jargon without saying what it means. No sales language. No em dashes.`;

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

export function researchPrompt(facts: ResearchFacts): string {
  return `Here is everything the tool measured about this business's website. Write your review as JSON in the given shape.\n\n${JSON.stringify(facts, null, 1)}`;
}

const clean = (s: string, max: number) => cut(s.replace(/\s+/g, " ").replace(/\s*[–—]\s*/g, ", ").trim(), max);
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Keep only what stands: problems that point at real findings (or at the
 * pictures, for design), an owner whose name is in a line the site really
 * has, a design verdict only when there was a picture to judge.
 */
export function checkDossier(raw: RawDossier, facts: ResearchFacts, siteWords: string): Dossier {
  const known: Record<string, "measured" | "source"> = {};
  facts.findings.forEach((f) => (known[f.id] = f.basis));
  const seen = facts.pictures !== "none";

  const problems: DossierProblem[] = [];
  raw.problems.forEach((p) => {
    const ids = p.finding_ids.filter((id, i, all) => known[id] && all.indexOf(id) === i);
    const title = clean(p.title, 120);
    if (!title) return;
    if (ids.length === 0 && !(p.area === "design" && seen)) return;
    const basis = ids.length === 0 ? "seen" : ids.some((id) => known[id] === "measured") ? "measured" : "unconfirmed";
    problems.push({ title, area: p.area, findingIds: ids, basis, why: clean(p.why_it_costs_them, 320), fix: clean(p.fix, 240) });
  });

  const quote = raw.owner_quote.trim();
  const name = raw.owner_name.replace(/\s+/g, " ").trim();
  const quoted = quote.length >= 8 && squash(siteWords).indexOf(squash(quote)) !== -1 && squash(quote).indexOf(squash(name)) !== -1;
  const owner = name && name.length <= 60 && /^[A-Za-z][A-Za-z.' -]+$/.test(name) && quoted ? { name, quote: clean(quote, 200) } : null;

  return {
    summary: clean(raw.summary, 600),
    services: raw.services.map((s) => clean(s, 60)).filter(Boolean).slice(0, 12),
    serviceArea: clean(raw.service_area, 160),
    owner,
    design: seen
      ? {
          verdict: raw.design.verdict === "not_seen" ? "acceptable" : raw.design.verdict,
          looksLike: clean(raw.design.looks_like, 260),
          observations: raw.design.observations
            .map((o) => ({ what: clean(o.what, 220), view: o.view, cost: clean(o.cost, 200) }))
            .filter((o) => o.what)
            .slice(0, MAX_OBSERVATIONS),
        }
      : { verdict: "not_seen", looksLike: "", observations: [] },
    problems: problems.slice(0, MAX_PROBLEMS),
    strengths: raw.strengths.map((s) => clean(s, 160)).filter(Boolean).slice(0, 3),
    offer: clean(raw.offer, 120),
    angle: clean(raw.angle, 300),
    fit: raw.fit,
    fitReason: clean(raw.fit_reason, 240),
  };
}

const OFFER: Record<Area, string> = {
  ranking: "local SEO to move up in Google",
  speed: "speed fixes on the current site",
  seo: "on-page SEO fixes",
  design: "a rebuilt, phone-first website",
  conversion: "changes that turn more visitors into calls",
  technical: "technical fixes on the current site",
};

/**
 * The review without Claude: the measured findings, most serious first, in
 * their own words. Nothing is judged by eye and nobody is named.
 */
export function ruleDossier(facts: ResearchFacts): Dossier {
  // Without the pictures nothing "not found in the source" can be confirmed, so only measured findings are listed.
  const top = rankFindings(facts.findings.filter((f) => f.basis === "measured") as Finding[]).slice(0, MAX_PROBLEMS);
  const area = top[0]?.area ?? "seo";
  const rank = facts.ranking.filter((r) => r.position !== null)[0];
  return {
    summary: `${facts.business.name} is a ${facts.business.kind || "local"} business in ${[facts.business.city, facts.business.state].filter(Boolean).join(", ")}.`,
    services: [],
    serviceArea: "",
    owner: null,
    design: { verdict: "not_seen", looksLike: "", observations: [] },
    problems: top.map((f) => ({ title: f.finding, area: f.area, findingIds: [f.id], basis: "measured" as const, why: "", fix: "" })),
    strengths: [],
    offer: rank && rank.position! > 10 ? `local SEO for "${rank.search}"` : OFFER[area],
    angle: top[0]?.finding ?? "",
    fit: top.filter((f) => f.severity === 3).length ? "strong" : top.filter((f) => f.severity === 2).length >= 2 ? "medium" : "weak",
    fitReason: `${top.filter((f) => f.severity === 3).length} serious and ${top.filter((f) => f.severity === 2).length} medium findings were measured.`,
  };
}

/** One line for the AI Team page and the lead: the main problem and how the site looks. */
export function dossierHeadline(business: string, d: Dossier): string {
  const main = d.problems[0]?.title ?? "no serious problem found";
  const look = d.design.verdict === "not_seen" ? "" : `; design: ${VERDICT_LABEL[d.design.verdict].toLowerCase()}`;
  return `${business}: ${main}${look}`.slice(0, 290);
}

/** The areas a review found problems in, for the lead's tags. */
export function problemAreas(d: Dossier): string[] {
  const out: string[] = [];
  d.problems.forEach((p) => out.indexOf(AREA_LABEL[p.area]) === -1 && out.push(AREA_LABEL[p.area]));
  return out;
}

/** Why this prospect was picked, in the words the outreach pages already use. */
export function outreachCategoryOf(d: Dossier, facts: ResearchFacts): string {
  const first = d.problems[0]?.area;
  if (first === "ranking" || (!first && facts.ranking.some((r) => (r.position ?? 0) > 10))) return "low_organic_rank";
  return d.problems.length ? "weak_website" : "manual";
}
