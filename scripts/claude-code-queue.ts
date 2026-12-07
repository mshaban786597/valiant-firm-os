/**
 * Claude Code's side of the website fix queue. Run on the owner's computer, by
 * a Claude Code session, never on the server. The rules for the session are in
 * CLAUDE.md under "Claude Code: website fixes".
 *
 *   npm run cc:queue -- status
 *       Records the visit and prints the queue as JSON: issues with no fix
 *       written (toPlan), proposals waiting for the owner (waitingForApproval),
 *       approved changes to make (toApply), changes to verify (toVerify).
 *
 *   npm run cc:queue -- propose path/to/proposal.json
 *       Files a fix proposal for one open issue. It waits in Review & Approvals.
 *       { "incidentId": "...", "title": "...", "summary": "...",
 *         "scope": { "site": "...", "environment": "production", "artifactVersion": "...",
 *                    "expectedBehavior": "...", "testResults": "...", "rollbackPath": "...",
 *                    "filesInScope": ["..."] } }
 *
 *   npm run cc:queue -- executed <approvalId> "<what was changed>"
 *   npm run cc:queue -- failed   <approvalId> "<why it could not be done>"
 *       Records the change. Refused, and audited, unless the proposal is
 *       approved and its approval has not run out.
 *
 *   npm run cc:queue -- verify <approvalId>
 *       Re-runs the check that raised the issue and records the result.
 *
 *   npm run cc:queue -- rolledback <approvalId> "<why>"
 *       Records that the change was undone on the website.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { prisma } from "../src/lib/prisma";
import { PROPOSAL_TTL_HOURS, checkIn, fixQueue } from "../src/lib/agents/claude-code";
import { executeChange, proposeChange, rollbackChange } from "../src/lib/changes/lifecycle";
import { verifyByRecheck } from "../src/lib/changes/recheck";

const text = (max: number) => z.string().trim().min(3).max(max);
export const proposalFile = z.object({
  incidentId: z.string().min(8),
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

const USAGE = "Usage: npm run cc:queue -- status | propose <file.json> | executed <approvalId> \"<note>\" | failed <approvalId> \"<note>\" | verify <approvalId> | rolledback <approvalId> \"<note>\"";

async function main() {
  const [command, a, b] = process.argv.slice(2);
  if (!command) throw new Error(USAGE);
  const org = await prisma.organization.findUniqueOrThrow({ where: { slug: "valiant-firm" }, select: { id: true } });
  const organizationId = org.id;
  const out = (value: unknown) => console.log(JSON.stringify(value, null, 1));

  if (command === "status") {
    await checkIn(organizationId, "read the queue");
    return out(await fixQueue(organizationId));
  }

  if (command === "propose") {
    if (!a) throw new Error(USAGE);
    const input = proposalFile.parse(JSON.parse(readFileSync(a, "utf8")));
    const queue = await fixQueue(organizationId);
    const issue = queue.toPlan.find((i) => i.incidentId === input.incidentId);
    if (!issue) throw new Error("That issue is not waiting for a proposal: it is closed, or it already has one. Run status again.");
    const approval = await proposeChange({
      organizationId,
      incidentId: input.incidentId,
      title: input.title,
      summary: `Proposed by Claude Code after reading the website's files.\n${input.summary}`,
      scope: input.scope,
      isDemo: false,
      ttlHours: PROPOSAL_TTL_HOURS,
    });
    await checkIn(organizationId, `proposed a fix: ${input.title}`);
    return out({ ok: true, approvalId: approval.id, message: "Filed. It waits in Review & Approvals for the owner's yes. Nothing was changed." });
  }

  if (command === "executed" || command === "failed") {
    if (!a || !b || b.trim().length < 10) throw new Error("Give the approval id and a sentence saying what was changed (or why it could not be).");
    const r = await executeChange({ organizationId, approvalId: a, worker: async () => ({ ok: command === "executed", detail: `Claude Code: ${b.trim().slice(0, 900)}` }) });
    await checkIn(organizationId, `${command}: ${a}`);
    if (!r.ok && command === "executed") process.exitCode = 1;
    return out(r);
  }

  if (command === "verify") {
    if (!a) throw new Error(USAGE);
    const r = await verifyByRecheck({ organizationId, approvalId: a });
    await checkIn(organizationId, `verified: ${a}`);
    if (!r.ok) process.exitCode = 1;
    return out(r);
  }

  if (command === "rolledback") {
    if (!a || !b || b.trim().length < 10) throw new Error("Give the approval id and a sentence saying why it was undone.");
    const r = await rollbackChange({ organizationId, approvalId: a, worker: async () => ({ ok: true, detail: `Claude Code: ${b.trim().slice(0, 900)}` }) });
    await checkIn(organizationId, `rolled back: ${a}`);
    return out(r);
  }

  throw new Error(USAGE);
}

if (process.argv[1] && /claude-code-queue\.ts$/.test(process.argv[1].replace(/\\/g, "/"))) {
  main()
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
