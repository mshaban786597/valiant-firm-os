import { deflateSync } from "node:zlib";

/**
 * A small PDF writer with no dependency: a title, a few lines under it, and
 * one or more tables that flow over as many A4 pages as they need, with the
 * column headings repeated on every page and "Page x of y" at the bottom.
 *
 * It uses the two fonts every PDF reader has built in (Helvetica and its bold),
 * so nothing is embedded. Those fonts cover Western European text; any other
 * character is written as "?".
 */

export interface PdfColumn {
  header: string;
  /** Width in points. */
  width: number;
  align?: "left" | "right";
}

export interface PdfSection {
  heading: string;
  columns: PdfColumn[];
  rows: string[][];
  /** Shown instead of the table when there are no rows. */
  emptyText?: string;
  /** Running text: each row is one line across the page, with no column headings, rules or count. */
  text?: boolean;
}

export interface PdfDocument {
  title: string;
  /** Lines under the title, e.g. the site, the dates and when it was made. */
  subtitle: string[];
  sections: PdfSection[];
}

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 36;
const ROW_H = 15;
const TABLE_SIZE = 8.5;
const PAD = 4;

/** Helvetica advance widths for characters 32 to 126, in thousandths of the font size. */
const HELVETICA: number[] = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
  556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

/** Characters outside Latin-1 that the built-in fonts can still show, with their byte. */
const CP1252: Record<string, number> = {
  "€": 0x80, "…": 0x85, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "™": 0x99,
};

/** The bytes the built-in fonts understand; anything else becomes "?". */
export function pdfBytes(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code >= 32 && code <= 126) out.push(code);
    else if (code >= 160 && code <= 255) out.push(code);
    else if (CP1252[ch] !== undefined) out.push(CP1252[ch]!);
    else if (code === 9) out.push(32);
    else out.push(63);
  }
  return out;
}

/** A PDF string literal: brackets and backslashes escaped, high bytes as octal. */
export function pdfString(text: string): string {
  return (
    "(" +
    pdfBytes(text)
      .map((b) => (b === 40 || b === 41 || b === 92 ? `\\${String.fromCharCode(b)}` : b > 126 ? `\\${b.toString(8).padStart(3, "0")}` : String.fromCharCode(b)))
      .join("") +
    ")"
  );
}

/** Width of the text in points. Bold is a little wider; characters above 126 use an average width. */
export function textWidth(text: string, size: number, bold = false): number {
  const units = pdfBytes(text).reduce((sum, b) => sum + (b >= 32 && b <= 126 ? HELVETICA[b - 32]! : 556), 0);
  return (units / 1000) * size * (bold ? 1.07 : 1);
}

/** The text cut to fit the width, ending in "..." when something was cut. */
export function fitText(text: string, width: number, size: number, bold = false): string {
  if (textWidth(text, size, bold) <= width) return text;
  let cut = text;
  while (cut.length > 1 && textWidth(`${cut}...`, size, bold) > width) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}...`;
}

const n = (v: number) => (Math.round(v * 100) / 100).toString();

/**
 * Text broken into lines that fit a width, for a section of running text. A
 * blank line in the text stays a blank line; a word longer than the line is cut.
 */
export function wrapLines(text: string, width: number, size = TABLE_SIZE): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r/g, "").split("\n")) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size) <= width) {
        line = next;
      } else {
        if (line) lines.push(line);
        line = textWidth(word, size) <= width ? word : fitText(word, width, size);
      }
    }
    if (line) lines.push(line);
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

class Page {
  ops: string[] = [];
  text(value: string, x: number, y: number, size: number, bold = false, gray = 0) {
    this.ops.push(`${n(gray)} g BT /${bold ? "F2" : "F1"} ${n(size)} Tf ${n(x)} ${n(y)} Td ${pdfString(value)} Tj ET`);
  }
  fill(x: number, y: number, w: number, h: number, gray: number) {
    this.ops.push(`${n(gray)} g ${n(x)} ${n(y)} ${n(w)} ${n(h)} re f`);
  }
  line(x1: number, y: number, x2: number, gray: number) {
    this.ops.push(`${n(gray)} G 0.5 w ${n(x1)} ${n(y)} m ${n(x2)} ${n(y)} l S`);
  }
}

function layout(doc: PdfDocument): Page[] {
  const pages: Page[] = [];
  let page = new Page();
  pages.push(page);
  let y = PAGE_H - MARGIN;
  const bottom = MARGIN + 18;
  const right = PAGE_W - MARGIN;
  const newPage = () => {
    page = new Page();
    pages.push(page);
    y = PAGE_H - MARGIN;
  };

  y -= 14;
  page.text(fitText(doc.title, right - MARGIN, 15, true), MARGIN, y, 15, true);
  for (const line of doc.subtitle) {
    y -= 13;
    page.text(fitText(line, right - MARGIN, 9), MARGIN, y, 9, false, 0.35);
  }
  y -= 8;

  for (const section of doc.sections) {
    const tableW = section.columns.reduce((s, c) => s + c.width, 0);
    const header = () => {
      y -= ROW_H;
      page.fill(MARGIN, y, tableW, ROW_H, 0.9);
      let x = MARGIN;
      for (const c of section.columns) {
        const label = fitText(c.header, c.width - 2 * PAD, TABLE_SIZE, true);
        const tx = c.align === "right" ? x + c.width - PAD - textWidth(label, TABLE_SIZE, true) : x + PAD;
        page.text(label, tx, y + 4.5, TABLE_SIZE, true);
        x += c.width;
      }
    };
    const heading = (suffix = "") => {
      y -= 20;
      page.text(fitText(`${section.heading}${suffix}`, right - MARGIN, 11, true), MARGIN, y, 11, true);
      y -= 5;
    };

    // Keep the heading, the column headings and at least one row together.
    if (y - (25 + ROW_H * 2) < bottom) newPage();
    heading(section.text ? "" : ` (${section.rows.length.toLocaleString("en-US")})`);

    if (section.rows.length === 0) {
      y -= 13;
      page.text(section.emptyText ?? "Nothing in this group.", MARGIN, y, 9, false, 0.35);
      y -= 4;
      continue;
    }
    if (!section.text) header();
    for (const row of section.rows) {
      if (y - ROW_H < bottom) {
        newPage();
        heading(" (continued)");
        if (!section.text) header();
      }
      y -= ROW_H;
      let x = MARGIN;
      section.columns.forEach((c, i) => {
        const value = fitText(row[i] ?? "", c.width - 2 * PAD, TABLE_SIZE);
        const tx = c.align === "right" ? x + c.width - PAD - textWidth(value, TABLE_SIZE) : x + PAD;
        if (value) page.text(value, tx, y + 4.5, TABLE_SIZE);
        x += c.width;
      });
      if (!section.text) page.line(MARGIN, y, MARGIN + tableW, 0.85);
    }
    y -= 4;
  }

  pages.forEach((p, i) => {
    const label = `Page ${i + 1} of ${pages.length}`;
    p.text(label, right - textWidth(label, 8), MARGIN, 8, false, 0.45);
  });
  return pages;
}

export function buildPdf(doc: PdfDocument): Buffer {
  const pages = layout(doc);
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => {
    objects.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
    return objects.length; // the object's number
  };

  const catalog = add(""); // 1, filled in below
  const tree = add(""); // 2
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const bold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");

  const pageIds: number[] = [];
  for (const p of pages) {
    const stream = deflateSync(Buffer.from(p.ops.join("\n"), "latin1"));
    const content = add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream", "latin1")]));
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
          `/Resources << /Font << /F1 ${font} 0 R /F2 ${bold} 0 R >> >> /Contents ${content} 0 R >>`,
      ),
    );
  }
  objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${tree} 0 R >>`, "latin1");
  objects[tree - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`, "latin1");

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  const offsets: number[] = [];
  let length = chunks[0]!.length;
  objects.forEach((body, i) => {
    offsets.push(length);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
    chunks.push(chunk);
    length += chunk.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(chunks);
}

/** How many pages the document takes. */
export function pdfPageCount(doc: PdfDocument): number {
  return layout(doc).length;
}
