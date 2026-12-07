import { buildPdf, type PdfColumn, type PdfSection } from "@/lib/documents/pdf";
import { buildXlsx, sheetNames, type XlsxSheet } from "@/lib/documents/xlsx";
import { REPORT_LABEL, type ReportKind } from "@/lib/team/report-kinds";

/**
 * Reports the Assistant can make as a file when the owner asks, without a
 * database: which reports exist, the shape every report takes, and how that
 * shape becomes a PDF or an Excel file. The rows come from report-data.ts.
 *
 * A report is a table of what the tool already holds. No model writes any of
 * it, so every cell can be traced to a record.
 */

export { REPORT_GUIDE, REPORT_KINDS, REPORT_LABEL, isReportKind, type ReportKind } from "@/lib/team/report-kinds";

export type ReportFormat = "pdf" | "excel";

export interface ReportTable {
  kind: ReportKind;
  title: string;
  /** Lines under the title: what it covers and when it was made. */
  subtitle: string[];
  sections: PdfSection[];
  /** How many rows the first section has: what the report is about. */
  count: number;
  /** The file's name without the date, when the report's own label is not enough. */
  fileBase?: string;
}

export interface ReportFile {
  name: string;
  mime: string;
  bytes: Buffer;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** The report as a file. The same rows either way; Excel gets one sheet per section. */
export function reportFile(table: ReportTable, format: ReportFormat, day: string): ReportFile {
  const base = `${table.fileBase ?? slug(REPORT_LABEL[table.kind])}_${day}`;
  if (format === "excel") {
    const names = sheetNames(table.sections.map((s) => s.heading));
    const sheets: XlsxSheet[] = table.sections.map((s, i) => ({
      name: names[i]!,
      columns: s.columns.map((c) => ({ header: c.header, width: Math.max(8, Math.round(c.width / 5)) })),
      rows: s.rows,
    }));
    return { name: `${base}.xlsx`, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: buildXlsx(sheets) };
  }
  return { name: `${base}.pdf`, mime: "application/pdf", bytes: buildPdf({ title: table.title, subtitle: table.subtitle, sections: table.sections }) };
}

/** A4 minus the margins, in points: the widths of a table's columns add up to this. */
export const PAGE_WIDTH = 523;

/** Columns whose widths fill the page exactly: the last one takes what is left. */
export function columns(spec: [header: string, width: number, align?: "right"][]): PdfColumn[] {
  const used = spec.slice(0, -1).reduce((n, [, w]) => n + w, 0);
  return spec.map(([header, width, align], i) => ({ header, width: i === spec.length - 1 ? Math.max(width, PAGE_WIDTH - used) : width, ...(align ? { align } : {}) }));
}

export interface SpeedReading {
  score: number | null;
  lcpSeconds: number | null;
  /** What the check says is slow, in its own words; empty when the page passes. */
  cause: string;
}

/** Read the numbers out of a page-speed check's result line ("Performance 66/100 · LCP 9.7s · CLS 0. Slow: ..."). */
export function speedFromDetail(detail: string | null | undefined): SpeedReading {
  const text = detail ?? "";
  const score = /Performance (\d+)\/100/.exec(text);
  const lcp = /LCP ([\d.]+)s/.exec(text);
  const cause = /(?:Slow|Could be faster): (.*)$/.exec(text);
  return { score: score ? Number(score[1]) : null, lcpSeconds: lcp ? Number(lcp[1]) : null, cause: cause ? cause[1]!.trim() : "" };
}

/** The host of an address, without "www.": what people call the site. */
export function hostOf(target: string): string {
  try {
    return new URL(target.includes("://") ? target : `https://${target}`).host.replace(/^www\./, "");
  } catch {
    return target;
  }
}

export type Delivery = "here" | "telegram" | "email" | "both";
export type ChannelResult = "sent" | "failed" | "not_set_up";

/**
 * One or two sentences on what happened to a report the owner asked for, in
 * the language of the conversation. Said by the tool, not by the model, so it
 * cannot claim a delivery that did not happen.
 */
export function reportOutcome(
  language: "english" | "roman_urdu" | "urdu_script",
  r: { label: string; count: number | null; format: ReportFormat; telegram?: ChannelResult; email?: ChannelResult; downloadHere: boolean },
): string {
  const file = r.format === "excel" ? "Excel" : "PDF";
  const went = (where: "telegram" | "email", result: ChannelResult | undefined): string => {
    if (!result) return "";
    const name = where === "telegram" ? "Telegram" : "email";
    if (language === "english") return result === "sent" ? `Sent to your ${name}.` : result === "failed" ? `It could not be sent to ${name}.` : `${where === "telegram" ? "Telegram is" : "Email is"} not set up, so it was not sent there.`;
    if (language === "roman_urdu") return result === "sent" ? `${name} par bhej di hai.` : result === "failed" ? `${name} par nahi bheji ja saki.` : `${name} set nahi hai, is liye wahan nahi gayi.`;
    const urdu = where === "telegram" ? "ٹیلی گرام" : "ای میل";
    return result === "sent" ? `${urdu} پر بھیج دی ہے۔` : result === "failed" ? `${urdu} پر نہیں بھیجی جا سکی۔` : `${urdu} سیٹ نہیں ہے، اس لیے وہاں نہیں گئی۔`;
  };
  const parts =
    language === "english"
      ? [`The ${file} "${r.label}" is ready${r.count === null ? "" : `, with ${r.count} ${r.count === 1 ? "row" : "rows"}`}.`]
      : language === "roman_urdu"
        ? [`"${r.label}" ki ${file} tayar hai${r.count === null ? "" : `, is mein ${r.count} lines hain`}.`]
        : [`رپورٹ کی ${file === "PDF" ? "پی ڈی ایف" : "ایکسل"} فائل تیار ہے${r.count === null ? "" : `، اس میں ${r.count} سطریں ہیں`}۔`];
  parts.push(went("telegram", r.telegram), went("email", r.email));
  if (r.downloadHere) parts.push(language === "english" ? "You can also open it from the button below." : language === "roman_urdu" ? "Neeche wale button se bhi khol sakte hain." : "نیچے والے بٹن سے بھی کھول سکتے ہیں۔");
  return parts.filter(Boolean).join(" ");
}
