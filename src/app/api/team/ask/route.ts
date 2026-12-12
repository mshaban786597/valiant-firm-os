import { after, NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { writeAuditLog } from "@/lib/audit";
import { answerQuestion } from "@/lib/team/ask";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const bodySchema = z.object({
  question: z.string().trim().min(2).max(600),
  /** Typed, or spoken into the microphone. */
  via: z.enum(["text", "voice"]).default("text"),
  /** How to write the reply; "match" follows the question. */
  style: z.enum(["match", "english", "roman_urdu", "urdu_script"]).default("match"),
  /** The last few questions and answers, so "and the others?" is understood. */
  history: z.array(z.object({ question: z.string().max(700), answer: z.string().max(3000) })).max(6).optional(),
});

/**
 * Ask the Assistant a question about the tool's data. It only reads; the
 * answer is built from the signed-in person's own organization.
 */
export async function POST(req: Request) {
  const org = await requirePermission("automation.read");
  if (!org.ok) return org.response;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Type or say a question first." }, { status: 400 });

  const result = await answerQuestion({
    organizationId: org.organizationId,
    question: parsed.data.question,
    channel: parsed.data.via === "voice" ? "app_voice" : "app_text",
    style: parsed.data.style,
    history: parsed.data.history,
    actor: { id: org.userId, role: org.session.role },
  });
  // An agent it put to work goes on after this answer.
  if (result.background) after(result.background);
  if (!result.limited) {
    await writeAuditLog({
      organizationId: org.organizationId,
      userId: org.userId,
      action: "team.ask",
      entity: "AgentRun",
      entityId: result.runId,
      meta: { via: parsed.data.via, provider: result.provider },
    });
  }
  return NextResponse.json({
    ok: true,
    answer: result.answer,
    language: result.language,
    provider: result.provider,
    limited: !!result.limited,
    // Something it understood it should add: shown with Confirm and Cancel, saved only on Confirm.
    pending: result.pending ? { runId: result.runId, ...result.pending } : null,
    // A report it made: the same file it sent, offered here as a download.
    file: result.file
      ? { name: result.file.name, url: `/api/team/report?kind=${encodeURIComponent(result.file.kind)}&format=${result.file.format}${result.file.client ? `&client=${encodeURIComponent(result.file.client)}` : ""}${result.file.month ? `&month=${encodeURIComponent(result.file.month)}` : ""}` }
      : null,
  });
}
