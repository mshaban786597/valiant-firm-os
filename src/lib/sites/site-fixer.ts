import { ApprovalStatus } from "@prisma/client";
import { PROPOSAL_TTL_HOURS, fixQueue } from "@/lib/agents/claude-code";
import { writeAuditLog } from "@/lib/audit";
import { executeChange, proposeChange, rollbackChange } from "@/lib/changes/lifecycle";
import { verifyByRecheck } from "@/lib/changes/recheck";
import { notify } from "@/lib/notifications/dispatch";
import { prisma } from "@/lib/prisma";
import { FIXABLE_HEADERS, addHeaders, autoFixOf, missingFixable } from "@/lib/sites/header-fix";
import { hostOfTarget, hostingLayout, keepCopy, readSiteFile, removeSiteFile, siteAccess, siteRoot, writeSiteFile, type HostingLayout } from "@/lib/sites/site-files";

/**
 * Website fixes the tool makes by itself, on the server, with the owner's
 * computer off. Two halves, and the owner's yes stands between them:
 *
 *   plan   for an open "security headers" issue on a website whose files are
 *          on this server, write a fix proposal. It waits in Review & Approvals.
 *   apply  for a proposal the owner approved: keep a copy of the file, make
 *          the change, load the home page once, re-run the check. If the
 *          website answers with an error or the check still fails, the copy
 *          is put back.
 *
 * Nothing here runs without an approved, unexpired proposal (executeChange
 * refuses otherwise), and it only ever touches the one file the proposal names.
 */

const MINUTE = 60_000;
/** A change that was started and never finished (the server restarted) may be started again after this long. */
const STALE_RUN_MS = 10 * MINUTE;

type Fetch = typeof fetch;

/**
 * The home page's status, or null when it could not be loaded at all. One
 * request, asked in a way a cache in front of the website will not answer for
 * it: a broken .htaccess must be seen at once.
 */
async function homeStatus(host: string, fetchImpl: Fetch): Promise<number | null> {
  try {
    const res = await fetchImpl(`https://${host}/?agencyos-check=${Date.now().toString(36)}`, {
      redirect: "follow",
      cache: "no-store",
      headers: { "user-agent": "ValiantAgencyOS-SiteFixer/1.0", "cache-control": "no-cache", pragma: "no-cache" },
      signal: AbortSignal.timeout(20_000),
    });
    return res.status;
  } catch {
    return null;
  }
}

const broken = (status: number | null) => status === null || status >= 500;

export interface FixerDeps {
  layout?: HostingLayout | null;
  fetchImpl?: Fetch;
}

/** Write proposals for the open issues the tool can fix by itself. Returns their titles. */
export async function planOwnFixes(organizationId: string, now: Date = new Date(), deps: FixerDeps = {}): Promise<string[]> {
  const layout = deps.layout === undefined ? hostingLayout() : deps.layout;
  if (!layout) return [];
  const queue = await fixQueue(organizationId, now);
  const filed: string[] = [];
  for (const issue of queue.toPlan) {
    if (issue.check !== "SECURITY" || filed.length >= 6) continue;
    // What the owner said no to, and what did not work, is not proposed again.
    if (issue.earlier.some((e) => e.status === "rejected" || e.status === "rolled back")) continue;
    const headers = missingFixable(issue.lastResult);
    const host = hostOfTarget(issue.site);
    const root = siteRoot(host, layout);
    if (headers.length === 0 || !host || !root || (await siteAccess(root)) !== "writable") continue;
    let current: string | null;
    try {
      current = await readSiteFile(root, ".htaccess");
    } catch {
      continue;
    }
    const { added } = addHeaders(current, headers);
    // The file already sets them and they still do not arrive: that needs a person to look.
    if (added.length === 0) continue;

    const name = issue.title.split(" — ")[0]!.trim() || host;
    const title = `${name}: add the missing security headers`;
    const day = now.toISOString().slice(0, 10);
    await proposeChange({
      organizationId,
      incidentId: issue.incidentId,
      title,
      summary: [
        `Written by the tool itself from ${host}'s own .htaccess file on the server.`,
        `The security check finds these headers missing: ${added.join(", ")}.`,
        ...added.map((h) => `- ${FIXABLE_HEADERS[h].name}: ${FIXABLE_HEADERS[h].plain}.`),
        `The fix adds ${added.length === 1 ? "one line" : `${added.length} lines`} to .htaccess, in a marked block at the end. Nothing else in the file is touched, and no page of the website is changed.`,
        "When you approve, the tool makes the change itself within a few minutes. Your computer does not need to be on.",
      ].join("\n"),
      scope: {
        site: host,
        environment: "production",
        artifactVersion: `.htaccess as it is on the server on ${day} (${current === null ? "the file does not exist yet" : `${Buffer.byteLength(current)} bytes`})`,
        expectedBehavior: `Every page of ${host} is sent with ${added.map((h) => FIXABLE_HEADERS[h].name).join(", ")}, and the security check passes.`,
        testResults: "Not applied yet. After the change the tool loads the home page once and re-runs the security check.",
        rollbackPath: "The tool keeps a copy of the file first. If the website answers with an error, or the check still fails, it puts the copy back by itself.",
        filesInScope: [".htaccess"],
        auto: { kind: "security_headers", host, file: ".htaccess", headers: added },
      },
      isDemo: false,
      ttlHours: PROPOSAL_TTL_HOURS,
      now,
    });
    filed.push(title);
  }
  if (filed.length > 0) {
    await notify({
      organizationId,
      event: "approval_requested",
      title: filed.length === 1 ? `Website fix waiting for your yes: ${filed[0]}` : `${filed.length} website fixes are waiting for your yes`,
      body: `${filed.join("\n")}\n\nThe tool makes each change itself after you approve it. Nothing is changed before that.`,
      path: "/approvals",
    }).catch(() => []);
  }
  return filed;
}

export interface Applied {
  applied: string[];
  failed: string[];
}

/** Make the changes the owner approved that the tool makes itself. Each is claimed first, so it is never made twice. */
export async function applyOwnFixes(organizationId: string, now: Date = new Date(), deps: FixerDeps = {}): Promise<Applied> {
  const out: Applied = { applied: [], failed: [] };
  const layout = deps.layout === undefined ? hostingLayout() : deps.layout;
  if (!layout) return out;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const approved = await prisma.approvalRequest.findMany({
    where: {
      organizationId,
      isDemo: false,
      kind: "fix",
      status: ApprovalStatus.APPROVED,
      expiresAt: { gt: now },
      OR: [{ executionStatus: "not_started" }, { executionStatus: "running", executedAt: { lt: new Date(now.getTime() - STALE_RUN_MS) } }],
    },
    select: { id: true, title: true, payload: true, executionStatus: true },
    orderBy: { decidedAt: "asc" },
    take: 10,
  });

  for (const a of approved) {
    const auto = autoFixOf(a.payload);
    if (!auto) continue;
    const claimed = await prisma.approvalRequest.updateMany({ where: { id: a.id, status: ApprovalStatus.APPROVED, executionStatus: a.executionStatus }, data: { executionStatus: "running", executedAt: now } });
    if (claimed.count === 0) continue;

    const root = siteRoot(auto.host, layout);
    let before: string | null = null;
    let wrote = false;
    const putBack = async () => {
      if (!root || !wrote) return;
      if (before === null) await removeSiteFile(root, ".htaccess");
      else await writeSiteFile(root, ".htaccess", before);
      wrote = false;
    };

    const done = await executeChange({
      organizationId,
      approvalId: a.id,
      now,
      worker: async () => {
        if (!root || (await siteAccess(root)) !== "writable") return { ok: false, detail: `${auto.host}'s files are not on the tool's server, so the tool cannot make this change itself. Nothing was changed.` };
        if (broken(await homeStatus(auto.host, fetchImpl))) return { ok: false, detail: `${auto.host} was already answering with an error before the change, so nothing was changed.` };
        before = await readSiteFile(root, ".htaccess");
        const { content, added } = addHeaders(before, auto.headers);
        if (added.length === 0) return { ok: false, detail: "The file already sets these headers, so nothing was changed. If the check still fails, someone has to look at the website." };
        const copy = await keepCopy(layout, a.id, auto.host, ".htaccess", before);
        await writeSiteFile(root, ".htaccess", content);
        wrote = true;
        const status = await homeStatus(auto.host, fetchImpl);
        if (broken(status)) {
          try {
            await putBack();
          } catch {
            return { ok: false, detail: `${auto.host} answered with an error (${status ?? "no answer"}) right after the change and the old file could NOT be put back. The old file is kept at ${copy}: it has to be restored by hand now.` };
          }
          return { ok: false, detail: `${auto.host} answered with an error (${status ?? "no answer"}) right after the change, so the old file was put back. The website is as it was.` };
        }
        return { ok: true, detail: `The tool added ${added.map((h) => FIXABLE_HEADERS[h].name).join(", ")} to .htaccess on ${auto.host}. The home page answers ${status}. A copy of the old file is kept at ${copy}.` };
      },
    });

    if (!done.ok) {
      // A change refused by the gate (the approval ran out meanwhile) leaves the claim behind: clear it.
      await prisma.approvalRequest.updateMany({ where: { id: a.id, executionStatus: "running" }, data: { executionStatus: "not_started", executedAt: null } });
      out.failed.push(`${a.title}: ${done.message}`);
      continue;
    }

    const checked = await verifyByRecheck({ organizationId, approvalId: a.id }).catch(() => ({ ok: false, message: "The check could not be run again." }));
    if (checked.ok) {
      out.applied.push(a.title);
      continue;
    }
    // The change did not do what it was for: the website goes back to how it was.
    let restored = true;
    try {
      await putBack();
    } catch {
      restored = false;
    }
    await rollbackChange({
      organizationId,
      approvalId: a.id,
      worker: async () => ({
        ok: restored,
        detail: restored
          ? `The security check still failed after the change (${checked.message}), so the old file was put back on ${auto.host}.`
          : `The security check still failed after the change (${checked.message}) and the old file could NOT be put back on ${auto.host}. A copy is kept under agency-os-backups/${a.id}: it has to be restored by hand.`,
      }),
    });
    out.failed.push(restored ? `${a.title}: the check still failed, so the old file was put back` : `${a.title}: the check still failed and the old file could NOT be put back; restore it by hand from agency-os-backups/${a.id}`);
  }

  if (out.applied.length + out.failed.length > 0) {
    await writeAuditLog({ organizationId, action: "site_fixer.applied", entity: "Agent", entityId: "site-fixer", meta: { applied: out.applied, failed: out.failed } });
    await notify({
      organizationId,
      event: "team_report",
      severity: out.failed.length ? "warning" : "info",
      title: out.failed.length ? `Website fix: ${out.applied.length} done, ${out.failed.length} not done` : `Website fix done: ${out.applied.length === 1 ? out.applied[0] : `${out.applied.length} fixes`}`,
      body: [...out.applied.map((t) => `Done and checked: ${t}`), ...out.failed.map((t) => `Not done: ${t}`)].join("\n"),
      path: "/approvals",
    }).catch(() => []);
  }
  return out;
}

export interface FixerTick {
  proposed: number;
  applied: number;
  failed: number;
}

/** The scheduler's part: every organization with open website issues or approved fixes. */
export async function siteFixerTick(now: Date = new Date(), deps: FixerDeps = {}): Promise<FixerTick> {
  const tick: FixerTick = { proposed: 0, applied: 0, failed: 0 };
  const layout = deps.layout === undefined ? hostingLayout() : deps.layout;
  if (!layout) return tick;
  const orgs = await prisma.organization.findMany({ select: { id: true }, take: 20 });
  for (const org of orgs) {
    const done = await applyOwnFixes(org.id, now, { ...deps, layout });
    tick.applied += done.applied.length;
    tick.failed += done.failed.length;
    tick.proposed += (await planOwnFixes(org.id, now, { ...deps, layout })).length;
  }
  return tick;
}

export const fixerLine = (t: FixerTick): string | null =>
  t.proposed + t.applied + t.failed > 0 ? `Website fixes by the tool: ${t.proposed} proposed for approval, ${t.applied} made and checked, ${t.failed} not done` : null;

/** For the Automation System page: which of these websites the tool can fix by itself. */
export async function reachableSites(hosts: string[]): Promise<{ onServer: boolean; reachable: string[]; total: number }> {
  const layout = hostingLayout();
  const unique = [...new Set(hosts.map((h) => hostOfTarget(h)).filter((h): h is string => !!h))];
  if (!layout) return { onServer: false, reachable: [], total: unique.length };
  const access = await Promise.all(unique.map(async (h) => ((await siteAccess(siteRoot(h, layout))) === "writable" ? h : null)));
  return { onServer: true, reachable: access.filter((h): h is string => !!h), total: unique.length };
}
