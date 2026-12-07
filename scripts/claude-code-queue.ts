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
import { hostname } from "node:os";
import { prisma } from "../src/lib/prisma";
import { checkIn, fixQueue } from "../src/lib/agents/claude-code";
import { STAGES, fileProposal, proposalInput, recordStage, type Stage } from "../src/lib/agents/claude-code-work";

/** The proposal file's shape (kept under this name for the tests). */
export const proposalFile = proposalInput;

const USAGE = "Usage: npm run cc:queue -- status | propose <file.json> | executed <approvalId> \"<note>\" | failed <approvalId> \"<note>\" | verify <approvalId> | rolledback <approvalId> \"<note>\"";

async function main() {
  const [command, a, b] = process.argv.slice(2);
  if (!command) throw new Error(USAGE);
  const org = await prisma.organization.findUniqueOrThrow({ where: { slug: "valiant-firm" }, select: { id: true } });
  const organizationId = org.id;
  // This computer's own name: the Automation System page lists each computer that came for its work.
  const computer = hostname();
  const out = (value: unknown) => console.log(JSON.stringify(value, null, 1));

  if (command === "status") {
    await checkIn(organizationId, "read the queue", computer);
    return out(await fixQueue(organizationId));
  }

  if (command === "propose") {
    if (!a) throw new Error(USAGE);
    const r = await fileProposal(organizationId, proposalInput.parse(JSON.parse(readFileSync(a, "utf8"))), computer);
    if (!r.ok) process.exitCode = 1;
    return out(r);
  }

  if ((STAGES as readonly string[]).includes(command)) {
    if (!a) throw new Error(USAGE);
    const r = await recordStage(organizationId, a, command as Stage, b ?? "", computer);
    if (!r.ok && command !== "failed") process.exitCode = 1;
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
