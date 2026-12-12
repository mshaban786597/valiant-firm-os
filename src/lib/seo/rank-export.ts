import { toCsv } from "@/lib/export";
import { buildPdf, type PdfColumn, type PdfSection } from "@/lib/documents/pdf";
import { buildXlsx, type XlsxCell, type XlsxSheet } from "@/lib/documents/xlsx";
import { filterRanks, rankRangeDays, type RankFilter, type RankRow, type RankStatus } from "@/lib/seo/rank-tracking";

/**
 * Rank tracking as a file: CSV, Excel or PDF. Pure: it only arranges the rows
 * it is given, the same rows the page shows.
 *
 * Two shapes. "view" is the rows of one filter. "groups" is everything, split
 * by how each query moved: one sheet per group in Excel, one section per group
 * in the PDF, and a Movement column to sort by in the CSV.
 *
 * `days` is the length of the period compared: the last `days` days against
 * the `days` days before them.
 */

export const RANK_FILTER_KEYS: RankFilter[] = ["all", "top10", "up", "down", "flat", "new", "lost"];

/** The movement groups, in the order they are written. Every query is in exactly one. */
export const RANK_GROUPS: RankStatus[] = ["up", "down", "flat", "new", "lost"];

export type RankExportFormat = "csv" | "xlsx" | "pdf";
export type RankExportScope = "view" | "groups";

export function parseRankFilter(value: string | null | undefined): RankFilter {
  return RANK_FILTER_KEYS.find((k) => k === value) ?? "all";
}

/** "Not seen" and "New" are about the period, so their names carry its length. */
export function rankStatusLabel(status: RankStatus, days: number): string {
  if (status === "up") return "Moved up";
  if (status === "down") return "Moved down";
  if (status === "flat") return "No change";
  if (status === "new") return `New in last ${days} days`;
  return `Not seen in last ${days} days`;
}

export function rankFilterLabel(filter: RankFilter, days: number): string {
  if (filter === "all") return "All";
  if (filter === "top10") return "Page 1";
  return rankStatusLabel(filter, days);
}

/** The filters with their names for this period, in the order they are shown. */
export function rankFilters(days: number): { key: RankFilter; label: string }[] {
  return RANK_FILTER_KEYS.map((key) => ({ key, label: rankFilterLabel(key, days) }));
}

/** How many queries each filter holds, for the buttons. */
export function rankFilterCounts(rows: RankRow[]): Record<RankFilter, number> {
  const out = {} as Record<RankFilter, number>;
  RANK_FILTER_KEYS.forEach((key) => (out[key] = filterRanks(rows, key).length));
  return out;
}

const headers = (days: number) => [
  "Query",
  "Movement",
  `Position now (last ${days} days)`,
  `Previous position (${days} days before)`,
  "Change",
  `Best (${rankRangeDays(days)} days)`,
  "Impressions",
  "Clicks",
  "Days seen",
];

/** One row as plain values. Change is positive when the query moved up. Empty = not measured. */
function values(r: RankRow, days: number): XlsxCell[] {
  return [r.query, rankStatusLabel(r.status, days), r.current, r.previous, r.change, r.best, r.impressions, r.clicks, r.daysSeen];
}

export interface RankExportMeta {
  /** e.g. "polarinsulation.us" */
  site: string;
  /** Who the site belongs to, when known. */
  clientName?: string | null;
  /** Last day of data, YYYY-MM-DD. */
  dataThrough: string;
  /** Length of the period compared. */
  days: number;
  filter: RankFilter;
  scope: RankExportScope;
  generatedAt: Date;
}

type Shape = Pick<RankExportMeta, "filter" | "scope" | "days">;

/** The rows the file holds, in the order they are written. */
export function rankExportRows(rows: RankRow[], meta: Pick<RankExportMeta, "filter" | "scope">): RankRow[] {
  if (meta.scope === "view") return filterRanks(rows, meta.filter);
  return RANK_GROUPS.flatMap((status) => rows.filter((r) => r.status === status));
}

// ---- CSV ---------------------------------------------------------------------------

export function rankCsv(rows: RankRow[], meta: Shape): string {
  const list = rankExportRows(rows, meta);
  // The byte-order mark makes Excel read the file as UTF-8, so accents survive.
  return (
    "﻿" +
    toCsv(
      list,
      headers(meta.days).map((header, i) => ({ header, value: (r: RankRow) => values(r, meta.days)[i] as string | number | null })),
    )
  );
}

// ---- Excel --------------------------------------------------------------------------

export function rankWorkbookSheets(rows: RankRow[], meta: Shape): XlsxSheet[] {
  const columns = headers(meta.days).map((header, i) => ({ header, width: i === 0 ? 48 : i === 1 ? 26 : i === 2 || i === 3 ? 30 : 16 }));
  const sheet = (name: string, list: RankRow[]): XlsxSheet => ({ name, columns, rows: list.map((r) => values(r, meta.days)) });
  if (meta.scope === "view") return [sheet(rankFilterLabel(meta.filter, meta.days), filterRanks(rows, meta.filter))];
  return [sheet("All", rows), ...RANK_GROUPS.map((status) => sheet(rankStatusLabel(status, meta.days), rows.filter((r) => r.status === status)))];
}

export function rankXlsx(rows: RankRow[], meta: Shape): Buffer {
  return buildXlsx(rankWorkbookSheets(rows, meta));
}

// ---- PDF ----------------------------------------------------------------------------

const PDF_COLUMNS: PdfColumn[] = [
  // Widths add up to the printable width of an A4 page (523.28 points).
  { header: "Query", width: 174 },
  { header: "Movement", width: 104 },
  { header: "Now", width: 34, align: "right" },
  { header: "Previous", width: 44, align: "right" },
  { header: "Change", width: 40, align: "right" },
  { header: "Best", width: 32, align: "right" },
  { header: "Impressions", width: 59, align: "right" },
  { header: "Clicks", width: 36.28, align: "right" },
];

const fixed = (v: number | null) => (v === null ? "-" : v.toFixed(1));
const signed = (v: number | null) => (v === null ? "-" : v > 0 ? `+${v.toFixed(1)}` : v.toFixed(1));

function pdfRow(r: RankRow, days: number): string[] {
  return [r.query, rankStatusLabel(r.status, days), fixed(r.current), fixed(r.previous), signed(r.change), fixed(r.best), r.impressions.toLocaleString("en-US"), r.clicks.toLocaleString("en-US")];
}

export function rankPdfSections(rows: RankRow[], meta: Shape): PdfSection[] {
  const section = (heading: string, list: RankRow[]): PdfSection => ({
    heading,
    columns: PDF_COLUMNS,
    rows: list.map((r) => pdfRow(r, meta.days)),
    emptyText: "No query in this group.",
  });
  if (meta.scope === "view") return [section(rankFilterLabel(meta.filter, meta.days), filterRanks(rows, meta.filter))];
  return RANK_GROUPS.map((status) => section(rankStatusLabel(status, meta.days), rows.filter((r) => r.status === status)));
}

export function rankPdf(rows: RankRow[], meta: RankExportMeta): Buffer {
  const what = meta.scope === "groups" ? "all queries, grouped by movement" : `filter: ${rankFilterLabel(meta.filter, meta.days)}`;
  return buildPdf({
    title: `Rank tracking: ${meta.clientName ? `${meta.clientName} (${meta.site})` : meta.site}`,
    subtitle: [
      `Positions observed in Google Search Console, web search, data to ${meta.dataThrough}; ${what}.`,
      `Now = last ${meta.days} days, Previous = the ${meta.days} days before, both averaged by impressions. Change above zero = moved up.`,
      `Best = best position in the last ${rankRangeDays(meta.days)} days. Made ${meta.generatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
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

/** e.g. "rank-tracking_polarinsulation.us_moved-down_7d_2026-12-03.xlsx" */
export function rankExportFilename(meta: Pick<RankExportMeta, "site" | "dataThrough" | "filter" | "scope" | "days">, format: RankExportFormat): string {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
  const names: Record<RankFilter, string> = { all: "all", top10: "page-1", up: "moved-up", down: "moved-down", flat: "no-change", new: "new", lost: "not-seen" };
  const part = meta.scope === "groups" ? "all-groups" : names[meta.filter];
  return `rank-tracking_${slug(meta.site)}_${part}_${meta.days}d_${meta.dataThrough}.${format}`;
}

export function rankExportFile(rows: RankRow[], meta: RankExportMeta, format: RankExportFormat): { body: Buffer; contentType: string; filename: string } {
  const body = format === "csv" ? Buffer.from(rankCsv(rows, meta), "utf8") : format === "xlsx" ? rankXlsx(rows, meta) : rankPdf(rows, meta);
  return { body, contentType: MIME[format], filename: rankExportFilename(meta, format) };
}
