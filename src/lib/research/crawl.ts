import type { FetchedPage, SiteInput } from "@/lib/research/site-audit";

/**
 * Reading a business's public website for the Researcher: the home page,
 * the few pages a visitor would open next (contact, about, services),
 * robots.txt and the sitemap. Public pages only, a handful of requests, and
 * it says who it is.
 */

const AGENT = "ValiantFirmProspector/1.0 (+https://valiantfirm.com)";
export const MAX_PAGE_CHARS = 4_000_000;

/** A public website address: http(s), a real host name, not this machine or a private network. */
export function publicUrl(raw: string): URL | null {
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (host === "localhost" || host.indexOf(".") === -1 || /\.(local|internal|lan|home)$/.test(host)) return null;
    // An address written as numbers (IPv4 or IPv6) is not a business's website.
    if (/^[\d.]+$/.test(host) || host.indexOf(":") !== -1 || host.startsWith("[")) return null;
    return u;
  } catch {
    return null;
  }
}

export async function fetchPage(url: string, timeoutMs = 12_000): Promise<FetchedPage | null> {
  if (!publicUrl(url)) return null;
  const started = Date.now();
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "user-agent": AGENT, accept: "text/html,*/*" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !publicUrl(res.url || url)) return null;
    const type = res.headers.get("content-type") ?? "";
    if (type && !/html|xml|text/i.test(type)) return null;
    return {
      url,
      finalUrl: res.url || url,
      // Site builders ship pages of well over a megabyte; a page cut short would read as missing things it has.
      html: (await res.text()).slice(0, MAX_PAGE_CHARS),
      responseMs: Date.now() - started,
      lastModified: res.headers.get("last-modified"),
    };
  } catch {
    return null;
  }
}

async function fetchText(url: string, timeoutMs = 8_000): Promise<string | null> {
  if (!publicUrl(url)) return null;
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "user-agent": AGENT }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const text = (await res.text()).slice(0, 600_000);
    // A missing file that answers with the site's own "not found" page is still missing.
    return /^\s*<(!doctype html|html)/i.test(text) ? null : text;
  } catch {
    return null;
  }
}

const NEXT_PAGES: [string, RegExp][] = [
  ["contact", /contact|get-in-touch|reach-us|free-(quote|estimate)|request-a?-?(quote|estimate)/i],
  ["about", /about|our-(story|team|company)|who-we-are|meet-/i],
  ["services", /services?|what-we-do/i],
];

/** The pages worth reading after the home page, by what their links say. At most one of each kind. Pure. */
export function nextPages(homeHtml: string, homeUrl: string): string[] {
  const host = publicUrl(homeUrl)?.hostname.replace(/^www\./, "");
  if (!host) return [];
  const found: Record<string, string> = {};
  const links = homeHtml.match(/<a\b[^>]*href\s*=\s*(?:"[^"]*"|'[^']*')/gi) ?? [];
  links.forEach((a) => {
    const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(a);
    const raw = href?.[1] ?? href?.[2] ?? "";
    if (!raw || /^(#|mailto:|tel:|javascript:)/i.test(raw)) return;
    try {
      const u = new URL(raw, homeUrl);
      if (u.hostname.replace(/^www\./, "") !== host) return;
      const path = u.pathname.toLowerCase();
      if (path === "/" || /\.(pdf|jpg|jpeg|png|webp|zip)$/.test(path)) return;
      NEXT_PAGES.forEach(([kind, re]) => {
        if (!found[kind] && re.test(path)) found[kind] = `${u.origin}${u.pathname}`;
      });
    } catch {
      // Not a link to a page.
    }
  });
  return NEXT_PAGES.map(([kind]) => found[kind]).filter((u): u is string => !!u);
}

/** How many pages a sitemap lists; an index of sitemaps counts as that many files. Pure. */
export function sitemapCount(xml: string): number {
  return (xml.match(/<loc>/gi) ?? []).length;
}

export interface Crawl extends SiteInput {
  /** Every page that was read, home first. */
  pages: FetchedPage[];
}

/**
 * Read the site. Null when the home page cannot be read at all: without it
 * there is nothing to review.
 */
export async function crawlSite(website: string): Promise<Crawl | null> {
  const start = publicUrl(website);
  if (!start) return null;
  const home = await fetchPage(start.href);
  if (!home) return null;
  const origin = new URL(home.finalUrl).origin;
  const [others, robotsTxt] = await Promise.all([
    Promise.all(nextPages(home.html, home.finalUrl).map((u) => fetchPage(u, 10_000))),
    fetchText(`${origin}/robots.txt`),
  ]);
  const named = (robotsTxt?.match(/^\s*sitemap\s*:\s*(\S+)/gim) ?? []).map((l) => l.replace(/^\s*sitemap\s*:\s*/i, "").trim()).slice(0, 1);
  let sitemapPages: number | null = null;
  for (const u of [...named, `${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`]) {
    const xml = await fetchText(u);
    if (xml && /<(urlset|sitemapindex)\b/i.test(xml)) {
      sitemapPages = sitemapCount(xml);
      break;
    }
  }
  const read = others.filter((p): p is FetchedPage => !!p);
  return { home, others: read, robotsTxt, sitemapPages, pages: [home, ...read] };
}
