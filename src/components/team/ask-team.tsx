"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Mic, Square, Volume2 } from "lucide-react";
import { errorMessageFromResponse } from "@/lib/api-error";

type Lang = "ur" | "en";
type AnswerLanguage = "english" | "roman_urdu" | "urdu_script";

interface Exchange {
  question: string;
  answer: string;
  language: AnswerLanguage;
  provider: "anthropic" | "rules";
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
  window.speechSynthesis.addEventListener("voiceschanged", load);
  return () => window.speechSynthesis.removeEventListener("voiceschanged", load);
}

const EXAMPLES = ["Aaj mujhe kya karna hai?", "Kya kya rehta hai?", "What is waiting for my approval?", "Which client needs attention?"];

const MIC_ERRORS: Record<string, string> = {
  "not-allowed": "The browser is not allowed to use the microphone. Allow it in the address bar, then press the microphone again.",
  "service-not-allowed": "This browser does not let pages listen. Type the question, or open the tool in Chrome.",
  "no-speech": "Nothing was heard. Press the microphone and speak again.",
  "audio-capture": "No microphone was found on this device.",
  network: "The browser's speech service could not be reached. Type the question instead.",
  "language-not-supported": "This browser cannot listen in that language. Try the other one, or type the question.",
};

/**
 * Ask the Assistant: type, or press the microphone and speak in Urdu or
 * English. A spoken question is answered aloud when the device has a voice
 * for the answer's language.
 */
export function AskTeam() {
  const [lang, setLang] = useState<Lang>("ur");
  const [question, setQuestion] = useState("");
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const canListen = useSyncExternalStore(never, () => recognitionClass() !== null, () => true);
  const voices = useSyncExternalStore(onVoices, voicesNow, () => NO_VOICES);
  const [speaking, setSpeaking] = useState(false);
  const recognition = useRef<Recognition | null>(null);

  // Leaving the page stops the voice and the microphone.
  useEffect(
    () => () => {
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
      recognition.current?.abort();
    },
    [],
  );

  const voiceFor = useCallback(
    (language: AnswerLanguage) => (language === "roman_urdu" ? null : voices.find((v) => v.lang.toLowerCase().startsWith(language === "urdu_script" ? "ur" : "en")) ?? null),
    [voices],
  );
  const hasUrduVoice = voiceFor("urdu_script") !== null;

  const speak = useCallback(
    (text: string, language: AnswerLanguage) => {
      const voice = voiceFor(language);
      if (!voice || !("speechSynthesis" in window)) return;
      window.speechSynthesis.cancel();
      const say = new SpeechSynthesisUtterance(text);
      say.voice = voice;
      say.lang = voice.lang;
      say.onend = () => setSpeaking(false);
      say.onerror = () => setSpeaking(false);
      setSpeaking(true);
      window.speechSynthesis.speak(say);
    },
    [voiceFor],
  );

  const ask = useCallback(
    async (text: string, via: "text" | "voice") => {
      const q = text.trim();
      if (q.length < 2 || busy) return;
      setBusy(true);
      setError(null);
      // Spoken Urdu is answered in Urdu script only when this device can read it aloud; otherwise in Roman Urdu on screen.
      const style = via === "text" ? "match" : lang === "en" ? "english" : hasUrduVoice ? "urdu_script" : "roman_urdu";
      try {
        const res = await fetch("/api/team/ask", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: q, via, style }),
        });
        if (!res.ok) return setError(await errorMessageFromResponse(res));
        const data = (await res.json()) as { answer: string; language: AnswerLanguage; provider: "anthropic" | "rules" };
        setExchanges((list) => [{ question: q, answer: data.answer, language: data.language, provider: data.provider }, ...list].slice(0, 5));
        setQuestion("");
        if (via === "voice") speak(data.answer, data.language);
      } catch {
        setError("The question could not be sent. Check the connection and try again.");
      } finally {
        setBusy(false);
      }
    },
    [busy, lang, hasUrduVoice, speak],
  );

  const listen = () => {
    const Cls = recognitionClass();
    if (!Cls) return;
    if (listening) return recognition.current?.stop();
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    setSpeaking(false);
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
    <div className="rounded-xl border border-card-border bg-card p-4 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Ask the Assistant</h2>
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
          className={`flex w-11 shrink-0 items-center justify-center rounded-lg border disabled:opacity-40 ${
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
        {EXAMPLES.map((ex) => (
          <button key={ex} type="button" disabled={busy} onClick={() => void ask(ex, "text")} className="rounded-full border border-card-border px-2.5 py-1 text-xs text-muted hover:border-valiant/40 hover:text-foreground disabled:opacity-50">
            {ex}
          </button>
        ))}
      </div>

      {!canListen ? <p className="mt-2 text-xs text-muted">This browser cannot listen, so the microphone is off. Type the question, or open the tool in Chrome.</p> : null}
      {canListen && lang === "ur" && !hasUrduVoice ? (
        <p className="mt-2 text-xs text-muted">This device has no Urdu voice, so a spoken Urdu question is answered on screen in Roman Urdu instead of aloud.</p>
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
              <div className="mt-1 flex items-center gap-3 text-xs text-muted">
                <span>{x.provider === "anthropic" ? "Answered by Claude from the tool's data just now." : "Claude was not available: these are the main counts only."}</span>
                {i === 0 && voiceFor(x.language) ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (speaking) {
                        window.speechSynthesis.cancel();
                        setSpeaking(false);
                      } else speak(x.answer, x.language);
                    }}
                    className="inline-flex items-center gap-1 font-semibold hover:text-foreground"
                  >
                    {speaking ? <Square size={12} /> : <Volume2 size={14} />}
                    {speaking ? "Stop" : "Read aloud"}
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-xs text-muted">
          It answers from what the tool holds right now and only reads: approving, sending and changing things stay on their own pages.
        </p>
      )}
    </div>
  );
}
