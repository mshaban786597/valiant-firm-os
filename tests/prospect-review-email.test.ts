import { describe, expect, it } from "vitest";
import { BODY_WORDS, EMAIL_WRITER_SYSTEM, checkEmail, emailFacts, emailPrompt, reviewerNote, tidyEmail, type RawEmail } from "@/lib/team/email-writing";
import { reviewLine } from "@/lib/team/prospect-facts";
import { MAX_PROBLEMS, RESEARCHER_SYSTEM, checkDossier, dossierHeadline, outreachCategoryOf, problemAreas, ruleDossier, type RawDossier, type ResearchFacts } from "@/lib/team/research";

const facts: ResearchFacts = {
  business: { name: "Coastal Roofing Solutions", kind: "Roofing", city: "Tallahassee", state: "FL", website: "https://coastalroofing.com/" },
  ranking: [{ search: "roof repair", place: "Tallahassee, FL", position: 23, seenOn: "2026-12-01" }],
  platform: "WordPress 5.2",
  pageBuilder: null,
  pagesRead: ["https://coastalroofing.com/", "https://coastalroofing.com/contact/"],
  scores: { speedOnPhone: 36, speedOnDesktop: 71, googleSeoCheck: 83, accessibility: 70 },
  findings: [
    { id: "speed.mobile_slow", area: "speed", severity: 3, basis: "measured", finding: "In Google's speed test on a phone the home page scores 36 out of 100, and in that test it takes 7.1 seconds to show its main content", evidence: "PageSpeed mobile: performance 36/100, LCP 7.1s" },
    { id: "seo.title_no_city", area: "seo", severity: 2, basis: "measured", finding: "The home page title does not mention Tallahassee", evidence: 'title: "Coastal Roofing Solutions"' },
    { id: "design.old_copyright", area: "design", severity: 2, basis: "measured", finding: "The footer copyright still says 2019", evidence: "© 2019" },
    { id: "conversion.no_form", area: "conversion", severity: 2, basis: "source", finding: "No contact or quote form was found in the source of the home or contact page", evidence: "no form with a message field" },
    { id: "seo.no_canonical", area: "seo", severity: 1, basis: "measured", finding: "The home page has no canonical tag", evidence: "no rel=canonical" },
  ],
  contact: { emails: ["office@coastalroofing.com"], phones: ["(850) 555-0142"], contactForm: false, social: [] },
  siteText: { home: "Coastal Roofing Solutions. Family owned since 1998. Owner Shawn Kellogg started the company after twenty years on roofs.", about: "", services: "" },
  pictures: "desktop and phone",
};
const siteWords = facts.siteText.home;

const raw = (over: Partial<RawDossier> = {}): RawDossier => ({
  summary: "A family roofing company in Tallahassee that repairs and replaces shingle and metal roofs.",
  services: ["Roof repair", "Roof replacement"],
  service_area: "Tallahassee and Leon County",
  owner_name: "Shawn Kellogg",
  owner_quote: "Owner Shawn Kellogg started the company after twenty years on roofs",
  design: { verdict: "dated", looks_like: "A narrow fixed-width page with a small logo and a stock photo.", observations: [{ what: "The phone number is small grey text in the header", view: "phone", cost: "A visitor on a phone has to hunt for how to call" }] },
  problems: [
    { title: "The home page is slow on a phone", area: "speed", finding_ids: ["speed.mobile_slow"], why_it_costs_them: "People leave before the page shows", fix: "Compress the hero image" },
    { title: "The page looks ten years old", area: "design", finding_ids: [], why_it_costs_them: "It reads as a company that may have closed", fix: "Rebuild the home page" },
    { title: "There is no quote form", area: "conversion", finding_ids: ["conversion.no_form"], why_it_costs_them: "No way to ask for a quote after hours", fix: "Add a short form" },
    { title: "They rank on page three", area: "ranking", finding_ids: [], why_it_costs_them: "Few people look that far", fix: "Local SEO" },
    { title: "Invented problem", area: "seo", finding_ids: ["seo.made_up"], why_it_costs_them: "x", fix: "y" },
  ],
  strengths: ["The service list is clear"],
  offer: "speed fixes and a rebuilt home page",
  angle: "Google's speed test scores the home page 36 out of 100 on a phone",
  fit: "strong",
  fit_reason: "Slow, dated and ranking on page three",
  ...over,
});

describe("the Researcher's review: what is kept from Claude's answer", () => {
  it("keeps a problem only when it rests on a real finding, or is a design point seen in the pictures", () => {
    const d = checkDossier(raw(), facts, siteWords);
    expect(d.problems.map((p) => [p.title, p.basis])).toEqual([
      ["The home page is slow on a phone", "measured"],
      ["The page looks ten years old", "seen"],
      // Rests only on "not found in the source": kept for the owner to check, never used as a fact.
      ["There is no quote form", "unconfirmed"],
    ]);
    // A ranking problem with no finding behind it, and one pointing at a finding that does not exist, are dropped.
    expect(d.problems.some((p) => p.title === "They rank on page three" || p.title === "Invented problem")).toBe(false);
  });

  it("names an owner only when the site's own words name them", () => {
    expect(checkDossier(raw(), facts, siteWords).owner).toEqual({ name: "Shawn Kellogg", quote: "Owner Shawn Kellogg started the company after twenty years on roofs" });
    // A quote that is not on the site, a quote that does not hold the name, and a name that is not a name.
    expect(checkDossier(raw({ owner_quote: "Shawn Kellogg is the proud owner and founder" }), facts, siteWords).owner).toBeNull();
    expect(checkDossier(raw({ owner_name: "John Smith" }), facts, siteWords).owner).toBeNull();
    expect(checkDossier(raw({ owner_name: "", owner_quote: "" }), facts, siteWords).owner).toBeNull();
    expect(checkDossier(raw({ owner_name: "Family owned since 1998", owner_quote: "Family owned since 1998" }), facts, siteWords).owner).toBeNull();
  });

  it("judges the design only when there was a picture to judge", () => {
    const blind = checkDossier(raw(), { ...facts, pictures: "none" }, siteWords);
    expect(blind.design).toEqual({ verdict: "not_seen", looksLike: "", observations: [] });
    // Without pictures a design problem with no measured finding behind it cannot stand.
    expect(blind.problems.map((p) => p.title)).toEqual(["The home page is slow on a phone", "There is no quote form"]);
    expect(checkDossier(raw(), facts, siteWords).design).toMatchObject({ verdict: "dated", observations: [{ view: "phone" }] });
  });

  it("limits the list, removes dashes used as punctuation and tags the lead by problem area", () => {
    const many = raw({ problems: Array.from({ length: 12 }, (_, i) => ({ title: `Slow page ${i} — on a phone`, area: "speed" as const, finding_ids: ["speed.mobile_slow"], why_it_costs_them: "x", fix: "y" })) });
    const d = checkDossier(many, facts, siteWords);
    expect(d.problems).toHaveLength(MAX_PROBLEMS);
    expect(d.problems[0]!.title).toBe("Slow page 0, on a phone");
    expect(problemAreas(checkDossier(raw(), facts, siteWords))).toEqual(["Speed", "Design", "Getting enquiries"]);
    expect(dossierHeadline("Coastal Roofing Solutions", checkDossier(raw(), facts, siteWords))).toBe("Coastal Roofing Solutions: The home page is slow on a phone; design: dated");
  });

  it("without Claude lists only what was measured, judges no design and names nobody", () => {
    const d = ruleDossier(facts);
    expect(d.problems.map((p) => p.findingIds[0])).toEqual(["speed.mobile_slow", "seo.title_no_city", "design.old_copyright", "seo.no_canonical"]);
    expect(d.problems.every((p) => p.basis === "measured")).toBe(true);
    expect(d).toMatchObject({ owner: null, design: { verdict: "not_seen" }, fit: "strong", offer: 'local SEO for "roof repair"' });
    expect(outreachCategoryOf(d, facts)).toBe("weak_website");
    expect(outreachCategoryOf({ ...d, problems: [{ ...d.problems[0]!, area: "ranking" }] }, facts)).toBe("low_organic_rank");
    expect(outreachCategoryOf({ ...d, problems: [] }, { ...facts, ranking: [] })).toBe("manual");
  });

  it("is told to check anything not found in the source against the pictures, and to tie speed numbers to Google's test", () => {
    expect(RESEARCHER_SYSTEM).toContain("in Google's test");
    expect(RESEARCHER_SYSTEM.toLowerCase()).toContain("picture");
  });

  it("gives the Assistant a few lines per review, without what could not be confirmed", () => {
    const dossier = checkDossier(raw(), facts, siteWords);
    const output = { leadId: "l1", business: "Coastal Roofing Solutions", dossier, scores: facts.scores, contact: { emails: [{ email: "office@coastalroofing.com", source: "https://coastalroofing.com/contact/" }], phones: [], owner: null, contactForm: false, social: [] } };
    expect(reviewLine(output, new Date("2026-12-07T09:00:00Z"))).toEqual({
      leadId: "l1",
      business: "Coastal Roofing Solutions",
      reviewedOn: "2026-12-07",
      design: "Dated",
      speedOnPhone: 36,
      mainProblems: ["The home page is slow on a phone", "The page looks ten years old"],
      emailFound: true,
    });
    expect(reviewLine({ leadId: "l1", skipped: "site unreachable" }, new Date())).toBeNull();
    expect(reviewLine(null, new Date())).toBeNull();
  });
});

const dossier = checkDossier(raw(), facts, siteWords);
const efacts = emailFacts({
  business: facts.business,
  dossier,
  findings: facts.findings,
  ranking: [{ search: "roof repair", place: "Tallahassee, FL", position: 23 }],
  scores: { speedOnPhone: 36, googleSeoCheck: 83 },
  sender: { company: "Valiant Firm", does: "local SEO, website rebuilds and speed fixes for local service businesses" },
  bookingLink: null,
});

const GOOD_BODY = `Hi Shawn,

Google's speed test scores your home page 36 out of 100 on a phone, and in that test the main content takes 7.1 seconds to show.

For a roofer that matters more than it sounds. Someone with a leak is searching on a phone, and a page that sits blank that long gets closed before your number shows. The page also looks like it was built some years ago, which makes people wonder if the company is still taking jobs, even though your service list is clear and easy to follow.

I work at Valiant Firm. We do local SEO, website rebuilds and speed fixes for local service businesses like yours.

I wrote down exactly what I would change on the home page to make it load faster, in plain words. It is free and it is yours to use with whoever looks after the site.

Want me to send it over?`;

const good = (over: Partial<RawEmail> = {}): RawEmail => ({
  subject: "Your home page on a phone",
  body: GOOD_BODY,
  follow_up_1: "One more thing from the same look at coastalroofing.com: for roof repair in Tallahassee you show at position 23 in Google, which is the third page. The write-up covers what I would change for that too, if you would like it.",
  follow_up_2: "Last note from me, Shawn. The write-up for the Coastal Roofing home page is still here if it is ever useful. I will not write again.",
  problems_used: ["p1", "p2"],
  why_this_angle: "The speed score is the most checkable thing on the site and it costs calls from phones.",
  ...over,
});

describe("the Email Writer: the facts it is given", () => {
  it("greets the owner by first name only when the site named them, and the business otherwise", () => {
    expect(efacts.greeting).toBe("Hi Shawn,");
    expect(emailFacts({ ...{ business: facts.business, findings: facts.findings, ranking: [], scores: { speedOnPhone: 36, googleSeoCheck: 83 }, sender: efacts.sender, bookingLink: null }, dossier: { ...dossier, owner: null } }).greeting).toBe("Hi Coastal Roofing Solutions team,");
  });

  it("is never told about a problem that could not be confirmed, and gets only measured lines under each", () => {
    expect(efacts.review.problems.map((p) => p.title)).toEqual(["The home page is slow on a phone", "The page looks ten years old"]);
    expect(JSON.stringify(efacts)).not.toContain("quote form");
    expect(efacts.review.problems[0]!.measured).toEqual([facts.findings[0]!.finding]);
    expect(efacts.review.problems[1]!.measured).toEqual([]);
    expect(emailPrompt(efacts)).toContain("36");
    expect(emailPrompt(efacts, ["No exclamation marks."])).toContain("No exclamation marks.");
  });

  it("is told to write as an experienced copywriter, to promise nothing and to send nothing", () => {
    expect(EMAIL_WRITER_SYSTEM).toContain("ten years");
    expect(EMAIL_WRITER_SYSTEM).toContain("Never promise or imply a result");
    expect(EMAIL_WRITER_SYSTEM).toContain("Google's speed test");
  });
});

describe("the Email Writer: what a draft must pass before a person sees it", () => {
  it("passes an email that is specific, short, honest and ends on one question", () => {
    expect(checkEmail(good(), efacts)).toEqual([]);
  });

  it("refuses a number that is not in the review", () => {
    const invented = good({ body: GOOD_BODY.replace("For a roofer that matters more than it sounds.", "Studies show 53 percent of visitors leave after that.") });
    expect(checkEmail(invented, efacts).join(" ")).toContain("These numbers are not in the review: 53");
    // The review's own numbers, and small counts, are fine.
    expect(checkEmail(good({ body: GOOD_BODY.replace("Want me to send it over?", "It takes 10 minutes to read. Want me to send it over?") }), efacts)).toEqual([]);
  });

  it("refuses the phrases and marks of a mass email", () => {
    const failed = (over: Partial<RawEmail>) => checkEmail(good(over), efacts).join(" | ");
    expect(failed({ body: GOOD_BODY.replace("Hi Shawn,", "Hi Shawn,\n\nI hope this finds you well.") })).toContain('Do not use the phrase "hope this finds you"');
    expect(failed({ body: GOOD_BODY.replace("Want me to send it over?", "Want me to send it over!") })).toContain("No exclamation marks.");
    expect(failed({ body: GOOD_BODY.replace("on a phone, and", "on a phone — and") })).toContain("No dashes");
    expect(failed({ body: GOOD_BODY.replace("Shawn", "[First Name]") })).toContain("placeholder");
    expect(failed({ body: `${GOOD_BODY}\nSee https://valiantfirm.com/audit` })).toContain("No links");
    expect(failed({ subject: "Re: your website" })).toContain('must not start with "Re:"');
    expect(failed({ subject: "Is your website slow?" })).toContain("question mark");
    expect(failed({ body: GOOD_BODY.replace("Want me to send it over?", "Let me know.") })).toContain("must end on one question");
    expect(failed({ body: "Hi Shawn,\n\nYour site is slow. Want a write-up?" })).toContain(`it must be 80 to 150`);
    expect(failed({ body: GOOD_BODY.replace("Hi Shawn,", "Hello there,") })).toContain("must start with the greeting exactly as given");
    expect(failed({ problems_used: [] })).toContain("problems_used");
    expect(failed({ follow_up_2: "Bye." })).toContain("follow_up_2 is 1 words");
    expect(BODY_WORDS.min).toBeLessThan(BODY_WORDS.max);
  });

  it("refuses a number the writer was not given, even a true one, and an email that could have been sent to anyone", () => {
    // The footer year is on the site, but it is not among the problems the writer was given: it may not be used.
    expect(checkEmail(good({ follow_up_1: "One more thing from the same look at coastalroofing.com: the footer still says 2019. It is a small detail, but careful customers notice it. The write-up covers that too, if you would like it." }), efacts).join(" ")).toContain("These numbers are not in the review: 2019");
    const anyone = good({
      follow_up_1: "One more thing from the same look at your site: in Google you show at position 23 for your main search, which is the third page. The write-up covers what I would change for that too, if you would like it.",
      follow_up_2: "Last note from me, Shawn. The write-up for the home page is still here if it is ever useful. I will not write again after this one.",
    });
    expect(checkEmail(anyone, efacts)).toEqual(["The email does not mention the business or its city anywhere: it reads as if it could be sent to anyone."]);
  });

  it("allows a link only when it is the agency's booking link, written exactly", () => {
    const withLink = { ...efacts, bookingLink: "https://cal.com/valiant/15" };
    expect(checkEmail(good({ body: `${GOOD_BODY}\nhttps://cal.com/valiant/15` }), withLink)).toEqual([]);
    expect(checkEmail(good({ body: `${GOOD_BODY}\nhttps://bit.ly/abc` }), withLink).join(" ")).toContain("The only link allowed is the booking link");
    expect(checkEmail(good({ body: `${GOOD_BODY}\nhttps://cal.com/valiant/15` }), efacts).join(" ")).toContain("No links: no booking link was given.");
  });

  it("tidies a passed draft: no signature the model added anyway, no stray blank lines", () => {
    const tidy = tidyEmail(good({ subject: "  Your home page   on a phone ", body: `${GOOD_BODY}\n\n\n\nBest,\nAlex`, follow_up_1: "One more point.  \n\n\n\nThanks" }));
    expect(tidy.subject).toBe("Your home page on a phone");
    expect(tidy.body.endsWith("Want me to send it over?")).toBe(true);
    expect(tidy.followUps[0]).toBe("One more point.");
  });
});

describe("the note above a draft, for the person who approves it", () => {
  it("says who wrote it, what it rests on, how old the Google position is, and that nothing is sent", () => {
    const note = reviewerNote({
      business: "Coastal Roofing Solutions",
      website: "https://coastalroofing.com/",
      reviewedOn: "2026-12-07",
      why: "The speed score is the most checkable thing on the site.",
      used: [{ title: "The home page is slow on a phone", measured: [facts.findings[0]!.finding] }],
      writer: "claude",
      ranking: [{ search: "roof repair", position: 23, seenOn: "2026-12-01" }, { search: "roofer", position: null, seenOn: "2026-12-01" }],
    });
    expect(note).toContain("Written by the Email Writer from the Researcher's review of https://coastalroofing.com/ (2026-12-07).");
    expect(note).toContain("- The home page is slow on a phone");
    expect(note).toContain("    measured: In Google's speed test on a phone the home page scores 36 out of 100");
    expect(note).toContain('Google position 23 for "roof repair" was seen on 2026-12-01.');
    expect(note).not.toContain('"roofer"');
    expect(note.endsWith("Check these against the site before you approve. Nothing is sent until you do.")).toBe(true);
    expect(reviewerNote({ business: "x", website: "https://x.com/", reviewedOn: "2026-12-07", why: "", used: [], writer: "template", templateReason: "Claude is not connected" })).toContain("Written from the plain template, because Claude is not connected.");
  });
});
