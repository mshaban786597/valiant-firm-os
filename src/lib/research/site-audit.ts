import { extractEmails } from "@/lib/prospecting/rules";

/**
 * What can be read off a business's own web pages without a model and
 * without a network: its on-page SEO, the signs of an old or neglected
 * design, what a visitor needs to get in touch, and the contact details it
 * publishes. Pure: the pages are fetched elsewhere and handed in.
 *
 * Every finding is one plain sentence with the thing it was read from, so
 * the Researcher and the Email Writer can only repeat what was measured.
 */

export type Area = "ranking" | "speed" | "seo" | "design" | "conversion" | "technical";

export const AREA_LABEL: Record<Area, string> = {
  ranking: "Google ranking",
  speed: "Speed",
  seo: "SEO",
  design: "Design",
  conversion: "Getting enquiries",
  technical: "Technical",
};

export interface Finding {
  /** Stable name, e.g. "seo.title_no_city": the model points at findings by it. */
  id: string;
  area: Area;
  /** 3 = costs the business customers now, 2 = should be fixed, 1 = minor. */
  severity: 1 | 2 | 3;
  /**
   * "measured": read as a value, by Google's test or from a search.
   * "source": something that was NOT found in the page source. A site that
   * draws that part with JavaScript has it all the same, so it is a thing to
   * check, never a thing to tell the business.
   */
  basis: "measured" | "source";
  finding: string;
  /** What it was read from, in the page's own words where possible. */
  evidence: string;
  page: string;
}

export interface FetchedPage {
  url: string;
  finalUrl: string;
  html: string;
  responseMs: number;
  /** The Last-Modified header, when the server sends one. */
  lastModified?: string | null;
}

export interface SiteFacts {
  finalUrl: string;
  https: boolean;
  title: string;
  metaDescription: string;
  h1: string[];
  wordCount: number;
  /** True when the page source holds almost no text: the content is drawn by JavaScript. */
  clientRendered: boolean;
  images: number;
  imagesWithoutAlt: number;
  internalPages: number;
  schemaTypes: string[];
  hasLocalSchema: boolean;
  canonical: boolean;
  noindex: boolean;
  openGraph: boolean;
  viewport: boolean;
  analytics: string[];
  platform: string | null;
  builder: string | null;
  jquery: string | null;
  bootstrap: string | null;
  copyrightYear: number | null;
  oldMarkup: string[];
  webFonts: boolean;
  slider: boolean;
  phones: string[];
  tapToCall: boolean;
  contactForm: boolean;
  reviews: boolean;
  social: string[];
  address: boolean;
  lastModified: string | null;
  robots: "ok" | "missing" | "blocks_everything";
  /** Pages listed in the sitemap, or null when no sitemap was found. */
  sitemapPages: number | null;
}

export interface Contact {
  emails: { email: string; source: string }[];
  phones: string[];
  /** A person named as owner or founder in the site's own structured data. */
  owner: string | null;
}

export interface AuditContext {
  city: string;
  niche: string;
  now: Date;
}

export interface SiteInput {
  home: FetchedPage;
  /** Contact, about and service pages, when the home page links to them. */
  others: FetchedPage[];
  /** robots.txt as text, or null when it is missing. */
  robotsTxt: string | null;
  /** How many pages the sitemap lists, or null when none was found. */
  sitemapPages: number | null;
}

/* ------------------------------------------------------------------ reading HTML */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", rsquo: "'", lsquo: "'", ndash: "-", mdash: "-", reg: "", trade: "" };

export function decode(text: string): string {
  return text
    .replace(/&#x([0-9a-f]{2,5});/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d{2,6});/g, (_m, n: string) => String.fromCharCode(Number(n)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
}

/** The words a visitor can read: no scripts, styles or tags. */
export function visibleText(html: string): string {
  return decode(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

const tags = (html: string, name: string): string[] => html.match(new RegExp(`<${name}\\b[^>]*>`, "gi")) ?? [];

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? "").trim() : null;
}

function meta(html: string, key: string): string {
  for (const t of tags(html, "meta")) {
    if ((attr(t, "name") ?? attr(t, "property") ?? "").toLowerCase() === key) return (attr(t, "content") ?? "").replace(/\s+/g, " ").trim();
  }
  return "";
}

const inner = (html: string, name: string): string[] =>
  (html.match(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}>`, "gi")) ?? []).map((b) => visibleText(b)).filter(Boolean);

/** Every "@type" in the page's structured data, with the few fields worth reading. */
export function structuredData(html: string): { types: string[]; email: string | null; phone: string | null; owner: string | null; street: boolean } {
  const types: string[] = [];
  let email: string | null = null;
  let phone: string | null = null;
  let owner: string | null = null;
  let street = false;
  const walk = (node: unknown, depth: number): void => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) return void node.forEach((n) => walk(n, depth + 1));
    if (typeof node !== "object") return;
    const o = node as Record<string, unknown>;
    const t = o["@type"];
    (Array.isArray(t) ? t : [t]).forEach((x) => typeof x === "string" && types.indexOf(x) === -1 && types.push(x));
    if (typeof o.email === "string" && !email) email = o.email.replace(/^mailto:/i, "").trim().toLowerCase();
    if (typeof o.telephone === "string" && !phone) phone = o.telephone.trim();
    if (typeof o.streetAddress === "string" && o.streetAddress.trim()) street = true;
    const person = (o.founder ?? o.owner) as unknown;
    const named = Array.isArray(person) ? person[0] : person;
    if (!owner && named && typeof named === "object" && typeof (named as Record<string, unknown>).name === "string") owner = String((named as Record<string, unknown>).name).trim();
    if (!owner && typeof named === "string" && named.trim()) owner = named.trim();
    Object.keys(o).forEach((k) => typeof o[k] === "object" && walk(o[k], depth + 1));
  };
  const blocks = html.match(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) ?? [];
  blocks.forEach((b) => {
    try {
      walk(JSON.parse(b.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, "").trim()), 0);
    } catch {
      // Broken structured data is simply not read.
    }
  });
  return { types, email, phone, owner, street };
}

const LOCAL_TYPE = /(LocalBusiness|Contractor|Plumber|Electrician|HVACBusiness|Locksmith|MovingCompany|HousePainter|HomeAndConstructionBusiness|ProfessionalService|Store|Dentist|Attorney|LegalService|AutoRepair|Restaurant|MedicalBusiness|RealEstateAgent)$/;

/* ------------------------------------------------------------------ platform and age */

/** When a WordPress version came out, by its first two numbers. */
export function wordpressYear(version: string): number | null {
  const m = /^(\d+)\.(\d+)/.exec(version);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major <= 3) return 2014;
  if (major === 4) return minor <= 0 ? 2014 : minor <= 4 ? 2015 : minor <= 7 ? 2016 : 2017;
  if (major === 5) return minor === 0 ? 2018 : minor <= 3 ? 2019 : minor <= 6 ? 2020 : minor <= 8 ? 2021 : 2022;
  if (major === 6) return minor <= 1 ? 2022 : minor <= 4 ? 2023 : minor <= 7 ? 2024 : minor === 8 ? 2025 : null;
  return null;
}

export function detectPlatform(html: string): { platform: string | null; version: string | null; builder: string | null } {
  const generators = tags(html, "meta")
    .filter((t) => (attr(t, "name") ?? "").toLowerCase() === "generator")
    .map((t) => attr(t, "content") ?? "");
  const gen = (re: RegExp) => generators.map((g) => re.exec(g)).filter(Boolean)[0] ?? null;
  const has = (re: RegExp) => re.test(html);
  let platform: string | null = null;
  let version: string | null = null;
  const wp = gen(/WordPress\s*([\d.]+)?/i);
  if (wp || has(/\/wp-(content|includes)\//i)) {
    platform = "WordPress";
    version = wp?.[1] ?? null;
  } else if (gen(/Wix\.com/i) || has(/static\.wixstatic\.com|wix-code|_wixCIDX/i)) platform = "Wix";
  else if (gen(/Squarespace/i) || has(/static1\.squarespace\.com|squarespace-cdn\.com/i)) platform = "Squarespace";
  else if (gen(/Weebly/i) || has(/cdn\d*\.editmysite\.com|weebly\.com\//i)) platform = "Weebly";
  else if (gen(/GoDaddy|Starfield/i) || has(/img1\.wsimg\.com/i)) platform = "GoDaddy Website Builder";
  else if (has(/cdn\.shopify\.com/i)) platform = "Shopify";
  else if (gen(/Webflow/i) || has(/data-wf-site=/i)) platform = "Webflow";
  else if (has(/multiscreensite\.com|dudaone|cdn-website\.com/i)) platform = "Duda";
  else if (gen(/Joomla/i)) platform = "Joomla";
  else if (gen(/Drupal/i) || has(/\/sites\/default\/files\//i)) platform = "Drupal";
  else if (has(/sites\.google\.com/i) && has(/goog-/i)) platform = "Google Sites";
  else if (has(/__NEXT_DATA__|\/_next\/static\//i)) platform = "Next.js";
  // Read from the class names a page builder leaves in the markup, not from the word alone.
  const builder = has(/class\s*=\s*["'][^"']*\belementor-(element|widget|section|kit|location)/i)
    ? "Elementor"
    : has(/class\s*=\s*["'][^"']*\bet_pb_/i)
      ? "Divi"
      : has(/class\s*=\s*["'][^"']*\b(vc_row|wpb_wrapper)\b/i)
        ? "WPBakery"
        : has(/class\s*=\s*["'][^"']*\bfl-builder\b/i)
          ? "Beaver Builder"
          : null;
  // These builders only run on WordPress, also where the site hides its WordPress paths.
  if (builder) {
    if (platform !== "WordPress") version = null;
    platform = "WordPress";
  }
  return { platform, version, builder };
}

function jqueryVersion(html: string): string | null {
  const m = /jquery[.\-/](\d+\.\d+(?:\.\d+)?)(?:\.min)?\.js|jquery(?:\.min)?\.js\?ver=(\d+\.\d+(?:\.\d+)?)|\/jquery\/(\d+\.\d+(?:\.\d+)?)\/jquery/i.exec(html);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

function bootstrapVersion(html: string): string | null {
  const m = /bootstrap[@/\-.](\d+\.\d+(?:\.\d+)?)|bootstrap(?:\.min)?\.(?:css|js)\?ver=(\d+\.\d+(?:\.\d+)?)/i.exec(html);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

/** The latest year the page's own copyright line names, or null. */
export function copyrightYear(text: string): number | null {
  let latest: number | null = null;
  const re = /(?:©|\(c\)|copyright)\s*(?:©|\(c\))?\s*(?:copyright\s*)?((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2}))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const y = Number(m[2] ?? m[1]);
    if (latest === null || y > latest) latest = y;
  }
  return latest;
}

function oldMarkup(html: string): string[] {
  const count = (re: RegExp) => (html.match(re) ?? []).length;
  const out: string[] = [];
  if (count(/<font\b/gi) >= 3) out.push(`${count(/<font\b/gi)} <font> tags`);
  if (count(/<center\b/gi) >= 1) out.push("<center> tags");
  if (count(/<marquee\b/gi) >= 1) out.push("a scrolling <marquee>");
  if (count(/<frameset\b|<frame\b/gi) >= 1) out.push("frames");
  if (/\.swf\b/i.test(html)) out.push("a Flash file");
  if (count(/<table\b/gi) >= 3 && count(/<td\b/gi) >= 15 && /\b(cellpadding|cellspacing|bgcolor)\s*=/i.test(html)) out.push("a layout built from tables");
  return out;
}

/* ------------------------------------------------------------------ contact */

const PHONE = /(?:\+?1[\s.-]?)?\(?\b[2-9]\d{2}\)?[\s.-]?\d{3}[\s.-]\d{4}\b/g;

export function phonesIn(html: string, text: string): string[] {
  const out: string[] = [];
  const add = (raw: string) => {
    const digits = raw.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
    if (digits.length !== 10) return;
    const pretty = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    if (out.indexOf(pretty) === -1) out.push(pretty);
  };
  (html.match(/href\s*=\s*["']tel:[^"']+/gi) ?? []).forEach((h) => add(h.replace(/^.*tel:/i, "")));
  (text.match(PHONE) ?? []).forEach(add);
  return out.slice(0, 4);
}

/** A form a visitor can write to the business with: not a search box, not a newsletter box. */
export function hasContactForm(html: string): boolean {
  const forms = html.match(/<form\b[\s\S]*?<\/form>/gi) ?? [];
  return forms.some((f) => {
    if (/role\s*=\s*["']search["']|type\s*=\s*["']search["']/i.test(f)) return false;
    const fields = (f.match(/<(input|textarea|select)\b[^>]*>/gi) ?? []).filter((i) => !/type\s*=\s*["'](hidden|submit|button)["']/i.test(i));
    return /<textarea\b/i.test(f) || fields.length >= 3;
  });
}

const SOCIAL: [string, RegExp][] = [
  ["Facebook", /facebook\.com\/(?!sharer|tr\b|plugins)[\w.-]+/i],
  ["Instagram", /instagram\.com\/[\w.-]+/i],
  ["YouTube", /youtube\.com\/(channel|c|user|@)[\w./-]*/i],
  ["LinkedIn", /linkedin\.com\/(company|in)\/[\w-]+/i],
  ["X", /(?:twitter|x)\.com\/(?!intent|share)[\w]+/i],
  ["TikTok", /tiktok\.com\/@[\w.-]+/i],
];

/**
 * Contact details the business publishes on its own pages, best first: an
 * address on its own domain, then a free-mail one. Where each was read is
 * kept, so the owner can check it.
 */
export function contactFrom(pages: FetchedPage[], domain: string): Contact {
  const emails: Contact["emails"] = [];
  const phones: string[] = [];
  let owner: string | null = null;
  pages.forEach((p) => {
    const data = structuredData(p.html);
    // An address behind a mailto link or in the structured data counts like one in the text.
    const mailtos = (p.html.match(/mailto:[^"'?\s>]+/gi) ?? []).map((m) => decodeURIComponent(m.slice(7))).join(" ");
    extractEmails(`${p.html} ${mailtos} ${data.email ?? ""}`, domain).forEach((email) => {
      if (!emails.some((e) => e.email === email)) emails.push({ email, source: p.finalUrl });
    });
    phonesIn(p.html, visibleText(p.html)).forEach((ph) => phones.indexOf(ph) === -1 && phones.push(ph));
    if (!owner && data.owner && data.owner.length <= 60) owner = data.owner;
  });
  const root = domain.replace(/^www\./, "");
  emails.sort((a, b) => Number(b.email.endsWith(`@${root}`)) - Number(a.email.endsWith(`@${root}`)));
  return { emails: emails.slice(0, 4), phones: phones.slice(0, 3), owner };
}

/* ------------------------------------------------------------------ the audit */

const GENERIC_TITLE = /^(home|homepage|welcome|index|untitled|my wordpress|just another wordpress site)( page)?$/i;
const words = (text: string) => (text.match(/[A-Za-z0-9'’-]{2,}/g) ?? []).length;
const quote = (s: string, max = 90) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function robotsState(robotsTxt: string | null): SiteFacts["robots"] {
  if (robotsTxt === null) return "missing";
  // The rules for every crawler ("*"): a bare "Disallow: /" there shuts the whole site.
  const lines = robotsTxt.split(/\r?\n/).map((l) => l.replace(/#.*$/, "").trim());
  let forAll = false;
  let blocks = false;
  let allows = false;
  lines.forEach((l) => {
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(l);
    if (!m) return;
    const key = m[1]!.toLowerCase();
    if (key === "user-agent") forAll = m[2]!.trim() === "*";
    else if (forAll && key === "disallow" && m[2]!.trim() === "/") blocks = true;
    else if (forAll && key === "allow" && m[2]!.trim() === "/") allows = true;
  });
  return blocks && !allows ? "blocks_everything" : "ok";
}

export function siteFacts(input: SiteInput): SiteFacts {
  const { home } = input;
  const html = home.html;
  const text = visibleText(html);
  const all = [home, ...input.others];
  const allHtml = all.map((p) => p.html).join("\n");
  const imgs = tags(html, "img").filter((t) => !/\b(width|height)\s*=\s*["']?1["']?\b/i.test(t));
  const host = (() => {
    try {
      return new URL(home.finalUrl).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  })();
  const paths: Record<string, true> = {};
  tags(html, "a").forEach((a) => {
    const href = attr(a, "href");
    if (!href || /^(#|mailto:|tel:|javascript:)/i.test(href)) return;
    try {
      const u = new URL(href, home.finalUrl);
      if (u.hostname.replace(/^www\./, "") !== host) return;
      const path = u.pathname.replace(/\/+$/, "") || "/";
      if (path !== "/" && !/\.(jpg|jpeg|png|gif|webp|pdf|svg|zip)$/i.test(path)) paths[path.toLowerCase()] = true;
    } catch {
      // A link that is not a URL is not a page.
    }
  });
  const data = structuredData(html);
  const { platform, version, builder } = detectPlatform(html);
  const scripts = (html.match(/<script\b/gi) ?? []).length;
  const robotsMeta = meta(html, "robots").toLowerCase();
  const analytics: string[] = [];
  if (/googletagmanager\.com\/gtag|google-analytics\.com|\bgtag\(/i.test(html)) analytics.push("Google Analytics");
  if (/googletagmanager\.com\/gtm/i.test(html)) analytics.push("Google Tag Manager");
  if (/connect\.facebook\.net/i.test(html)) analytics.push("Meta Pixel");
  const phones: string[] = [];
  all.forEach((p) => phonesIn(p.html, visibleText(p.html)).forEach((ph) => phones.indexOf(ph) === -1 && phones.push(ph)));

  return {
    finalUrl: home.finalUrl,
    https: home.finalUrl.toLowerCase().startsWith("https://"),
    title: decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim(),
    metaDescription: meta(html, "description"),
    h1: inner(html, "h1").slice(0, 5),
    wordCount: words(text),
    clientRendered: words(text) < 60 && scripts >= 5,
    images: imgs.length,
    imagesWithoutAlt: imgs.filter((t) => !(attr(t, "alt") ?? "").trim()).length,
    internalPages: Object.keys(paths).length,
    schemaTypes: data.types,
    hasLocalSchema: data.types.some((t) => LOCAL_TYPE.test(t)),
    canonical: tags(html, "link").some((l) => (attr(l, "rel") ?? "").toLowerCase() === "canonical"),
    noindex: robotsMeta.indexOf("noindex") !== -1,
    openGraph: !!meta(html, "og:title") || !!meta(html, "og:image"),
    viewport: tags(html, "meta").some((t) => (attr(t, "name") ?? "").toLowerCase() === "viewport"),
    analytics,
    platform: platform ? (version ? `${platform} ${version}` : platform) : null,
    builder,
    jquery: jqueryVersion(html),
    bootstrap: bootstrapVersion(html),
    copyrightYear: copyrightYear(text),
    oldMarkup: oldMarkup(html),
    webFonts: /fonts\.googleapis|fonts\.gstatic|use\.typekit|fonts\.bunny|@font-face|\.woff2?\b/i.test(html),
    slider: /revslider|rev_slider|flexslider|nivo-?slider|owl-carousel|bxslider|carousel-inner|slick-slider/i.test(html),
    phones: phones.slice(0, 3),
    tapToCall: /href\s*=\s*["']tel:/i.test(allHtml),
    contactForm: all.some((p) => hasContactForm(p.html)),
    reviews: /\b(reviews?|testimonials?|rated|stars?)\b|★/i.test(all.map((p) => visibleText(p.html)).join(" ")),
    social: SOCIAL.filter(([, re]) => re.test(allHtml)).map(([name]) => name),
    address: data.street || /\b\d{2,5}\s+[A-Za-z0-9.' ]{3,40}\s(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Hwy|Highway|Way|Ct|Court|Pkwy|Parkway|Cir|Circle|Trail|Trl)\b/.test(all.map((p) => visibleText(p.html)).join(" ")),
    lastModified: home.lastModified ?? null,
    robots: robotsState(input.robotsTxt),
    sitemapPages: input.sitemapPages,
  };
}

/**
 * The findings: what a web professional would write down after reading the
 * page source. Only what the source shows; nothing about how the page looks,
 * which is the screenshot's job.
 */
export function auditSite(input: SiteInput, ctx: AuditContext): { facts: SiteFacts; findings: Finding[] } {
  const f = siteFacts(input);
  const page = f.finalUrl;
  const out: Finding[] = [];
  const add = (id: string, area: Area, severity: 1 | 2 | 3, finding: string, evidence: string) => out.push({ id, area, severity, basis: "measured", finding, evidence, page });
  /** Something not found in the page source: worded as that, and never passed on as a fact about the site. */
  const missing = (id: string, area: Area, severity: 1 | 2 | 3, finding: string, evidence: string) => out.push({ id, area, severity, basis: "source", finding, evidence, page });
  const city = ctx.city.trim();
  const year = ctx.now.getUTCFullYear();
  const names = (hay: string) => !!city && hay.toLowerCase().indexOf(city.toLowerCase()) !== -1;

  // ---- technical
  if (!f.https) add("technical.no_https", "technical", 3, "The site does not load over HTTPS, so browsers mark it \"Not secure\"", page);
  if (f.noindex) add("seo.noindex", "seo", 3, "The home page tells Google not to list it (a \"noindex\" tag)", "meta robots contains noindex");
  if (f.robots === "blocks_everything") add("seo.robots_blocks", "seo", 3, "The site's robots.txt file blocks search engines from the whole site", "User-agent: * / Disallow: /");

  // ---- on-page SEO
  if (!f.title) add("seo.no_title", "seo", 3, "The home page has no title tag, the line Google shows as the blue link", "no <title>");
  else if (GENERIC_TITLE.test(f.title)) add("seo.generic_title", "seo", 3, `The home page title is just "${f.title}", which tells Google nothing about the business`, `title: "${f.title}"`);
  else {
    if (f.title.length < 20) add("seo.short_title", "seo", 2, `The home page title is only ${f.title.length} characters`, `title: "${f.title}"`);
    if (f.title.length > 65) add("seo.long_title", "seo", 1, `The home page title is ${f.title.length} characters, and Google cuts titles at about 60`, `title: "${quote(f.title)}"`);
    if (city && !names(f.title)) add("seo.title_no_city", "seo", 2, `The home page title does not mention ${city}`, `title: "${quote(f.title)}"`);
  }
  if (!f.metaDescription) add("seo.no_description", "seo", 2, "The home page has no meta description, so Google writes its own text under the link", "no meta description");
  else if (f.metaDescription.length < 50) add("seo.short_description", "seo", 1, `The home page meta description is only ${f.metaDescription.length} characters`, `description: "${f.metaDescription}"`);
  else if (f.metaDescription.length > 175) add("seo.long_description", "seo", 1, `The home page meta description is ${f.metaDescription.length} characters and gets cut off in Google`, `description: "${quote(f.metaDescription)}"`);

  if (!f.clientRendered) {
    if (f.h1.length === 0) missing("seo.no_h1", "seo", 2, "No main heading (H1) was found in the home page's source", "no <h1>");
    else {
      if (f.h1.length > 1) add("seo.many_h1", "seo", 1, `The home page has ${f.h1.length} main headings (H1) instead of one`, f.h1.map((h) => `"${quote(h, 50)}"`).join(", "));
      if (city && !names(f.h1.join(" ")) && !names(f.title)) add("seo.h1_no_city", "seo", 1, `Neither the title nor the main heading names ${city}`, `H1: "${quote(f.h1[0]!, 70)}"`);
    }
    if (f.wordCount < 250) missing("seo.thin_home", "seo", 2, `The home page's source holds only about ${f.wordCount} words of text for Google to read`, `${f.wordCount} words`);
    if (f.images >= 4 && f.imagesWithoutAlt / f.images >= 0.4) {
      add("seo.images_no_alt", "seo", f.imagesWithoutAlt / f.images >= 0.8 ? 2 : 1, `${f.imagesWithoutAlt} of the ${f.images} images on the home page have no description (alt text)`, `${f.imagesWithoutAlt}/${f.images} images without alt`);
    }
    if (f.internalPages <= 3) missing("seo.few_pages", "seo", 2, f.internalPages === 0 ? "The home page's source links to no other page of the site" : `The home page's source links to only ${f.internalPages} other ${f.internalPages === 1 ? "page" : "pages"} of the site`, `${f.internalPages} internal pages linked`);
  } else {
    add("seo.client_rendered", "seo", 2, `The page source holds almost no text (${f.wordCount} words): the content is drawn by JavaScript, which search engines read less reliably`, `${f.wordCount} words in the HTML`);
  }
  if (f.schemaTypes.length === 0) add("seo.no_schema", "seo", 2, "The home page has no business schema markup, the code that tells Google the name, address, phone and services", "no application/ld+json");
  else if (!f.hasLocalSchema) add("seo.no_local_schema", "seo", 1, "The site's schema markup does not describe it as a local business", `types: ${f.schemaTypes.slice(0, 5).join(", ")}`);
  if (!f.canonical) add("seo.no_canonical", "seo", 1, "The home page has no canonical tag", "no rel=canonical");
  if (!f.openGraph) add("seo.no_open_graph", "seo", 1, "The site has no sharing tags, so a link posted on Facebook or in a text shows no picture or title", "no og:title / og:image");
  if (f.robots === "missing") add("seo.no_robots", "seo", 1, "The site has no robots.txt file", "/robots.txt not found");
  if (f.sitemapPages === null) add("seo.no_sitemap", "seo", 1, "No sitemap was found, the file that lists the site's pages for Google", "no sitemap in robots.txt, /sitemap.xml, /sitemap_index.xml or /wp-sitemap.xml");
  else if (f.sitemapPages > 0 && f.sitemapPages <= 5) add("seo.small_sitemap", "seo", 1, `The sitemap lists only ${f.sitemapPages} ${f.sitemapPages === 1 ? "page" : "pages"}`, `${f.sitemapPages} URLs in the sitemap`);
  if (f.analytics.length === 0) missing("technical.no_analytics", "technical", 1, "No Google Analytics or Tag Manager code was found in the page, so visits are probably not being measured", "no gtag / GTM in the page source");

  // ---- design and age (from the source only)
  if (!f.viewport) add("design.no_viewport", "design", 3, "The site is not set up for phones: it has no mobile viewport tag, so a phone shows the desktop page shrunk down", "no meta viewport");
  if (f.copyrightYear !== null && f.copyrightYear <= year - 2) add("design.old_copyright", "design", 2, `The footer copyright still says ${f.copyrightYear}`, `© ${f.copyrightYear}`);
  if (f.oldMarkup.length) add("design.old_markup", "design", f.oldMarkup.length >= 2 ? 3 : 2, `The page is built with code from the 2000s: ${f.oldMarkup.join(", ")}`, f.oldMarkup.join("; "));
  const wp = /^WordPress (\d[\d.]*)$/.exec(f.platform ?? "");
  const wpYear = wp ? wordpressYear(wp[1]!) : null;
  if (wp && wpYear !== null && wpYear <= year - 2) add("technical.old_wordpress", "technical", 2, `The site runs WordPress ${wp[1]}, a version from ${wpYear}, so its core software has not been updated in about ${year - wpYear} years`, `generator: WordPress ${wp[1]}`);
  if (f.jquery && Number(f.jquery.split(".")[0]) < 3) add("technical.old_jquery", "technical", 1, `The site loads jQuery ${f.jquery}, a version line that ended in 2016`, `jquery ${f.jquery}`);
  if (f.bootstrap && Number(f.bootstrap.split(".")[0]) <= 3) add("design.old_bootstrap", "design", 1, `The layout uses Bootstrap ${f.bootstrap}, a framework version from 2013 to 2016`, `bootstrap ${f.bootstrap}`);
  if (f.slider) add("design.slider", "design", 1, "The page uses a rotating image slider, an older pattern that slows the first view", "slider script in the page");
  if (!f.webFonts && !f.clientRendered) missing("design.no_web_fonts", "design", 1, "The site loads no web font, so it shows in each device's default typeface", "no font files or font service in the page");
  if (f.lastModified) {
    const changed = new Date(f.lastModified);
    if (!Number.isNaN(changed.getTime()) && changed.getUTCFullYear() <= year - 2) {
      add("design.not_updated", "design", 2, `The home page file was last changed in ${changed.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}`, `Last-Modified: ${f.lastModified}`);
    }
  }

  // ---- getting enquiries
  if (!f.clientRendered) {
    if (f.phones.length === 0) missing("conversion.no_phone", "conversion", 2, "No phone number was found in the source of the home or contact page", "no phone number found");
    else if (!f.tapToCall) missing("conversion.no_tap_to_call", "conversion", 2, `The phone number ${f.phones[0]} was found as plain text with no tap-to-call link in the page source`, "no tel: link");
    if (!f.contactForm) missing("conversion.no_form", "conversion", 2, "No contact or quote form was found in the source of the home or contact page", "no form with a message field");
    if (!f.reviews) missing("conversion.no_reviews", "conversion", 1, "No reviews or testimonials were found in the pages read", "no review or testimonial wording");
    if (!f.address) missing("conversion.no_address", "conversion", 1, "No street address was found in the pages read", "no address found");
  }
  return { facts: f, findings: out };
}

/** Most serious first; within the same seriousness, in the order they were found. */
export function rankFindings(findings: Finding[]): Finding[] {
  return findings.map((f, i) => ({ f, i })).sort((a, b) => b.f.severity - a.f.severity || a.i - b.i).map((x) => x.f);
}
