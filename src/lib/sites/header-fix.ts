/**
 * The one website fix the tool makes by itself: adding missing security
 * headers to a site's .htaccess. Pure text work, no judgement: the same input
 * always gives the same file, and applying it twice changes nothing.
 *
 * A Content-Security-Policy is never added here: a wrong one breaks a website,
 * so that one stays with a person.
 */

export const FIXABLE_HEADERS = {
  HSTS: { name: "Strict-Transport-Security", line: 'Header always set Strict-Transport-Security "max-age=2592000"', plain: "tells browsers to always use the secure (https) address" },
  "X-Content-Type-Options": { name: "X-Content-Type-Options", line: 'Header always set X-Content-Type-Options "nosniff"', plain: "stops browsers from guessing a file's type" },
  "X-Frame-Options": { name: "X-Frame-Options", line: 'Header always set X-Frame-Options "SAMEORIGIN"', plain: "stops other websites from showing this one inside a frame" },
} as const;
export type FixableHeader = keyof typeof FIXABLE_HEADERS;
const ORDER = Object.keys(FIXABLE_HEADERS) as FixableHeader[];

export const isFixableHeader = (h: unknown): h is FixableHeader => typeof h === "string" && h in FIXABLE_HEADERS;

/** The headers the security check found missing that the tool can add, read from the check's own words ("Missing HSTS; Missing X-Frame-Options"). */
export function missingFixable(detail: string | null | undefined): FixableHeader[] {
  const said = new Set([...(detail ?? "").matchAll(/Missing ([A-Za-z-]+)/g)].map((m) => m[1]!));
  return ORDER.filter((h) => said.has(h));
}

export const BLOCK_BEGIN = "# BEGIN Valiant Agency OS: security headers";
export const BLOCK_END = "# END Valiant Agency OS: security headers";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether the file already sets this header somewhere, on a line that is not a comment. */
const alreadySet = (text: string, header: FixableHeader): boolean =>
  new RegExp(`^[ \\t]*Header[ \\t]+(always[ \\t]+)?(set|append|add|merge)[ \\t]+"?${escape(FIXABLE_HEADERS[header].name)}"?[ \\t]`, "im").test(text);

/**
 * The file with the headers added in one marked block at its end. A header
 * the file already sets is left as it is. `added` is what this call put in;
 * when it is empty, `content` is the file unchanged.
 */
export function addHeaders(current: string | null, headers: FixableHeader[]): { content: string; added: FixableHeader[] } {
  const text = current ?? "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const begin = text.indexOf(BLOCK_BEGIN);
  const end = text.indexOf(BLOCK_END);
  const hasBlock = begin >= 0 && end > begin;
  const block = hasBlock ? text.slice(begin, end + BLOCK_END.length) : "";
  const outside = hasBlock ? text.slice(0, begin) + text.slice(end + BLOCK_END.length) : text;

  const inBlock = ORDER.filter((h) => alreadySet(block, h));
  const added = ORDER.filter((h) => headers.includes(h) && !inBlock.includes(h) && !alreadySet(outside, h));
  if (added.length === 0) return { content: text, added: [] };

  const lines = ORDER.filter((h) => inBlock.includes(h) || added.includes(h)).map((h) => `  ${FIXABLE_HEADERS[h].line}`);
  const fresh = [BLOCK_BEGIN, "<IfModule mod_headers.c>", ...lines, "</IfModule>", BLOCK_END].join(eol);
  const before = outside.replace(/\s+$/, "");
  return { content: `${before}${before ? eol + eol : ""}${fresh}${eol}`, added };
}

/** What a fix proposal carries when the tool makes the change itself. */
export interface AutoFix {
  kind: "security_headers";
  host: string;
  file: ".htaccess";
  headers: FixableHeader[];
}

/** The part of a proposal that says the tool makes this change itself; null for a proposal that waits for Claude Code. */
export function autoFixOf(payload: unknown): AutoFix | null {
  const auto = ((payload ?? {}) as { auto?: unknown }).auto as Partial<AutoFix> | undefined;
  if (!auto || auto.kind !== "security_headers" || auto.file !== ".htaccess" || typeof auto.host !== "string" || !Array.isArray(auto.headers)) return null;
  const headers = auto.headers.filter(isFixableHeader);
  return headers.length ? { kind: "security_headers", host: auto.host, file: ".htaccess", headers } : null;
}
