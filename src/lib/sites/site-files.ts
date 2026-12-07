import { constants, promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

/**
 * The files of the websites that live on the same server as the tool. On
 * Hostinger every website of one hosting account sits under
 * /home/<account>/domains/<domain>/public_html, and the tool runs as that
 * account, so it can reach them with no key and with the owner's computer off.
 * A website on another account, or anywhere else, is simply not found here.
 *
 * Deliberately narrow: one named file per call, only the file names listed in
 * EDITABLE, never the tool's own folder, never through a symlink.
 */

type Env = Record<string, string | undefined>;

export interface HostingLayout {
  /** The folder that holds one folder per website. */
  domainsDir: string;
  /** The tool's own website, which it must never edit. */
  ownDomain: string | null;
}

const hostOfUrl = (url: string | undefined): string | null => {
  try {
    return url ? new URL(url).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

/** Where this server keeps its websites, worked out from where the tool itself runs. Null anywhere else (a laptop, another host). */
export function hostingLayout(env: Env = process.env, cwd: string = process.cwd()): HostingLayout | null {
  const set = (env.SITE_FILES_DOMAINS_DIR ?? "").trim().replace(/[\\/]+$/, "");
  if (set) return { domainsDir: set, ownDomain: hostOfUrl(env.NEXTAUTH_URL) };
  const m = /^(\/home\/[^/]+\/domains)\/([^/]+)(\/|$)/.exec(cwd.replace(/\\/g, "/"));
  return m ? { domainsDir: m[1]!, ownDomain: m[2]!.toLowerCase() } : null;
}

/** "https://www.example.com/page" as "example.com"; null when it is not a web address. */
export function hostOfTarget(target: string): string | null {
  const host = hostOfUrl(/^https?:\/\//i.test(target) ? target : `https://${target}`);
  return host ? host.replace(/^www\./, "") : null;
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** The folder a website is served from on this server, or null when it cannot be one of ours. */
export function siteRoot(host: string | null, layout: HostingLayout | null): string | null {
  if (!host || !layout || !HOST.test(host) || host.length > 120) return null;
  const own = [layout.ownDomain, hostOfUrl(process.env.NEXTAUTH_URL)].filter(Boolean);
  if (own.includes(host)) return null;
  return path.posix.join(layout.domainsDir, host, "public_html");
}

/** The only files the tool edits by itself. */
export const EDITABLE = [".htaccess"] as const;
export type EditableFile = (typeof EDITABLE)[number];
const MAX_BYTES = 200_000;

const fileIn = (root: string, file: EditableFile): string => {
  if (!(EDITABLE as readonly string[]).includes(file)) throw new Error("That file is not one the tool edits.");
  return path.join(root, file);
};

export type SiteAccess = "writable" | "read_only" | "absent";

/** Whether the website's folder is on this server and the tool may write in it. */
export async function siteAccess(root: string | null): Promise<SiteAccess> {
  if (!root) return "absent";
  try {
    const st = await fs.lstat(root);
    if (!st.isDirectory()) return "absent";
    await fs.access(root, constants.R_OK);
  } catch {
    return "absent";
  }
  try {
    await fs.access(root, constants.W_OK);
    return "writable";
  } catch {
    return "read_only";
  }
}

/** The file's text, or null when the website has no such file. */
export async function readSiteFile(root: string, file: EditableFile): Promise<string | null> {
  const full = fileIn(root, file);
  let st;
  try {
    st = await fs.lstat(full);
  } catch {
    return null;
  }
  if (!st.isFile()) throw new Error(`${file} is not an ordinary file, so the tool leaves it alone.`);
  if (st.size > MAX_BYTES) throw new Error(`${file} is unusually large, so the tool leaves it alone.`);
  return fs.readFile(full, "utf8");
}

/** Replace the file in one step (written beside it first, then moved into place), keeping its permissions. */
export async function writeSiteFile(root: string, file: EditableFile, content: string): Promise<void> {
  const full = fileIn(root, file);
  if (Buffer.byteLength(content) > MAX_BYTES) throw new Error("The new file would be unusually large.");
  let mode = 0o644;
  try {
    const st = await fs.lstat(full);
    if (!st.isFile()) throw new Error(`${file} is not an ordinary file, so the tool leaves it alone.`);
    mode = st.mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const temp = `${full}.agencyos-${randomBytes(6).toString("hex")}`;
  try {
    await fs.writeFile(temp, content, { mode, flag: "wx" });
    await fs.rename(temp, full);
  } catch (e) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Remove a file the tool itself created (used only to undo). */
export async function removeSiteFile(root: string, file: EditableFile): Promise<void> {
  await fs.rm(fileIn(root, file), { force: true });
}

/** Keep the file as it was before a change, outside every website's folder. Returns where. */
export async function keepCopy(layout: HostingLayout, approvalId: string, host: string, file: EditableFile, content: string | null): Promise<string> {
  const dir = path.join(path.dirname(layout.domainsDir), "agency-os-backups", approvalId.replace(/[^A-Za-z0-9-]/g, ""), host);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const name = content === null ? `${file}.did-not-exist` : file;
  await fs.writeFile(path.join(dir, name), content ?? "", { mode: 0o600 });
  return path.join(dir, name);
}
