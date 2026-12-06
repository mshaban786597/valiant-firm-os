import { inflateRawSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildPdf, fitText, pdfPageCount, pdfString, textWidth } from "@/lib/documents/pdf";
import { buildXlsx, columnLetters, crc32, sheetNames, xmlText } from "@/lib/documents/xlsx";
import {
  RANK_GROUPS,
  parseRankFilter,
  rankCsv,
  rankExportFile,
  rankExportFilename,
  rankExportRows,
  rankFilterCounts,
  rankFilterLabel,
  rankFilters,
  rankPdfSections,
  rankWorkbookSheets,
} from "@/lib/seo/rank-export";
import { RANK_DEFAULT_WINDOW, buildRankRows, filterRanks, rankRangeDays, type RankRow, type RankStatus } from "@/lib/seo/rank-tracking";
import { parseGscWindow } from "@/lib/seo/windows";

/** Read a zip written by `zip()` back into its files: proves the directory and each entry agree. */
function unzip(buf: Buffer): Record<string, string> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("ascii");
    expect(buf.readUInt32LE(local)).toBe(0x04034b50);
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = inflateRawSync(buf.subarray(dataStart, dataStart + size));
    expect(data.length).toBe(rawSize);
    expect(crc32(data)).toBe(crc);
    out[name] = data.toString("utf8");
    p += 46 + nameLen;
  }
  return out;
}

/** The text drawn on each page of a PDF written by `buildPdf()`, and whether its cross-reference table is right. */
function readPdf(buf: Buffer): { pages: string[]; xrefOk: boolean } {
  const text = buf.toString("latin1");
  const pages: string[] = [];
  const re = /\/Filter \/FlateDecode >>\nstream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length;
    const length = Number(/\/Length (\d+)/.exec(text.slice(m.index - 40, m.index + 5))![1]);
    pages.push(inflateSync(buf.subarray(start, start + length)).toString("latin1"));
  }
  const xrefAt = Number(/startxref\n(\d+)\n%%EOF/.exec(text)![1]);
  const offsets = [...text.slice(xrefAt).matchAll(/(\d{10}) 00000 n /g)].map((x) => Number(x[1]));
  const xrefOk = text.startsWith("xref", xrefAt) && offsets.every((o, i) => text.startsWith(`${i + 1} 0 obj`, o));
  return { pages, xrefOk };
}

const row = (query: string, status: RankStatus, current: number | null, previous: number | null, impressions = 10): RankRow => ({
  query,
  status,
  current,
  previous,
  change: current !== null && previous !== null ? Math.round((previous - current) * 10) / 10 : null,
  best: Math.min(current ?? 99, previous ?? 99),
  impressions,
  clicks: 1,
  daysSeen: 3,
  trend: [],
});

const rows: RankRow[] = [
  row("attic insulation", "up", 4, 9.5, 120),
  row('spray "foam", cost', "down", 12, 6),
  row("café insulation", "flat", 7, 7.2),
  row("new query", "new", 15, null),
  row("gone query", "lost", null, 22),
  row("another up", "up", 30, 44),
];

describe("xlsx writer", () => {
  it("names columns the way Excel does", () => {
    expect([0, 25, 26, 27, 701, 702].map(columnLetters)).toEqual(["A", "Z", "AA", "AB", "ZZ", "AAA"]);
  });

  it("makes sheet names Excel accepts: 31 characters, no reserved characters, no repeats", () => {
    expect(sheetNames(["Moved up", "Moved up", "a/b:c*d?e[f]", "", "x".repeat(40)])).toEqual(["Moved up", "Moved up (2)", "a b c d e f", "Sheet4", "x".repeat(31)]);
  });

  it("escapes text and drops characters XML cannot hold", () => {
    expect(xmlText('a & b < c > "d" \u0001\u000b')).toBe("a &amp; b &lt; c &gt; &quot;d&quot; ");
  });

  it("writes a workbook that unzips to the parts Excel needs, with numbers as numbers", () => {
    const parts = unzip(
      buildXlsx([
        { name: "Up", columns: [{ header: "Query", width: 40 }, { header: "Now" }], rows: [["a & b", 4.5], ["empty next", null]] },
        { name: "Down", columns: [{ header: "Query" }], rows: [] },
      ]),
    );
    expect(Object.keys(parts)).toEqual(["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
    expect(parts["xl/workbook.xml"]).toContain('<sheet name="Up" sheetId="1" r:id="rId1"/><sheet name="Down" sheetId="2" r:id="rId2"/>');
    const sheet = parts["xl/worksheets/sheet1.xml"]!;
    expect(sheet).toContain('<c r="A1" t="inlineStr" s="1"><is><t xml:space="preserve">Query</t></is></c>');
    expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">a &amp; b</t></is></c><c r="B2"><v>4.5</v></c>');
    expect(sheet).toContain('<row r="3"><c r="A3" t="inlineStr"><is><t xml:space="preserve">empty next</t></is></c></row>');
    expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
    expect(sheet).toContain('<col min="1" max="1" width="40" customWidth="1"/>');
    expect(parts["xl/worksheets/sheet2.xml"]).toContain('<row r="1">');
  });
});

describe("pdf writer", () => {
  it("escapes brackets and writes accents as the bytes the built-in fonts use", () => {
    expect(pdfString("a (b) \\ c")).toBe("(a \\(b\\) \\\\ c)");
    expect(pdfString("café")).toBe("(caf\\351)");
    expect(pdfString("日本 ok")).toBe("(?? ok)");
  });

  it("cuts text that is too wide and leaves the rest alone", () => {
    expect(fitText("short", 200, 8.5)).toBe("short");
    const cut = fitText("do you need insulation in crawl space if it is encapsulated", 120, 8.5);
    expect(cut.endsWith("...")).toBe(true);
    expect(textWidth(cut, 8.5)).toBeLessThanOrEqual(120);
  });

  it("flows a long table over pages, repeats the headings and numbers the pages", () => {
    const doc = {
      title: "Rank tracking: example.com",
      subtitle: ["line one"],
      sections: [{ heading: "Moved down", columns: [{ header: "Query", width: 300 }, { header: "Now", width: 60, align: "right" as const }], rows: Array.from({ length: 120 }, (_, i) => [`query ${i}`, String(i)]) }],
    };
    expect(pdfPageCount(doc)).toBe(3);
    const buf = buildPdf(doc);
    expect(buf.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    const pdf = readPdf(buf);
    expect(pdf.xrefOk).toBe(true);
    expect(pdf.pages).toHaveLength(3);
    expect(pdf.pages[0]).toContain("(Rank tracking: example.com)");
    expect(pdf.pages[0]).toContain("(Moved down \\(120\\))");
    expect(pdf.pages[1]).toContain("(Moved down \\(continued\\))");
    expect(pdf.pages.every((p) => p.includes("(Query) Tj"))).toBe(true);
    expect(pdf.pages[2]).toContain("(query 119)");
    expect(pdf.pages[2]).toContain("(Page 3 of 3)");
    expect(buf.toString("latin1")).toContain("/Count 3");
  });

  it("says so when a group is empty", () => {
    const pdf = readPdf(buildPdf({ title: "t", subtitle: [], sections: [{ heading: "New", columns: [{ header: "Query", width: 100 }], rows: [], emptyText: "No query in this group." }] }));
    expect(pdf.pages[0]).toContain("(New \\(0\\))");
    expect(pdf.pages[0]).toContain("(No query in this group.)");
  });
});

describe("rank tracking period", () => {
  it("compares this week with last week unless another period is chosen", () => {
    expect(RANK_DEFAULT_WINDOW).toBe(7);
    expect(parseGscWindow(undefined, RANK_DEFAULT_WINDOW)).toBe(7);
    expect(parseGscWindow("28", RANK_DEFAULT_WINDOW)).toBe(28);
    expect(parseGscWindow("3", RANK_DEFAULT_WINDOW)).toBe(3);
    expect(parseGscWindow("9", RANK_DEFAULT_WINDOW)).toBe(7);
  });

  it("looks back twice the period, and never less than 28 days", () => {
    expect([3, 7, 15, 28].map(rankRangeDays)).toEqual([28, 28, 30, 56]);
  });

  it("the same days give a different movement for a different period", () => {
    const end = new Date("2026-12-03T00:00:00Z");
    const day = (date: string, position: number) => ({ query: "attic insulation", date, clicks: 0, impressions: 10, position });
    // Position 5 for the last three days, 9 on the three days before, 20 through November.
    const days = [
      day("2026-11-06", 20), day("2026-11-12", 20), day("2026-11-20", 20),
      day("2026-11-28", 9), day("2026-11-29", 9), day("2026-11-30", 9),
      day("2026-12-01", 5), day("2026-12-02", 5), day("2026-12-03", 5),
    ];
    const three = buildRankRows(days, end, 3, rankRangeDays(3))[0]!;
    expect([three.current, three.previous, three.change, three.status]).toEqual([5, 9, 4, "up"]);
    // 28 days: 6 Nov to 3 Dec is all "now"; nothing is stored for the 28 days before, so it is new.
    const month = buildRankRows(days, end, 28, rankRangeDays(28))[0]!;
    expect(month.previous).toBeNull();
    expect(month.status).toBe("new");
    expect(month.trend).toHaveLength(56);
  });

  it("a query seen only in the earlier half of a 28-day comparison counts as not seen", () => {
    const end = new Date("2026-12-03T00:00:00Z");
    const rows = buildRankRows([{ query: "old query", date: "2026-10-20", clicks: 0, impressions: 5, position: 12 }], end, 28, rankRangeDays(28));
    expect(rows).toHaveLength(1);
    expect([rows[0]!.current, rows[0]!.previous, rows[0]!.status]).toEqual([null, 12, "lost"]);
    // With the 28-day look-back of the shorter periods the same row is out of range.
    expect(buildRankRows([{ query: "old query", date: "2026-10-20", clicks: 0, impressions: 5, position: 12 }], end, 7, rankRangeDays(7))).toHaveLength(0);
  });
});

describe("rank tracking files", () => {
  it("has a filter for every movement, No change included, named for the period, and counts each", () => {
    expect(rankFilters(7).map((f) => f.key)).toEqual(["all", "top10", "up", "down", "flat", "new", "lost"]);
    expect(rankFilters(7).map((f) => f.label)).toEqual(["All", "Page 1", "Moved up", "Moved down", "No change", "New in last 7 days", "Not seen in last 7 days"]);
    expect(rankFilterLabel("lost", 28)).toBe("Not seen in last 28 days");
    expect(parseRankFilter("flat")).toBe("flat");
    expect(parseRankFilter("nonsense")).toBe("all");
    expect(filterRanks(rows, "flat").map((r) => r.query)).toEqual(["café insulation"]);
    expect(rankFilterCounts(rows)).toEqual({ all: 6, top10: 2, up: 2, down: 1, flat: 1, new: 1, lost: 1 });
  });

  it("every query is in exactly one movement group", () => {
    const grouped = rankExportRows(rows, { filter: "all", scope: "groups" });
    expect(grouped).toHaveLength(rows.length);
    expect(grouped.map((r) => r.status)).toEqual(["up", "up", "down", "flat", "new", "lost"]);
    expect(RANK_GROUPS).toEqual(["up", "down", "flat", "new", "lost"]);
  });

  it("one view holds only that filter's rows", () => {
    expect(rankExportRows(rows, { filter: "down", scope: "view" }).map((r) => r.query)).toEqual(['spray "foam", cost']);
  });

  it("CSV: UTF-8 mark for Excel, the period in the headings, quoted where needed, empty where not measured", () => {
    const csv = rankCsv(rows, { filter: "all", scope: "groups", days: 15 });
    const lines = csv.split("\r\n");
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(lines[0]!.slice(1)).toBe("Query,Movement,Position now (last 15 days),Previous position (15 days before),Change,Best (30 days),Impressions,Clicks,Days seen");
    expect(lines[1]).toBe("attic insulation,Moved up,4,9.5,5.5,4,120,1,3");
    expect(lines[3]).toBe('"spray ""foam"", cost",Moved down,12,6,-6,6,10,1,3');
    expect(lines[5]).toBe("new query,New in last 15 days,15,,,15,10,1,3");
    expect(lines[6]).toBe("gone query,Not seen in last 15 days,,22,,22,10,1,3");
    expect(lines).toHaveLength(7);
  });

  it("Excel: all groups gives one sheet for everything and one per movement; a view gives one sheet", () => {
    const sheets = rankWorkbookSheets(rows, { filter: "all", scope: "groups", days: 28 });
    expect(sheets.map((s) => `${s.name}:${s.rows.length}`)).toEqual(["All:6", "Moved up:2", "Moved down:1", "No change:1", "New in last 28 days:1", "Not seen in last 28 days:1"]);
    expect(sheets.every((s) => s.name.length <= 31)).toBe(true);
    expect(sheets[1]!.rows[0]).toEqual(["attic insulation", "Moved up", 4, 9.5, 5.5, 4, 120, 1, 3]);
    expect(sheets[0]!.columns[5]!.header).toBe("Best (56 days)");
    const view = rankWorkbookSheets(rows, { filter: "up", scope: "view", days: 7 });
    expect(view.map((s) => `${s.name}:${s.rows.length}`)).toEqual(["Moved up:2"]);
  });

  it("PDF: a section per movement, an empty one kept so nothing looks forgotten", () => {
    const only = rows.filter((r) => r.status !== "new");
    const sections = rankPdfSections(only, { filter: "all", scope: "groups", days: 7 });
    expect(sections.map((s) => `${s.heading}:${s.rows.length}`)).toEqual(["Moved up:2", "Moved down:1", "No change:1", "New in last 7 days:0", "Not seen in last 7 days:1"]);
    expect(sections[0]!.rows[0]).toEqual(["attic insulation", "Moved up", "4.0", "9.5", "+5.5", "4.0", "120", "1"]);
    expect(sections[4]!.rows[0]).toEqual(["gone query", "Not seen in last 7 days", "-", "22.0", "-", "22.0", "10", "1"]);
    expect(sections[0]!.columns.reduce((s, c) => s + c.width, 0)).toBeCloseTo(523.28, 2);
    // The longest movement name and every heading fit their column without being cut.
    const movement = sections[0]!.columns[1]!;
    expect(fitText("Not seen in last 28 days", movement.width - 8, 8.5)).toBe("Not seen in last 28 days");
    sections[0]!.columns.forEach((c) => expect(fitText(c.header, c.width - 8, 8.5, true)).toBe(c.header));
  });

  it("names the file after the site, the view, the period and the last day of data", () => {
    const meta = { site: "polarinsulation.us", dataThrough: "2026-12-03" };
    expect(rankExportFilename({ ...meta, filter: "down", scope: "view", days: 7 }, "xlsx")).toBe("rank-tracking_polarinsulation.us_moved-down_7d_2026-12-03.xlsx");
    expect(rankExportFilename({ ...meta, filter: "lost", scope: "view", days: 28 }, "pdf")).toBe("rank-tracking_polarinsulation.us_not-seen_28d_2026-12-03.pdf");
    expect(rankExportFilename({ ...meta, filter: "down", scope: "groups", days: 3 }, "csv")).toBe("rank-tracking_polarinsulation.us_all-groups_3d_2026-12-03.csv");
  });

  it("builds each format with its own content type, and the PDF says which period it compares", () => {
    const meta = { site: "a.example", clientName: "A", dataThrough: "2026-12-03", days: 15, filter: "all" as const, scope: "groups" as const, generatedAt: new Date("2026-12-06T12:00:00Z") };
    const xlsx = rankExportFile(rows, meta, "xlsx");
    expect(xlsx.contentType).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(Object.keys(unzip(xlsx.body)).filter((n) => n.startsWith("xl/worksheets/"))).toHaveLength(6);
    const pdf = rankExportFile(rows, meta, "pdf");
    expect(pdf.contentType).toBe("application/pdf");
    const read = readPdf(pdf.body);
    expect(read.xrefOk).toBe(true);
    expect(read.pages[0]).toContain("(Rank tracking: A \\(a.example\\))");
    expect(read.pages[0]).toContain("Now = last 15 days, Previous = the 15 days before");
    expect(read.pages[0]).toContain("(caf\\351 insulation)");
    expect(rankExportFile(rows, meta, "csv").contentType).toBe("text/csv; charset=utf-8");
  });
});
