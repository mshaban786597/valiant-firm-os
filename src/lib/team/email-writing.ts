import { z } from "zod";
import type { Dossier } from "@/lib/team/research";

/**
 * The Email Writer's craft, without a database: what it is given about one
 * prospect, how it is told to write, and the checks every email must pass
 * before a person sees it.
 *
 * It writes from the Researcher's review and nothing else. The checks are
 * code, not the model's word: every number in the email must be in the
 * review, no claim of results, no sales phrases, the right length, the
 * greeting it was given. An email that fails is written again once with the
 * reasons; if it fails again the plain template is used instead.
 */

export interface EmailFacts {
  business: { name: string; kind: string; city: string; state: string; website: string };
  /** The first line of the email, exactly. */
  greeting: string;
  sender: { company: string; does: string };
  /** A link to book a call, when the agency has one. */
  bookingLink: string | null;
  review: {
    whoTheyAre: string;
    services: string[];
    whereTheyRankInGoogle: { search: string; place: string; position: number | null }[];
    scores: { speedOnPhone: number | null; googleSeoCheck: number | null };
    howTheSiteLooks: { verdict: string; inOneLine: string; seenInThePictures: string[] };
    problems: { id: string; title: string; kind: string; whyItCostsThem: string; fix: string; measured: string[] }[];
    whatTheSiteDoesWell: string[];
    bestOpeningPoint: string;
    whatToOffer: string;
  };
}

export const emailSchema = z.object({
  subject: z.string(),
  body: z.string(),
  follow_up_1: z.string(),
  follow_up_2: z.string(),
  problems_used: z.array(z.string()),
  why_this_angle: z.string(),
});

export type RawEmail = z.infer<typeof emailSchema>;

export const BODY_WORDS = { min: 70, max: 165 };
export const FOLLOW_UP_WORDS = { min: 18, max: 75 };

export const EMAIL_WRITER_SYSTEM = `You are the Email Writer on a small marketing agency's team: a copywriter with ten years of writing first emails to owners of local service businesses (roofers, fence companies, plumbers), the kind of email a busy owner reads on a phone between jobs and answers. You have read thousands of cold emails and you know why most are deleted: they open with the sender, they flatter, they could have been sent to anyone, they promise results, they ask for too much.

You write ONE email, to ONE business, from the review of its website that you are given. If the email could be sent to a different business by changing the name, it is not good enough.

How you write:
- Line one is the greeting, exactly as given in "greeting".
- Open with the single most specific thing about THEIR site or THEIR Google position from the review, in a form the owner can check in ten seconds (the search and the position, the speed score, what the footer says, what happens on a phone). Not with who you are, not with a compliment, not with "I".
- Then one or two sentences on what that costs them, in their terms: calls, quote requests, being found by people who are ready to hire. Only what the review supports. No statistics about "most people" or "studies show".
- At most one more point from the review, if it adds something different. Three problems in one email is a lecture; one or two is a reason to reply.
- If the review lists something the site does well and it fits naturally, one honest clause about it shows you actually looked. Never invent praise.
- One sentence on who you are: the company in "sender" and what it does, in plain words.
- The offer is small and free: a short write-up of exactly what you would change, sent by email. Then ONE question that is easy to answer with a yes ("Want me to send it over?"). If "bookingLink" is given you may add it on its own line after the question; otherwise no links at all.
- No signature, no name at the end, no footer: the tool adds them.

Voice:
- A person writing to a person. Short sentences. Words a contractor uses. Contractions are fine.
- 80 to 150 words in the body. Short paragraphs with a blank line between them.
- No exclamation marks, no emoji, no bold, no bullet points, no ALL CAPS, no em dashes.
- Never: "I hope this finds you well", "I came across your website", "I noticed that", "quick question", "touch base", "reach out", "circle back", "leverage", "synergy", "skyrocket", "boost", "game-changer", "cutting-edge", "take your business to the next level", "in today's digital world", "as a business owner", "guarantee", "#1", "top of Google", "free audit", "no obligation", "just checking in", "following up", "bumping this".
- Never promise or imply a result, a ranking, more leads or more revenue. You may say what a fix is and what it is for.
- Every number you write must be in the review, written the same way. If you are not sure of a number, do not use one.
- Speed numbers are from Google's speed test, which uses a mid-range phone on a slow connection. Always attach them to the test ("Google's speed test scores it 36 out of 100", "in that test the main content takes 7.1 seconds to show"). Never write them as what every visitor sees.
- Never tell the business that something is missing from its site (a form, a phone number, reviews, a heading) unless a "measured" line under a problem says exactly that. The review cannot see everything on a page.
- How the site looks is your reading of pictures: write it as how it looks ("the site looks like it was built some years ago"), never as a fact about its age. Use it only when the verdict is dated or very dated, and be respectful: the owner may have paid for that site.

Subject line: 3 to 7 words, specific to this business, plain, lower-key than the email. No "Re:", no question marks, no numbers of problems ("5 issues"), nothing that sounds like an advert.

Follow-ups, sent in the same thread if there is no reply:
- follow_up_1 (a few days later): 30 to 60 words. It brings one NEW point from the review that the first email did not use, in one or two sentences, and repeats the offer in a few words. It does not say "following up" or refer to being ignored.
- follow_up_2 (a week after that): 20 to 45 words. A polite last note: the offer stands, and you will not write again. No guilt.
- Follow-ups have no greeting and no signature.

problems_used: the ids of the review's problems you used in the first email. why_this_angle: one sentence for the person who approves the email, saying why you opened with what you opened with.`;

export function emailPrompt(facts: EmailFacts, failed: string[] = []): string {
  const again = failed.length
    ? `\n\nYour last draft was not accepted. Write it again and fix every one of these:\n${failed.map((p) => `- ${p}`).join("\n")}`
    : "";
  return `Write the email for this business as JSON in the given shape.\n\n${JSON.stringify(facts, null, 1)}${again}`;
}

/** How the Researcher's review is handed to the writer: its conclusions, and under each problem the measured lines it rests on. */
export function emailFacts(input: {
  business: EmailFacts["business"];
  dossier: Dossier;
  findings: { id: string; finding: string; basis: "measured" | "source" }[];
  ranking: EmailFacts["review"]["whereTheyRankInGoogle"];
  scores: EmailFacts["review"]["scores"];
  sender: EmailFacts["sender"];
  bookingLink: string | null;
}): EmailFacts {
  const d = input.dossier;
  const first = d.owner?.name.split(" ")[0];
  return {
    business: input.business,
    greeting: first && /^[A-Z][a-z]+$/.test(first) ? `Hi ${first},` : `Hi ${input.business.name} team,`,
    sender: input.sender,
    bookingLink: input.bookingLink,
    review: {
      whoTheyAre: d.summary,
      services: d.services,
      whereTheyRankInGoogle: input.ranking,
      scores: input.scores,
      howTheSiteLooks: { verdict: d.design.verdict.replace("_", " "), inOneLine: d.design.looksLike, seenInThePictures: d.design.observations.map((o) => `${o.what} (${o.view}): ${o.cost}`) },
      // A problem that rests only on something "not found in the page source" is not told to the business: the site may have it.
      problems: d.problems
        .filter((p) => p.basis !== "unconfirmed")
        .map((p, i) => ({
          id: `p${i + 1}`,
          title: p.title,
          kind: p.area,
          whyItCostsThem: p.why,
          fix: p.fix,
          measured: p.findingIds.map((id) => input.findings.find((f) => f.id === id && f.basis === "measured")?.finding).filter((f): f is string => !!f),
        })),
      whatTheSiteDoesWell: d.strengths,
      bestOpeningPoint: d.angle,
      whatToOffer: d.offer,
    },
  };
}

/* ------------------------------------------------------------------ checks */

const BANNED = [
  "hope this finds you",
  "hope this email finds",
  "hope you're doing well",
  "hope you are doing well",
  "came across your",
  "stumbled upon",
  "quick question",
  "touch base",
  "reach out",
  "reaching out",
  "circle back",
  "leverage",
  "synergy",
  "skyrocket",
  "game-changer",
  "game changer",
  "cutting-edge",
  "cutting edge",
  "next level",
  "in today's",
  "as a business owner",
  "guarantee",
  "#1",
  "number one",
  "top of google",
  "first page of google",
  "free audit",
  "no obligation",
  "just checking in",
  "following up",
  "follow up on",
  "bumping this",
  "act now",
  "limited time",
  "double your",
  "triple your",
  "10x",
  "revolutionize",
  "dominate",
  "more leads",
  "more revenue",
  "increase your sales",
  "studies show",
  "research shows",
  "dear sir",
  "to whom it may concern",
];

const wordsIn = (s: string) => (s.trim().match(/\S+/g) ?? []).length;
const numbersIn = (s: string) => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,/g, "").replace(/\.$/, ""));

/** Numbers an email may use without their being in the review: the length of a call, small counts, "24 hours". */
const FREE_NUMBERS = ["1", "2", "3", "5", "10", "15", "20", "24", "30"];

/**
 * What is wrong with a draft, each as a sentence the writer can act on.
 * Empty when the email may go to a person for approval.
 */
export function checkEmail(raw: RawEmail, facts: EmailFacts): string[] {
  const out: string[] = [];
  const subject = raw.subject.trim();
  const body = raw.body.trim();
  const all = [subject, body, raw.follow_up_1, raw.follow_up_2].join("\n");
  const lower = all.toLowerCase();

  const subjectWords = wordsIn(subject);
  if (subjectWords < 2 || subjectWords > 9 || subject.length > 70) out.push(`The subject is ${subjectWords} words; it must be 3 to 7 short words.`);
  if (/^(re|fwd?)\s*:/i.test(subject)) out.push('The subject must not start with "Re:" or "Fwd:".');
  if (/[!?]/.test(subject)) out.push("The subject must not have a question mark or an exclamation mark.");
  if (subject.length > 3 && subject === subject.toUpperCase()) out.push("The subject must not be in capitals.");

  if (!body.startsWith(facts.greeting)) out.push(`The email must start with the greeting exactly as given: "${facts.greeting}"`);
  const bodyWords = wordsIn(body);
  if (bodyWords < BODY_WORDS.min || bodyWords > BODY_WORDS.max) out.push(`The body is ${bodyWords} words; it must be 80 to 150.`);
  if (/!/.test(all)) out.push("No exclamation marks.");
  if (/[–—]/.test(all)) out.push("No dashes used as punctuation (em or en dashes): use a comma or a full stop.");
  if (/\[[^\]]{0,40}\]|\{\{|<[a-z_ ]{2,30}>/i.test(all)) out.push("There is a placeholder left in the text (square brackets, curly brackets or angle brackets).");
  if (/^\s*[-*•]\s/m.test(body)) out.push("No bullet points: write sentences.");
  if (/\*\*|__/.test(all)) out.push("No bold or other formatting marks.");

  BANNED.filter((p) => lower.indexOf(p) !== -1).forEach((p) => out.push(`Do not use the phrase "${p}".`));

  const allowedLink = facts.bookingLink?.trim() ?? "";
  const links = all.match(/\bhttps?:\/\/\S+|\bwww\.\S+/gi) ?? [];
  if (links.some((l) => !allowedLink || l.replace(/[.,)]+$/, "") !== allowedLink)) out.push(allowedLink ? "The only link allowed is the booking link, written exactly as given." : "No links: no booking link was given.");

  if (!/\?/.test(body)) out.push("The email must end on one question that is easy to answer.");
  if ((body.match(/\?/g) ?? []).length > 2) out.push("Ask one question, not several.");

  // Every number must come from the review. This is what stops an invented statistic.
  const known = numbersIn(JSON.stringify(facts));
  const strange = numbersIn(all).filter((n, i, list) => known.indexOf(n) === -1 && FREE_NUMBERS.indexOf(n) === -1 && list.indexOf(n) === i);
  if (strange.length) out.push(`These numbers are not in the review: ${strange.join(", ")}. Use only numbers that are in the review, written the same way, or none.`);
  if (/%/.test(all) && JSON.stringify(facts).indexOf("%") === -1) out.push("No percentages: there are none in the review.");

  const ids = facts.review.problems.map((p) => p.id);
  const used = raw.problems_used.filter((id) => ids.indexOf(id) !== -1);
  if (ids.length > 0 && used.length === 0) out.push("problems_used must name at least one problem id from the review that the email is built on.");

  const name = facts.business.name.toLowerCase();
  const short = name.split(/\s+/)[0] ?? name;
  if (lower.indexOf(short) === -1 && lower.indexOf(facts.business.city.toLowerCase()) === -1) out.push("The email does not mention the business or its city anywhere: it reads as if it could be sent to anyone.");

  ([["follow_up_1", raw.follow_up_1], ["follow_up_2", raw.follow_up_2]] as const).forEach(([key, text]) => {
    const n = wordsIn(text);
    if (n < FOLLOW_UP_WORDS.min || n > FOLLOW_UP_WORDS.max) out.push(`${key} is ${n} words; it must be ${key === "follow_up_1" ? "30 to 60" : "20 to 45"}.`);
  });
  return out;
}

/** The checked draft, tidied: no stray spaces, no signature the model added anyway. */
export function tidyEmail(raw: RawEmail): { subject: string; body: string; followUps: [string, string] } {
  const text = (s: string) =>
    s
      .replace(/\r/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/\n+(best|regards|thanks|thank you|cheers|sincerely|kind regards|best regards)[,.]?\s*(\n.*)?$/i, "")
      .trim();
  return { subject: raw.subject.replace(/\s+/g, " ").trim(), body: text(raw.body), followUps: [text(raw.follow_up_1), text(raw.follow_up_2)] };
}

/** What the person approving the email reads above it: why this email, and what it rests on. */
export function reviewerNote(input: {
  business: string;
  website: string;
  reviewedOn: string;
  why: string;
  used: { title: string; measured: string[] }[];
  writer: "claude" | "template";
  templateReason?: string;
  /** When each Google position was seen: an old one should be looked up again before the email goes. */
  ranking?: { search: string; position: number | null; seenOn: string }[];
}): string {
  const lines = [
    input.writer === "claude"
      ? `Written by the Email Writer from the Researcher's review of ${input.website} (${input.reviewedOn}).`
      : `Written from the plain template, because ${input.templateReason ?? "the Email Writer was not available"}. Based on the Researcher's review of ${input.website} (${input.reviewedOn}).`,
  ];
  if (input.why) lines.push(`Why this opening: ${input.why}`);
  if (input.used.length) {
    lines.push("What it rests on:");
    input.used.forEach((u) => {
      lines.push(`- ${u.title}`);
      u.measured.slice(0, 3).forEach((m) => lines.push(`    measured: ${m}`));
    });
  }
  (input.ranking ?? [])
    .filter((r) => r.position !== null)
    .slice(0, 2)
    .forEach((r) => lines.push(`Google position ${r.position} for "${r.search}" was seen on ${r.seenOn}. Positions move: search it again if that is more than two weeks ago.`));
  lines.push("Check these against the site before you approve. Nothing is sent until you do.");
  return lines.join("\n");
}
