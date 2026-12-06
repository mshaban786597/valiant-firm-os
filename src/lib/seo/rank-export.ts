import { toCsv } from "@/lib/export";
import { buildPdf, type PdfColumn, type PdfSection } from "@/lib/documents/pdf";
import { buildXlsx, type XlsxCell, type XlsxSheet } from "@/lib/documents/xlsx";
import { filterRanks, type RankFilter, type RankRow, type RankStatus } from "@/lib/seo/rank-tracking";

/**
 * Rank tracking as a file: CSV, Excel or PDF. Pure: it only arranges the rows
 * it is given, the same rows the page shows.
 *
 * Two shapes. "view" is the rows of one filter. "groups" is everything, split
 * by how each query moved: one sheet per group in Excel, one section per group
 * in the PDF, and a Movement column to sort by in the CSV.
 */

export const RANK_FILTERS: { key: RankFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "top10", label: "Page 1" },
  { key: "up", label: "Moved up" },
  { key: "down", label: "Moved down" },
  { key: "flat", label: "No change" },
  { key: "new", label: "New" },
  { key: "lost", label: "Not seen this week" },
];

/** The movement groups, in the order they are written. Every query is in exactly one. */
export const RANK_GROUPS: RankStatus[] = ["up", "down", "flat", "new", "lost"];

const STATUS_LABEL: Record<RankStatus, string> = {
  up: "Moved up",
  down: "Moved down",
  flat: "No change",
  new: "New",
  lost: "Not seen this week",
};

export type RankExportFormat = "csv" | "xlsx" | "pdf";
export type RankExportScope = "view" | "groups";

export function parseRankFilter(value: string | null | undefined): RankFilter {
  return RANK_FILTERS.find((f) => f.key === value)?.key ?? "all";
}

export function rankFilterLabel(filter: RankFilter): string {
  return RANK_FILTERS.find((f) => f.key === filter)!.label;
}

export function rankStatusLabel(status: RankStatus): string {
  return STATUS_LABEL[status];
}

/** How many queries each filter holds, for the buttons. */
export function rankFilterCounts(rows: RankRow[]): Record<RankFilter, number> {
  const out = {} as Record<RankFilter, number>;
  RANK_FILTERS.forEach((f) => (out[f.key] = filterRanks(rows, f.key).length));
  return out;
}

const HEADERS = ["Query", "Movement", "Position now", "Previous position", "Change", "Best (28 days)", "Impressions", "Clicks", "Days seen"];

/** One row as plain values. Change is positive when the query moved up. Empty = not measured. */
function values(r: RankRow): XlsxCell[] {
  return [r.query, STATUS_LABEL[r.status], r.current, r.previous, r.change, r.best, r.impressions, r.clicks, r.daysSeen];
}

export interface RankExportMeta {
  /** e.g. "polarinsulation.us" */
  site: string;
  /** Who the site belongs to, when known. */
  clientName?: string | null;
  /** Last day of data, YYYY-MM-DD. */
  dataThrough: string;
  filter: RankFilter;
  scope: RankExportScope;
  generatedAt: Date;
}

/** The rows the file holds, in the order they are written. */
export function rankExportRows(rows: RankRow[], meta: Pick<RankExportMeta, "filter" | "scope">): RankRow[] {
  if (meta.scope === "view") return filterRanks(rows, meta.filter);
  return RANK_GROUPS.flatMap((status) => rows.filter((r) => r.status === status));
}

// ---- CSV ---------------------------------------------------------------------------

export function rankCsv(rows: RankRow[], meta: Pick<RankExportMeta, "filter" | "scope">): string {
  const list = rankExportRows(rows, meta);
  // The byte-order mark makes Excel read the file as UTF-8, so accents survive.
  return (
    "﻿" +
    toCsv(
      list,
      HEADERS.map((header, i) => ({ header, value: (r: RankRow) => values(r)[i] as string | number | null })),
    )
  );
}

// ---- Excel --------------------------------------------------------------------------

const XLSX_COLUMNS = HEADERS.map((header, i) => ({ header, width: i === 0 ? 48 : i === 1 ? 20 : 16 }));

export function rankWorkbookSheets(rows: RankRow[], meta: Pick<RankExportMeta, "filter" | "scope">): XlsxSheet[] {
  const sheet = (name: string, list: RankRow[]): XlsxSheet => ({ name, columns: XLSX_COLUMNS, rows: list.map(values) });
  if (meta.scope === "view") return [sheet(rankFilterLabel(meta.filter), filterRanks(rows, meta.filter))];
  return [sheet("All", rows), ...RANK_GROUPS.map((status) => sheet(STATUS_LABEL[status], rows.filter((r) => r.status === status)))];
}

export function rankXlsx(rows: RankRow[], meta: Pick<RankExportMeta, "filter" | "scope">): Buffer {
  return buildXlsx(rankWorkbookSheets(rows, meta));
}

// ---- PDF ----------------------------------------------------------------------------

const PDF_COLUMNS: PdfColumn[] = [
  // Widths add up to the printable width of an A4 page (523.28 points).
  { header: "Query", width: 186 },
  { header: "Movement", width: 84 },
  { header: "Now", width: 36, align: "right" },
  { header: "Previous", width: 46, align: "right" },
  { header: "Change", width: 42, align: "right" },
  { header: "Best", width: 34, align: "right" },
  { header: "Impressions", width: 58, align: "right" },
  { header: "Clicks", width: 37.28, align: "right" },
];

const fixed = (v: number | null) => (v === null ? "-" : v.toFixed(1));
const signed = (v: number | null) => (v === null ? "-" : v > 0 ? `+${v.toFixed(1)}` : v.toFixed(1));

function pdfRow(r: RankRow): string[] {
  return [r.query, STATUS_LABEL[r.status], fixed(r.current), fixed(r.previous), signed(r.change), fixed(r.best), r.impressions.toLocaleString("en-US"), r.clicks.toLocaleString("en-US")];
}

export function rankPdfSections(rows: RankRow[], meta: Pick<RankExportMeta, "filter" | "scope">): PdfSection[] {
  const section = (heading: string, list: RankRow[]): PdfSection => ({
    heading,
    columns: PDF_COLUMNS,
    rows: list.map(pdfRow),
    emptyText: "No query in this group.",
  });
  if (meta.scope === "view") return [section(rankFilterLabel(meta.filter), filterRanks(rows, meta.filter))];
  return RANK_GROUPS.map((status) => section(STATUS_LABEL[status], rows.filter((r) => r.status === status)));
}

export function rankPdf(rows: RankRow[], meta: RankExportMeta): Buffer {
  const what = meta.scope === "groups" ? "all queries, grouped by movement" : `filter: ${rankFilterLabel(meta.filter)}`;
  return buildPdf({
    title: `Rank tracking: ${meta.clientName ? `${meta.clientName} (${meta.site})` : meta.site}`,
    subtitle: [
      `Positions observed in Google Search Console, web search, data to ${meta.dataThrough}; ${what}.`,
      "Now = last 7 days, Previous = the 7 days before, both averaged by impressions. Change above zero = moved up.",
      `Made ${meta.generatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
    ],
    sections: rankPdfSections(rows, meta),
  });
}

// ---- file ---------------------------------------------------------------------------

const MIME: Record<RankExportFormat, string> = {
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};

/** e.g. "rank-tracking_polarinsulation.us_moved-down_2026-12-03.xlsx" */
export function rankExportFilename(meta: Pick<RankExportMeta, "site" | "dataThrough" | "filter" | "scope">, format: RankExportFormat): string {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
  const part = meta.scope === "groups" ? "all-groups" : slug(rankFilterLabel(meta.filter));
  return `rank-tracking_${slug(meta.site)}_${part}_${meta.dataThrough}.${format}`;
}

export function rankExportFile(rows: RankRow[], meta: RankExportMeta, format: RankExportFormat): { body: Buffer; contentType: string; filename: string } {
  const body = format === "csv" ? Buffer.from(rankCsv(rows, meta), "utf8") : format === "xlsx" ? rankXlsx(rows, meta) : rankPdf(rows, meta);
  return { body, contentType: MIME[format], filename: rankExportFilename(meta, format) };
}
