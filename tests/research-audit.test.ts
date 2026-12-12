import { describe, expect, it } from "vitest";
import { nextPages, publicUrl, sitemapCount } from "@/lib/research/crawl";
import { parsePsi, psiFindings, type PsiResult } from "@/lib/research/psi";
import { auditSite, contactFrom, copyrightYear, detectPlatform, rankFindings, wordpressYear, type FetchedPage, type Finding } from "@/lib/research/site-audit";

const now = new Date("2026-12-07T09:00:00Z");
const page = (url: string, html: string, extra: Partial<FetchedPage> = {}): FetchedPage => ({ url, finalUrl: url, html, responseMs: 300, ...extra });
const ids = (findings: Finding[]) => findings.map((f) => f.id);

const OLD_SITE = `<!doctype html><html><head>
<title>Home</title>
<meta name="generator" content="WordPress 4.9.8">
<script src="/wp-includes/js/jquery/jquery.js?ver=1.12.4"></script>
</head><body>
<table width="100%"><tr><td><font face="Arial">Welcome to Acme Roofing</font></td></tr></table>
<center><marquee>Call today</marquee></center>
<p>${"We fix roofs. ".repeat(120)}</p>
<img src="a.jpg"><img src="b.jpg"><img src="c.jpg"><img src="d.jpg">
<p>Call us on (850) 555-0142 or write to office@acmeroofing.com</p>
<p>&copy; 2017 Acme Roofing</p>
</body></html>`;

const GOOD_SITE = `<!doctype html><html lang="en"><head>
<title>Roof Repair in Tallahassee | Acme Roofing Company</title>
<meta name="description" content="Acme Roofing repairs and replaces roofs across Tallahassee and Leon County. Licensed, insured, and on site within a day for leaks.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="https://acmeroofing.com/">
<meta property="og:title" content="Acme Roofing"><meta property="og:image" content="https://acmeroofing.com/roof.jpg">
<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">
<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC123"></script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"RoofingContractor","name":"Acme Roofing","telephone":"+1-850-555-0142","email":"office@acmeroofing.com","founder":{"@type":"Person","name":"Shawn Kellogg"},"address":{"@type":"PostalAddress","streetAddress":"12 Main Street","addressLocality":"Tallahassee"}}</script>
</head><body>
<h1>Roof repair in Tallahassee</h1>
<p>${"Our crew repairs shingle and metal roofs for homes in Tallahassee. ".repeat(40)}</p>
<a href="/about-us/">About</a> <a href="/services/roof-repair/">Roof repair</a> <a href="/contact/">Contact</a> <a href="/reviews/">Reviews</a> <a href="/gallery/">Gallery</a>
<a href="tel:+18505550142">(850) 555-0142</a>
<p>12 Main Street, Tallahassee, FL 32301</p>
<h2>What our customers say</h2><p>Five star reviews from homeowners. Testimonials below.</p>
<form action="/send"><input name="name"><textarea name="message"></textarea><button>Send</button></form>
<p>&copy; 2026 Acme Roofing</p>
</body></html>`;

describe("reading a prospect's website from its source", () => {
  it("writes down what a dated, neglected site shows, and marks each as measured", () => {
    const { facts, findings } = auditSite({ home: page("http://acmeroofing.com/", OLD_SITE), others: [], robotsTxt: null, sitemapPages: null }, { city: "Tallahassee", niche: "Roofing", now });
    expect(facts.platform).toBe("WordPress 4.9.8");
    expect(facts.copyrightYear).toBe(2017);
    expect(ids(findings)).toEqual(expect.arrayContaining(["technical.no_https", "seo.generic_title", "seo.no_description", "seo.no_schema", "design.no_viewport", "design.old_copyright", "design.old_markup", "technical.old_wordpress", "technical.old_jquery", "seo.no_sitemap", "seo.no_robots"]));
    const byId = (id: string) => findings.find((f) => f.id === id)!;
    expect(byId("seo.generic_title").finding).toContain('"Home"');
    expect(byId("design.old_copyright").finding).toBe("The footer copyright still says 2017");
    expect(byId("technical.old_wordpress").finding).toContain("a version from 2017");
    expect(byId("design.no_viewport")).toMatchObject({ severity: 3, basis: "measured" });
    // Most serious first.
    expect(rankFindings(findings)[0]!.severity).toBe(3);
  });

  it("marks what was only not found in the source as something to check, never as a fact about the site", () => {
    const { findings } = auditSite({ home: page("http://acmeroofing.com/", OLD_SITE), others: [], robotsTxt: null, sitemapPages: null }, { city: "Tallahassee", niche: "Roofing", now });
    const source = findings.filter((f) => f.basis === "source");
    expect(ids(source)).toEqual(expect.arrayContaining(["seo.no_h1", "seo.few_pages", "conversion.no_form", "conversion.no_tap_to_call", "technical.no_analytics"]));
    // Nothing "not found" is ever stored as measured.
    for (const id of ["seo.no_h1", "seo.thin_home", "seo.few_pages", "technical.no_analytics", "design.no_web_fonts", "conversion.no_phone", "conversion.no_tap_to_call", "conversion.no_form", "conversion.no_reviews", "conversion.no_address"]) {
      expect(findings.find((f) => f.id === id)?.basis ?? "source").toBe("source");
    }
  });

  it("finds little wrong with a well-built site", () => {
    const { facts, findings } = auditSite({ home: page("https://acmeroofing.com/", GOOD_SITE), others: [], robotsTxt: "User-agent: *\nAllow: /\nSitemap: https://acmeroofing.com/sitemap.xml", sitemapPages: 24 }, { city: "Tallahassee", niche: "Roofing", now });
    expect(facts).toMatchObject({ https: true, viewport: true, canonical: true, openGraph: true, hasLocalSchema: true, tapToCall: true, contactForm: true, webFonts: true, robots: "ok", sitemapPages: 24 });
    expect(findings.filter((f) => f.severity === 3)).toEqual([]);
    expect(ids(findings)).not.toEqual(expect.arrayContaining(["seo.title_no_city"]));
    expect(ids(findings)).not.toEqual(expect.arrayContaining(["conversion.no_form"]));
  });

  it("does not report missing text on a page that is drawn by JavaScript", () => {
    const shell = `<html><head><title>Sunshine Fence Company of Ocala Florida</title><meta name="viewport" content="width=device-width"></head><body><div id="root"></div>${'<script src="/_next/static/chunk.js"></script>'.repeat(6)}</body></html>`;
    const { facts, findings } = auditSite({ home: page("https://sunshinefence.com/", shell), others: [], robotsTxt: "User-agent: *\nAllow: /", sitemapPages: 10 }, { city: "Ocala", niche: "Fencing", now });
    expect(facts.clientRendered).toBe(true);
    expect(ids(findings)).toContain("seo.client_rendered");
    for (const id of ["seo.no_h1", "seo.thin_home", "conversion.no_phone", "conversion.no_form", "conversion.no_reviews"]) expect(ids(findings)).not.toContain(id);
  });

  it("flags a site that blocks search engines or asks not to be listed", () => {
    const hidden = GOOD_SITE.replace("<link rel=\"canonical\"", '<meta name="robots" content="noindex, nofollow"><link rel="canonical"');
    const { findings } = auditSite({ home: page("https://acmeroofing.com/", hidden), others: [], robotsTxt: "User-agent: *\nDisallow: /", sitemapPages: 3 }, { city: "Tallahassee", niche: "Roofing", now });
    expect(ids(findings)).toEqual(expect.arrayContaining(["seo.noindex", "seo.robots_blocks", "seo.small_sitemap"]));
  });
});

describe("what a site is built with", () => {
  it("names the platform from what the page loads, and a builder only from its own class names", () => {
    expect(detectPlatform('<meta name="generator" content="WordPress 6.4.2"><div class="elementor-element elementor-widget">x</div>')).toEqual({ platform: "WordPress", version: "6.4.2", builder: "Elementor" });
    expect(detectPlatform('<img src="https://static.wixstatic.com/media/a.jpg">')).toMatchObject({ platform: "Wix", builder: null });
    expect(detectPlatform('<link href="https://static1.squarespace.com/x.css">')).toMatchObject({ platform: "Squarespace" });
    // The word alone is not the builder: a Wix page that mentions Elementor in its text stays Wix.
    expect(detectPlatform('<img src="https://static.wixstatic.com/a.jpg"><p>We moved from Elementor last year</p>')).toEqual({ platform: "Wix", version: null, builder: null });
    // A WordPress-only builder means WordPress, also where the site hides its WordPress paths.
    expect(detectPlatform('<div class="et_pb_section et_pb_row">x</div>')).toEqual({ platform: "WordPress", version: null, builder: "Divi" });
    expect(detectPlatform("<p>plain page</p>")).toEqual({ platform: null, version: null, builder: null });
  });

  it("dates a WordPress version and reads the newest copyright year", () => {
    expect(wordpressYear("4.9.8")).toBe(2017);
    expect(wordpressYear("5.8")).toBe(2021);
    expect(wordpressYear("6.4.2")).toBe(2023);
    expect(wordpressYear("not a version")).toBeNull();
    expect(copyrightYear("© 2017 Acme")).toBe(2017);
    expect(copyrightYear("Copyright 2012-2019 Acme Roofing")).toBe(2019);
    expect(copyrightYear("No year here")).toBeNull();
  });
});

describe("contact details a site publishes", () => {
  it("takes addresses and phone numbers the site itself shows, and the owner only from its structured data", () => {
    const contact = contactFrom([page("https://acmeroofing.com/", GOOD_SITE), page("https://acmeroofing.com/contact/", '<a href="mailto:Shawn@AcmeRoofing.com?subject=Quote">Email Shawn</a>')], "acmeroofing.com");
    expect(contact.emails.map((e) => e.email)).toEqual(expect.arrayContaining(["office@acmeroofing.com", "shawn@acmeroofing.com"]));
    expect(contact.emails.find((e) => e.email === "shawn@acmeroofing.com")!.source).toBe("https://acmeroofing.com/contact/");
    expect(contact.phones.length).toBeGreaterThan(0);
    expect(contact.owner).toBe("Shawn Kellogg");
  });

  it("finds nothing where nothing is published, and skips addresses that are not a person's inbox", () => {
    const junk = '<img src="hero@2x.png"><p>wixpress error: 605a7baede844d278b89dc95ae0a9123@sentry-next.wixpress.com</p><p>example@example.com</p>';
    expect(contactFrom([page("https://plain.com/", junk)], "plain.com")).toMatchObject({ emails: [], owner: null });
  });
});

describe("which pages are read after the home page", () => {
  it("accepts a public website and refuses this machine, a private network and a bare address", () => {
    expect(publicUrl("acmeroofing.com")?.href).toBe("https://acmeroofing.com/");
    expect(publicUrl("http://www.acmeroofing.com/page")?.hostname).toBe("www.acmeroofing.com");
    for (const bad of ["localhost", "http://localhost:3000", "http://192.168.1.10", "http://10.0.0.5/admin", "http://[::1]/", "intranet", "printer.local", "ftp://acmeroofing.com", ""]) expect(publicUrl(bad)).toBeNull();
  });

  it("picks one contact, one about and one services page on the same site", () => {
    const home = `<a href="/">Home</a><a href="/contact-us/">Contact</a><a href="/contact-us/#form">Form</a><a href="https://www.acmeroofing.com/about/">About</a><a href="/services/roof-repair">Repair</a>
      <a href="https://facebook.com/acme/about">Facebook</a><a href="mailto:a@b.com">Mail</a><a href="tel:123">Call</a><a href="/brochure-about.pdf">PDF</a>`;
    const next = nextPages(home, "https://acmeroofing.com/");
    expect(next).toEqual(expect.arrayContaining(["https://acmeroofing.com/contact-us/", "https://www.acmeroofing.com/about/"]));
    expect(next.some((u) => u.includes("facebook"))).toBe(false);
    expect(next.some((u) => u.endsWith(".pdf"))).toBe(false);
    expect(next.length).toBeLessThanOrEqual(3);
    expect(nextPages(home, "not a url")).toEqual([]);
  });

  it("counts the pages a sitemap lists", () => {
    expect(sitemapCount("<urlset><url><loc>https://a.com/</loc></url><url><LOC>https://a.com/b</LOC></url></urlset>")).toBe(2);
    expect(sitemapCount("")).toBe(0);
  });
});

const lighthouse = (performance: number, seo: number, lcpMs = 7100) => ({
  lighthouseResult: {
    categories: {
      performance: { score: performance },
      seo: { score: seo, auditRefs: [{ id: "meta-description" }, { id: "document-title" }, { id: "hreflang" }] },
      accessibility: { score: 0.71, auditRefs: [{ id: "color-contrast" }] },
      "best-practices": { score: 0.96, auditRefs: [] },
    },
    audits: {
      "meta-description": { id: "meta-description", title: "Document does not have a meta description", score: 0 },
      "document-title": { id: "document-title", title: "Document has a `<title>` element", score: 1 },
      hreflang: { id: "hreflang", title: "hreflang", score: null, scoreDisplayMode: "notApplicable" },
      "color-contrast": { id: "color-contrast", title: "Background and foreground colors do not have a sufficient contrast ratio", score: 0, displayValue: "12 elements" },
      "largest-contentful-paint": { id: "largest-contentful-paint", numericValue: lcpMs, score: 0.05 },
      "unused-javascript": { id: "unused-javascript", title: "Reduce unused JavaScript", score: 0, displayValue: "Est savings of 310 KiB", metricSavings: { LCP: 900 } },
      "cumulative-layout-shift": { id: "cumulative-layout-shift", numericValue: 0.02, score: 1 },
      "final-screenshot": { details: { data: "data:image/jpeg;base64,AAAA" } },
    },
    stackPacks: [{ title: "WordPress" }],
    fullPageScreenshot: { screenshot: { data: "data:image/webp;base64,BBBB", width: 412, height: 3000 } },
  },
});

describe("Google's page test", () => {
  it("reads the scores, the checks that fail and the pictures, and skips checks that do not apply", () => {
    const r = parsePsi(lighthouse(0.36, 0.83), "mobile");
    expect(r).toMatchObject({ ok: true, error: null, scores: { performance: 36, seo: 83, accessibility: 71, bestPractices: 96 }, stack: ["WordPress"], thumb: "data:image/jpeg;base64,AAAA", full: { width: 412, height: 3000 } });
    expect(r.failed.map((f) => f.id)).toEqual(["meta-description", "color-contrast"]);
    expect(r.failed[1]).toMatchObject({ category: "accessibility", detail: "12 elements" });
  });

  it("says why there is no result instead of inventing one", () => {
    expect(parsePsi({ error: { message: "Quota exceeded for quota metric 'Queries'" } }, "mobile")).toMatchObject({ ok: false, error: "Quota exceeded for quota metric 'Queries'", scores: { performance: null }, failed: [], full: null });
    expect(parsePsi(null, "desktop")).toMatchObject({ ok: false, strategy: "desktop", error: "Google returned no test result" });
  });

  it("words a slow page as what Google's test measured, not as what every visitor sees", () => {
    const mobile = parsePsi(lighthouse(0.36, 0.83), "mobile");
    const findings = psiFindings(mobile, null, "https://acmeroofing.com/");
    const slow = findings.find((f) => f.id === "speed.mobile_slow")!;
    expect(slow).toMatchObject({ area: "speed", severity: 3, basis: "measured" });
    expect(slow.finding).toMatch(/^In Google's speed test on a phone the home page scores 36 out of 100/);
    expect(findings.find((f) => f.id === "seo.lighthouse_score")!.finding).toBe("Google's own SEO check gives the home page 83 out of 100");
    expect(findings.map((f) => f.id)).toEqual(expect.arrayContaining(["lh.meta-description", "lh.color-contrast"]));
    expect(findings.every((f) => f.basis === "measured")).toBe(true);
    // Only what slows the page is listed as a cause of the slowness: a failed SEO or contrast check is reported once, as itself.
    const causes = findings.filter((f) => f.id.startsWith("speed.cause_"));
    expect(causes.map((f) => f.finding)).toEqual(["Google's test lists: Reduce unused JavaScript (Est savings of 310 KiB)"]);
  });

  it("gives no finding for a fast page or a test that did not run", () => {
    const fast = parsePsi(lighthouse(0.97, 0.98, 1800), "mobile");
    expect(psiFindings({ ...fast, failed: [] } as PsiResult, null, "https://a.com/").filter((f) => f.area === "speed")).toEqual([]);
    expect(psiFindings(null, null, "https://a.com/")).toEqual([]);
    expect(psiFindings(parsePsi(null, "mobile"), parsePsi(null, "desktop"), "https://a.com/")).toEqual([]);
  });
});
