import { getGoogleAccessToken } from "@/lib/integrations/google-auth";
import { buildPageSpeedReport, type PageSpeedReport } from "@/lib/monitoring/pagespeed";
import type { Finding } from "@/lib/research/site-audit";

/**
 * Google's own test of a page (PageSpeed Insights, which runs Lighthouse):
 * how fast it is and why, Google's SEO and accessibility checks, and a
 * picture of the page as Google's test browser drew it. Used by the
 * Researcher on a prospect's home page.
 */

export type Strategy = "mobile" | "desktop";

export interface FailedCheck {
  category: "seo" | "accessibility" | "best-practices";
  id: string;
  title: string;
  detail: string;
}

export interface PsiResult {
  strategy: Strategy;
  ok: boolean;
  /** Why there is no result, when there is none. */
  error: string | null;
  speed: PageSpeedReport | null;
  /** Google's 0 to 100 scores; null for a category that was not asked for. */
  scores: { performance: number | null; seo: number | null; accessibility: number | null; bestPractices: number | null };
  failed: FailedCheck[];
  /** Technologies Lighthouse recognised, e.g. "WordPress". */
  stack: string[];
  /** The first screen as a small picture (a data URI), and the whole page. */
  thumb: string | null;
  full: { data: string; width: number; height: number } | null;
}

interface LhAudit {
  id?: string;
  title?: string;
  score?: number | null;
  scoreDisplayMode?: string;
  displayValue?: string;
  details?: { data?: string };
}

const EMPTY = (strategy: Strategy, error: string): PsiResult => ({
  strategy,
  ok: false,
  error,
  speed: null,
  scores: { performance: null, seo: null, accessibility: null, bestPractices: null },
  failed: [],
  stack: [],
  thumb: null,
  full: null,
});

/** Read one PageSpeed Insights reply. Pure. */
export function parsePsi(json: unknown, strategy: Strategy): PsiResult {
  const root = (json ?? {}) as {
    error?: { message?: string };
    lighthouseResult?: {
      categories?: Record<string, { score?: number | null; auditRefs?: { id: string }[] }>;
      audits?: Record<string, LhAudit>;
      stackPacks?: { title?: string }[];
      fullPageScreenshot?: { screenshot?: { data?: string; width?: number; height?: number } };
    };
  };
  const lh = root.lighthouseResult;
  if (!lh) return EMPTY(strategy, root.error?.message?.slice(0, 200) ?? "Google returned no test result");
  const cats = lh.categories ?? {};
  const audits = lh.audits ?? {};
  const score = (key: string) => (typeof cats[key]?.score === "number" ? Math.round((cats[key]!.score as number) * 100) : null);

  const failed: FailedCheck[] = [];
  (["seo", "accessibility", "best-practices"] as const).forEach((category) => {
    (cats[category]?.auditRefs ?? []).forEach((ref) => {
      const a = audits[ref.id];
      if (!a || a.score === null || a.score === undefined || a.score >= 0.9) return;
      if (["notApplicable", "manual", "informative", "error"].indexOf(a.scoreDisplayMode ?? "") !== -1) return;
      failed.push({ category, id: ref.id, title: (a.title ?? ref.id).replace(/`/g, ""), detail: a.displayValue ?? "" });
    });
  });

  // The speed report lists every failing audit in the reply as a cause. Here the reply also holds the SEO,
  // accessibility and best-practice audits, which are not causes of a slow page: they are reported on their own.
  const notSpeed: Record<string, true> = {};
  (["seo", "accessibility", "best-practices"] as const).forEach((category) => (cats[category]?.auditRefs ?? []).forEach((ref) => (notSpeed[ref.id] = true)));
  const report = cats.performance ? buildPageSpeedReport(json) : null;
  const speed = report ? { ...report, reasons: report.reasons.filter((r) => !notSpeed[r.id]) } : null;

  const shot = audits["final-screenshot"]?.details?.data;
  const full = lh.fullPageScreenshot?.screenshot;
  return {
    strategy,
    ok: true,
    error: null,
    speed,
    scores: { performance: score("performance"), seo: score("seo"), accessibility: score("accessibility"), bestPractices: score("best-practices") },
    failed,
    stack: (lh.stackPacks ?? []).map((s) => s.title ?? "").filter(Boolean),
    thumb: typeof shot === "string" && shot.startsWith("data:image/") ? shot : null,
    full: full?.data && full.width && full.height ? { data: full.data, width: full.width, height: full.height } : null,
  };
}

/** Run Google's test on one page. Never throws: a failed test is a result with its reason. */
export async function runPsi(url: string, strategy: Strategy, categories: string[], timeoutMs = 55_000): Promise<PsiResult> {
  try {
    const key = process.env.PAGESPEED_API_KEY;
    const api =
      `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encodeURIComponent(url)}&strategy=${strategy}` +
      categories.map((c) => `&category=${c}`).join("") +
      (key ? `&key=${encodeURIComponent(key)}` : "");
    // Without a key the service account gives the project's own quota, as the monitoring checks do.
    const headers: Record<string, string> = {};
    if (!key) {
      const token = await getGoogleAccessToken(["openid"]);
      if (token.ok) headers.authorization = `Bearer ${token.token}`;
    }
    const res = await fetch(api, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const json = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) return EMPTY(strategy, parsePsi(json, strategy).error ?? `Google's page test returned HTTP ${res.status}`);
    return parsePsi(json, strategy);
  } catch (err) {
    return EMPTY(strategy, err instanceof Error && err.name === "TimeoutError" ? "Google's page test took too long" : "Google's page test could not be reached");
  }
}

const secs = (ms: number | null) => (ms === null ? null : (ms / 1000).toFixed(1));

/**
 * The speed and Lighthouse results as findings, in the same shape as the
 * source audit's. A fast page gives none: only what is wrong is a finding.
 */
export function psiFindings(mobile: PsiResult | null, desktop: PsiResult | null, page: string): Finding[] {
  const out: Finding[] = [];
  const m = mobile?.speed;
  if (m && m.score !== null) {
    const lcp = secs(m.lcpMs);
    if (m.verdict === "poor") {
      out.push({ id: "speed.mobile_slow", area: "speed", severity: 3, basis: "measured", finding: `In Google's speed test on a phone the home page scores ${m.score} out of 100${lcp ? `, and in that test it takes ${lcp} seconds to show its main content` : ""}`, evidence: `PageSpeed mobile: performance ${m.score}/100${lcp ? `, LCP ${lcp}s` : ""}`, page });
    } else if (m.verdict === "needs_improvement") {
      out.push({ id: "speed.mobile_average", area: "speed", severity: 2, basis: "measured", finding: `In Google's speed test on a phone the home page scores ${m.score} out of 100${lcp ? `, with the main content showing after ${lcp} seconds in that test` : ""}`, evidence: `PageSpeed mobile: performance ${m.score}/100${lcp ? `, LCP ${lcp}s` : ""}`, page });
    }
    if (m.verdict !== "good" && m.mainCause) out.push({ id: "speed.main_cause", area: "speed", severity: 2, basis: "measured", finding: m.mainCause, evidence: "PageSpeed: LCP breakdown", page });
    if (m.verdict !== "good") {
      m.reasons.slice(0, 3).forEach((r, i) => out.push({ id: `speed.cause_${i + 1}`, area: "speed", severity: 1, basis: "measured", finding: `Google's test lists: ${r.title}${r.detail ? ` (${r.detail})` : ""}`, evidence: `PageSpeed audit ${r.id}`, page }));
    }
    if (m.cls !== null && m.cls > 0.25) out.push({ id: "speed.layout_shift", area: "speed", severity: 2, basis: "measured", finding: `The page jumps around while it loads (layout shift ${m.cls}, where Google's limit for "good" is 0.1)`, evidence: `PageSpeed mobile: CLS ${m.cls}`, page });
  }
  const d = desktop?.speed;
  if (d && d.score !== null && d.verdict === "poor") {
    out.push({ id: "speed.desktop_slow", area: "speed", severity: 2, basis: "measured", finding: `In Google's speed test on a desktop computer the home page scores ${d.score} out of 100`, evidence: `PageSpeed desktop: performance ${d.score}/100`, page });
  }
  if (mobile?.scores.seo !== null && mobile?.scores.seo !== undefined && mobile.scores.seo < 90) {
    out.push({ id: "seo.lighthouse_score", area: "seo", severity: 2, basis: "measured", finding: `Google's own SEO check gives the home page ${mobile.scores.seo} out of 100`, evidence: `Lighthouse SEO ${mobile.scores.seo}/100`, page });
  }
  (mobile?.failed ?? []).forEach((c) => {
    const area = c.category === "seo" ? "seo" : c.category === "accessibility" ? "design" : "technical";
    out.push({ id: `lh.${c.id}`, area, severity: c.category === "seo" ? 2 : 1, basis: "measured", finding: `Google's ${c.category === "best-practices" ? "best-practice" : c.category} check fails: ${c.title}${c.detail ? ` (${c.detail})` : ""}`, evidence: `Lighthouse audit ${c.id}`, page });
  });
  return out;
}
