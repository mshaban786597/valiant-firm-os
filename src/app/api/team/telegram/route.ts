import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { writeAuditLog } from "@/lib/audit";
import { publicOrigin } from "@/lib/public-origin";
import { deleteWebhook, getWebhook, setWebhook, telegramConfigured } from "@/lib/telegram/bot";
import { speechStatus } from "@/lib/telegram/speech";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WEBHOOK_PATH = "/api/telegram/webhook";
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

/**
 * Is the Telegram bot set up to answer questions here?
 *   state: not_configured | unreachable | off | here | elsewhere
 */
export async function GET(req: Request) {
  const org = await requirePermission("automation.read");
  if (!org.ok) return org.response;
  if (!telegramConfigured()) return NextResponse.json({ state: "not_configured" });

  const [hook, voice] = await Promise.all([getWebhook(), speechStatus()]);
  if (!hook) return NextResponse.json({ state: "unreachable", voice });
  const mine = `${publicOrigin(req)}${WEBHOOK_PATH}`;
  return NextResponse.json({
    state: !hook.url ? "off" : hook.url === mine ? "here" : "elsewhere",
    // Only the host of another address is shown, never a full URL.
    otherHost: hook.url && hook.url !== mine ? hostOf(hook.url) : null,
    pending: hook.pending,
    lastError: hook.lastError,
    lastErrorAt: hook.lastErrorAt,
    voice,
  });
}

const bodySchema = z.object({ action: z.enum(["connect", "disconnect"]) });

/** Point the bot's incoming messages at this app, or stop them. Alerts are not affected either way. */
export async function POST(req: Request) {
  const org = await requirePermission("integration.write");
  if (!org.ok) return org.response;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  if (!telegramConfigured()) return NextResponse.json({ error: "Telegram alerts are not set up yet (bot token and chat id)." }, { status: 400 });

  const origin = publicOrigin(req);
  if (parsed.data.action === "connect" && !origin.startsWith("https://")) {
    return NextResponse.json({ error: "Telegram can only reach the live address. Open the tool at its public address and connect from there." }, { status: 400 });
  }
  const result = parsed.data.action === "connect" ? await setWebhook(`${origin}${WEBHOOK_PATH}`) : await deleteWebhook();
  await writeAuditLog({
    organizationId: org.organizationId,
    userId: org.userId,
    action: parsed.data.action === "connect" ? "telegram.questions_on" : "telegram.questions_off",
    entity: "Integration",
    meta: { ok: result.ok, host: hostOf(origin), error: result.error ?? null },
  });
  if (!result.ok) return NextResponse.json({ error: `Telegram did not accept it: ${result.error}` }, { status: 502 });
  return NextResponse.json({
    ok: true,
    message: parsed.data.action === "connect" ? "Connected. Send the bot a question in Telegram." : "Disconnected. The bot still sends alerts, it just no longer answers.",
  });
}
