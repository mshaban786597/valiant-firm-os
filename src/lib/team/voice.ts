import { getGoogleAccessToken } from "@/lib/integrations/google-auth";

/**
 * Reads an answer aloud when the device itself has no voice for it. Phones
 * and computers often lack an Urdu voice; Google Cloud Text-to-Speech has
 * one, reached with the service account the tool already uses. Off until the
 * Text-to-Speech API is enabled on the Google Cloud project; until then it
 * says so, and the page falls back to showing the answer.
 */

type Env = Record<string, string | undefined>;
type FetchLike = typeof fetch;

const SCOPE = ["https://www.googleapis.com/auth/cloud-platform"];
const ENDPOINT = "https://texttospeech.googleapis.com/v1/text:synthesize";
const VOICES = "https://texttospeech.googleapis.com/v1/voices?languageCode=ur-IN";
/** An answer is a few sentences; anything longer is not read out. */
export const MAX_SPOKEN_CHARS = 1200;

export type SpokenLanguage = "urdu_script" | "english";

/** Google's Urdu voices are listed under ur-IN; the script and the words are the same Urdu. */
const LANGUAGE_CODE: Record<SpokenLanguage, string> = { urdu_script: "ur-IN", english: "en-US" };
/** The more natural voice for each language, asked for by name; if Google no longer has it, the language's default is used. */
const PREFERRED_VOICE: Record<SpokenLanguage, string> = { urdu_script: "ur-IN-Wavenet-A", english: "en-US-Neural2-C" };

export type Speech =
  | { ok: true; audioBase64: string; mime: "audio/mpeg" }
  | { ok: false; kind: "not_configured" | "disabled" | "error"; detail: string };

const isDisabled = (status: number, body: string) => status === 403 && /SERVICE_DISABLED|has not been used|is disabled|billing/i.test(body);

export async function synthesizeSpeech(text: string, language: SpokenLanguage, env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<Speech> {
  const token = await getGoogleAccessToken(SCOPE, env, fetchImpl);
  if (!token.ok) return { ok: false, kind: token.kind === "not_configured" ? "not_configured" : "error", detail: token.detail };
  const ask = (named: boolean) =>
    fetchImpl(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        input: { text: text.slice(0, MAX_SPOKEN_CHARS) },
        voice: { languageCode: LANGUAGE_CODE[language], ...(named ? { name: PREFERRED_VOICE[language] } : {}) },
        audioConfig: { audioEncoding: "MP3", speakingRate: 0.95 },
      }),
      signal: AbortSignal.timeout(20_000),
    });
  try {
    let res = await ask(true);
    // 400 means the named voice is not offered: fall back to the language's own default.
    if (res.status === 400) res = await ask(false);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (isDisabled(res.status, body)) return { ok: false, kind: "disabled", detail: "The Text-to-Speech API is not enabled on the Google Cloud project" };
      return { ok: false, kind: "error", detail: `Google Text-to-Speech returned HTTP ${res.status}` };
    }
    const json = (await res.json()) as { audioContent?: string };
    if (!json.audioContent) return { ok: false, kind: "error", detail: "Google Text-to-Speech returned no audio" };
    return { ok: true, audioBase64: json.audioContent, mime: "audio/mpeg" };
  } catch {
    return { ok: false, kind: "error", detail: "Google Text-to-Speech could not be reached" };
  }
}

export type VoiceStatus = "ready" | "disabled" | "not_configured" | "unknown";

/** Can the server read answers aloud? Lists the Urdu voices, which costs nothing: 200 when the API is on, 403 when it is not. */
export async function serverVoiceStatus(env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<VoiceStatus> {
  const token = await getGoogleAccessToken(SCOPE, env, fetchImpl);
  if (!token.ok) return token.kind === "not_configured" ? "not_configured" : "unknown";
  try {
    const res = await fetchImpl(VOICES, { headers: { authorization: `Bearer ${token.token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.ok) return "ready";
    return isDisabled(res.status, await res.text().catch(() => "")) ? "disabled" : "unknown";
  } catch {
    return "unknown";
  }
}
