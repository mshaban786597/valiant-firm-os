import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { serverVoiceStatus, synthesizeSpeech } from "@/lib/team/voice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Can the server read answers aloud (for a device with no Urdu voice of its own)? */
export async function GET() {
  const org = await requirePermission("automation.read");
  if (!org.ok) return org.response;
  return NextResponse.json({ status: await serverVoiceStatus() });
}

const bodySchema = z.object({ text: z.string().trim().min(1).max(3000), language: z.enum(["urdu_script", "english"]) });

/** One answer as speech (MP3, base64). Only the Assistant's own answers are sent here by the page. */
export async function POST(req: Request) {
  const org = await requirePermission("automation.read");
  if (!org.ok) return org.response;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  const speech = await synthesizeSpeech(parsed.data.text, parsed.data.language);
  if (!speech.ok) {
    return NextResponse.json({ error: speech.kind === "disabled" || speech.kind === "not_configured" ? "The server voice is not switched on." : "The answer could not be read aloud just now.", kind: speech.kind }, { status: 503 });
  }
  return NextResponse.json({ ok: true, audio: speech.audioBase64, mime: speech.mime });
}
