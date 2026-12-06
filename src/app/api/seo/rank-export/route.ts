import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiOrg } from "@/lib/api-org";
import { writeAuditLog } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { loadRankRows, siteHost } from "@/lib/seo/rank-data";
import { parseRankFilter, rankExportFile } from "@/lib/seo/rank-export";
import { RANK_DEFAULT_WINDOW } from "@/lib/seo/rank-tracking";
import { parseGscWindow } from "@/lib/seo/windows";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  property: z.string().uuid(),
  format: z.enum(["csv", "xlsx", "pdf"]),
  scope: z.enum(["view", "groups"]).default("view"),
  filter: z.string().optional(),
  days: z.string().optional(),
});

/**
 * Download the rank tracking of one property as CSV, Excel or PDF.
 *
 *   ?property=<id>&format=csv|xlsx|pdf&scope=view&filter=down   one filter
 *   ?property=<id>&format=csv|xlsx|pdf&scope=groups             every query, split by movement
 *   &days=3|7|15|28                                             the period compared (default 7)
 */
export async function GET(req: Request) {
  const org = await requireApiOrg();
  if (!org.ok) return org.response;

  const parsed = querySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request", issues: parsed.error.flatten() }, { status: 400 });
  const { format, scope } = parsed.data;
  const filter = parseRankFilter(parsed.data.filter);
  const days = parseGscWindow(parsed.data.days, RANK_DEFAULT_WINDOW);

  const property = await prisma.gscProperty.findFirst({
    where: { id: parsed.data.property, organizationId: org.organizationId },
    select: { id: true, siteUrl: true, periodEnd: true, client: { select: { businessName: true } } },
  });
  if (!property) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!property.periodEnd) return NextResponse.json({ error: "This property has not been synced yet." }, { status: 409 });

  const { rows } = await loadRankRows({ id: property.id, periodEnd: property.periodEnd }, days);
  const file = rankExportFile(
    rows,
    {
      site: siteHost(property.siteUrl),
      clientName: property.client?.businessName ?? null,
      dataThrough: property.periodEnd.toISOString().slice(0, 10),
      days,
      filter,
      scope,
      generatedAt: new Date(),
    },
    format,
  );

  await writeAuditLog({
    organizationId: org.organizationId,
    userId: org.userId,
    action: "seo.rank.export",
    entity: "GscProperty",
    entityId: property.id,
    meta: { format, scope, filter, days, rows: rows.length },
  });

  return new Response(new Uint8Array(file.body), {
    status: 200,
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `attachment; filename="${file.filename}"`,
      "Content-Length": String(file.body.length),
      "Cache-Control": "no-store",
    },
  });
}
