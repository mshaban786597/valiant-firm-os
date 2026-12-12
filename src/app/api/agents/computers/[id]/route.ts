import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/api-permission";
import { writeAuditLog } from "@/lib/audit";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Remove a computer: its connection code stops working at once. */
export async function DELETE(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await requirePermission("automation.write");
  if (!org.ok) return org.response;

  const done = await prisma.agentComputer.updateMany({ where: { id: params.id, organizationId: org.organizationId, revokedAt: null }, data: { revokedAt: new Date() } });
  if (done.count === 0) return NextResponse.json({ error: "That computer is not connected." }, { status: 404 });
  await writeAuditLog({ organizationId: org.organizationId, userId: org.userId, action: "claude_code.computer_removed", entity: "AgentComputer", entityId: params.id });
  return NextResponse.json({ ok: true });
}
