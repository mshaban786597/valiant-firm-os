"use client";

import { useEffect, useState } from "react";
import { useToast } from "@/components/ui/toast-provider";
import { useCan } from "@/components/providers/permissions-provider";
import { StatusBadge } from "@/components/ui/status-badge";
import { errorMessageFromResponse } from "@/lib/api-error";

interface Status {
  state: "not_configured" | "unreachable" | "off" | "here" | "elsewhere";
  otherHost?: string | null;
  pending?: number;
  lastError?: string | null;
  lastErrorAt?: string | null;
  voice?: "ready" | "disabled" | "not_configured" | "unknown";
}

const VOICE_LINE: Record<NonNullable<Status["voice"]>, string> = {
  ready: "Voice notes: on, in Urdu and English (up to one minute each).",
  disabled: "Voice notes: off. Google Speech-to-Text is not enabled on the Google Cloud project, so the bot asks you to type instead.",
  not_configured: "Voice notes: off. The Google service account is not set up.",
  unknown: "Voice notes: could not be checked just now.",
};

/** The bot's current state, or null when it could not be read. */
async function readStatus(): Promise<Status | null> {
  try {
    const res = await fetch("/api/team/telegram", { credentials: "include" });
    return res.ok ? ((await res.json()) as Status) : null;
  } catch {
    return null;
  }
}

/** Lets the owner turn the Telegram bot's answers on or off, and shows whether voice notes work. */
export function TelegramQuestions() {
  const toast = useToast();
  const canChange = useCan()("integration.write");
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const show = (s: Status | null) => {
    setFailed(s === null);
    if (s) setStatus(s);
  };

  useEffect(() => {
    let open = true;
    void readStatus().then((s) => {
      if (open) show(s);
    });
    return () => {
      open = false;
    };
  }, []);

  const change = async (action: "connect" | "disconnect") => {
    setBusy(true);
    try {
      const res = await fetch("/api/team/telegram", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) return toast.error(await errorMessageFromResponse(res));
      toast.success(((await res.json()) as { message: string }).message);
      show(await readStatus());
    } finally {
      setBusy(false);
    }
  };

  const state = status?.state;
  const badge =
    state === "here"
      ? { label: "Answering", variant: "success" as const }
      : state === "elsewhere"
        ? { label: "Connected elsewhere", variant: "warning" as const }
        : state === "off"
          ? { label: "Alerts only", variant: "neutral" as const }
          : state === "not_configured"
            ? { label: "Not set up", variant: "neutral" as const }
            : null;

  return (
    <div className="rounded-xl border border-card-border bg-card p-4 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Ask in Telegram</h2>
        {badge ? <StatusBadge label={badge.label} variant={badge.variant} /> : null}
      </div>

      <p className="mt-2 text-sm">
        {failed
          ? "The Telegram status could not be read just now."
          : !status
            ? "Checking Telegram…"
            : state === "not_configured"
              ? "Telegram alerts are not set up (bot token and chat id), so the bot cannot answer yet."
              : state === "unreachable"
                ? "Telegram could not be reached just now. Reload the page to check again."
                : state === "here"
                  ? "Write to the alerts bot, or send it a voice note, and it answers there. Only the alerts chat is answered; anyone else is ignored."
                  : state === "elsewhere"
                    ? `The bot's incoming messages currently go to another address (${status.otherHost || "unknown"}). Connecting here moves them to this tool.`
                    : "The bot sends alerts but does not answer yet. Connect it and you can ask it the same questions from your phone, typed or as a voice note."}
      </p>

      {status && (state === "here" || state === "off" || state === "elsewhere") && status.voice ? <p className="mt-2 text-xs text-muted">{VOICE_LINE[status.voice]}</p> : null}
      {state === "here" && status?.lastError ? (
        <p className="mt-2 text-xs text-muted">
          Telegram&apos;s last delivery problem: {status.lastError}
          {status.lastErrorAt ? ` (${status.lastErrorAt.slice(0, 16).replace("T", " ")} UTC)` : ""}.
        </p>
      ) : null}

      {canChange && (state === "off" || state === "elsewhere" || state === "here") ? (
        <div className="mt-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void change(state === "here" ? "disconnect" : "connect")}
            className={
              state === "here"
                ? "rounded-lg border border-card-border px-2.5 py-1.5 text-xs font-semibold hover:border-valiant/40 disabled:opacity-50"
                : "rounded-lg bg-valiant px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
            }
          >
            {busy ? "Working…" : state === "here" ? "Stop answering in Telegram" : state === "elsewhere" ? "Connect here instead" : "Connect Telegram questions"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
