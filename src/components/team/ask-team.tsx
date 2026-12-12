"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Download, Mic, Square, Volume2 } from "lucide-react";
import { errorMessageFromResponse } from "@/lib/api-error";
import { yesOrNo } from "@/lib/team/actions";

type Lang = "ur" | "en";
type AnswerLanguage = "english" | "roman_urdu" | "urdu_script";

interface Pending {
  runId: string;
  title: string;
  lines: string[];
  warning: string | null;
}

interface Exchange {
  question: string;
  answer: string;
  language: AnswerLanguage;
  provider: "anthropic" | "rules";
  /** Something the Assistant understood it should add, waiting for a yes or a no. */
  pending: Pending | null;
  /** What happened to it once the owner answered. */
  outcome: { text: string; ok: boolean } | null;
  /** A report the Assistant made, to open or save from here. */
  file: { name: string; url: string } | null;
}

/** The part of the browser's speech recognition this box uses. Chrome and Edge have it; Firefox does not. */
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

function recognitionClass(): (new () => Recognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

// What the browser can do is read from the browser itself, not copied into state.
const never = () => () => {};
const NO_VOICES: SpeechSynthesisVoice[] = [];
let voiceList: SpeechSynthesisVoice[] | null = null;
function voicesNow(): SpeechSynthesisVoice[] {
  if (voiceList === null) voiceList = "speechSynthesis" in window ? window.speechSynthesis.getVoices() : NO_VOICES;
  return voiceList;
}
/** Browsers load their voices after the page; this tells the box when they arrive. */
function onVoices(changed: () => void): () => void {
  if (!("speechSynthesis" in window)) return () => {};
  const load = () => {
    voiceList = window.speechSynthesis.getVoices();
    changed();
  };
  window.addEventListener("voiceschanged", load);
  window.speechSynthesis.addEventListener("voiceschanged", load);
  return () => {
    window.removeEventListener("voiceschanged", load);
    window.speechSynthesis.removeEventListener("voiceschanged", load);
  };
}

// Whether the server can read an answer aloud, for a device with no voice of its own. Asked once per page load.
let serverVoice: "ready" | "off" | null = null;
let serverVoiceAsked = false;
const serverVoiceListeners = new Set<() => void>();
function onServerVoice(changed: () => void): () => void {
  serverVoiceListeners.add(changed);
  if (!serverVoiceAsked) {
    serverVoiceAsked = true;
    fetch("/api/team/speak", { credentials: "include" })
      .then((res) => (res.ok ? (res.json() as Promise<{ status?: string }>) : null))
      .then((json) => {
        serverVoice = json?.status === "ready" ? "ready" : "off";
      })
      .catch(() => {
        serverVoice = "off";
      })
      .finally(() => serverVoiceListeners.forEach((fn) => fn()));
  }
  return () => {
    serverVoiceListeners.delete(changed);
  };
}

const EXAMPLES = ["Aaj mujhe kya karna hai?", "Kya kya rehta hai?", "What is waiting for my approval?", "Which client needs attention?"];

const MIC_ERRORS: Record<string, string> = {
  "not-allowed": "The microphone is not allowed. Allow it for this app (the lock icon beside the address, or the app's permissions on a phone), then press the microphone again.",
  "service-not-allowed": "This browser does not let pages listen. Type the question, or open the tool in Chrome.",
  "no-speech": "Nothing was heard. Press the microphone and speak again.",
  "audio-capture": "No microphone was found on this device.",
  network: "The browser's speech service could not be reached. Type the question instead.",
  "language-not-supported": "This browser cannot listen in that language. Try the other one, or type the question.",
};

/** The few words said aloud after a yes or a no, in the language of the conversation. */
const SAID: Record<"saved" | "cancelled" | "failed", Record<"english" | "urdu_script", string>> = {
  saved: { english: "Done. It is saved.", urdu_script: "ہو گیا۔ محفوظ کر دیا ہے۔" },
  cancelled: { english: "Cancelled. Nothing was saved.", urdu_script: "منسوخ کر دیا۔ کچھ محفوظ نہیں ہوا۔" },
  failed: { english: "That could not be saved.", urdu_script: "یہ محفوظ نہیں ہو سکا۔" },
};

/**
 * Talk to the Assistant: type, or press the microphone and speak in Urdu or
 * English. A spoken question is answered aloud, with the device's own voice
 * or, when it has none for the language, the server's. When the owner tells
 * it to add something, it shows what it understood and saves only on a yes.
 */
export function AskTeam({ compact = false }: { compact?: boolean }) {
  const [lang, setLang] = useState<Lang>("ur");
  const [question, setQuestion] = useState("");
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const canListen = useSyncExternalStore(never, () => recognitionClass() !== null, () => true);
  const voices = useSyncExternalStore(onVoices, voicesNow, () => NO_VOICES);
  const serverVoiceReady = useSyncExternalStore(onServerVoice, () => serverVoice === "ready", () => false);
  const [speaking, setSpeaking] = useState(false);
  const recognition = useRef<Recognition | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);

  const stopSpeaking = useCallback(() => {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    audio.current?.pause();
    audio.current = null;
    setSpeaking(false);
  }, []);

  // Leaving the page stops the voice and the microphone.
  useEffect(
    () => () => {
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
      audio.current?.pause();
      recognition.current?.abort();
    },
    [],
  );

  const voiceFor = useCallback(
    (language: AnswerLanguage) => {
      if (language === "roman_urdu") return null;
      const mine = voices.filter((v) => v.lang.toLowerCase().replace("_", "-").startsWith(language === "urdu_script" ? "ur" : "en"));
      // A device often has two voices for a language: the one that is not built in is the more natural.
      return mine.find((v) => !v.localService) ?? mine[0] ?? null;
    },
    [voices],
  );
  /** Roman Urdu cannot be read by any voice; the rest can, by the device or by the server. */
  const canSpeak = useCallback((language: AnswerLanguage) => language !== "roman_urdu" && (voiceFor(language) !== null || serverVoiceReady), [voiceFor, serverVoiceReady]);

  const speak = useCallback(
    async (text: string, language: AnswerLanguage) => {
      stopSpeaking();
      if (language === "roman_urdu") return;
      const voice = voiceFor(language);
      // Urdu sounds better from the server's voice than from most phones' own, so that is used when it is switched on.
      const preferServer = language === "urdu_script" && serverVoiceReady;
      if (voice && !preferServer && "speechSynthesis" in window) {
        const say = new SpeechSynthesisUtterance(text);
        say.voice = voice;
        say.lang = voice.lang.replace("_", "-");
        // A little slower than the default: phone voices rush Urdu.
        say.rate = language === "urdu_script" ? 0.9 : 1;
        say.onend = () => setSpeaking(false);
        say.onerror = () => setSpeaking(false);
        setSpeaking(true);
        window.speechSynthesis.speak(say);
        return;
      }
      if (!serverVoiceReady) return;
      setSpeaking(true);
      try {
        const res = await fetch("/api/team/speak", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, language }),
        });
        if (!res.ok) return setSpeaking(false);
        const data = (await res.json()) as { audio: string; mime: string };
        const player = new Audio(`data:${data.mime};base64,${data.audio}`);
        audio.current = player;
        player.onended = () => setSpeaking(false);
        player.onerror = () => setSpeaking(false);
        await player.play();
      } catch {
        setSpeaking(false);
      }
    },
    [voiceFor, serverVoiceReady, stopSpeaking],
  );

  /** The owner's yes or no to what the Assistant understood it should add. */
  const decide = useCallback(
    async (pending: Pending, decision: "confirm" | "cancel", aloud: AnswerLanguage | null) => {
      setBusy(true);
      setError(null);
      let outcome: { text: string; ok: boolean };
      try {
        const res = await fetch("/api/team/act", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ runId: pending.runId, decision }),
        });
        outcome = res.ok ? { text: ((await res.json()) as { message: string }).message, ok: true } : { text: await errorMessageFromResponse(res), ok: false };
      } catch {
        outcome = { text: "That could not be sent. Check the connection and try again.", ok: false };
      }
      setExchanges((list) => list.map((x) => (x.pending?.runId === pending.runId ? { ...x, pending: outcome.ok ? null : x.pending, outcome } : x)));
      setQuestion("");
      setBusy(false);
      if (aloud && aloud !== "roman_urdu") void speak(SAID[!outcome.ok ? "failed" : decision === "confirm" ? "saved" : "cancelled"][aloud], aloud);
    },
    [speak],
  );

  const ask = useCallback(
    async (text: string, via: "text" | "voice") => {
      const q = text.trim();
      if (q.length < 2 || busy) return;
      // Spoken Urdu is answered in Urdu script when something can read it aloud; otherwise in Roman Urdu on screen.
      const style = via === "text" ? "match" : lang === "en" ? "english" : canSpeak("urdu_script") ? "urdu_script" : "roman_urdu";

      // A plain yes or no answers the proposal on screen instead of being a new question.
      const waiting = exchanges[0]?.pending;
      const reply = waiting ? yesOrNo(q) : null;
      if (waiting && reply) return decide(waiting, reply === "yes" ? "confirm" : "cancel", via === "voice" ? (lang === "en" ? "english" : style === "urdu_script" ? "urdu_script" : null) : null);

      setBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/team/ask", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: q,
            via,
            style,
            // The last few turns, oldest first, so "and the others?" is understood.
            history: exchanges
              .slice(0, 3)
              .reverse()
              .map((x) => ({ question: x.question, answer: x.answer })),
          }),
        });
        if (!res.ok) return setError(await errorMessageFromResponse(res));
        const data = (await res.json()) as { answer: string; language: AnswerLanguage; provider: "anthropic" | "rules"; pending: Pending | null; file: { name: string; url: string } | null };
        setExchanges((list) => [{ question: q, answer: data.answer, language: data.language, provider: data.provider, pending: data.pending, outcome: null, file: data.file ?? null }, ...list].slice(0, 6));
        setQuestion("");
        if (via === "voice") void speak(data.answer, data.language);
      } catch {
        setError("The question could not be sent. Check the connection and try again.");
      } finally {
        setBusy(false);
      }
    },
    [busy, lang, canSpeak, exchanges, decide, speak],
  );

  const listen = () => {
    const Cls = recognitionClass();
    if (!Cls) return;
    if (listening) return recognition.current?.stop();
    stopSpeaking();
    setError(null);
    const r = new Cls();
    r.lang = lang === "ur" ? "ur-PK" : "en-US";
    r.interimResults = true;
    r.continuous = false;
    let heard = "";
    r.onresult = (e) => {
      heard = Array.from(e.results)
        .map((res) => res[0]?.transcript ?? "")
        .join(" ")
        .trim();
      setQuestion(heard);
    };
    r.onerror = (e) => {
      if (e.error !== "aborted") setError(MIC_ERRORS[e.error] ?? "The microphone stopped. Try again, or type the question.");
    };
    r.onend = () => {
      setListening(false);
      recognition.current = null;
      if (heard) void ask(heard, "voice");
    };
    recognition.current = r;
    setListening(true);
    try {
      r.start();
    } catch {
      setListening(false);
      setError("The microphone could not be started. Try again, or type the question.");
    }
  };

  return (
    <div className={compact ? "p-3" : "rounded-xl border border-card-border bg-card p-4 shadow-card"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{compact ? "Talk to the Assistant" : "Ask the Assistant"}</h2>
        <div className="flex items-center gap-1 text-xs" role="group" aria-label="Language for the microphone">
          <span className="mr-1 text-muted">Speak in</span>
          {(["ur", "en"] as const).map((l) => (
            <button
              key={l}
              type="button"
              onClick={() => setLang(l)}
              aria-pressed={lang === l}
              className={`rounded-md border px-2 py-1 font-semibold ${lang === l ? "border-valiant bg-valiant text-white" : "border-card-border hover:border-valiant/40"}`}
            >
              {l === "ur" ? "اردو" : "English"}
            </button>
          ))}
        </div>
      </div>

      <form
        className="mt-3 flex items-stretch gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(question, "text");
        }}
      >
        <button
          type="button"
          onClick={listen}
          disabled={!canListen || busy}
          aria-label={listening ? "Stop listening" : "Ask by voice"}
          title={canListen ? (listening ? "Stop listening" : "Ask by voice") : "This browser cannot listen"}
          className={`flex shrink-0 items-center justify-center rounded-lg border disabled:opacity-40 ${compact ? "w-12" : "w-11"} ${
            listening ? "animate-pulse border-valiant bg-valiant text-white" : "border-card-border hover:border-valiant/40"
          }`}
        >
          {listening ? <Square size={16} /> : <Mic size={18} />}
        </button>
        <input
          dir="auto"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          maxLength={600}
          placeholder={listening ? "Listening…" : "Aaj mujhe kya karna hai?  ·  What is left to do?"}
          aria-label="Your question"
          className="min-w-0 flex-1 rounded-lg border border-card-border bg-background px-3 py-2 text-sm outline-none focus:border-valiant/60"
        />
        <button type="submit" disabled={busy || question.trim().length < 2} className="rounded-lg bg-valiant px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
          {busy ? "Thinking…" : "Ask"}
        </button>
      </form>

      <div className="mt-2 flex flex-wrap gap-1.5">
        {(compact ? EXAMPLES.slice(0, 2) : EXAMPLES).map((ex) => (
          <button key={ex} type="button" disabled={busy} onClick={() => void ask(ex, "text")} className="rounded-full border border-card-border px-2.5 py-1 text-xs text-muted hover:border-valiant/40 hover:text-foreground disabled:opacity-50">
            {ex}
          </button>
        ))}
      </div>

      {!canListen ? <p className="mt-2 text-xs text-muted">This browser cannot listen, so the microphone is off. Type the question, or open the tool in Chrome.</p> : null}
      {canListen && lang === "ur" && !canSpeak("urdu_script") ? (
        <p className="mt-2 text-xs text-muted">
          Nothing here can read Urdu aloud yet, so a spoken Urdu question is answered on screen in Roman Urdu. To hear it: have Google Text-to-Speech switched on for
          the tool (the clearest Urdu voice), or install an Urdu voice on this device (on Android: Settings, then Text-to-speech output, then install voice data for
          Urdu).
        </p>
      ) : null}
      {error ? <p className="mt-2 text-xs text-valiant dark:text-red-300">{error}</p> : null}

      {exchanges.length ? (
        <div className="mt-3 space-y-3 border-t border-card-border pt-3" aria-live="polite">
          {exchanges.map((x, i) => (
            <div key={exchanges.length - i} className={i === 0 ? "" : "opacity-70"}>
              <p dir="auto" className="text-xs text-muted">
                {x.question}
              </p>
              <p dir="auto" className="mt-1 whitespace-pre-line text-sm">
                {x.answer}
              </p>

              {x.pending ? (
                <div className="mt-2 rounded-lg border border-valiant/40 bg-valiant-soft p-2.5">
                  <p className="text-sm font-semibold">{x.pending.title}</p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
                    {x.pending.lines.map((line, k) => (
                      <li key={k}>{line}</li>
                    ))}
                  </ul>
                  {x.pending.warning ? <p className="mt-1 text-xs">{x.pending.warning}</p> : null}
                  {i === 0 ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button type="button" disabled={busy} onClick={() => void decide(x.pending!, "confirm", null)} className="rounded-lg bg-valiant px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
                        Confirm
                      </button>
                      <button type="button" disabled={busy} onClick={() => void decide(x.pending!, "cancel", null)} className="rounded-lg border border-card-border bg-card px-3 py-1.5 text-xs font-semibold disabled:opacity-50">
                        Cancel
                      </button>
                      <span className="text-xs text-muted">Nothing is saved until you confirm. You can also say &quot;haan&quot; or &quot;nahi&quot;.</span>
                    </div>
                  ) : (
                    <p className="mt-1 text-xs text-muted">Not confirmed. Say it again if you still want it saved.</p>
                  )}
                </div>
              ) : null}
              {x.outcome ? <p className={`mt-2 text-sm font-medium ${x.outcome.ok ? "" : "text-valiant dark:text-red-300"}`}>{x.outcome.text}</p> : null}
              {x.file ? (
                <a href={x.file.url} download={x.file.name} className="mt-2 inline-flex items-center gap-2 rounded-lg border border-card-border bg-background px-3 py-2 text-xs font-semibold hover:border-valiant/40">
                  <Download size={14} />
                  {x.file.name}
                </a>
              ) : null}

              <div className="mt-1 flex items-center gap-3 text-xs text-muted">
                <span>{x.provider === "anthropic" ? "Answered by Claude from the tool's data just now." : "Claude was not available: these are the main counts only."}</span>
                {i === 0 && canSpeak(x.language) ? (
                  <button type="button" onClick={() => (speaking ? stopSpeaking() : void speak(x.answer, x.language))} className="inline-flex items-center gap-1 font-semibold hover:text-foreground">
                    {speaking ? <Square size={12} /> : <Volume2 size={14} />}
                    {speaking ? "Stop" : "Read aloud"}
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : compact ? null : (
        <p className="mt-3 text-xs text-muted">
          It answers from what the tool holds right now. Ask for a report (&quot;slow websites ki PDF bhejo&quot;, &quot;Polar ki report jab final ho mujhe dena&quot;) and it sends the file to your Telegram or email.
          Tell it a client paid, a task is done, or to add a task or a lead, and it shows what it understood and saves only when you confirm.
        </p>
      )}
    </div>
  );
}
