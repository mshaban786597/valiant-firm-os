import crypto from "crypto";

/**
 * The Telegram bot, beyond sending alerts: reading what the owner writes or
 * says to it. Everything is gated on the same two settings the alerts use
 * (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID); with either missing nothing here
 * calls Telegram.
 */

type Env = Record<string, string | undefined>;
type FetchLike = typeof fetch;

export function telegramConfigured(env: Env = process.env): boolean {
  return !!env.TELEGRAM_BOT_TOKEN && !!env.TELEGRAM_CHAT_ID;
}

/**
 * The secret Telegram sends back with every update, so the webhook can tell
 * Telegram from anyone else. Derived from a secret the app already has, so
 * there is no extra setting to keep; null when the app has no secret at all,
 * and then the webhook refuses everything.
 */
export function webhookSecret(env: Env = process.env): string | null {
  const base = env.CRON_SECRET || env.NEXTAUTH_SECRET || env.AUTH_SECRET;
  if (!base || !env.TELEGRAM_BOT_TOKEN) return null;
  return crypto.createHmac("sha256", base).update(`telegram-webhook:${env.TELEGRAM_BOT_TOKEN}`).digest("hex");
}

export function secretMatches(given: string | null, env: Env = process.env): boolean {
  const expected = webhookSecret(env);
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface IncomingMessage {
  updateId: number;
  chatId: string;
  messageId: number;
  text: string | null;
  voice: { fileId: string; seconds: number; bytes: number | null } | null;
}

/** Pure: the one kind of update the bot reads, a new message with text or a voice note. */
export function parseUpdate(update: unknown): IncomingMessage | null {
  const u = update as { update_id?: unknown; message?: Record<string, unknown> } | null;
  if (!u || typeof u.update_id !== "number" || !u.message || typeof u.message !== "object") return null;
  const m = u.message as {
    message_id?: unknown;
    chat?: { id?: unknown };
    text?: unknown;
    voice?: { file_id?: unknown; duration?: unknown; file_size?: unknown };
  };
  const chatId = m.chat?.id;
  if (typeof m.message_id !== "number" || (typeof chatId !== "number" && typeof chatId !== "string")) return null;
  const text = typeof m.text === "string" && m.text.trim() ? m.text.trim() : null;
  const voice =
    m.voice && typeof m.voice.file_id === "string"
      ? { fileId: m.voice.file_id, seconds: typeof m.voice.duration === "number" ? m.voice.duration : 0, bytes: typeof m.voice.file_size === "number" ? m.voice.file_size : null }
      : null;
  if (!text && !voice) return null;
  return { updateId: u.update_id, chatId: String(chatId), messageId: m.message_id, text, voice };
}

interface ApiReply<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

async function call<T>(method: string, body: Record<string, unknown>, env: Env, fetchImpl: FetchLike): Promise<ApiReply<T>> {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, description: "TELEGRAM_BOT_TOKEN is not set" };
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as ApiReply<T> | null;
    if (json && typeof json.ok === "boolean") return json;
    return { ok: false, description: `Telegram answered HTTP ${res.status}` };
  } catch {
    // The address holds the bot token, so the error itself is never passed on.
    return { ok: false, description: "Telegram could not be reached" };
  }
}

/** Reply in the chat the question came from. Telegram allows 4096 characters; answers are far shorter. */
export async function sendReply(chatId: string, text: string, replyTo: number | null, env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<boolean> {
  const body: Record<string, unknown> = { chat_id: chatId, text: text.slice(0, 4000) };
  if (replyTo !== null) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  return (await call("sendMessage", body, env, fetchImpl)).ok;
}

/** Shows "typing…" in the chat while the answer is written. Failure does not matter. */
export async function showTyping(chatId: string, env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<void> {
  await call("sendChatAction", { chat_id: chatId, action: "typing" }, env, fetchImpl);
}

/** The bytes of a file sent to the bot (a voice note). Null when Telegram does not hand it over. */
export async function downloadFile(fileId: string, env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<Buffer | null> {
  const file = await call<{ file_path?: string }>("getFile", { file_id: fileId }, env, fetchImpl);
  const path = file.result?.file_path;
  if (!file.ok || !path || !/^[\w./-]+$/.test(path)) return null;
  try {
    const res = await fetchImpl(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${path}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

export interface WebhookInfo {
  /** The address Telegram sends messages to; empty when none is set. */
  url: string;
  pending: number;
  lastError: string | null;
  lastErrorAt: string | null;
}

export async function getWebhook(env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<WebhookInfo | null> {
  const info = await call<{ url?: string; pending_update_count?: number; last_error_message?: string; last_error_date?: number }>("getWebhookInfo", {}, env, fetchImpl);
  if (!info.ok || !info.result) return null;
  return {
    url: info.result.url ?? "",
    pending: info.result.pending_update_count ?? 0,
    lastError: info.result.last_error_message ?? null,
    lastErrorAt: info.result.last_error_date ? new Date(info.result.last_error_date * 1000).toISOString() : null,
  };
}

/** Tell Telegram to send the bot's messages to this app. Old unread messages are dropped, not answered late. */
export async function setWebhook(url: string, env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<{ ok: boolean; error?: string }> {
  const secret = webhookSecret(env);
  if (!secret) return { ok: false, error: "The app has no secret to protect the connection with" };
  const res = await call("setWebhook", { url, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true }, env, fetchImpl);
  return res.ok ? { ok: true } : { ok: false, error: res.description ?? "Telegram refused" };
}

export async function deleteWebhook(env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<{ ok: boolean; error?: string }> {
  const res = await call("deleteWebhook", { drop_pending_updates: true }, env, fetchImpl);
  return res.ok ? { ok: true } : { ok: false, error: res.description ?? "Telegram refused" };
}
