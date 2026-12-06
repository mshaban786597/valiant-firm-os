import { prisma } from "@/lib/prisma";
import { answerQuestion, askGate } from "@/lib/team/ask";
import { limitMessage } from "@/lib/team/assistant";
import { downloadFile, parseUpdate, sendReply, showTyping, telegramConfigured } from "@/lib/telegram/bot";
import { MAX_VOICE_SECONDS, transcribeVoice, type Transcript } from "@/lib/telegram/speech";

type Env = Record<string, string | undefined>;

export const HELP_TEXT = `Ask me about what is in Agency OS, by typing or with a voice note, in English or Urdu.

For example:
- Aaj mujhe kya karna hai?
- Kya kya rehta hai?
- What is waiting for my approval?
- Slow websites ki PDF bhejo
- Send me the open tasks as Excel

Main bata sakta hoon aur report ki file isi chat mein bhej sakta hoon. Payment, task ya lead add karna app ke andar hota hai.`;

/** Pure: what the bot says when a voice note could not be turned into text. */
export function voiceProblemText(t: Extract<Transcript, { ok: false }>): string {
  if (t.kind === "disabled" || t.kind === "not_configured") {
    return "Voice notes abhi nahi sun sakta: Google Speech-to-Text is project par chalu nahi hai. Tab tak sawal likh kar bhejein.\n\nVoice notes are not switched on yet (Google Speech-to-Text is not enabled). Please type the question for now.";
  }
  if (t.kind === "nothing_heard") {
    return "Voice note mein kuch samajh nahi aaya. Dobara bol kar ya likh kar bhejein.\n\nI could not make out any words. Please try again or type the question.";
  }
  return "Voice note abhi parha nahi ja saka. Thori der baad dobara bhejein ya likh kar poochein.\n\nThe voice note could not be read just now. Please try again or type the question.";
}

export type HandleResult = "ignored" | "help" | "answered" | "duplicate" | "limited" | "voice_problem" | "no_organization";

/**
 * One update from Telegram. Only the configured chat is answered: a message
 * from anywhere else is dropped without a reply, so the bot cannot be used by
 * a stranger to read the tool's data. Read-only: it answers, it never acts.
 */
export async function handleTelegramUpdate(update: unknown, env: Env = process.env): Promise<HandleResult> {
  if (!telegramConfigured(env)) return "ignored";
  const msg = parseUpdate(update);
  if (!msg || msg.chatId !== String(env.TELEGRAM_CHAT_ID).trim()) return "ignored";

  if (msg.text && msg.text.startsWith("/")) {
    await sendReply(msg.chatId, HELP_TEXT, msg.messageId, env);
    return "help";
  }

  // The bot and its chat are one setting for the whole app, so it speaks for the organization that has clients.
  const org = await prisma.organization.findFirst({ where: { clients: { some: { isDemo: false } } }, orderBy: { createdAt: "asc" }, select: { id: true } });
  if (!org) return "no_organization";
  const dedupeKey = `tg:${msg.updateId}`;

  if (msg.text) {
    void showTyping(msg.chatId, env);
    const result = await answerQuestion({ organizationId: org.id, question: msg.text, channel: "telegram_text", style: "match", dedupeKey });
    if (result.duplicate) return "duplicate";
    await sendReply(msg.chatId, result.answer, msg.messageId, env);
    return result.limited ? "limited" : "answered";
  }

  const voice = msg.voice!;
  const gate = await askGate(org.id, dedupeKey);
  if (gate === "duplicate") return "duplicate";
  if (gate === "limited") {
    await sendReply(msg.chatId, limitMessage("roman_urdu", ""), msg.messageId, env);
    return "limited";
  }
  if (voice.seconds > MAX_VOICE_SECONDS) {
    await sendReply(msg.chatId, `Voice note ${MAX_VOICE_SECONDS} second se chota rakhein.\n\nPlease keep a voice note under ${MAX_VOICE_SECONDS} seconds.`, msg.messageId, env);
    return "voice_problem";
  }
  void showTyping(msg.chatId, env);
  const audio = await downloadFile(voice.fileId, env);
  const heard: Transcript = audio ? await transcribeVoice(audio, env) : { ok: false, kind: "error", detail: "Telegram did not hand over the voice note" };
  if (!heard.ok) {
    console.warn(JSON.stringify({ event: "telegram.voice", ok: false, kind: heard.kind, detail: heard.detail }));
    await sendReply(msg.chatId, voiceProblemText(heard), msg.messageId, env);
    return "voice_problem";
  }
  // A spoken Urdu question comes back in Urdu script; the reply is Roman Urdu, which is how the owner reads.
  const style = heard.language.toLowerCase().startsWith("en") ? "english" : "roman_urdu";
  const result = await answerQuestion({ organizationId: org.id, question: heard.text, channel: "telegram_voice", style, dedupeKey });
  if (result.duplicate) return "duplicate";
  await sendReply(msg.chatId, `🎤 ${heard.text}\n\n${result.answer}`, msg.messageId, env);
  return result.limited ? "limited" : "answered";
}
