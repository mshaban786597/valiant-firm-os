/**
 * Which reports the Assistant can make, and what each holds. Nothing else is
 * in this file, so a page in the browser can read the list without pulling in
 * the code that writes PDF and Excel files.
 */

export const REPORT_KINDS = ["slow_sites", "site_issues", "open_tasks", "approvals", "client_health", "content_plan", "leads", "prospect_research", "clients", "monthly_report"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const REPORT_LABEL: Record<ReportKind, string> = {
  slow_sites: "Slow websites",
  site_issues: "Open website issues",
  open_tasks: "Open tasks",
  approvals: "Waiting for approval",
  client_health: "Client health",
  content_plan: "Content plan",
  leads: "Leads",
  prospect_research: "Prospect website reviews",
  clients: "Clients overview",
  monthly_report: "Monthly client report",
};

/** What each report holds, for the model to choose from. */
export const REPORT_GUIDE = `- slow_sites: every website whose page-speed check fails, with its score and loading time, from website monitoring
- site_issues: every open website issue of any kind (speed, security headers, uptime, broken links), with how long it has been open
- open_tasks: the tasks that are not completed, by client
- approvals: what is waiting for the owner's yes or no
- client_health: each client's level (Fine, Watch, At risk) with its reasons
- content_plan: the Content Planner's ideas for each client, with their impressions
- leads: the leads with their scores
- prospect_research: the Researcher's review of each lead's website: speed score, how dated the design is, the main problem, and the email address found
- clients: one line per client: status, monthly fee, search clicks, visits, open tasks, open issues
- monthly_report: ONE client's monthly report, the one kept in the Reports section: its numbers for the month, the summary and next month's plan. It needs a client. "monthlyReports" in the data lists which exist and whether each is a draft or final`;

export const isReportKind = (value: string): value is ReportKind => (REPORT_KINDS as readonly string[]).includes(value);
