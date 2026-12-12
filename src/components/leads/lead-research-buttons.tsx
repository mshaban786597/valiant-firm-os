"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast-provider";
import { useCan } from "@/components/providers/permissions-provider";
import { errorMessageFromResponse } from "@/lib/api-error";

interface Status {
  reviewing: boolean;
  review: { at: string; ok: boolean; headline: string } | null;
  email: { at: string; ok: boolean; headline: string } | null;
}

/** How often the page looks, and for how long, before it stops waiting. */
const EVERY_MS = 6_000;
const GIVE_UP_MS = 4 * 60_000;

/**
 * "Review now" and "Write the email" for one lead. Both take about a minute
 * on the server, so the buttons start the work and the page looks every few
 * seconds until the result is stored, then shows it. Nothing is sent.
 */
export function LeadResearchButtons({ leadId, hasWebsite, hasReview }: { leadId: string; hasWebsite: boolean; hasReview: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const can = useCan();
  const [waiting, setWaiting] = useState<"review" | "email" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => void (timer.current && clearInterval(timer.current)), []);

  function waitFor(what: "review" | "email", since: number) {
    const started = Date.now();
    setWaiting(what);
    timer.current = setInterval(async () => {
      const done = (text: string, ok: boolean) => {
        if (timer.current) clearInterval(timer.current);
        timer.current = null;
        setWaiting(null);
        setNote(text);
        if (ok) toast.success(text);
        else toast.error(text);
        router.refresh();
      };
      if (Date.now() - started > GIVE_UP_MS) return done("This is taking longer than usual. It carries on in the background: open the page again in a few minutes.", false);
      try {
        const res = await fetch(`/api/leads/${leadId}/research`, { credentials: "include" });
        if (!res.ok) return;
        const s = (await res.json()) as Status;
        const result = what === "review" ? s.review : s.email;
        // Only a result written after the button was pressed counts.
        if (result && new Date(result.at).getTime() >= since) return done(result.headline, result.ok);
        // The review failed, so no email will follow it.
        if (what === "email" && s.review && !s.review.ok && new Date(s.review.at).getTime() >= since) return done(s.review.headline, false);
      } catch {
        // A dropped request is tried again on the next look.
      }
    }, EVERY_MS);
  }

  async function start(what: "review" | "email") {
    // A little slack, in case this device's clock runs ahead of the server's.
    const since = Date.now() - 15_000;
    setNote(null);
    setWaiting(what);
    try {
      const res = await fetch(what === "review" ? `/api/leads/${leadId}/research` : `/api/leads/${leadId}/outreach-draft`, { method: "POST", credentials: "include" });
      if (!res.ok) {
        setWaiting(null);
        return toast.error(await errorMessageFromResponse(res));
      }
      const json = (await res.json()) as { started?: boolean; message?: string };
      if (json.started) {
        setNote(json.message ?? null);
        return waitFor(what, since);
      }
      setWaiting(null);
      setNote(json.message ?? null);
      toast.success(json.message ?? "Done.");
      router.refresh();
    } catch {
      setWaiting(null);
      toast.error("The request did not reach the server. Try again.");
    }
  }

  const mayReview = can("lead.write");
  const mayDraft = can("approval.request");
  if (!mayReview && !mayDraft) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {mayReview && hasWebsite ? (
          <button type="button" disabled={!!waiting} onClick={() => void start("review")} className="rounded-lg bg-valiant px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
            {waiting === "review" ? "Reviewing the website…" : hasReview ? "Review the website again" : "Review the website now"}
          </button>
        ) : null}
        {mayDraft ? (
          <button type="button" disabled={!!waiting} onClick={() => void start("email")} className="rounded-lg border border-card-border bg-card px-3 py-2 text-xs font-semibold hover:border-valiant/40 disabled:opacity-50">
            {waiting === "email" ? "Writing the email…" : "Write the outreach email"}
          </button>
        ) : null}
      </div>
      {note ? (
        <p className="text-xs text-muted" aria-live="polite">
          {note}
        </p>
      ) : null}
      <p className="text-xs text-muted">The email goes to Review &amp; Approvals as a draft. Nothing is sent from here.</p>
    </div>
  );
}
