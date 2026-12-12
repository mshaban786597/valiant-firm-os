import { autoFixOf } from "@/lib/sites/header-fix";
import { ApprovalStatus, IncidentStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAuditLog } from "@/lib/audit";

/**
 * Claude Code as the website fixer.
 *
 * Claude Code does not run on the server: it runs on the owner's computer,
 * where the websites' files and the hosting connection are. So the tool keeps
 * a queue and Claude Code comes to it (scripts/claude-code-queue.ts):
 *
 *   1. an open website issue with no fix written  -> Claude Code reads the site
 *      and writes a fix proposal, which waits in Review & Approvals;
 *   2. a proposal the owner approved              -> Claude Code makes exactly
 *      that change, records it, and re-runs the check that found the issue.
 *
 * Nothing is changed on a website without an approved, unexpired proposal:
 * that gate is `authorizeChange` in lib/changes/lifecycle.ts, not this file.
 */

/** The audit-log action written each time Claude Code reads its queue. */
export const CHECKIN_ACTION = "claude_code.checkin";
/** How long after its last visit Claude Code still counts as connected. */
export const CONNECTED_FOR_DAYS = 14;
/** How long an approval of a Claude Code proposal stays valid. */
export const PROPOSAL_TTL_HOURS = 14 * 24;

const DAY = 24 * 3_600_000;

export interface ClaudeCodeStatus {
  connected: boolean;
  label: string;
  variant: "success" | "warning" | "neutral";
  /** Plain statement of who does this work right now. */
  servedBy: string;
}

export function claudeCodeStatus(lastCheckIn: Date | null, now: Date = new Date()): ClaudeCodeStatus {
  if (!lastCheckIn) {
    return {
      connected: false,
      label: "Not connected yet",
      variant: "neutral",
      servedBy: 'Nobody yet. Open Claude Code on your computer and say "do the website fixes".',
    };
  }
  const day = lastCheckIn.toISOString().slice(0, 10);
  if (now.getTime() - lastCheckIn.getTime() <= CONNECTED_FOR_DAYS * DAY) {
    return {
      connected: true,
      label: `Connected · last worked ${day}`,
      variant: "success",
      servedBy: 'Claude Code on your computers (listed below). It works when you open it on one of them and say "do the website fixes".',
    };
  }
  return {
    connected: false,
    label: `Not seen since ${day}`,
    variant: "warning",
    servedBy: 'Claude Code on your computer, but it has not come for its work lately. Open it and say "do the website fixes".',
  };
}

export interface QueueIssue {
  incidentId: string;
  title: string;
  site: string;
  check: string;
  severity: string;
  openSince: string;
  /** What monitoring last recorded for the failing check. */
  lastResult: string | null;
  /** The Investigate task's text, which holds the Site Technician's note. */
  taskNote: string | null;
  /** Proposals for this issue that were turned down or ran out, newest first. */
  earlier: { title: string; status: string; note: string | null }[];
}

export interface QueueProposal {
  approvalId: string;
  title: string;
  body: string;
  incidentId: string | null;
  scope: Record<string, unknown>;
  approvedAt: string | null;
  expiresAt: string | null;
  executionStatus: string;
  verificationStatus: string;
  outcome: string | null;
  /** The tool makes this change itself, on the server. Claude Code leaves it alone. */
  byTool: boolean;
}

export interface FixQueue {
  lastCheckIn: string | null;
  /** Open issues nobody has written a fix for. Claude Code proposes one. */
  toPlan: QueueIssue[];
  /** Proposals waiting for the owner's yes. Claude Code leaves these alone. */
  waitingForApproval: QueueProposal[];
  /** Approved and still valid: Claude Code makes the change. */
  toApply: QueueProposal[];
  /** Changed, but the check has not passed since. */
  toVerify: QueueProposal[];
  /** Approved, never done, and the approval has run out: needs a new proposal. */
  expired: QueueProposal[];
}

type ApprovalRow = {
  id: string;
  title: string;
  body: string;
  payload: unknown;
  status: ApprovalStatus;
  incidentId: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  expiresAt: Date | null;
  executionStatus: string;
  verificationStatus: string;
  outcome: string | null;
  createdAt: Date;
};

type IncidentRow = {
  id: string;
  title: string;
  severity: string;
  firstSeenAt: Date;
  evidence: unknown;
  monitor: { target: string; name: string; kind: string | null; type: string } | null;
  task: { description: string | null } | null;
  /** What the failing check last recorded. */
  lastResult: string | null;
};

const proposalOf = (a: ApprovalRow): QueueProposal => ({
  approvalId: a.id,
  title: a.title,
  body: a.body,
  incidentId: a.incidentId,
  scope: (a.payload ?? {}) as Record<string, unknown>,
  approvedAt: a.status === ApprovalStatus.APPROVED && a.decidedAt ? a.decidedAt.toISOString() : null,
  expiresAt: a.expiresAt ? a.expiresAt.toISOString() : null,
  executionStatus: a.executionStatus,
  verificationStatus: a.verificationStatus,
  outcome: a.outcome,
  // The tool's own fix, unless its attempt failed: then the approval still stands and Claude Code may make the same change by hand.
  byTool: !!autoFixOf(a.payload) && a.executionStatus !== "failed",
});

/**
 * Pure: put every fix proposal and every open issue in the one list it belongs
 * to. A proposal is "alive" for its issue while it waits for a decision, waits
 * to be done, or waits for its check to pass; an issue with an alive proposal
 * is not offered for a second one.
 */
export function sortQueue(incidents: IncidentRow[], approvals: ApprovalRow[], lastCheckIn: Date | null, now: Date = new Date()): FixQueue {
  const queue: FixQueue = { lastCheckIn: lastCheckIn ? lastCheckIn.toISOString() : null, toPlan: [], waitingForApproval: [], toApply: [], toVerify: [], expired: [] };
  const alive = new Set<string>();
  const earlier: Record<string, QueueIssue["earlier"]> = {};
  const past = (a: ApprovalRow, status: string) => {
    if (!a.incidentId) return;
    (earlier[a.incidentId] ??= []).push({ title: a.title, status, note: a.decisionNote ?? a.outcome });
  };

  for (const a of [...approvals].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())) {
    const lapsed = !!a.expiresAt && a.expiresAt.getTime() <= now.getTime();
    if (a.status === ApprovalStatus.REJECTED) {
      past(a, "rejected");
    } else if (a.status === ApprovalStatus.PENDING) {
      queue.waitingForApproval.push(proposalOf(a));
      if (a.incidentId) alive.add(a.incidentId);
    } else if (a.executionStatus === "executed") {
      // Done. It stays on the list until its check passes.
      if (a.verificationStatus !== "passed") {
        queue.toVerify.push(proposalOf(a));
        if (a.incidentId) alive.add(a.incidentId);
      }
    } else if (a.executionStatus === "rolled_back") {
      past(a, "rolled back");
    } else if (lapsed) {
      queue.expired.push(proposalOf(a));
      past(a, "approval ran out before the change was made");
    } else {
      queue.toApply.push(proposalOf(a));
      if (a.incidentId) alive.add(a.incidentId);
    }
  }

  for (const i of incidents) {
    if (alive.has(i.id)) continue;
    const evidence = (i.evidence ?? {}) as { target?: string; detail?: string };
    queue.toPlan.push({
      incidentId: i.id,
      title: i.title,
      site: i.monitor?.target ?? evidence.target ?? "",
      check: i.monitor?.kind ?? i.monitor?.type ?? "unknown",
      severity: i.severity,
      openSince: i.firstSeenAt.toISOString().slice(0, 10),
      lastResult: i.lastResult ?? evidence.detail ?? null,
      taskNote: i.task?.description ?? null,
      earlier: earlier[i.id] ?? [],
    });
  }
  return queue;
}

export async function lastCheckIn(organizationId: string): Promise<Date | null> {
  const row = await prisma.auditLog.findFirst({
    where: { organizationId, action: CHECKIN_ACTION },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

/** Record that Claude Code came for its work. This is what "connected" rests on. */
export async function checkIn(organizationId: string, note: string, computer?: string | null): Promise<void> {
  const name = (computer ?? "").trim().slice(0, 60);
  await writeAuditLog({ organizationId, action: CHECKIN_ACTION, entity: "Agent", entityId: "claude-code", meta: { note: note.slice(0, 300), ...(name ? { computer: name } : {}) } });
}

/** One of the owner's computers that works, or may work, as Claude Code. */
export interface ComputerRow {
  /** The connection's id, or null for a computer that works from the repository itself and needs no code. */
  id: string | null;
  name: string;
  /** The day it last came for its work, or null when it never has. */
  lastWorked: string | null;
  /** The day its connection code was made. */
  addedOn: string | null;
  connected: boolean;
}

/** The computers with a connection code, and those seen at the queue, as one list: connected ones first. */
export function mergeComputers(
  keys: { id: string; name: string; createdAt: Date }[],
  seen: { computer: string; at: Date }[],
  now: Date = new Date(),
  /** Computers the owner removed, and when: what they did before that no longer shows. */
  removed: { name: string; at: Date }[] = [],
): ComputerRow[] {
  const gone: Record<string, Date> = {};
  for (const r of removed) {
    const k = r.name.trim().toLowerCase();
    if (!gone[k] || r.at > gone[k]!) gone[k] = r.at;
  }
  const last: Record<string, { name: string; at: Date }> = {};
  for (const s of seen) {
    const k = s.computer.trim().toLowerCase();
    if (!k || (gone[k] && s.at <= gone[k]!)) continue;
    if (!last[k] || s.at > last[k]!.at) last[k] = { name: s.computer.trim(), at: s.at };
  }
  const row = (id: string | null, name: string, addedOn: Date | null): ComputerRow => {
    const at = last[name.trim().toLowerCase()]?.at ?? null;
    return { id, name, lastWorked: at ? at.toISOString().slice(0, 10) : null, addedOn: addedOn ? addedOn.toISOString().slice(0, 10) : null, connected: !!at && now.getTime() - at.getTime() <= CONNECTED_FOR_DAYS * DAY };
  };
  const withCode = new Set(keys.map((k) => k.name.trim().toLowerCase()));
  const rows = [...keys.map((k) => row(k.id, k.name, k.createdAt)), ...Object.entries(last).filter(([k]) => !withCode.has(k)).map(([, v]) => row(null, v.name, null))];
  return rows.sort((a, b) => Number(b.connected) - Number(a.connected) || (b.lastWorked ?? "").localeCompare(a.lastWorked ?? "") || a.name.localeCompare(b.name));
}

/** The owner's computers for the Claude Code card. */
export async function computers(organizationId: string, now: Date = new Date()): Promise<ComputerRow[]> {
  const [keys, visits] = await Promise.all([
    prisma.agentComputer.findMany({ where: { organizationId, agent: "claude-code" }, select: { id: true, name: true, createdAt: true, revokedAt: true }, orderBy: { createdAt: "asc" }, take: 200 }),
    prisma.auditLog.findMany({
      where: { organizationId, action: CHECKIN_ACTION, createdAt: { gte: new Date(now.getTime() - 90 * DAY) } },
      select: { createdAt: true, meta: true },
      orderBy: { createdAt: "desc" },
      take: 300,
    }),
  ]);
  const seen = visits.flatMap((v) => {
    const computer = ((v.meta ?? {}) as { computer?: unknown }).computer;
    return typeof computer === "string" && computer.trim() ? [{ computer, at: v.createdAt }] : [];
  });
  return mergeComputers(
    keys.filter((k) => !k.revokedAt),
    seen,
    now,
    keys.flatMap((k) => (k.revokedAt ? [{ name: k.name, at: k.revokedAt }] : [])),
  );
}

/** Everything Claude Code has to do, read from the database. */
export async function fixQueue(organizationId: string, now: Date = new Date(), opts: { /** Counts and titles only: skips each issue's task note and last check result. */ light?: boolean } = {}): Promise<FixQueue> {
  const [incidents, approvals, seen] = await Promise.all([
    prisma.incident.findMany({
      where: { organizationId, isDemo: false, status: { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] } },
      orderBy: [{ severity: "asc" }, { firstSeenAt: "asc" }],
      select: { id: true, title: true, severity: true, firstSeenAt: true, evidence: true, taskId: true, monitorId: true, monitor: { select: { target: true, name: true, kind: true, type: true } } },
      take: 200,
    }),
    prisma.approvalRequest.findMany({
      where: { organizationId, isDemo: false, kind: "fix" },
      orderBy: { createdAt: "desc" },
      take: 300,
    }),
    lastCheckIn(organizationId),
  ]);
  if (opts.light) return sortQueue(incidents.map((i) => ({ ...i, task: null, lastResult: null })), approvals, seen, now);
  const taskIds = incidents.map((i) => i.taskId).filter((t): t is string => !!t);
  const tasks = taskIds.length ? await prisma.task.findMany({ where: { organizationId, id: { in: taskIds } }, select: { id: true, description: true } }) : [];
  const note = Object.fromEntries(tasks.map((t) => [t.id, t.description]));
  // Each check's newest result, in one query: one query per issue would take the whole connection pool.
  const monitorIds = [...new Set(incidents.map((i) => i.monitorId).filter((m): m is string => !!m))];
  const checks = monitorIds.length
    ? await prisma.monitorCheck.findMany({ where: { monitorId: { in: monitorIds } }, orderBy: { observedAt: "desc" }, distinct: ["monitorId"], select: { monitorId: true, detail: true } })
    : [];
  const last = Object.fromEntries(checks.map((c) => [c.monitorId, c.detail]));
  return sortQueue(
    incidents.map((i) => ({ ...i, task: i.taskId ? { description: note[i.taskId] ?? null } : null, lastResult: (i.monitorId ? last[i.monitorId] : null) ?? null })),
    approvals,
    seen,
    now,
  );
}

export interface QueueCounts {
  toPlan: number;
  waitingForApproval: number;
  toApply: number;
  toVerify: number;
}

export const queueCounts = (q: FixQueue): QueueCounts => ({ toPlan: q.toPlan.length, waitingForApproval: q.waitingForApproval.length, toApply: q.toApply.length, toVerify: q.toVerify.length });
