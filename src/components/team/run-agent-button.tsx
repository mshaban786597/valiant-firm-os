"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast-provider";
import { useCan } from "@/components/providers/permissions-provider";
import { errorMessageFromResponse } from "@/lib/api-error";

/** Ask an agent to work now. Hidden from roles that may not change automations. */
export function RunAgentButton({
  label,
  busyLabel,
  body,
  primary = false,
}: {
  label: string;
  busyLabel: string;
  body: { agent: "seo_analyst" | "client_health" | "content_planner"; clientId: string } | { agent: "daily_brief" } | { agent: "site_technician" } | { agent: "team" } | { agent: "prospects" };
  primary?: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const canRun = useCan()("automation.write");
  const [busy, setBusy] = useState(false);
  if (!canRun) return null;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const res = await fetch("/api/team/run", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          if (!res.ok) return toast.error(await errorMessageFromResponse(res));
          toast.success(((await res.json()) as { message: string }).message);
          router.refresh();
        } finally {
          setBusy(false);
        }
      }}
      className={
        primary
          ? "rounded-lg bg-valiant px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
          : "rounded-lg border border-card-border px-2.5 py-1.5 text-xs font-semibold hover:border-valiant/40 disabled:opacity-50"
      }
    >
      {busy ? busyLabel : label}
    </button>
  );
}
