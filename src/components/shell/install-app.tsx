"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { Download, X } from "lucide-react";

/**
 * Installing Agency OS as an app. Chrome, Edge and Android offer an install
 * prompt, which this holds until the person asks for it. Safari on iPhone
 * has no prompt, only "Add to Home Screen" in its Share menu, so there the
 * steps are shown instead.
 */

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const DISMISSED = "valiant-install-dismissed";
const CHANGED = "valiant-install-changed";

// The browser fires its prompt once per page load, before any component may be listening for it, so it is kept here.
let prompt: InstallPrompt | null = null;
const changed = () => window.dispatchEvent(new Event(CHANGED));

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    prompt = event as InstallPrompt;
    changed();
  });
  window.addEventListener("appinstalled", () => {
    prompt = null;
    changed();
  });
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(CHANGED, onChange);
  const standalone = window.matchMedia("(display-mode: standalone)");
  standalone.addEventListener("change", onChange);
  return () => {
    window.removeEventListener(CHANGED, onChange);
    standalone.removeEventListener("change", onChange);
  };
}

type InstallState = "installed" | "can_install" | "iphone" | "unavailable";

function installState(): InstallState {
  const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (standalone) return "installed";
  if (prompt) return "can_install";
  const ua = navigator.userAgent;
  const apple = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return apple ? "iphone" : "unavailable";
}

function wasDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISSED) === "1";
  } catch {
    return false;
  }
}

function useInstall() {
  const state = useSyncExternalStore<InstallState>(subscribe, installState, () => "unavailable");
  const dismissed = useSyncExternalStore(subscribe, wasDismissed, () => true);
  const [busy, setBusy] = useState(false);
  const install = async () => {
    if (!prompt) return;
    setBusy(true);
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === "accepted") prompt = null;
      changed();
    } finally {
      setBusy(false);
    }
  };
  const dismiss = () => {
    try {
      window.localStorage.setItem(DISMISSED, "1");
    } catch {
      // Private mode: the notice simply shows again next time.
    }
    changed();
  };
  return { state, dismissed, busy, install, dismiss };
}

const IPHONE_STEPS = "In Safari, tap the Share button, then Add to Home Screen.";

/**
 * Registers the offline notice and, where the device can install the tool
 * and the person has not said no, offers it in one line under the app bar.
 */
export function InstallBanner() {
  const { state, dismissed, busy, install, dismiss } = useInstall();

  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Without it the tool works the same; only the offline notice is missing.
    });
  }, []);

  if (dismissed || (state !== "can_install" && state !== "iphone")) return null;
  return (
    <div className="flex items-center gap-3 border-b border-card-border bg-card px-4 py-2 text-sm print:hidden lg:px-8">
      <Download className="h-4 w-4 shrink-0 text-valiant dark:text-red-300" aria-hidden />
      <p className="min-w-0 flex-1 text-xs sm:text-sm">
        {state === "iphone" ? <>Put Agency OS on your home screen: {IPHONE_STEPS}</> : "Install Agency OS on this device: it opens from its own icon, in its own window."}
      </p>
      {state === "can_install" ? (
        <button type="button" onClick={() => void install()} disabled={busy} className="shrink-0 rounded-lg bg-valiant px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
          {busy ? "Installing…" : "Install"}
        </button>
      ) : null}
      <button type="button" onClick={dismiss} aria-label="Hide this notice" className="shrink-0 rounded-lg border border-card-border p-1.5 text-muted hover:text-foreground">
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

/** The same offer on the Settings page, where it stays findable after the banner was closed. */
export function InstallCard() {
  const { state, busy, install } = useInstall();
  return (
    <div className="rounded-xl border border-card-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Install as an app</div>
          <p className="mt-2 text-sm">
            {state === "installed"
              ? "You are using the installed app."
              : state === "can_install"
                ? "This device can install Agency OS: it gets its own icon and opens in its own window."
                : state === "iphone"
                  ? IPHONE_STEPS
                  : "Open this page in Chrome or Edge. On Android: menu, then Install app (or Add to Home screen). On a computer: the install icon at the end of the address bar. On iPhone: Safari, Share, Add to Home Screen."}
          </p>
          <p className="mt-1 text-xs text-muted">
            It is the same tool at the same address, so it needs an internet connection. The AI team runs on the server and keeps working whether or not any device is on.
          </p>
        </div>
        {state === "can_install" ? (
          <button type="button" onClick={() => void install()} disabled={busy} className="shrink-0 rounded-lg bg-valiant px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
            {busy ? "Installing…" : "Install"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
