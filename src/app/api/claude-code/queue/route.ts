import { NextResponse } from "next/server";
import { checkIn, fixQueue } from "@/lib/agents/claude-code";
import { remoteRules } from "@/lib/agents/claude-code-work";
import { requireComputer } from "@/lib/agents/computer-keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Where the tool is reached from outside: the address in the settings, not the one the server listens on. */
const origin = (req: Request): string => {
  try {
    return new URL(process.env.NEXTAUTH_URL || req.url).origin;
  } catch {
    return new URL(req.url).origin;
  }
};

/**
 * A connected computer's Claude Code reads its work here. The visit is what
 * the Automation System page shows as "connected". Gated by the computer's
 * connection code, not by a sign-in.
 */
export async function GET(req: Request) {
  const computer = await requireComputer(req);
  if (!computer.ok) return computer.response;
  await checkIn(computer.organizationId, "read the queue", computer.name);
  return NextResponse.json({
    ok: true,
    computer: computer.name,
    rules: remoteRules(origin(req), computer.name),
    queue: await fixQueue(computer.organizationId),
  });
}
