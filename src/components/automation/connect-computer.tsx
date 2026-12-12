"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast-provider";
import { useCan } from "@/components/providers/permissions-provider";
import { errorMessageFromResponse } from "@/lib/api-error";
import type { ComputerRow } from "@/lib/agents/claude-code";

/** What the owner pastes into Claude Code on the computer being connected. */
export function connectMessage(origin: string, name: string, key: string): string {
  return `Connect this computer to Valiant Agency OS as its Claude Code agent for website fixes.

Tool address: ${origin}
This computer's name: ${name}
Connection code: ${key}

Do this now:
1. Save the tool address, this computer's name and the connection code in the file .valiant-agency-os/claude-code.json in my user folder. Never print the code and never put it in a repository.
2. Call GET ${origin}/api/claude-code/queue with the header "Authorization: Bearer <connection code>". That records this computer as connected and returns the rules and the work that is waiting. Follow those rules.
3. Remember for later sessions on this computer: when I say "website fixes karo" or "do the website fixes", read that file, call that address again and follow the rules it returns.
4. Tell me in Roman Urdu what is waiting. Do not change any website now.`;
}

/**
 * The owner's computers that work as Claude Code, and the way to connect
 * another one: a code is made here and pasted into Claude Code on that computer.
 */
export function ConnectComputer({ computers }: { computers: ComputerRow[] }) {
  const router = useRouter();
  const toast = useToast();
  const can = useCan();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const close = () => {
    setOpen(false);
    setName("");
    setMessage(null);
    router.refresh();
  };

  async function make(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch("/api/agents/computers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      if (!res.ok) {
        toast.error(await errorMessageFromResponse(res));
        return;
      }
      const data = (await res.json()) as { name: string; key: string };
      setMessage(connectMessage(window.location.origin, data.name, data.key));
    } catch {
      toast.error("Could not reach the tool. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!message) return;
    try {
      await navigator.clipboard.writeText(message);
      toast.success("Copied. Paste it into Claude Code on that computer.");
    } catch {
      toast.error("Could not copy. Select the text and copy it yourself.");
    }
  }

  async function remove(c: ComputerRow) {
    if (!c.id || !window.confirm(`Remove ${c.name}? Claude Code on it will no longer be able to work for the tool.`)) return;
    const res = await fetch(`/api/agents/computers/${c.id}`, { method: "DELETE" });
    if (!res.ok) toast.error(await errorMessageFromResponse(res));
    else {
      toast.success(`${c.name} was removed.`);
      router.refresh();
    }
  }

  return (
    <div className="mt-3 border-t border-card-border pt-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="font-semibold text-foreground">Computers</div>
        {can("automation.write") ? (
          <button type="button" onClick={() => setOpen(true)} className="rounded-md border border-card-border px-2 py-1 text-[11px] font-semibold hover:border-valiant/40">
            Connect a computer
          </button>
        ) : null}
      </div>
      {computers.length === 0 ? (
        <p className="mt-2 text-muted">No computer has come for its work yet.</p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {computers.map((c) => (
            <li key={c.id ?? c.name} className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className={`mr-1.5 inline-block h-2 w-2 rounded-full ${c.connected ? "bg-emerald-500" : "bg-foreground/25"}`} aria-hidden />
                <span className="font-semibold text-foreground">{c.name}</span>
                <span className="text-muted">
                  {" · "}
                  {c.lastWorked ? `${c.connected ? "connected, " : ""}last worked ${c.lastWorked}` : `code made ${c.addedOn ?? ""}, not connected yet`}
                </span>
              </div>
              {c.id && can("automation.write") ? (
                <button type="button" onClick={() => remove(c)} className="shrink-0 text-[11px] font-semibold text-muted hover:text-valiant">
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Modal open={open} title="Connect a computer" onClose={close}>
        {message ? (
          <div className="space-y-3 text-sm">
            <p>
              On that computer, open Claude Code and paste this message. It is shown only once: it holds the computer&apos;s connection code, so do not send it to anyone.
            </p>
            <textarea readOnly value={message} rows={10} className="w-full rounded-lg border border-card-border bg-background px-3 py-2 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={copy} className="rounded-lg bg-valiant px-3 py-2 text-xs font-semibold text-white">
                Copy the message
              </button>
              <button type="button" onClick={close} className="rounded-lg border border-card-border px-3 py-2 text-xs font-semibold">
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={make} className="space-y-3 text-sm">
            <p className="text-muted">
              Do this on the computer you want to connect. Claude Code on it will be able to read the website fix queue, write fix proposals for your yes, and record what it did on a fix you approved. It gets nothing else.
            </p>
            <label className="block">
              <span className="text-xs font-semibold">The computer&apos;s name</span>
              <input required minLength={2} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="DESKTOP-UP5A59L" className="mt-1 w-full rounded-lg border border-card-border bg-background px-3 py-2 text-sm" />
            </label>
            <div className="flex justify-end">
              <button type="submit" disabled={busy || name.trim().length < 2} className="rounded-lg bg-valiant px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">
                {busy ? "Making the code…" : "Make the connection message"}
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
