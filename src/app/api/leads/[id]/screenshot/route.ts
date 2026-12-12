import { NextResponse } from "next/server";
import { requireApiOrg } from "@/lib/api-org";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The picture of a lead's home page that the Researcher looked at: ?view=desktop or ?view=mobile. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await requireApiOrg();
  if (!org.ok) return org.response;

  const view = new URL(req.url).searchParams.get("view") === "mobile" ? "mobile" : "desktop";
  const shot = await prisma.leadScreenshot.findFirst({
    where: { organizationId: org.organizationId, leadId: params.id, view },
    select: { data: true, mediaType: true },
  });
  if (!shot) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return new Response(new Uint8Array(shot.data), {
    headers: { "Content-Type": shot.mediaType === "image/jpeg" ? "image/jpeg" : "application/octet-stream", "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" },
  });
}
