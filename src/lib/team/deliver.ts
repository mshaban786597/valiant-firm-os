import { prisma } from "@/lib/prisma";
import type { ChannelResult, ReportFile } from "@/lib/team/reports";

/**
 * Sends a file the owner asked for to the owner's own channels: the alerts
 * chat in Telegram and the alerts inbox. Never to a client or a prospect:
 * the addresses are the two the alerts already go to, read from the settings,
 * and nothing in a request can change them.
 */

type Env = Record<string, string | undefined>;
type FetchLike = typeof fetch;

async function toTelegram(file: ReportFile, caption: string, env: Env, fetchImpl: FetchLike): Promise<ChannelResult> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return "not_set_up";
  try {
    const form = new FormData();
    form.set("chat_id", env.TELEGRAM_CHAT_ID);
    form.set("caption", caption.slice(0, 900));
    form.set("document", new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.name);
    const res = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    const json = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return res.ok && json?.ok ? "sent" : "failed";
  } catch {
    // The address holds the bot token, so the error itself is never passed on.
    return "failed";
  }
}

async function toEmail(file: ReportFile, subject: string, text: string, env: Env, fetchImpl: FetchLike): Promise<ChannelResult> {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL_TO) return "not_set_up";
  try {
    const res = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.ALERT_EMAIL_FROM || "Valiant Agency OS <onboarding@resend.dev>",
        to: [env.ALERT_EMAIL_TO],
        subject: subject.slice(0, 200),
        text,
        attachments: [{ filename: file.name, content: file.bytes.toString("base64") }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

export interface Delivered {
  telegram?: ChannelResult;
  email?: ChannelResult;
}

/** Send the file where the owner asked, and record each attempt with the other alerts. */
export async function deliverFile(
  organizationId: string,
  file: ReportFile,
  about: { title: string; text: string },
  where: { telegram: boolean; email: boolean },
  env: Env = process.env,
  fetchImpl: FetchLike = fetch,
): Promise<Delivered> {
  const [telegram, email] = await Promise.all([
    where.telegram ? toTelegram(file, `${about.title}\n${about.text}`, env, fetchImpl) : Promise.resolve(undefined),
    where.email ? toEmail(file, about.title, `${about.text}\n\nThe file is attached: ${file.name}`, env, fetchImpl) : Promise.resolve(undefined),
  ]);
  const rows = [
    ...(telegram ? [{ channel: "telegram", result: telegram }] : []),
    ...(email ? [{ channel: "email", result: email }] : []),
  ];
  if (rows.length) {
    await prisma.notificationLog
      .createMany({
        data: rows.map((r) => ({
          organizationId,
          channel: r.channel,
          event: "team_report",
          title: `File: ${about.title}`.slice(0, 200),
          status: r.result === "sent" ? "sent" : r.result === "failed" ? "failed" : "skipped",
          error: r.result === "not_set_up" ? "Channel not configured" : r.result === "failed" ? "The provider did not accept the file" : null,
        })),
      })
      .catch(() => {});
  }
  return { ...(telegram ? { telegram } : {}), ...(email ? { email } : {}) };
}
