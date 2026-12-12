import { NextResponse } from "next/server";
import { recordStage, stageInput } from "@/lib/agents/claude-code-work";
import { requireComputer } from "@/lib/agents/computer-keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * A connected computer records what it did on an approved proposal, or asks
 * for the check to be run again. Refused, and audited, unless the proposal is
 * approved and its approval has not run out.
 */
export async function POST(req: Request) {
  const computer = await requireComputer(req);
  if (!computer.ok) return computer.response;

  const parsed = stageInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, message: 'Send {"approvalId": "...", "stage": "executed" | "failed" | "verify" | "rolledback", "note": "..."}.' }, { status: 400 });
  const result = await recordStage(computer.organizationId, parsed.data.approvalId, parsed.data.stage, parsed.data.note, computer.name);
  return NextResponse.json(result, { status: result.ok || parsed.data.stage === "failed" ? 200 : 409 });
}
