/**
 * Copy every table of the database into a dated folder under `backups/`, one
 * file per table, one JSON row per line. Read-only on the database.
 *
 *   npx tsx --env-file=.env scripts/backup-data.ts
 *
 * After writing, every file is read back and its row count is compared with the
 * count taken from the database, so a short or broken file is reported at once.
 * `backups/` is git-ignored: the copy holds client data and password hashes and
 * must not leave this computer by accident.
 *
 * This is a copy, not a tested restore: putting the rows back into an empty
 * database has not been exercised.
 */
import { createReadStream, createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/lib/prisma";

const PAGE = 2000;
const json = (row: unknown) => JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw last;
}

async function countLines(file: string): Promise<number> {
  let n = 0;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    JSON.parse(line); // a line that does not parse fails the backup
    n++;
  }
  return n;
}

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join("backups", `data-${stamp}`);
  mkdirSync(dir, { recursive: true });

  const summary: { table: string; rows: number; fileRows: number; ok: boolean }[] = [];
  for (const model of Prisma.dmmf.datamodel.models) {
    const key = model.name.charAt(0).toLowerCase() + model.name.slice(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const table = (prisma as any)[key];
    const hasId = model.fields.some((f) => f.name === "id" && f.isId);
    const file = join(dir, `${model.name}.ndjson`);
    const out = createWriteStream(file);
    let written = 0;

    if (hasId) {
      let cursor: string | undefined;
      for (;;) {
        const rows: { id: string }[] = await withRetry(() =>
          table.findMany({ take: PAGE, orderBy: { id: "asc" }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) }),
        );
        for (const row of rows) {
          if (!out.write(json(row) + "\n")) await once(out, "drain");
        }
        written += rows.length;
        if (rows.length < PAGE) break;
        cursor = rows[rows.length - 1]!.id;
      }
    } else {
      const rows: unknown[] = await withRetry(() => table.findMany());
      for (const row of rows) out.write(json(row) + "\n");
      written = rows.length;
    }
    out.end();
    await once(out, "finish");

    const fileRows = await countLines(file);
    const ok = fileRows === written;
    summary.push({ table: model.name, rows: written, fileRows, ok });
    console.log(`${ok ? "ok  " : "BAD "} ${model.name.padEnd(24)} ${String(written).padStart(8)} rows`);
  }

  const total = summary.reduce((n, s) => n + s.rows, 0);
  const bad = summary.filter((s) => !s.ok);
  writeFileSync(join(dir, "_summary.json"), JSON.stringify({ takenAt: new Date().toISOString(), tables: summary.length, rows: total, summary }, null, 2));
  console.log(`\n${summary.length} tables, ${total} rows -> ${dir}`);
  if (bad.length) {
    console.log(`FAILED: ${bad.map((b) => b.table).join(", ")} did not read back complete.`);
    process.exitCode = 1;
  } else {
    console.log("Every file read back complete.");
  }
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error("Backup failed:", String(e.message).split("\n").pop());
  process.exit(1);
});
