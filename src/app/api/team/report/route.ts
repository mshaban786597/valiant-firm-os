import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/lib/api-permission";
import { ownerDay } from "@/lib/team/assistant";
import { loadReport } from "@/lib/team/report-data";
import { REPORT_KINDS, reportFile } from "@/lib/team/reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  kind: z.enum(REPORT_KINDS),
  format: z.enum(["pdf", "excel"]).default("pdf"),
  client: z.string().max(160).default(""),
  month: z.string().max(7).default(""),
});

/**
 * One of the Assistant's reports as a file, for the signed-in person's own
 * organization:  ?kind=slow_sites&format=pdf|excel&client=<name, optional>
 * A client's monthly report:  ?kind=monthly_report&client=<name>&month=<YYYY-MM, optional>
 */
export async function GET(req: Request) {
  const org = await requirePermission("automation.read");
  if (!org.ok) return org.response;
  const url = new URL(req.url);
  const parsed = querySchema.safeParse({ kind: url.searchParams.get("kind") ?? "", format: url.searchParams.get("format") ?? undefined, client: url.searchParams.get("client") ?? undefined, month: url.searchParams.get("month") ?? undefined });
  if (!parsed.success) return NextResponse.json({ error: "Unknown report" }, { status: 400 });

  const loaded = await loadReport(org.organizationId, parsed.data.kind, parsed.data.client, new Date(), parsed.data.month);
  if (!loaded.ok) return NextResponse.json({ error: loaded.problem }, { status: 400 });
  const file = reportFile(loaded.table, parsed.data.format, ownerDay(new Date()));
  return new Response(new Uint8Array(file.bytes), {
    headers: {
      "content-type": file.mime,
      "content-disposition": `attachment; filename="${file.name}"`,
      "cache-control": "no-store",
    },
  });
}
