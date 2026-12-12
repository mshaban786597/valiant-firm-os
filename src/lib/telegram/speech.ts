import { getGoogleAccessToken } from "@/lib/integrations/google-auth";

/**
 * Turns a Telegram voice note into text with Google Speech-to-Text, using the
 * service account the tool already has. Urdu first, English as the other
 * language it may hear. Off until the Speech-to-Text API is enabled on the
 * Google Cloud project; until then it says so instead of failing silently.
 */

type Env = Record<string, string | undefined>;
type FetchLike = typeof fetch;

const SCOPE = ["https://www.googleapis.com/auth/cloud-platform"];
const ENDPOINT = "https://speech.googleapis.com/v1p1beta1/speech:recognize";
/** One synchronous request takes at most a minute of audio. */
export const MAX_VOICE_SECONDS = 60;

export type Transcript =
  | { ok: true; text: string; language: string }
  | { ok: false; kind: "not_configured" | "disabled" | "nothing_heard" | "error"; detail: string };

function recognizeBody(audioBase64: string) {
  return {
    config: {
      // Telegram voice notes are Opus in an Ogg container at 48 kHz.
      encoding: "OGG_OPUS",
      sampleRateHertz: 48000,
      languageCode: "ur-PK",
      alternativeLanguageCodes: ["en-US"],
      enableAutomaticPunctuation: true,
    },
    audio: { content: audioBase64 },
  };
}

/** Google says "SERVICE_DISABLED" (or "has not been used") when the API is not enabled on the project. */
function isDisabled(status: number, body: string): boolean {
  return status === 403 && /SERVICE_DISABLED|has not been used|is disabled|billing/i.test(body);
}

export async function transcribeVoice(audio: Buffer, env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<Transcript> {
  const token = await getGoogleAccessToken(SCOPE, env, fetchImpl);
  if (!token.ok) return { ok: false, kind: token.kind === "not_configured" ? "not_configured" : "error", detail: token.detail };
  try {
    const res = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
      body: JSON.stringify(recognizeBody(audio.toString("base64"))),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (isDisabled(res.status, body)) return { ok: false, kind: "disabled", detail: "The Speech-to-Text API is not enabled on the Google Cloud project" };
      return { ok: false, kind: "error", detail: `Google Speech-to-Text returned HTTP ${res.status}` };
    }
    const json = (await res.json()) as { results?: { alternatives?: { transcript?: string }[]; languageCode?: string }[] };
    const parts = (json.results ?? []).map((r) => r.alternatives?.[0]?.transcript?.trim() ?? "").filter(Boolean);
    if (parts.length === 0) return { ok: false, kind: "nothing_heard", detail: "No speech was recognised in the voice note" };
    return { ok: true, text: parts.join(" "), language: (json.results ?? []).find((r) => r.languageCode)?.languageCode ?? "ur-pk" };
  } catch {
    return { ok: false, kind: "error", detail: "Google Speech-to-Text could not be reached" };
  }
}

export type SpeechStatus = "ready" | "disabled" | "not_configured" | "unknown";

/**
 * Is voice transcription usable? Sends a request with no audio: Google
 * answers 400 when the API is on and 403 when it is not. Nothing is billed.
 */
export async function speechStatus(env: Env = process.env, fetchImpl: FetchLike = fetch): Promise<SpeechStatus> {
  const token = await getGoogleAccessToken(SCOPE, env, fetchImpl);
  if (!token.ok) return token.kind === "not_configured" ? "not_configured" : "unknown";
  try {
    const res = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
      body: JSON.stringify(recognizeBody("")),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok || res.status === 400) return "ready";
    if (isDisabled(res.status, await res.text().catch(() => ""))) return "disabled";
    return "unknown";
  } catch {
    return "unknown";
  }
}
