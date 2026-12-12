/**
 * The daily site report: every open issue on every monitored site, in one
 * message. Pure: it only arranges what it is given.
 *
 * It exists because an issue is announced once, when it opens. An issue that
 * opened before an alert channel was connected, or that has simply stayed open
 * for weeks, would otherwise never reach the owner again.
 */

/** Hour of the day (UTC) from which the report may go out. 04:00 UTC is 9 am in Pakistan. */
export const DIGEST_HOUR_UTC = 4;

/** Telegram refuses a message over 4096 characters; the list stays well under it. */
const MAX_LINES = 40;
const MAX_LINE = 150;
const MAX_LIST_CHARS = 3000;

export interface DigestIncident {
  /** "Site name — Check: what is wrong", as stored on the incident. */
  title: string;
  severity: string;
  firstSeenAt: Date;
}

export interface DigestInput {
  now: Date;
  incidents: DigestIncident[];
  checks: { passing: number; failing: number; unmeasured: number; neverRun: number };
  /** One line per data source that is not syncing, already worded. */
  syncProblems: string[];
}

const SEVERITY_ORDER: Record<string, number> = { CRITICAL: 0, WARNING: 1, INFO: 2 };

function daysOpen(from: Date, now: Date): string {
  const days = Math.floor((now.getTime() - from.getTime()) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "1 day" : `${days} days`;
}

/** "Site — Check: detail" → ["Site", "Check: detail"]. A title without the separator is its own site. */
export function splitIncidentTitle(title: string): [string, string] {
  const i = title.indexOf(" — ");
  return i === -1 ? [title, ""] : [title.slice(0, i), title.slice(i + 3)];
}

export function buildSiteDigest(input: DigestInput): { title: string; body: string; severity: "info" | "warning" | "critical" } {
  const bySite = new Map<string, DigestIncident[]>();
  for (const inc of input.incidents) {
    const [site] = splitIncidentTitle(inc.title);
    bySite.set(site, [...(bySite.get(site) ?? []), inc]);
  }
  const open = input.incidents.length;
  const critical = input.incidents.filter((i) => i.severity === "CRITICAL").length;

  const title =
    open === 0
      ? "no open issues on any site"
      : `${open} open ${open === 1 ? "issue" : "issues"} on ${bySite.size} ${bySite.size === 1 ? "site" : "sites"}` +
        (critical ? ` (${critical} critical)` : "");

  const lines: string[] = [];
  const sites = Array.from(bySite.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  for (const [site, list] of sites) {
    lines.push(`${site}:`);
    const sorted = [...list].sort(
      (a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3) || a.firstSeenAt.getTime() - b.firstSeenAt.getTime(),
    );
    for (const inc of sorted) {
      const [, detail] = splitIncidentTitle(inc.title);
      const mark = inc.severity === "CRITICAL" ? "CRITICAL " : "";
      const text = detail || inc.title;
      const short = text.length > MAX_LINE ? `${text.slice(0, MAX_LINE - 1).trimEnd()}…` : text;
      lines.push(`- ${mark}${short} (open ${daysOpen(inc.firstSeenAt, input.now)})`);
    }
  }
  const shown: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (shown.length >= MAX_LINES || used + line.length > MAX_LIST_CHARS) break;
    shown.push(line);
    used += line.length + 1;
  }
  if (shown.length < lines.length) shown.push(`…and ${lines.length - shown.length} more lines. Open Monitoring for the full list.`);

  const c = input.checks;
  const total = c.passing + c.failing + c.unmeasured + c.neverRun;
  const checkLine =
    `Checks: ${c.passing} of ${total} passing` +
    (c.failing ? `, ${c.failing} failing` : "") +
    (c.unmeasured ? `, ${c.unmeasured} could not be measured` : "") +
    (c.neverRun ? `, ${c.neverRun} not run yet` : "") +
    ".";

  const body = [checkLine, ...(shown.length ? ["", ...shown] : []), ...(input.syncProblems.length ? ["", "Data not syncing:", ...input.syncProblems.map((s) => `- ${s}`)] : [])].join("\n");

  return { title, body, severity: critical ? "critical" : open ? "warning" : "info" };
}

/** Is the report due: past the sending hour today, and not sent yet today (UTC)? */
export function digestDue(now: Date, lastSentAt: Date | null): boolean {
  if (now.getUTCHours() < DIGEST_HOUR_UTC) return false;
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return !lastSentAt || lastSentAt.getTime() < dayStart;
}
