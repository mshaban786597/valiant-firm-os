import { prisma } from "@/lib/prisma";
import { claudeCodeStatus, fixQueue } from "@/lib/agents/claude-code";
import { monthLabel, STATUS_PLAIN } from "@/lib/reports/monthly-file";
import { waitingReportRequests } from "@/lib/team/watches";

/**
 * More of what the Assistant is told: which monthly reports exist and how far
 * each is, what the owner asked to be sent later, and where the website fixes
 * stand (Claude Code makes those from the owner's computer).
 */
export interface OfficeFacts {
  /** The newest monthly reports, two per client at most. */
  monthlyReports: { client: string; month: string; status: string }[];
  /** Reports the owner asked to be sent when final, still waiting. */
  reportsToSendWhenFinal: { client: string; month: string; askedOn: string }[];
  websiteFixes: {
    /** Whether Claude Code has come for its work lately. */
    claudeCode: string;
    openIssuesWithNoFixWritten: number;
    fixesWaitingForYourYes: string[];
    approvedWaitingForClaudeCode: string[];
    changedButCheckNotPassedYet: string[];
  };
}

export const NO_OFFICE_FACTS: OfficeFacts = {
  monthlyReports: [],
  reportsToSendWhenFinal: [],
  websiteFixes: { claudeCode: "Not connected yet", openIssuesWithNoFixWritten: 0, fixesWaitingForYourYes: [], approvedWaitingForClaudeCode: [], changedButCheckNotPassedYet: [] },
};

export async function gatherOfficeFacts(organizationId: string, now: Date = new Date()): Promise<OfficeFacts> {
  const [reports, requests, queue] = await Promise.all([
    prisma.report.findMany({
      where: { organizationId, isDemo: false, kind: "monthly" },
      select: { month: true, status: true, client: { select: { businessName: true } } },
      orderBy: [{ month: "desc" }, { version: "desc" }],
      take: 120,
    }),
    waitingReportRequests(organizationId),
    fixQueue(organizationId, now, { light: true }),
  ]);
  const perClient: Record<string, number> = {};
  const monthlyReports = reports
    .filter((r) => (perClient[r.client.businessName] = (perClient[r.client.businessName] ?? 0) + 1) <= 2)
    .slice(0, 40)
    .map((r) => ({ client: r.client.businessName, month: monthLabel(r.month), status: STATUS_PLAIN[r.status] ?? r.status }));
  const titles = (list: { title: string }[]) => list.slice(0, 8).map((p) => p.title.slice(0, 120));
  return {
    monthlyReports,
    reportsToSendWhenFinal: requests,
    websiteFixes: {
      claudeCode: claudeCodeStatus(queue.lastCheckIn ? new Date(queue.lastCheckIn) : null, now).label,
      openIssuesWithNoFixWritten: queue.toPlan.length,
      fixesWaitingForYourYes: titles(queue.waitingForApproval),
      approvedWaitingForClaudeCode: titles(queue.toApply),
      changedButCheckNotPassedYet: titles(queue.toVerify),
    },
  };
}
