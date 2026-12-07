import { wrapLines, type PdfSection } from "@/lib/documents/pdf";
import { PAGE_WIDTH, columns, type ReportTable } from "@/lib/team/reports";

/**
 * A client's monthly report (the row in the Reports section) laid out as a
 * file: its numbers, the summary and next month's plan. Nothing is computed
 * here and no model writes any of it: every line is what the report holds.
 */

export interface MonthlyReportRow {
  month: string;
  status: string;
  version: number;
  organicSessions: number | null;
  organicLeads: number | null;
  keywordGrowth: number | null;
  backlinkGrowth: number | null;
  gbpCalls: number | null;
  gbpViews: number | null;
  contentPublished: number | null;
  tasksCompleted: number | null;
  issuesFixed: number | null;
  reportSummary: string | null;
  nextMonthPlan: string | null;
  evidence?: unknown;
}

/** The report's three statuses in the owner's words. */
export const STATUS_PLAIN: Record<string, string> = {
  Draft: "Draft, not checked yet",
  QA: "Final, checked",
  Sent: "Sent to the client",
};

/** A report is final once someone has moved it out of Draft. */
export const isFinal = (status: string): boolean => status !== "Draft";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-11" as "November 2026"; anything else is returned as it is. */
export function monthLabel(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period.trim());
  const name = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && name ? `${name} ${m[1]}` : period;
}

/** A month the owner could mean, as YYYY-MM, or "" when it is not one. */
export function cleanMonth(text: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(text.trim());
  return m && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]}` : "";
}

const MEASURES: [label: string, key: keyof MonthlyReportRow][] = [
  ["Visits from Google search (organic sessions)", "organicSessions"],
  ["Leads from Google search", "organicLeads"],
  ["Keyword growth", "keywordGrowth"],
  ["Backlink growth", "backlinkGrowth"],
  ["Calls from the Google Business Profile", "gbpCalls"],
  ["Views of the Google Business Profile", "gbpViews"],
  ["Content published", "contentPublished"],
  ["Tasks completed", "tasksCompleted"],
  ["Website issues fixed", "issuesFixed"],
];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const textSection = (heading: string, text: string | null, empty: string): PdfSection => ({
  heading,
  text: true,
  columns: [{ header: heading, width: PAGE_WIDTH }],
  rows: wrapLines(text ?? "", PAGE_WIDTH - 8).map((line) => [line]),
  emptyText: empty,
});

export function monthlyReportTable(report: MonthlyReportRow, clientName: string, now: Date = new Date()): ReportTable {
  const numbers = MEASURES.map(([label, key]) => {
    const value = report[key] as number | null;
    return [label, value === null || value === undefined ? "Not recorded" : value.toLocaleString("en-US")];
  });
  const recorded = MEASURES.filter(([, key]) => report[key] !== null && report[key] !== undefined).length;
  const notes = ((report.evidence ?? {}) as { notes?: unknown }).notes;
  const why = Array.isArray(notes) ? notes.filter((n): n is string => typeof n === "string" && n.trim().length > 0) : [];

  const sections: PdfSection[] = [
    { heading: "Numbers for the month", columns: columns([["Measure", 340], ["Value", 183, "right"]]), rows: numbers, emptyText: "No numbers were recorded." },
    textSection("Summary", report.reportSummary, "No summary has been written yet."),
    textSection("Plan for next month", report.nextMonthPlan, "No plan has been written yet."),
    ...(why.length ? [textSection("Notes on the numbers", why.join("\n"), "")] : []),
  ];
  return {
    kind: "monthly_report",
    title: `${clientName}: monthly report, ${monthLabel(report.month)}`,
    subtitle: [
      `Status: ${STATUS_PLAIN[report.status] ?? report.status}. Version ${report.version}.`,
      `Made ${now.toISOString().slice(0, 16).replace("T", " ")} UTC from Agency OS.`,
    ],
    sections,
    count: recorded,
    fileBase: `${slug(clientName)}-report-${report.month}`,
  };
}
