import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ organization: { findFirst: vi.fn() } }));
const ask = vi.hoisted(() => ({ answerQuestion: vi.fn(), askGate: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/team/ask", () => ask);

import { downloadFile, getWebhook, parseUpdate, secretMatches, sendReply, setWebhook, telegramConfigured, webhookSecret } from "@/lib/telegram/bot";
import { HELP_TEXT, handleTelegramUpdate, voiceProblemText } from "@/lib/telegram/handle";
import { speechStatus, transcribeVoice } from "@/lib/telegram/speech";

const env = { TELEGRAM_BOT_TOKEN: "123:test-token", TELEGRAM_CHAT_ID: "5550001", CRON_SECRET: "cron-secret-for-tests" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const textUpdate = (text: string, chat: number | string = 5550001, id = 991) => ({ update_id: id, message: { message_id: 42, chat: { id: chat }, text } });
const voiceUpdate = (seconds: number, id = 992) => ({ update_id: id, message: { message_id: 43, chat: { id: 5550001 }, voice: { file_id: "voice-file-1", duration: seconds, file_size: 9000 } } });

describe("Telegram bot: what it reads", () => {
  it("reads a text message or a voice note and nothing else", () => {
    expect(parseUpdate(textUpdate("  Kya rehta hai? "))).toEqual({ updateId: 991, chatId: "5550001", messageId: 42, text: "Kya rehta hai?", voice: null });
    expect(parseUpdate(voiceUpdate(7))).toEqual({ updateId: 992, chatId: "5550001", messageId: 43, text: null, voice: { fileId: "voice-file-1", seconds: 7, bytes: 9000 } });
    expect(parseUpdate({ update_id: 1, edited_message: { message_id: 1, chat: { id: 5550001 }, text: "x" } })).toBeNull();
    expect(parseUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 5550001 }, photo: [] } })).toBeNull();
    expect(parseUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 5550001 }, text: "   " } })).toBeNull();
    expect(parseUpdate({ message: { message_id: 1, chat: { id: 5550001 }, text: "x" } })).toBeNull();
    expect(parseUpdate(null)).toBeNull();
    expect(parseUpdate("hello")).toBeNull();
  });

  it("is off unless both the token and the chat are set", () => {
    expect(telegramConfigured(env)).toBe(true);
    expect(telegramConfigured({ TELEGRAM_BOT_TOKEN: "x" })).toBe(false);
    expect(telegramConfigured({})).toBe(false);
  });
});

describe("Telegram bot: the webhook secret", () => {
  it("derives a secret Telegram accepts, different for a different app secret or bot", () => {
    const s = webhookSecret(env)!;
    expect(s).toMatch(/^[a-f0-9]{64}$/);
    expect(webhookSecret(env)).toBe(s);
    expect(webhookSecret({ ...env, CRON_SECRET: "another" })).not.toBe(s);
    expect(webhookSecret({ ...env, TELEGRAM_BOT_TOKEN: "456:other" })).not.toBe(s);
    expect(s).not.toContain(env.CRON_SECRET);
  });

  it("refuses everything when the app has no secret, and anything that is not the secret", () => {
    expect(webhookSecret({ TELEGRAM_BOT_TOKEN: "x" })).toBeNull();
    expect(secretMatches("anything", { TELEGRAM_BOT_TOKEN: "x" })).toBe(false);
    expect(secretMatches(null, env)).toBe(false);
    expect(secretMatches("", env)).toBe(false);
    expect(secretMatches("wrong", env)).toBe(false);
    expect(secretMatches(webhookSecret(env)!.replace(/.$/, "0").replace(/^./, "f"), env)).toBe(webhookSecret(env)!.startsWith("f") && webhookSecret(env)!.endsWith("0"));
    expect(secretMatches(webhookSecret(env), env)).toBe(true);
  });
});

describe("Telegram bot: talking to Telegram", () => {
  it("replies in the chat, to the message, without markup", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ ok: true, result: { message_id: 50 } }));
    expect(await sendReply("5550001", "17 items are waiting.", 42, env, fetchImpl)).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.telegram.org/bot123:test-token/sendMessage");
    expect(JSON.parse(init.body)).toEqual({ chat_id: "5550001", text: "17 items are waiting.", reply_parameters: { message_id: 42, allow_sending_without_reply: true } });
  });

  it("reports a failure without passing on an error that could hold the token", async () => {
    expect(await sendReply("5550001", "x", null, env, vi.fn().mockRejectedValue(new Error("fetch failed https://api.telegram.org/bot123:test-token/sendMessage")))).toBe(false);
    const hook = await setWebhook("https://app.example.com/api/telegram/webhook", env, vi.fn().mockRejectedValue(new Error("bot123:test-token")));
    expect(hook).toEqual({ ok: false, error: "Telegram could not be reached" });
  });

  it("connects with the secret, messages only, and drops what was sent before", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ ok: true, result: true }));
    expect(await setWebhook("https://app.example.com/api/telegram/webhook", env, fetchImpl)).toEqual({ ok: true });
    expect(JSON.parse(fetchImpl.mock.calls[0]![1].body)).toEqual({
      url: "https://app.example.com/api/telegram/webhook",
      secret_token: webhookSecret(env),
      allowed_updates: ["message"],
      drop_pending_updates: true,
    });
    expect(await setWebhook("https://x", { TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "1" }, fetchImpl)).toMatchObject({ ok: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reads where messages go now and Telegram's last delivery problem", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ ok: true, result: { url: "https://app.example.com/api/telegram/webhook", pending_update_count: 2, last_error_message: "Wrong response from the webhook: 403 Forbidden", last_error_date: 1796572800 } }));
    expect(await getWebhook(env, fetchImpl)).toEqual({
      url: "https://app.example.com/api/telegram/webhook",
      pending: 2,
      lastError: "Wrong response from the webhook: 403 Forbidden",
      lastErrorAt: new Date(1796572800 * 1000).toISOString(),
    });
    expect(await getWebhook(env, vi.fn().mockResolvedValue(json({ ok: false, description: "Unauthorized" }, 401)))).toBeNull();
  });

  it("downloads a voice note, and refuses a file path that is not a plain path", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, result: { file_path: "voice/file_7.oga" } }))
      .mockResolvedValueOnce(new Response(Buffer.from("OggS-audio")));
    const bytes = await downloadFile("voice-file-1", env, fetchImpl);
    expect(bytes?.toString()).toBe("OggS-audio");
    expect(fetchImpl.mock.calls[1]![0]).toBe("https://api.telegram.org/file/bot123:test-token/voice/file_7.oga");
    const odd = vi.fn().mockResolvedValueOnce(json({ ok: true, result: { file_path: "voice/x.oga?redirect=http://evil" } }));
    expect(await downloadFile("voice-file-1", env, odd)).toBeNull();
    expect(odd).toHaveBeenCalledTimes(1);
  });
});

describe("voice notes: Google Speech-to-Text", () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const google = {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "speech-test@example.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }),
  };
  const withSpeech = (speech: () => Response) =>
    vi.fn(async (url: string | URL | Request) => (String(url).includes("oauth2.googleapis.com") ? json({ access_token: "token-1", expires_in: 3600 }) : speech())) as unknown as typeof fetch;

  it("is off without the Google service account", async () => {
    expect(await transcribeVoice(Buffer.from("x"), {})).toMatchObject({ ok: false, kind: "not_configured" });
    expect(await speechStatus({})).toBe("not_configured");
  });

  it("sends the voice note as Ogg Opus, Urdu first with English as the other language", async () => {
    const fetchImpl = withSpeech(() => json({ results: [{ alternatives: [{ transcript: "آج مجھے کیا کرنا ہے" }], languageCode: "ur-pk" }] }));
    const t = await transcribeVoice(Buffer.from("OggS-audio"), google, fetchImpl);
    expect(t).toEqual({ ok: true, text: "آج مجھے کیا کرنا ہے", language: "ur-pk" });
    const call = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[0]).includes("speech.googleapis.com"))!;
    const body = JSON.parse(call[1].body);
    expect(body.config).toMatchObject({ encoding: "OGG_OPUS", sampleRateHertz: 48000, languageCode: "ur-PK", alternativeLanguageCodes: ["en-US"] });
    expect(body.audio.content).toBe(Buffer.from("OggS-audio").toString("base64"));
    expect(call[1].headers.authorization).toBe("Bearer token-1");
  });

  it("joins the parts of a longer note and reports English when that is what it heard", async () => {
    const fetchImpl = withSpeech(() => json({ results: [{ alternatives: [{ transcript: "What is waiting" }], languageCode: "en-us" }, { alternatives: [{ transcript: " for my approval?" }] }] }));
    expect(await transcribeVoice(Buffer.from("x"), google, fetchImpl)).toEqual({ ok: true, text: "What is waiting for my approval?", language: "en-us" });
  });

  it("says the API is switched off, that nothing was heard, or that it failed", async () => {
    const disabled = withSpeech(() => json({ error: { code: 403, status: "PERMISSION_DENIED", message: "Cloud Speech-to-Text API has not been used in project 1 before or it is disabled.", details: [{ reason: "SERVICE_DISABLED" }] } }, 403));
    expect(await transcribeVoice(Buffer.from("x"), google, disabled)).toMatchObject({ ok: false, kind: "disabled" });
    expect(await speechStatus(google, disabled)).toBe("disabled");
    expect(await transcribeVoice(Buffer.from("x"), google, withSpeech(() => json({})))).toMatchObject({ ok: false, kind: "nothing_heard" });
    expect(await transcribeVoice(Buffer.from("x"), google, withSpeech(() => json({ error: {} }, 500)))).toMatchObject({ ok: false, kind: "error" });
    expect(await speechStatus(google, withSpeech(() => json({ error: { message: "audio is empty" } }, 400)))).toBe("ready");
    expect(await speechStatus(google, withSpeech(() => json({ error: {} }, 500)))).toBe("unknown");
  });
});

describe("Telegram bot: one message", () => {
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    sent.length = 0;
    db.organization.findFirst.mockReset().mockResolvedValue({ id: "org-1" });
    ask.answerQuestion.mockReset().mockResolvedValue({ answer: "17 cheezein approval ke intezar mein hain.", language: "roman_urdu", provider: "anthropic" });
    ask.askGate.mockReset().mockResolvedValue("ok");
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/file/bot")) return new Response(Buffer.from("OggS-audio"));
      const method = u.split("/").pop()!;
      sent.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
      if (method === "getFile") return json({ ok: true, result: { file_path: "voice/file_7.oga" } });
      return json({ ok: true, result: {} });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const replies = () => sent.filter((s) => s.method === "sendMessage");

  it("ignores every chat but the alerts chat, without a reply or a Claude call", async () => {
    expect(await handleTelegramUpdate(textUpdate("What is left?", 999), env)).toBe("ignored");
    expect(await handleTelegramUpdate({ update_id: 5, message: { message_id: 1, chat: { id: 5550001 }, sticker: {} } }, env)).toBe("ignored");
    expect(await handleTelegramUpdate(textUpdate("What is left?"), {})).toBe("ignored");
    expect(sent).toEqual([]);
    expect(ask.answerQuestion).not.toHaveBeenCalled();
  });

  it("answers a typed question in the language it was asked in, once", async () => {
    expect(await handleTelegramUpdate(textUpdate("Kya kya rehta hai?"), env)).toBe("answered");
    expect(ask.answerQuestion).toHaveBeenCalledWith({ organizationId: "org-1", question: "Kya kya rehta hai?", channel: "telegram_text", style: "match", dedupeKey: "tg:991" });
    expect(replies()).toHaveLength(1);
    expect(replies()[0]!.body).toMatchObject({ chat_id: "5550001", text: "17 cheezein approval ke intezar mein hain.", reply_parameters: { message_id: 42 } });

    ask.answerQuestion.mockResolvedValue({ answer: "", language: "english", provider: "rules", duplicate: true });
    expect(await handleTelegramUpdate(textUpdate("Kya kya rehta hai?"), env)).toBe("duplicate");
    expect(replies()).toHaveLength(1);
  });

  it("explains itself on a command instead of spending a question", async () => {
    expect(await handleTelegramUpdate(textUpdate("/start"), env)).toBe("help");
    expect(replies()[0]!.body.text).toBe(HELP_TEXT);
    expect(ask.answerQuestion).not.toHaveBeenCalled();
    expect(db.organization.findFirst).not.toHaveBeenCalled();
  });

  it("says when the day's questions are used up", async () => {
    ask.answerQuestion.mockResolvedValue({ answer: "Aaj ke 100 sawal poore ho gaye hain.", language: "roman_urdu", provider: "rules", limited: true });
    expect(await handleTelegramUpdate(textUpdate("Kya rehta hai?"), env)).toBe("limited");
    expect(replies()[0]!.body.text).toContain("poore ho gaye");
  });

  it("asks for a typed question when voice notes are not switched on", async () => {
    // No Google service account in this environment: the note is downloaded but cannot be transcribed.
    expect(await handleTelegramUpdate(voiceUpdate(8), env)).toBe("voice_problem");
    expect(replies()[0]!.body.text).toBe(voiceProblemText({ ok: false, kind: "not_configured", detail: "" }));
    expect(replies()[0]!.body.text).toContain("likh kar");
    expect(ask.answerQuestion).not.toHaveBeenCalled();
  });

  it("refuses a voice note over a minute before downloading it, and a repeat or over-limit one before anything", async () => {
    expect(await handleTelegramUpdate(voiceUpdate(75), env)).toBe("voice_problem");
    expect(sent.some((s) => s.method === "getFile")).toBe(false);
    expect(replies()[0]!.body.text).toContain("60 second");

    sent.length = 0;
    ask.askGate.mockResolvedValue("duplicate");
    expect(await handleTelegramUpdate(voiceUpdate(8), env)).toBe("duplicate");
    expect(sent).toEqual([]);

    ask.askGate.mockResolvedValue("limited");
    expect(await handleTelegramUpdate(voiceUpdate(8), env)).toBe("limited");
    expect(sent.some((s) => s.method === "getFile")).toBe(false);
    expect(ask.askGate).toHaveBeenCalledWith("org-1", "tg:992");
  });

  it("words each voice problem in both languages", () => {
    for (const kind of ["disabled", "nothing_heard", "error"] as const) {
      const t = voiceProblemText({ ok: false, kind, detail: "" });
      expect(t).toMatch(/Voice note/);
      expect(t).toMatch(/Please|not switched on|could not/);
    }
  });
});
