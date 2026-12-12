import { IncidentStatus, TaskStatus } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { recordCheckResult } from "@/lib/monitoring/incidents";
import { runMonitorCheck } from "@/lib/monitoring/runner";
import { notify } from "@/lib/notifications/dispatch";
import { prisma } from "@/lib/prisma";
import { dayKey, saveAgentRun } from "@/lib/team/runs";

/**
 * The Task Checker: tells whether a task that came from a website check is
 * really done, by the only evidence that counts, the check itself. Fixed
 * rules, no model.
 *
 *  - The check passes and has stayed passed: the task is closed for you.
 *  - The issue recovered and then came back as a new issue with its own
 *    task: the old task is closed, so one problem is not listed twice.
 *  - You marked the task done but the check still fails: the task is opened
 *    again and you are told why.
 *
 * A task that did not come from a check (an SEO review, a report, a call)
 * cannot be verified by a machine, and is left for a person.
 */

const HOUR = 3_600_000;
const OPEN = [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED];

/** A recovered issue must have stayed recovered this long before its task is closed: a site that flaps is not fixed. */
export const CLOSE_AFTER_HOURS = 2;
/** In the note the checker adds to a task, so each task is noted once per outcome. */
export const CHECKER_MARK = "Task Checker";

export interface LinkedIssue {
  status: string;
  resolvedAt: Date | null;
  lastSeenAt: Date;
  /** Latest result of the check behind the issue: ok, fail, unknown or null. */
  checkStatus: string | null;
  lastCheckAt: Date | null;
  /** True when the same check has a newer open issue that a different task tracks. */
  cameBack?: boolean;
}

export type TaskVerdict =
  /** Every issue behind the task has recovered and stayed recovered: close it. */
  | "close"
  /** The task says done, but the check failed after that: open it again. */
  | "reopen"
  /** The task says done and no check has run since: run the check now. */
  | "check_now"
  /** Nothing to do yet. */
  | "wait"
  /** The task did not come from a check. */
  | "not_checkable";

/** Pure: what the checker does with one task, given the issues that created it. */
export function taskVerdict(task: { status: string; updatedAt: Date }, issues: LinkedIssue[], now: Date): TaskVerdict {
  if (issues.length === 0) return "not_checkable";
  const open = issues.filter((i) => i.status !== IncidentStatus.RESOLVED);
  if (task.status === TaskStatus.Completed) {
    if (open.length === 0) return "wait";
    if (open.some((i) => i.lastSeenAt.getTime() > task.updatedAt.getTime())) return "reopen";
    return open.some((i) => !i.lastCheckAt || i.lastCheckAt.getTime() < task.updatedAt.getTime()) ? "check_now" : "wait";
  }
  if (open.length > 0) return "wait";
  // Done: recovered and stayed recovered, or recovered and since replaced by a newer issue with its own task.
  const settled = issues.every((i) => !!i.resolvedAt && (i.cameBack || (i.checkStatus === "ok" && now.getTime() - i.resolvedAt.getTime() >= CLOSE_AFTER_HOURS * HOUR)));
  return settled ? "close" : "wait";
}

const select = {
  id: true,
  title: true,
  status: true,
  updatedAt: true,
  description: true,
  client: { select: { businessName: true } },
} as const;

async function linkedIssues(organizationId: string, taskIds: string[]) {
  if (taskIds.length === 0) return [];
  return prisma.incident.findMany({
    where: { organizationId, taskId: { in: taskIds }, isDemo: false },
    select: { id: true, taskId: true, status: true, resolvedAt: true, lastSeenAt: true, title: true, monitorId: true, monitor: true },
  });
}

const asLinked = (i: Awaited<ReturnType<typeof linkedIssues>>[number], cameBack = false): LinkedIssue => ({
  status: i.status,
  resolvedAt: i.resolvedAt,
  lastSeenAt: i.lastSeenAt,
  checkStatus: i.monitor?.lastStatus ?? null,
  lastCheckAt: i.monitor?.lastCheckAt ?? null,
  cameBack,
});

const addNote = (description: string | null, note: string) => `${description ?? ""}\n\n${note}`.trim();

export interface CheckerResult {
  /** Tasks closed because their check passes. */
  closed: string[];
  /** Tasks opened again because their check still fails. */
  reopened: string[];
  /** Tasks marked done whose check was run now and passed. */
  confirmed: string[];
}

/**
 * One pass over an organization's tasks that came from website checks.
 * Closing is database work only. At most one check is run per pass, because
 * a page-speed check can take most of half a minute.
 */
export async function runTaskChecker(organizationId: string, opts: { now?: Date; announce?: boolean; runChecks?: number } = {}): Promise<CheckerResult> {
  const now = opts.now ?? new Date();
  const result: CheckerResult = { closed: [], reopened: [], confirmed: [] };
  let checksLeft = opts.runChecks ?? 1;

  // Open tasks, and tasks marked done in the last two weeks, that an issue points at.
  const issues = await prisma.incident.findMany({
    where: { organizationId, isDemo: false, taskId: { not: null }, OR: [{ status: { in: OPEN } }, { resolvedAt: { gte: new Date(now.getTime() - 60 * 24 * HOUR) } }] },
    select: { taskId: true },
    take: 2000,
  });
  const ids = Array.from(new Set(issues.map((i) => i.taskId!)));
  if (ids.length === 0) return result;
  const [tasks, linked] = await Promise.all([
    prisma.task.findMany({
      where: { organizationId, isDemo: false, id: { in: ids }, OR: [{ status: { not: TaskStatus.Completed } }, { updatedAt: { gte: new Date(now.getTime() - 14 * 24 * HOUR) } }] },
      select,
    }),
    linkedIssues(organizationId, ids),
  ]);

  // Issues open right now, by check: a recovered issue whose check has a newer open issue under another task has come back.
  const monitorIds = Array.from(new Set(linked.map((i) => i.monitorId).filter((id): id is string => !!id)));
  const openNow = monitorIds.length
    ? await prisma.incident.findMany({ where: { organizationId, isDemo: false, status: { in: OPEN }, monitorId: { in: monitorIds }, taskId: { not: null } }, select: { monitorId: true, taskId: true } })
    : [];

  for (const task of tasks) {
    const mine = linked.filter((i) => i.taskId === task.id);
    const cameBack = (i: (typeof mine)[number]) => !!i.monitorId && openNow.some((o) => o.monitorId === i.monitorId && o.taskId !== task.id);
    const verdict = taskVerdict(task, mine.map((i) => asLinked(i, cameBack(i))), now);
    const name = `${task.title}${task.client ? ` (${task.client.businessName})` : ""}`;

    if (verdict === "close") {
      const since = mine.reduce<Date | null>((m, i) => (i.resolvedAt && (!m || i.resolvedAt > m) ? i.resolvedAt : m), null);
      const done = await prisma.task.updateMany({
        where: { id: task.id, status: { not: TaskStatus.Completed } },
        data: {
          status: TaskStatus.Completed,
          description: addNote(
            task.description,
            mine.some(cameBack)
              ? `${CHECKER_MARK} (${dayKey(now)}): closed automatically. This issue recovered on ${since ? dayKey(since) : "an earlier day"}. It has come back since and is tracked in a newer task.`
              : `${CHECKER_MARK} (${dayKey(now)}): closed automatically. The check has passed since ${since ? dayKey(since) : "its last run"}.`,
          ),
        },
      });
      if (done.count) {
        result.closed.push(name);
        await writeAuditLog({ organizationId, action: "task.auto_close", entity: "Task", entityId: task.id, meta: { by: "task_checker" } });
      }
    } else if (verdict === "reopen") {
      const failing = mine.find((i) => i.status !== IncidentStatus.RESOLVED && i.lastSeenAt.getTime() > task.updatedAt.getTime())!;
      await reopen(organizationId, task, `the check failed again on ${dayKey(failing.lastSeenAt)}: ${failing.title.slice(0, 300)}`, now);
      result.reopened.push(name);
    } else if (verdict === "check_now" && checksLeft > 0) {
      checksLeft--;
      const issue = mine.find((i) => i.status !== IncidentStatus.RESOLVED && i.monitor);
      if (!issue?.monitor) continue;
      const outcome = await runCheck(issue.monitor);
      if (outcome.status === "ok") {
        result.confirmed.push(name);
        await prisma.task.update({ where: { id: task.id }, data: { description: addNote(task.description, `${CHECKER_MARK} (${dayKey(now)}): confirmed. The check passed when it was run after the task was marked done.`) } });
      } else if (outcome.status === "fail") {
        await reopen(organizationId, task, `the check still fails: ${(outcome.detail ?? "no detail").slice(0, 300)}`, now);
        result.reopened.push(name);
      }
    }
  }

  const did = result.closed.length + result.reopened.length + result.confirmed.length;
  if (did > 0) {
    const headline = checkerHeadline(result);
    await saveAgentRun({ organizationId, agent: "task_checker", period: dayKey(now), provider: "rules", headline, output: result });
    if (opts.announce !== false) {
      const lines = [
        ...(result.reopened.length ? ["Marked done but the check still fails, so opened again:", ...result.reopened.map((t) => `- ${t}`), ""] : []),
        ...(result.closed.length ? ["Closed because the issue recovered (a returned issue has its own newer task):", ...result.closed.slice(0, 15).map((t) => `- ${t}`)] : []),
        ...(result.confirmed.length ? ["", "Confirmed done by a fresh check:", ...result.confirmed.map((t) => `- ${t}`)] : []),
      ];
      await notify({ organizationId, event: "team_report", title: `Task Checker, ${headline}`, body: lines.join("\n").trim(), severity: result.reopened.length ? "warning" : "info", path: "/delivery" }).catch(() => []);
    }
  }
  return result;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function checkerHeadline(r: CheckerResult): string {
  const parts = [
    r.reopened.length ? `${count(r.reopened.length, "task was", "tasks were")} marked done but the check still fails` : "",
    r.closed.length ? `closed ${count(r.closed.length, "task", "tasks")} whose issues have recovered` : "",
    r.confirmed.length ? `confirmed ${count(r.confirmed.length, "task", "tasks")} by a fresh check` : "",
  ].filter(Boolean);
  const text = parts.join("; ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

type MonitorRow = NonNullable<Awaited<ReturnType<typeof linkedIssues>>[number]["monitor"]>;

/** Run a check now and let monitoring record it the usual way (it resolves the issue when the check passes). */
async function runCheck(monitor: MonitorRow) {
  const outcome = await runMonitorCheck(monitor);
  await recordCheckResult(monitor, outcome, { trigger: "manual" });
  return outcome;
}

async function reopen(organizationId: string, task: { id: string; description: string | null }, why: string, now: Date) {
  await prisma.task.update({
    where: { id: task.id },
    data: { status: TaskStatus.InProgress, description: addNote(task.description, `${CHECKER_MARK} (${dayKey(now)}): opened again. It was marked done, but ${why}`) },
  });
  await writeAuditLog({ organizationId, action: "task.auto_reopen", entity: "Task", entityId: task.id, meta: { by: "task_checker" } });
}

export interface VerifyResult {
  outcome: "passed" | "failed" | "unknown" | "no_check" | "not_found" | "done";
  message: string;
}

/**
 * The owner's "Check now" and "Mark done" on one task.
 *
 * A task that came from a website check is settled by running that check:
 * passed closes it, failed leaves it open (and says what the check saw), so
 * "done" cannot be claimed against the evidence. A task with no check behind
 * it is closed on the owner's word when they ask for that.
 */
export async function settleTask(organizationId: string, taskId: string, action: "check" | "done", userId?: string | null, now: Date = new Date()): Promise<VerifyResult> {
  const task = await prisma.task.findFirst({ where: { id: taskId, organizationId }, select });
  if (!task) return { outcome: "not_found", message: "That task no longer exists." };
  const mine = await linkedIssues(organizationId, [task.id]);
  const open = mine.filter((i) => i.status !== IncidentStatus.RESOLVED && i.monitor);

  if (open.length === 0) {
    if (mine.length > 0 || action === "done") {
      if (task.status !== TaskStatus.Completed) {
        const note = mine.length > 0 ? `${CHECKER_MARK} (${dayKey(now)}): closed. The issue behind this task has recovered.` : null;
        await prisma.task.update({ where: { id: task.id }, data: { status: TaskStatus.Completed, ...(note ? { description: addNote(task.description, note) } : {}) } });
        await writeAuditLog({ organizationId, userId, action: "task.update", entity: "Task", entityId: task.id, meta: { status: "Completed", via: "ai_team" } });
      }
      return { outcome: "done", message: mine.length > 0 ? `Done: the issue behind "${task.title}" has recovered, so the task is closed.` : `"${task.title}" is marked done.` };
    }
    return { outcome: "no_check", message: "This task did not come from a website check, so there is nothing a machine can check. Mark it done when you have looked at it." };
  }

  const issue = open[0]!;
  const outcome = await runCheck(issue.monitor!);
  if (outcome.status === "ok") {
    // More than one issue can sit behind a task; it is closed only when none is left open.
    const left = await prisma.incident.count({ where: { organizationId, taskId: task.id, status: { in: OPEN } } });
    if (left === 0) {
      await prisma.task.update({
        where: { id: task.id },
        data: { status: TaskStatus.Completed, description: addNote(task.description, `${CHECKER_MARK} (${dayKey(now)}): closed. The check was run and passed.`) },
      });
      await writeAuditLog({ organizationId, userId, action: "task.update", entity: "Task", entityId: task.id, meta: { status: "Completed", via: "ai_team", verified: true } });
      return { outcome: "passed", message: `The check passes now, so "${task.title}" is closed.` };
    }
    return { outcome: "passed", message: `That check passes now, but ${count(left, "other issue is", "other issues are")} still open behind this task.` };
  }
  if (outcome.status === "fail") {
    if (task.status === TaskStatus.Completed) await reopen(organizationId, task, `the check still fails: ${(outcome.detail ?? "no detail").slice(0, 300)}`, now);
    return { outcome: "failed", message: `Not done yet. The check still fails: ${(outcome.detail ?? "no detail").slice(0, 400)}` };
  }
  return { outcome: "unknown", message: "The check could not be run just now, so the task was left as it is. Try again in a few minutes." };
}
