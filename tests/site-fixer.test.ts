import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  approvalRequest: { findMany: vi.fn(), updateMany: vi.fn() },
  organization: { findMany: vi.fn() },
  auditLog: { create: vi.fn() },
}));
const queue = vi.hoisted(() => ({ fixQueue: vi.fn(), PROPOSAL_TTL_HOURS: 336 }));
const changes = vi.hoisted(() => ({ proposeChange: vi.fn(), executeChange: vi.fn(), rollbackChange: vi.fn() }));
const recheck = vi.hoisted(() => ({ verifyByRecheck: vi.fn() }));
const alerts = vi.hoisted(() => ({ notify: vi.fn<(input: Record<string, unknown>) => Promise<unknown[]>>(async () => []) }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/agents/claude-code", () => queue);
vi.mock("@/lib/changes/lifecycle", () => changes);
vi.mock("@/lib/changes/recheck", () => recheck);
vi.mock("@/lib/notifications/dispatch", () => alerts);

import { BLOCK_BEGIN, BLOCK_END, addHeaders, autoFixOf, missingFixable } from "@/lib/sites/header-fix";
import { hostOfTarget, hostingLayout, readSiteFile, siteAccess, siteRoot, writeSiteFile, type HostingLayout } from "@/lib/sites/site-files";
import { applyOwnFixes, fixerLine, planOwnFixes, siteFixerTick } from "@/lib/sites/site-fixer";

const now = new Date("2026-12-07T15:00:00Z");
const home = mkdtempSync(path.join(tmpdir(), "agencyos-sites-"));
const layout: HostingLayout = { domainsDir: path.join(home, "domains").replace(/\\/g, "/"), ownDomain: "app.valiantfirm.net" };
const rootOf = (host: string) => path.join(home, "domains", host, "public_html");
const htaccess = (host: string) => path.join(rootOf(host), ".htaccess");
const OLD = "RewriteEngine On\nRewriteRule ^old$ /new [R=301,L]\n";

const site = (host: string, file: string | null = OLD) => {
  rmSync(path.join(home, "domains", host), { recursive: true, force: true });
  mkdirSync(rootOf(host), { recursive: true });
  if (file !== null) writeFileSync(htaccess(host), file);
};
const ok200 = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
const issue = (host: string, over: Record<string, unknown> = {}) => ({
  incidentId: `incident-${host}`,
  title: `Big Bend Services — Security headers: Missing HSTS; Missing X-Frame-Options`,
  site: `https://www.${host}/`,
  check: "SECURITY",
  severity: "WARNING",
  openSince: "2026-11-20",
  lastResult: "Missing HSTS; Missing X-Frame-Options",
  taskNote: null,
  earlier: [],
  ...over,
});
const auto = (host: string, headers = ["HSTS", "X-Frame-Options"]) => ({ site: host, filesInScope: [".htaccess"], auto: { kind: "security_headers", host, file: ".htaccess", headers } });
const approved = (host: string) => ({ id: `approval-${host}`, title: `${host}: add the missing security headers`, payload: auto(host), executionStatus: "not_started" });
/** The real gate is tested in lifecycle's own tests; here it runs the worker like the real one does. */
const runsWorker = () =>
  changes.executeChange.mockImplementation(async ({ worker }: { worker: (s: unknown) => Promise<{ ok: boolean; detail: string }> }) => {
    const r = await worker({});
    return { ok: r.ok, message: r.detail };
  });

beforeEach(() => {
  for (const group of [db.approvalRequest, db.organization, db.auditLog, queue, changes, recheck, alerts]) for (const fn of Object.values(group)) if (typeof fn === "function") (fn as ReturnType<typeof vi.fn>).mockReset();
  db.approvalRequest.findMany.mockResolvedValue([]);
  db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
  db.organization.findMany.mockResolvedValue([{ id: "org1" }]);
  queue.fixQueue.mockResolvedValue({ toPlan: [], waitingForApproval: [], toApply: [], toVerify: [], expired: [], lastCheckIn: null });
  changes.proposeChange.mockResolvedValue({ id: "approval-new" });
  changes.rollbackChange.mockImplementation(async ({ worker }: { worker: (s: unknown) => Promise<{ ok: boolean; detail: string }> }) => {
    const r = await worker({});
    return { ok: r.ok, message: r.detail };
  });
  recheck.verifyByRecheck.mockResolvedValue({ ok: true, message: "Verified: all headers present", status: 200 });
  alerts.notify.mockResolvedValue([]);
  (ok200 as unknown as ReturnType<typeof vi.fn>).mockClear();
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("the security headers fix (pure)", () => {
  it("reads what the check found missing, and only what the tool can add", () => {
    expect(missingFixable("Missing HSTS; Missing X-Content-Type-Options; Missing Content-Security-Policy; Missing X-Frame-Options")).toEqual(["HSTS", "X-Content-Type-Options", "X-Frame-Options"]);
    expect(missingFixable("Missing Content-Security-Policy")).toEqual([]);
    expect(missingFixable(null)).toEqual([]);
  });

  it("adds one marked block at the end and touches nothing else", () => {
    const { content, added } = addHeaders(OLD, ["HSTS", "X-Frame-Options"]);
    expect(added).toEqual(["HSTS", "X-Frame-Options"]);
    expect(content.startsWith(OLD.trimEnd())).toBe(true);
    expect(content).toBe(
      `${OLD.trimEnd()}\n\n${BLOCK_BEGIN}\n<IfModule mod_headers.c>\n  Header always set Strict-Transport-Security "max-age=2592000"\n  Header always set X-Frame-Options "SAMEORIGIN"\n</IfModule>\n${BLOCK_END}\n`,
    );
    // No file yet: the block alone.
    expect(addHeaders(null, ["X-Content-Type-Options"]).content).toBe(`${BLOCK_BEGIN}\n<IfModule mod_headers.c>\n  Header always set X-Content-Type-Options "nosniff"\n</IfModule>\n${BLOCK_END}\n`);
    // A Windows file keeps its line endings.
    expect(addHeaders("RewriteEngine On\r\n", ["HSTS"]).content).toContain(`\r\n\r\n${BLOCK_BEGIN}\r\n<IfModule`);
  });

  it("changes nothing the second time, and leaves a header the file already sets", () => {
    const once = addHeaders(OLD, ["HSTS", "X-Frame-Options"]).content;
    expect(addHeaders(once, ["HSTS", "X-Frame-Options"])).toEqual({ content: once, added: [] });
    // One more header later: the same block grows, it is not written twice.
    const grown = addHeaders(once, ["HSTS", "X-Content-Type-Options"]);
    expect(grown.added).toEqual(["X-Content-Type-Options"]);
    expect(grown.content.split(BLOCK_BEGIN).length).toBe(2);
    expect(grown.content.match(/Header always set/g)!.length).toBe(3);

    const own = 'Header set X-Frame-Options "DENY"\n# Header set Strict-Transport-Security "max-age=1"\n';
    const r = addHeaders(own, ["HSTS", "X-Frame-Options"]);
    expect(r.added).toEqual(["HSTS"]);
    expect(r.content).toContain('Header set X-Frame-Options "DENY"');
    expect(r.content).not.toContain("SAMEORIGIN");
  });

  it("knows a proposal the tool makes itself from one that waits for Claude Code", () => {
    expect(autoFixOf(auto("bigbendservices.us"))).toEqual({ kind: "security_headers", host: "bigbendservices.us", file: ".htaccess", headers: ["HSTS", "X-Frame-Options"] });
    expect(autoFixOf({ site: "bigbendgutters.com", filesInScope: [".htaccess"] })).toBeNull();
    expect(autoFixOf({ auto: { kind: "security_headers", host: "x.com", file: "index.html", headers: ["HSTS"] } })).toBeNull();
    expect(autoFixOf({ auto: { kind: "security_headers", host: "x.com", file: ".htaccess", headers: ["Content-Security-Policy"] } })).toBeNull();
    expect(autoFixOf(null)).toBeNull();
  });
});

describe("the websites' files on the tool's server", () => {
  it("finds where the websites are only when the tool runs on that server", () => {
    expect(hostingLayout({}, "/home/u388633099/domains/app.valiantfirm.net/public_html")).toEqual({ domainsDir: "/home/u388633099/domains", ownDomain: "app.valiantfirm.net" });
    expect(hostingLayout({}, "C:\\valiant firm full agency\\valiant-agency-os")).toBeNull();
    expect(hostingLayout({ SITE_FILES_DOMAINS_DIR: "/srv/sites/", NEXTAUTH_URL: "https://app.valiantfirm.net" }, "/anywhere")).toEqual({ domainsDir: "/srv/sites", ownDomain: "app.valiantfirm.net" });
  });

  it("never resolves to the tool's own folder, a path, or another place", () => {
    const l = { domainsDir: "/home/u1/domains", ownDomain: "app.valiantfirm.net" };
    expect(siteRoot("bigbendservices.us", l)).toBe("/home/u1/domains/bigbendservices.us/public_html");
    expect(hostOfTarget("https://www.BigBendServices.us/contact")).toBe("bigbendservices.us");
    for (const bad of ["app.valiantfirm.net", "../etc", "a/b.com", "localhost", "", "x..com", "-x.com"]) expect(siteRoot(bad, l), bad).toBeNull();
    expect(siteRoot("bigbendservices.us", null)).toBeNull();
  });

  it("reads and replaces only the one file it is allowed to", async () => {
    site("example-one.com");
    const root = siteRoot("example-one.com", layout)!;
    expect(await siteAccess(root)).toBe("writable");
    expect(await siteAccess(siteRoot("not-here.com", layout))).toBe("absent");
    expect(await readSiteFile(root, ".htaccess")).toBe(OLD);
    await writeSiteFile(root, ".htaccess", "# new\n");
    expect(readFileSync(htaccess("example-one.com"), "utf8")).toBe("# new\n");
    // Nothing is left beside it.
    expect(readdirSync(rootOf("example-one.com"))).toEqual([".htaccess"]);
    await expect(readSiteFile(root, "index.html" as ".htaccess")).rejects.toThrow("not one the tool edits");
    await expect(writeSiteFile(root, "../../x" as ".htaccess", "x")).rejects.toThrow("not one the tool edits");
    site("example-two.com", null);
    expect(await readSiteFile(siteRoot("example-two.com", layout)!, ".htaccess")).toBeNull();
  });
});

describe("the tool proposing a fix", () => {
  it("does nothing when it does not run on the websites' server", async () => {
    expect(await planOwnFixes("org1", now, { layout: null })).toEqual([]);
    expect(await applyOwnFixes("org1", now, { layout: null })).toEqual({ applied: [], failed: [] });
    expect(await siteFixerTick(now, { layout: null })).toEqual({ proposed: 0, applied: 0, failed: 0 });
    expect(queue.fixQueue).not.toHaveBeenCalled();
    expect(db.approvalRequest.findMany).not.toHaveBeenCalled();
  });

  it("writes a proposal for a headers issue on a website it can reach, and changes nothing", async () => {
    site("bigbendservices.us");
    queue.fixQueue.mockResolvedValue({
      toPlan: [
        issue("bigbendservices.us"),
        issue("polarinsulation.us"), // on another hosting account: its folder is not here
        issue("bigbendservices.us", { incidentId: "speed", check: "PAGE_SPEED", lastResult: "Performance 62/100" }),
      ],
    });
    const filed = await planOwnFixes("org1", now, { layout });
    expect(filed).toEqual(["Big Bend Services: add the missing security headers"]);
    expect(changes.proposeChange).toHaveBeenCalledTimes(1);
    const p = changes.proposeChange.mock.calls[0]![0];
    expect(p).toMatchObject({ organizationId: "org1", incidentId: "incident-bigbendservices.us", isDemo: false, scope: { site: "bigbendservices.us", environment: "production", filesInScope: [".htaccess"], auto: { kind: "security_headers", host: "bigbendservices.us", file: ".htaccess", headers: ["HSTS", "X-Frame-Options"] } } });
    expect(p.summary).toContain("Your computer does not need to be on.");
    expect(readFileSync(htaccess("bigbendservices.us"), "utf8")).toBe(OLD);
    expect(alerts.notify.mock.calls[0]![0]).toMatchObject({ event: "approval_requested", path: "/approvals" });
  });

  it("does not propose again what was rejected or did not work, nor what the file already has", async () => {
    site("bigbendservices.us");
    queue.fixQueue.mockResolvedValue({ toPlan: [issue("bigbendservices.us", { earlier: [{ title: "x", status: "rejected", note: null }] })] });
    expect(await planOwnFixes("org1", now, { layout })).toEqual([]);
    queue.fixQueue.mockResolvedValue({ toPlan: [issue("bigbendservices.us", { earlier: [{ title: "x", status: "rolled back", note: null }] })] });
    expect(await planOwnFixes("org1", now, { layout })).toEqual([]);
    site("bigbendservices.us", addHeaders(OLD, ["HSTS", "X-Frame-Options"]).content);
    queue.fixQueue.mockResolvedValue({ toPlan: [issue("bigbendservices.us")] });
    expect(await planOwnFixes("org1", now, { layout })).toEqual([]);
    expect(changes.proposeChange).not.toHaveBeenCalled();
    expect(alerts.notify).not.toHaveBeenCalled();
  });
});

describe("the tool making an approved fix", () => {
  it("only looks at approved, unexpired proposals that are its own, and claims each first", async () => {
    site("bigbendservices.us");
    db.approvalRequest.findMany.mockResolvedValue([approved("bigbendservices.us"), { id: "manual", title: "For Claude Code", payload: { site: "x.com", filesInScope: ["index.html"] }, executionStatus: "not_started" }]);
    runsWorker();
    await applyOwnFixes("org1", now, { layout, fetchImpl: ok200 });
    expect(db.approvalRequest.findMany.mock.calls[0]![0].where).toMatchObject({ organizationId: "org1", kind: "fix", status: "APPROVED", expiresAt: { gt: now } });
    expect(db.approvalRequest.updateMany.mock.calls[0]![0]).toEqual({ where: { id: "approval-bigbendservices.us", status: "APPROVED", executionStatus: "not_started" }, data: { executionStatus: "running", executedAt: now } });
    expect(changes.executeChange).toHaveBeenCalledTimes(1);

    // Another tick got there first: nothing is done twice.
    changes.executeChange.mockClear();
    db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    site("bigbendservices.us");
    expect(await applyOwnFixes("org1", now, { layout, fetchImpl: ok200 })).toEqual({ applied: [], failed: [] });
    expect(changes.executeChange).not.toHaveBeenCalled();
    expect(readFileSync(htaccess("bigbendservices.us"), "utf8")).toBe(OLD);
  });

  it("keeps a copy, makes the change, loads the home page and re-runs the check", async () => {
    site("bigbendservices.us");
    db.approvalRequest.findMany.mockResolvedValue([approved("bigbendservices.us")]);
    runsWorker();
    const r = await applyOwnFixes("org1", now, { layout, fetchImpl: ok200 });
    expect(r).toEqual({ applied: ["bigbendservices.us: add the missing security headers"], failed: [] });
    const after = readFileSync(htaccess("bigbendservices.us"), "utf8");
    expect(after).toBe(addHeaders(OLD, ["HSTS", "X-Frame-Options"]).content);
    expect(readFileSync(path.join(home, "agency-os-backups", "approval-bigbendservicesus", "bigbendservices.us", ".htaccess"), "utf8")).toBe(OLD);
    // Before and after the change, once each, and only this website's home page.
    expect((ok200 as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]).split("=")[0])).toEqual(["https://bigbendservices.us/?agencyos-check", "https://bigbendservices.us/?agencyos-check"]);
    expect(recheck.verifyByRecheck).toHaveBeenCalledWith({ organizationId: "org1", approvalId: "approval-bigbendservices.us" });
    expect(changes.rollbackChange).not.toHaveBeenCalled();
    expect(alerts.notify.mock.calls[0]![0].title).toContain("Website fix done");
  });

  it("puts the old file back when the website answers with an error after the change", async () => {
    site("bigbendservices.us");
    db.approvalRequest.findMany.mockResolvedValue([approved("bigbendservices.us")]);
    runsWorker();
    let calls = 0;
    const breaks = vi.fn(async () => new Response("", { status: ++calls === 1 ? 200 : 500 })) as unknown as typeof fetch;
    const r = await applyOwnFixes("org1", now, { layout, fetchImpl: breaks });
    expect(r.applied).toEqual([]);
    expect(r.failed[0]).toContain("answered with an error (500) right after the change, so the old file was put back");
    expect(readFileSync(htaccess("bigbendservices.us"), "utf8")).toBe(OLD);
    expect(recheck.verifyByRecheck).not.toHaveBeenCalled();
  });

  it("does not touch a website that was already down, and removes a file it created when it has to undo", async () => {
    site("bigbendservices.us");
    db.approvalRequest.findMany.mockResolvedValue([approved("bigbendservices.us")]);
    runsWorker();
    const down = vi.fn(async () => { throw new Error("timeout"); }) as unknown as typeof fetch;
    expect((await applyOwnFixes("org1", now, { layout, fetchImpl: down })).failed[0]).toContain("already answering with an error before the change");
    expect(readFileSync(htaccess("bigbendservices.us"), "utf8")).toBe(OLD);

    // The website had no .htaccess; the check still fails after the change: the new file is removed again.
    site("bigbendservices.us", null);
    recheck.verifyByRecheck.mockResolvedValue({ ok: false, message: "Verification failed: Missing HSTS", status: 409 });
    const r = await applyOwnFixes("org1", now, { layout, fetchImpl: ok200 });
    expect(r.failed[0]).toContain("the check still failed, so the old file was put back");
    expect(existsSync(htaccess("bigbendservices.us"))).toBe(false);
    expect(await changes.rollbackChange.mock.results[0]!.value).toMatchObject({ ok: true });
  });

  it("refuses a website whose files are not on its server", async () => {
    db.approvalRequest.findMany.mockResolvedValue([approved("polarinsulation.us")]);
    runsWorker();
    const r = await applyOwnFixes("org1", now, { layout, fetchImpl: ok200 });
    expect(r.failed[0]).toContain("files are not on the tool's server");
    expect(ok200).not.toHaveBeenCalled();
  });

  it("says in one line what a tick did, or nothing", () => {
    expect(fixerLine({ proposed: 0, applied: 0, failed: 0 })).toBeNull();
    expect(fixerLine({ proposed: 2, applied: 1, failed: 0 })).toBe("Website fixes by the tool: 2 proposed for approval, 1 made and checked, 0 not done");
  });
});
