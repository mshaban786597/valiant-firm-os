import { after, NextResponse } from "next/server";
import { secretMatches, telegramConfigured } from "@/lib/telegram/bot";
import { handleTelegramUpdate } from "@/lib/telegram/handle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Where Telegram delivers what is written or said to the bot. Fail-closed:
 * without the secret Telegram was given when the connection was made, the
 * request is refused. Telegram gets its answer at once and the question is
 * worked on afterwards, so a slow answer is never delivered twice.
 */
export async function POST(req: Request) {
  if (!telegramConfigured() || !secretMatches(req.headers.get("x-telegram-bot-api-secret-token"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const update = await req.json().catch(() => null);
  if (update) {
    after(async () => {
      try {
        const outcome = await handleTelegramUpdate(update);
        console.log(JSON.stringify({ event: "telegram.update", outcome }));
      } catch (err) {
        console.error(JSON.stringify({ event: "telegram.update", ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
    });
  }
  return NextResponse.json({ ok: true });
}
