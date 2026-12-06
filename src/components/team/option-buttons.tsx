"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast-provider";
import { useCan } from "@/components/providers/permissions-provider";
import { errorMessageFromResponse } from "@/lib/api-error";

const SMALL = "rounded-lg border border-card-border px-2 py-1 text-xs font-semibold hover:border-valiant/40 disabled:opacity-50";
const SMALL_PRIMARY = "rounded-lg bg-valiant px-2 py-1 text-xs font-semibold text-white disabled:opacity-50";

/** Sends one choice to the server, shows what happened and reloads the page's data. */
function useChoice(url: string) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const choose = async (key: string, body: unknown) => {
    setBusy(key);
    try {
      const res = await fetch(url, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) return toast.error(await errorMessageFromResponse(res));
      const data = (await res.json()) as { message: string; outcome?: string };
      if (data.outcome === "failed" || data.outcome === "unknown" || data.outcome === "no_check") toast.error(data.message);
      else toast.success(data.message);
      router.refresh();
    } catch {
      toast.error("That could not be sent. Check the connection and try again.");
    } finally {
      setBusy(null);
    }
  };
  return { busy, choose };
}

/**
 * The options on a task. "Check now" runs the website check behind the task
 * (only offered when there is one); "Mark done" closes it, after that same
 * check when the task came from one.
 */
export function TaskOptions({ taskId, hasCheck }: { taskId: string; hasCheck: boolean }) {
  const { busy, choose } = useChoice("/api/team/task");
  const can = useCan()("task.write");
  if (!can) return null;
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {hasCheck ? (
        <button type="button" disabled={busy !== null} onClick={() => void choose("check", { taskId, action: "check" })} className={SMALL} title="Run the website check behind this task now">
          {busy === "check" ? "Checking…" : "Check now"}
        </button>
      ) : null}
      <button
        type="button"
        disabled={busy !== null}
        onClick={() => void choose("done", { taskId, action: "done" })}
        className={SMALL}
        title={hasCheck ? "The check is run first: the task closes only if it passes" : "Close this task"}
      >
        {busy === "done" ? "Working…" : "Mark done"}
      </button>
    </span>
  );
}

/** The options on one idea of a content plan: write it, or turn it down. */
export function PlanOptionButtons({ runId, index }: { runId: string; index: number }) {
  const { busy, choose } = useChoice("/api/team/content-option");
  const can = useCan()("task.write");
  if (!can) return null;
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      <button type="button" disabled={busy !== null} onClick={() => void choose("add", { runId, index, decision: "add" })} className={SMALL_PRIMARY}>
        {busy === "add" ? "Adding…" : "Write this"}
      </button>
      <button type="button" disabled={busy !== null} onClick={() => void choose("dismiss", { runId, index, decision: "dismiss" })} className={SMALL}>
        {busy === "dismiss" ? "Working…" : "Not this"}
      </button>
    </span>
  );
}
