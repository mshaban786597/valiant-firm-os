import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { writeAuditLog } from "@/lib/audit";
import { MAX_COMPUTERS, cleanComputerName, newKey } from "@/lib/agents/computer-keys";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ name: z.string().trim().min(2).max(60) });

/**
 * Make a connection code for one of the owner's computers, so Claude Code on
 * it can work the website fix queue. The code is returned once and only its
 * hash is kept. A new code for a computer that already has one replaces it.
 */
export async function POST(req: Request) {
  const org = await requirePermission("automation.write");
  if (!org.ok) return org.response;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  const name = parsed.success ? cleanComputerName(parsed.data.name) : "";
  if (name.length < 2) return NextResponse.json({ error: "Type the computer's name first, for example DESKTOP-UP5A59L." }, { status: 400 });

  const active = await prisma.agentComputer.findMany({ where: { organizationId: org.organizationId, agent: "claude-code", revokedAt: null }, select: { id: true, name: true } });
  const same = active.filter((c) => c.name.toLowerCase() === name.toLowerCase()).map((c) => c.id);
  if (active.length - same.length >= MAX_COMPUTERS) {
    return NextResponse.json({ error: `${MAX_COMPUTERS} computers are already connected. Remove one first.` }, { status: 400 });
  }

  const { key, hash } = newKey();
  const now = new Date();
  const [, row] = await prisma.$transaction([
    prisma.agentComputer.updateMany({ where: { id: { in: same }, organizationId: org.organizationId }, data: { revokedAt: now } }),
    prisma.agentComputer.create({ data: { organizationId: org.organizationId, agent: "claude-code", name, keyHash: hash, createdBy: org.userId }, select: { id: true, name: true } }),
  ]);
  await writeAuditLog({ organizationId: org.organizationId, userId: org.userId, action: "claude_code.computer_added", entity: "AgentComputer", entityId: row.id, meta: { name, replaced: same.length } });
  return NextResponse.json({ ok: true, id: row.id, name: row.name, key });
}
