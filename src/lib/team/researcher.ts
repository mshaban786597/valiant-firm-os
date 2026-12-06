import { LeadStatus, type Prisma } from "@prisma/client";
import { aiStructured } from "@/lib/ai/llm-json";
import { seniorModel } from "@/lib/ai/claude";
import { logAiEvent } from "@/lib/ai/log";
import { writeAuditLog } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { domainOf } from "@/lib/prospecting/rules";
import { resolveSerpProvider } from "@/lib/prospecting/run-target";
import { crawlSite, type Crawl } from "@/lib/research/crawl";
import { psiFindings, runPsi } from "@/lib/research/psi";
import { prepareShots, shotsForClaude, type Shot } from "@/lib/research/screenshot";
import { auditSite, contactFrom, rankFindings, visibleText, type Contact, type Finding, type SiteFacts } from "@/lib/research/site-audit";
import {
  RESEARCHER_SYSTEM,
  checkDossier,
  dossierHeadline,
  dossierSchema,
  outreachCategoryOf,
  problemAreas,
  researchPrompt,
  ruleDossier,
  type Dossier,
  type ResearchFacts,
} from "@/lib/team/research";
import { saveAgentRun } from "@/lib/team/runs";

/**
 * The Researcher, with the database and the network: reads one prospect's
 * public website, runs Google's page test on it, looks at where it ranks,
 * and writes its review. The review is stored on the lead with the evidence
 * it rests on. It contacts nobody.
 */

export const leadPeriod = (leadId: string) => `lead:${leadId}`;

/** Leads the team still works on: not yet in a sequence, not closed. */
export const OPEN_LEAD_STATUSES = [LeadStatus.Raw, LeadStatus.Qualified, LeadStatus.OutreachQueue];

const CLAIM_MINUTES = 10;
const RETRY_AFTER_HOURS = 20;
const MAX_FAILURES = 3;
const HOUR = 3_600_000;

/** What a finished review holds, as stored in the run's output. */
export interface ResearchOutput {
  leadId: string;
  business: string;
  website: string;
  dossier: Dossier;
  scores: ResearchFacts["scores"];
  platform: string | null;
  pageBuilder: string | null;
  contact: Contact & { contactForm: boolean; social: string[] };
  /** Every measured finding, most serious first. */
  findings: Finding[];
  ranking: ResearchFacts["ranking"];
  pagesRead: string[];
  /** Why a part of the review is missing, in plain words. */
  gaps: string[];
  /** True when the review found an email address the lead did not have. */
  emailAdded: boolean;
}

export interface ResearchResult {
  ok: boolean;
  runId: string | null;
  headline: string;
  provider: "anthropic" | "rules";
  /** Why nothing was reviewed, when nothing was. */
  skipped?: string;
  output?: ResearchOutput;
}

/**
 * Take the lead for a review, so the scheduler and a person pressing the
 * button never review the same one at once. False when someone else has it.
 */
export async function claimLead(organizationId: string, leadId: string, now: Date): Promise<boolean> {
  const taken = await prisma.lead.updateMany({
    where: { id: leadId, organizationId, OR: [{ researchClaimedAt: null }, { researchClaimedAt: { lt: new Date(now.getTime() - CLAIM_MINUTES * 60_000) } }] },
    data: { researchClaimedAt: now },
  });
  return taken.count === 1;
}

/** Runs of an agent that failed lately, per lead: a lead that keeps failing is left alone. */
export async function recentFailures(organizationId: string, agent: "researcher" | "email_writer", now: Date): Promise<Record<string, { count: number; last: Date }>> {
  const failed = await prisma.agentRun.findMany({
    where: { organizationId, agent, status: "failed", createdAt: { gte: new Date(now.getTime() - 30 * 24 * HOUR) } },
    select: { period: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const out: Record<string, { count: number; last: Date }> = {};
  failed.forEach((r) => {
    if (!r.period) return;
    const seen = out[r.period];
    if (seen) seen.count++;
    else out[r.period] = { count: 1, last: r.createdAt };
  });
  return out;
}

export const mayRetry = (f: { count: number; last: Date } | undefined, now: Date) => !f || (f.count < MAX_FAILURES && now.getTime() - f.last.getTime() >= RETRY_AFTER_HOURS * HOUR);

/** The next lead that has a website and no review yet: best score first, then oldest. */
export async function nextLeadToResearch(organizationId: string, now: Date = new Date()): Promise<string | null> {
  const [leads, failures] = await Promise.all([
    prisma.lead.findMany({
      where: {
        organizationId,
        isDemo: false,
        researchedAt: null,
        websiteUrl: { not: null },
        status: { in: OPEN_LEAD_STATUSES },
        OR: [{ researchClaimedAt: null }, { researchClaimedAt: { lt: new Date(now.getTime() - CLAIM_MINUTES * 60_000) } }],
      },
      select: { id: true },
      orderBy: [{ leadScore: { sort: "desc", nulls: "last" } }, { createdAt: "asc" }],
      take: 60,
    }),
    recentFailures(organizationId, "researcher", now),
  ]);
  return leads.find((l) => mayRetry(failures[leadPeriod(l.id)], now))?.id ?? null;
}

/** How many leads are still waiting for a review. */
export function researchBacklog(organizationId: string): Promise<number> {
  return prisma.lead.count({ where: { organizationId, isDemo: false, researchedAt: null, websiteUrl: { not: null }, status: { in: OPEN_LEAD_STATUSES } } });
}

type LeadRow = Prisma.LeadGetPayload<{ include: { evidence: true } }>;

const day = (d: Date) => d.toISOString().slice(0, 10);
const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);

/** Where the business ranks, from what the tool already saw; if it never looked, one search now. */
async function rankingOf(lead: LeadRow, domain: string, now: Date): Promise<{ ranking: ResearchFacts["ranking"]; fresh: { search: string; place: string; position: number | null; depth: number; provider: string } | null }> {
  const seen = lead.evidence
    .filter((e) => e.kind === "rank_observation" && e.query)
    .sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime())
    .slice(0, 3)
    .map((e) => ({ search: e.query!, place: e.location ?? `${lead.city}, ${lead.state}`, position: e.position, seenOn: day(e.observedAt) }));
  if (seen.length || !lead.niche.trim() || !lead.city.trim()) return { ranking: seen, fresh: null };
  try {
    const provider = await resolveSerpProvider(lead.organizationId);
    if (!provider) return { ranking: [], fresh: null };
    const search = `${lead.niche.trim().toLowerCase()} ${lead.city.trim().toLowerCase()}`;
    const place = `${lead.city}, ${lead.state}`;
    const results = await Promise.race([provider.search(search, place), new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("slow")), 20_000))]);
    const hit = results.find((r) => domainOf(r.url) === domain);
    const fresh = { search, place, position: hit?.position ?? null, depth: results.length, provider: provider.name };
    return { ranking: [{ search, place, position: fresh.position, seenOn: day(provider.collectedAt?.() ?? now) }], fresh };
  } catch {
    // No stored results for that phrase, or the provider is down: the review goes on without a position.
    return { ranking: [], fresh: null };
  }
}

function rankingFindings(ranking: ResearchFacts["ranking"], fresh: { depth: number } | null, page: string): Finding[] {
  return ranking.flatMap((r, i): Finding[] => {
    if (r.position === null) {
      return fresh ? [{ id: `ranking.not_found_${i + 1}`, area: "ranking", severity: 3, basis: "measured", finding: `The business is not in the first ${fresh.depth} Google results for "${r.search}" in ${r.place}`, evidence: `not in ${fresh.depth} results, seen ${r.seenOn}`, page }] : [];
    }
    if (r.position <= 3) return [];
    const pageNo = Math.ceil(r.position / 10);
    return [
      {
        id: `ranking.position_${i + 1}`,
        area: "ranking",
        severity: r.position > 10 ? 3 : 2,
        basis: "measured",
        finding: r.position > 10 ? `The business shows at position ${r.position} in Google for "${r.search}" in ${r.place}, which is page ${pageNo}` : `The business shows at position ${r.position} in Google for "${r.search}" in ${r.place}, below the first three results`,
        evidence: `position ${r.position}, seen ${r.seenOn}`,
        page,
      },
    ];
  });
}

export interface Gathered {
  facts: ResearchFacts;
  findings: Finding[];
  site: SiteFacts | null;
  contact: Contact;
  shots: Shot[];
  siteWords: string;
  gaps: string[];
  fresh: Awaited<ReturnType<typeof rankingOf>>["fresh"];
  crawl: Crawl | null;
}

/**
 * Everything measured about one lead's website. Null when neither the pages
 * nor Google's test could be read: there is then nothing to review.
 */
export async function gatherResearch(lead: LeadRow, now: Date = new Date()): Promise<Gathered | null> {
  const website = lead.websiteUrl!;
  const domain = domainOf(website) ?? website;
  const [crawl, mobile, desktop, rank] = await Promise.all([
    crawlSite(website),
    runPsi(website, "mobile", ["performance", "seo", "accessibility", "best-practices"]),
    runPsi(website, "desktop", ["performance"]),
    rankingOf(lead, domain, now),
  ]);
  if (!crawl && !mobile.ok && !desktop.ok) return null;

  const gaps: string[] = [];
  if (!crawl) gaps.push("The site's pages could not be read directly (it did not answer, or it blocks automated readers), so the page-source checks and the contact details are missing.");
  if (!mobile.ok) gaps.push(`Google's page test on a phone did not run: ${mobile.error}.`);
  if (!desktop.ok) gaps.push(`Google's page test on a desktop did not run: ${desktop.error}.`);

  const page = crawl?.home.finalUrl ?? website;
  const audit = crawl ? auditSite(crawl, { city: lead.city, niche: lead.niche, now }) : null;
  const contact: Contact = crawl ? contactFrom(crawl.pages, domain) : { emails: [], phones: [], owner: null };
  // Google's check and the page source can say the same thing twice: the page source's wording is kept.
  const source = audit?.findings ?? [];
  const twice: Record<string, string> = { "lh.meta-description": "seo.no_description", "lh.document-title": "seo.no_title", "lh.viewport": "design.no_viewport", "lh.image-alt": "seo.images_no_alt", "lh.is-crawlable": "seo.noindex" };
  const fromGoogle = psiFindings(mobile.ok ? mobile : null, desktop.ok ? desktop : null, page).filter((f) => !(twice[f.id] && source.some((s) => s.id === twice[f.id])));
  const findings = rankFindings([...rankingFindings(rank.ranking, rank.fresh, page), ...fromGoogle, ...source]);
  const shots = await prepareShots(mobile.ok ? mobile : null, desktop.ok ? desktop : null);
  if (shots.length === 0) gaps.push("No picture of the site could be taken, so the design was not looked at.");

  const text = (kind: RegExp, max: number) => cut(visibleText(crawl?.others.find((p) => kind.test(p.finalUrl))?.html ?? ""), max);
  const siteWords = (crawl?.pages ?? []).map((p) => visibleText(p.html)).join(" \n ");
  const has = (view: Shot["view"]) => shots.some((s) => s.view === view);
  const stack = mobile.ok ? mobile.stack : [];

  const facts: ResearchFacts = {
    business: { name: lead.businessName, kind: lead.niche, city: lead.city, state: lead.state, website: page },
    ranking: rank.ranking,
    platform: audit?.facts.platform ?? stack[0] ?? null,
    pageBuilder: audit?.facts.builder ?? null,
    pagesRead: (crawl?.pages ?? []).map((p) => p.finalUrl),
    scores: {
      speedOnPhone: mobile.scores.performance,
      speedOnDesktop: desktop.scores.performance,
      googleSeoCheck: mobile.scores.seo,
      accessibility: mobile.scores.accessibility,
    },
    findings: findings.slice(0, 40).map((f) => ({ id: f.id, area: f.area, severity: f.severity, basis: f.basis, finding: f.finding, evidence: f.evidence })),
    contact: { emails: contact.emails.map((e) => e.email), phones: contact.phones, contactForm: audit?.facts.contactForm ?? false, social: audit?.facts.social ?? [] },
    siteText: { home: cut(visibleText(crawl?.home.html ?? ""), 3500), about: text(/about|story|team|who-we-are/i, 1600), services: text(/service|what-we-do/i, 1200) },
    pictures: has("desktop") && has("mobile") ? "desktop and phone" : has("desktop") ? "desktop" : has("mobile") ? "phone" : "none",
  };
  return { facts, findings, site: audit?.facts ?? null, contact, shots, siteWords, gaps, fresh: rank.fresh, crawl };
}

/** Write the review from what was measured. Claude when it is connected, the built-in rules otherwise. */
export async function writeDossier(g: Gathered): Promise<{ dossier: Dossier; provider: "anthropic" | "rules"; model?: string; tokensUsed?: number; costEstimate?: number }> {
  const ai = await aiStructured(RESEARCHER_SYSTEM, researchPrompt(g.facts), dossierSchema, "medium", { images: shotsForClaude(g.shots), model: seniorModel() });
  if (ai) {
    const dossier = checkDossier(ai.value, g.facts, g.siteWords);
    // A structured-data owner is as good as a quoted one.
    if (!dossier.owner && g.contact.owner && /^[A-Za-z][A-Za-z.' -]+$/.test(g.contact.owner)) dossier.owner = { name: g.contact.owner, quote: "named as founder or owner in the site's structured data" };
    if (dossier.problems.length > 0 || g.findings.length === 0) return { dossier, provider: "anthropic", model: ai.model, tokensUsed: ai.tokensUsed, costEstimate: ai.costEstimate };
  }
  return { dossier: ruleDossier(g.facts), provider: "rules" };
}

/**
 * Review one lead's website and store the review. By hand ("force") a lead
 * that already has a review is reviewed again.
 */
export async function runResearcher(organizationId: string, leadId: string, opts: { now?: Date; force?: boolean; userId?: string | null } = {}): Promise<ResearchResult> {
  const now = opts.now ?? new Date();
  const lead = await prisma.lead.findFirst({ where: { id: leadId, organizationId }, include: { evidence: true } });
  if (!lead) return { ok: false, runId: null, headline: "That lead is no longer in the tool.", provider: "rules", skipped: "not found" };
  if (!lead.websiteUrl) return { ok: false, runId: null, headline: `${lead.businessName} has no website on its lead, so there is nothing to review.`, provider: "rules", skipped: "no website" };
  if (lead.researchedAt && !opts.force) return { ok: false, runId: null, headline: `${lead.businessName} already has a review.`, provider: "rules", skipped: "already reviewed" };
  if (!(await claimLead(organizationId, leadId, now))) return { ok: false, runId: null, headline: `${lead.businessName} is being reviewed right now.`, provider: "rules", skipped: "in progress" };

  const release = () => prisma.lead.update({ where: { id: leadId }, data: { researchClaimedAt: null } }).catch(() => null);
  try {
    const g = await gatherResearch(lead, now);
    if (!g) {
      await release();
      const headline = `${lead.businessName}: the website could not be read and Google's page test did not run`;
      const runId = await saveAgentRun({ organizationId, agent: "researcher", period: leadPeriod(leadId), status: "failed", provider: "rules", headline, output: { leadId, website: lead.websiteUrl }, error: "site unreachable" });
      return { ok: false, runId, headline, provider: "rules", skipped: "site unreachable" };
    }
    const written = await writeDossier(g);
    const { dossier } = written;

    // An address the site publishes fills an empty lead, unless that address asked not to be emailed.
    let emailAdded = false;
    const found = g.contact.emails[0];
    if (!lead.email && found) {
      const blocked = await prisma.suppression.findFirst({ where: { organizationId, email: found.email }, select: { id: true } });
      emailAdded = !blocked;
    }

    const output: ResearchOutput = {
      leadId,
      business: lead.businessName,
      website: g.facts.business.website,
      dossier,
      scores: g.facts.scores,
      platform: g.facts.platform,
      pageBuilder: g.facts.pageBuilder,
      contact: { ...g.contact, contactForm: g.facts.contact.contactForm, social: g.facts.contact.social },
      findings: g.findings.slice(0, 40),
      ranking: g.facts.ranking,
      pagesRead: g.facts.pagesRead,
      gaps: g.gaps,
      emailAdded,
    };
    const headline = dossierHeadline(lead.businessName, dossier);
    const runId = await saveAgentRun({
      organizationId,
      agent: "researcher",
      period: leadPeriod(leadId),
      provider: written.provider,
      model: written.model ?? null,
      headline,
      output,
      facts: g.facts,
      tokensUsed: written.tokensUsed,
      costEstimate: written.costEstimate,
    });

    const top = g.findings.slice(0, 12);
    await prisma.$transaction([
      // The earlier quick look at the home page is replaced by this fuller one.
      prisma.leadEvidence.deleteMany({ where: { organizationId, leadId, kind: "website_finding", provider: { in: ["site_check", "researcher"] }, isFixture: false } }),
      prisma.leadEvidence.createMany({
        data: [
          ...top
            // Only what was measured is kept as evidence: the template email quotes these lines to the business.
            .filter((f) => f.area !== "ranking" && f.basis === "measured")
            .map((f) => ({ organizationId, leadId, kind: "website_finding", provider: "researcher", surface: f.area, url: f.page, finding: f.finding, observedAt: now })),
          ...(g.fresh
            ? [
                {
                  organizationId,
                  leadId,
                  kind: "rank_observation",
                  provider: g.fresh.provider,
                  surface: "organic",
                  query: g.fresh.search,
                  location: g.fresh.place,
                  depth: g.fresh.depth,
                  position: g.fresh.position,
                  url: g.facts.business.website,
                  finding: g.fresh.position ? `Ranks #${g.fresh.position} on Google for "${g.fresh.search}" in ${g.fresh.place}` : `Not in the first ${g.fresh.depth} Google results for "${g.fresh.search}" in ${g.fresh.place}`,
                  observedAt: now,
                },
              ]
            : []),
          ...(emailAdded && found
            ? [{ organizationId, leadId, kind: "contact_source", provider: "researcher", surface: "site", url: found.source, finding: `Contact email ${found.email} is published on the business's own website`, observedAt: now }]
            : []),
        ],
      }),
      // The pictures the design was judged from, kept in their own table so no list of runs carries them.
      prisma.leadScreenshot.deleteMany({ where: { organizationId, leadId } }),
      prisma.leadScreenshot.createMany({
        data: g.shots.map((s) => ({ organizationId, leadId, view: s.view, kind: s.kind, mediaType: s.mediaType, width: s.width, height: s.height, data: Buffer.from(s.base64, "base64"), takenAt: now })),
      }),
      prisma.lead.update({
        where: { id: leadId },
        data: {
          researchedAt: now,
          researchClaimedAt: null,
          ...(emailAdded && found ? { email: found.email } : {}),
          ...(!lead.phone && g.contact.phones[0] ? { phone: g.contact.phones[0] } : {}),
          websiteStatus: cut(dossier.problems[0]?.title ?? "No serious problem found", 190),
          weaknessTags: problemAreas(dossier),
          recommendedOffer: dossier.offer || lead.recommendedOffer,
          outreachAngle: dossier.angle || lead.outreachAngle,
          ...(lead.outreachCategory ? {} : { outreachCategory: outreachCategoryOf(dossier, g.facts) }),
        },
      }),
    ]);

    await writeAuditLog({ organizationId, userId: opts.userId ?? undefined, action: "team.research", entity: "Lead", entityId: leadId, meta: { runId, provider: written.provider, problems: dossier.problems.length, design: dossier.design.verdict, emailAdded } });
    await logAiEvent({
      organizationId,
      agentName: "Researcher",
      inputType: "lead_website",
      outputType: "review_json",
      status: written.provider === "rules" ? "fallback" : "success",
      relatedRecord: leadId,
      payloadIn: { website: g.facts.business.website, findings: g.findings.length, pictures: g.facts.pictures },
      payloadOut: { headline },
      tokensUsed: written.tokensUsed ?? 0,
      costEstimate: written.costEstimate ?? 0,
    }).catch(() => {});
    return { ok: true, runId, headline, provider: written.provider, output };
  } catch (err) {
    await release();
    const headline = `${lead.businessName}: the review could not be written`;
    const runId = await saveAgentRun({ organizationId, agent: "researcher", period: leadPeriod(leadId), status: "failed", provider: "rules", headline, output: { leadId }, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, runId, headline, provider: "rules", skipped: "failed" };
  }
}

/** The latest finished review of a lead, or null. */
export async function latestResearch(organizationId: string, leadId: string): Promise<{ runId: string; createdAt: Date; provider: string; output: ResearchOutput } | null> {
  const run = await prisma.agentRun.findFirst({
    where: { organizationId, agent: "researcher", period: leadPeriod(leadId), status: "ok" },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true, provider: true, output: true },
  });
  const output = run?.output as unknown as ResearchOutput | undefined;
  return run && output?.dossier ? { runId: run.id, createdAt: run.createdAt, provider: run.provider, output } : null;
}
