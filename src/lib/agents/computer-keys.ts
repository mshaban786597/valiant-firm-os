import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

/**
 * Connection codes for the owner's computers that work as the Claude Code
 * agent. A computer with a code can read the website fix queue, file fix
 * proposals (which wait for the owner's yes) and record what it did on an
 * approved one. It gets nothing else: no database address and no other data.
 * Only the code's hash is stored, so a code is shown once, when it is made.
 */

export const KEY_PREFIX = "vfcc_";
export const MAX_COMPUTERS = 10;

export const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");

export function newKey(): { key: string; hash: string } {
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  return { key, hash: hashKey(key) };
}

/** A computer's name as the owner typed it, kept to plain characters. */
export const cleanComputerName = (name: string): string => name.replace(/[^A-Za-z0-9 ._-]+/g, "").replace(/\s+/g, " ").trim().slice(0, 60);

/** The code from an Authorization header, or null when it is not one of ours. */
export function bearerKey(header: string | null): string | null {
  const m = /^Bearer\s+(vfcc_[A-Za-z0-9_-]{30,100})$/.exec((header ?? "").trim());
  return m ? m[1]! : null;
}

/* Wrong codes from one address are refused for a while. One Node process serves the tool, so memory is enough. */
const WINDOW_MS = 10 * 60_000;
const MAX_WRONG = 20;
const wrong = new Map<string, { count: number; since: number }>();

export function tooManyWrong(ip: string, now: number): boolean {
  const w = wrong.get(ip);
  return !!w && now - w.since < WINDOW_MS && w.count >= MAX_WRONG;
}

export function noteWrong(ip: string, now: number): void {
  const w = wrong.get(ip);
  if (!w || now - w.since >= WINDOW_MS) wrong.set(ip, { count: 1, since: now });
  else w.count++;
  if (wrong.size > 5000) wrong.clear();
}

export type ComputerAuth = { ok: true; organizationId: string; computerId: string; name: string } | { ok: false; response: NextResponse };

const NOT_CONNECTED = "This computer is not connected to the tool. Ask the owner for a new connection code: Automation System page, Claude Code card, Connect a computer.";

/** The computer a request comes from, by its connection code. Use at the top of every /api/claude-code route. */
export async function requireComputer(req: Request, now: Date = new Date()): Promise<ComputerAuth> {
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim() || "unknown";
  if (tooManyWrong(ip, now.getTime())) return { ok: false, response: NextResponse.json({ error: "Too many wrong codes. Try again in ten minutes." }, { status: 429 }) };
  const key = bearerKey(req.headers.get("authorization"));
  const row = key
    ? await prisma.agentComputer.findUnique({ where: { keyHash: hashKey(key) }, select: { id: true, organizationId: true, name: true, agent: true, revokedAt: true } })
    : null;
  if (!row || row.revokedAt || row.agent !== "claude-code") {
    noteWrong(ip, now.getTime());
    return { ok: false, response: NextResponse.json({ error: NOT_CONNECTED }, { status: 401 }) };
  }
  await prisma.agentComputer.update({ where: { id: row.id }, data: { lastSeenAt: now } });
  return { ok: true, organizationId: row.organizationId, computerId: row.id, name: row.name };
}
