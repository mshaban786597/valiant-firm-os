"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { Mic, X } from "lucide-react";
import { AskTeam } from "@/components/team/ask-team";
import { useCan } from "@/components/providers/permissions-provider";

/**
 * The voice chat button: on every page, fixed to the bottom of the screen
 * (centred on a phone, bottom-right on a computer). It opens the Assistant
 * in a sheet above it. The AI Team page has the Assistant on the page
 * itself, so the button is not shown there.
 */
export function AssistantDock() {
  const pathname = usePathname();
  const allowed = useCan()("automation.read");
  const [open, setOpen] = useState(false);
  if (!allowed || pathname.startsWith("/ai-team")) return null;

  return (
    <div className="print:hidden">
      {open ? (
        <div
          role="dialog"
          aria-label="Assistant"
          className="fixed inset-x-2 bottom-[5.25rem] z-[60] max-h-[72vh] overflow-y-auto rounded-2xl border border-card-border bg-white shadow-2xl dark:bg-[#0c0f17] sm:inset-x-auto sm:right-4 sm:w-[27rem]"
        >
          <AskTeam compact />
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={open ? "Close the Assistant" : "Talk to the Assistant"}
        aria-expanded={open}
        className="fixed bottom-4 left-1/2 z-[60] flex h-14 -translate-x-1/2 items-center gap-2 rounded-full bg-valiant px-5 text-sm font-semibold text-white shadow-xl ring-1 ring-black/20 sm:left-auto sm:right-4 sm:translate-x-0"
        style={{ marginBottom: "env(safe-area-inset-bottom)" }}
      >
        {open ? <X className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
        <span>{open ? "Close" : "Voice chat"}</span>
      </button>
    </div>
  );
}
