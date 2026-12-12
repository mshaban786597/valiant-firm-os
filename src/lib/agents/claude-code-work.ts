import { z } from "zod";
import { PROPOSAL_TTL_HOURS, checkIn, fixQueue } from "@/lib/agents/claude-code";
import { executeChange, proposeChange, rollbackChange, type StageResult } from "@/lib/changes/lifecycle";
import { verifyByRecheck } from "@/lib/changes/recheck";

/**
 * What Claude Code may do with the website fix queue. The same code serves
 * the script on a computer that has the repository (scripts/claude-code-queue.ts)
 * and the routes a computer with a connection code calls (/api/claude-code/*).
 */

const text = (max: number) => z.string().trim().min(3).max(max);

export const proposalInput = z.object({
  incidentId: z.string().min(8).max(80),
  title: text(160),
  summary: text(1500),
  scope: z.object({
    site: text(200),
    environment: z.enum(["production", "staging"]),
    artifactVersion: text(200),
    expectedBehavior: text(600),
    testResults: text(600),
    rollbackPath: text(600),
    filesInScope: z.array(text(300)).min(1).max(40),
  }),
});
export type ProposalInput = z.infer<typeof proposalInput>;

export const STAGES = ["executed", "failed", "verify", "rolledback"] as const;
export type Stage = (typeof STAGES)[number];

export const stageInput = z.object({
  approvalId: z.string().min(8).max(80),
  stage: z.enum(STAGES),
  note: z.string().trim().max(900).default(""),
});

const from = (computer: string | null) => (computer ? `Claude Code on ${computer}` : "Claude Code");

/** File a fix proposal for one open issue. It waits in Review & Approvals; nothing is changed. */
export async function fileProposal(organizationId: string, input: ProposalInput, computer: string | null): Promise<{ ok: boolean; approvalId?: string; message: string }> {
  const queue = await fixQueue(organizationId, new Date(), { light: true });
  if (!queue.toPlan.some((i) => i.incidentId === input.incidentId)) {
    return { ok: false, message: "That issue is not waiting for a proposal: it is closed, or it already has one. Read the queue again." };
  }
  const approval = await proposeChange({
    organizationId,
    incidentId: input.incidentId,
    title: input.title,
    summary: `Proposed by ${from(computer)} after reading the website's files.\n${input.summary}`,
    scope: input.scope,
    isDemo: false,
    ttlHours: PROPOSAL_TTL_HOURS,
  });
  await checkIn(organizationId, `proposed a fix: ${input.title}`, computer);
  return { ok: true, approvalId: approval.id, message: "Filed. It waits in Review & Approvals for the owner's yes. Nothing was changed." };
}

/**
 * Record what was done on an approved proposal, or re-run its check. A change
 * is refused, and audited, unless the proposal is approved and still valid.
 */
export async function recordStage(organizationId: string, approvalId: string, stage: Stage, note: string, computer: string | null): Promise<StageResult> {
  const said = note.trim();
  if (stage !== "verify" && said.length < 10) {
    return { ok: false, reason: "note", message: stage === "rolledback" ? "Give a sentence saying why it was undone." : "Give a sentence saying what was changed, or why it could not be." };
  }
  const detail = `${from(computer)}: ${said.slice(0, 900)}`;
  let result: StageResult;
  if (stage === "verify") {
    const checked = await verifyByRecheck({ organizationId, approvalId });
    result = { ok: checked.ok, message: checked.message, ...(checked.reason ? { reason: checked.reason } : {}) };
  }
  else if (stage === "rolledback") result = await rollbackChange({ organizationId, approvalId, worker: async () => ({ ok: true, detail }) });
  else result = await executeChange({ organizationId, approvalId, worker: async () => ({ ok: stage === "executed", detail }) });
  await checkIn(organizationId, `${stage}: ${approvalId}`, computer);
  return result;
}

/** The rules a connected computer is given with the queue. The repository's CLAUDE.md says the same for a computer that has it. */
export function remoteRules(origin: string, computer: string): string {
  return `You are the Claude Code agent of Valiant Agency OS, working from the owner's computer "${computer}". The owner is not technical: tell them what you found and did in Roman Urdu with English technical words, shortly.

Every call sends the header "Authorization: Bearer <connection code>". Never print the code, and keep it out of any repository.

The work is in "queue" in this response:
1. toApply: fixes the owner approved in Review & Approvals. Skip any marked "byTool": true, the tool makes those itself on its server. For each other one: read its scope; change only the site and the files it names; first keep a copy of every file you will change in .valiant-agency-os/backups/<approvalId>/ in the owner's user folder; make the change; then POST ${origin}/api/claude-code/change with {"approvalId": "...", "stage": "executed", "note": "<what you changed>"} and then {"approvalId": "...", "stage": "verify"}, which re-runs the check that found the issue. If the check still fails because of your change, put the copy back and record stage "rolledback" with the reason. If it cannot be done inside the scope, record stage "failed" with the reason. Never widen the scope yourself.
2. toVerify: record stage "verify" again; a speed check can need a few minutes after a change.
3. toPlan: open issues with no fix written. Look, read-only, at the site's real files (your Hostinger connection) and at the live page until you know the cause. Then file one proposal per issue: POST ${origin}/api/claude-code/propose with {"incidentId": "...", "title": "...", "summary": "...", "scope": {"site": "...", "environment": "production" or "staging", "artifactVersion": "...", "expectedBehavior": "...", "testResults": "...", "rollbackPath": "...", "filesInScope": ["..."]}}. It waits for the owner's yes; change nothing. If "earlier" on an issue shows a rejected proposal, do not file the same one again. If you cannot find the cause, tell the owner instead of guessing.
4. waitingForApproval: leave these alone, and tell the owner they wait for their yes in Review & Approvals.
To read the queue again: GET ${origin}/api/claude-code/queue.

Hard rules:
- No change to any website without an approved proposal that has not run out. "executed" is refused without one, but the website would already be changed, so read the queue first.
- Only the files the proposal names. A static deploy replaces the whole site: deploy only from that site's complete, current source, and compare it with the live files first. Use a site's "dev." subdomain first when it has one.
- Never DNS, email, databases, deletions or a client's Google accounts under a website fix.
- Do not request the live websites in a loop.
- If this computer has no Hostinger connection you cannot read a site's files or apply a fix. You can still read the queue. Tell the owner to add the Hostinger connection to Claude on this computer.`;
}
