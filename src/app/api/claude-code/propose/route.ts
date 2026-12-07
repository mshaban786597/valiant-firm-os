import { NextResponse } from "next/server";
import { fileProposal, proposalInput } from "@/lib/agents/claude-code-work";
import { requireComputer } from "@/lib/agents/computer-keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A connected computer files a fix proposal for one open issue. It waits for the owner's yes; nothing is changed. */
export async function POST(req: Request) {
  const computer = await requireComputer(req);
  if (!computer.ok) return computer.response;

  const parsed = proposalInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, message: `The proposal is not complete: ${parsed.error.issues.slice(0, 4).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` }, { status: 400 });
  }
  const filed = await fileProposal(computer.organizationId, parsed.data, computer.name);
  return NextResponse.json(filed, { status: filed.ok ? 200 : 409 });
}
