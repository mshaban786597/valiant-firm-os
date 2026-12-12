import { after, NextResponse } from "next/server";
import { requireApiOrg } from "@/lib/api-org";
import { requirePermission } from "@/lib/api-permission";
import { prisma } from "@/lib/prisma";
import { reviewLeadNow } from "@/lib/team/prospect-work";
import { leadPeriod } from "@/lib/team/researcher";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * The Researcher reviews this lead's website now (again, when it already has
 * a review). The review takes about a minute, so it is written after this
 * answer; the page asks GET until it is there. Nothing is sent to anyone.
 */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await requirePermission("lead.write");
  if (!org.ok) return org.response;

  const r = await reviewLeadNow(org.organizationId, params.id, org.userId);
  if (!r.ok) return NextResponse.json({ error: r.message }, { status: r.message.includes("no longer") ? 404 : 409 });
  if (r.background) after(r.background);
  return NextResponse.json({ ok: true, started: true, message: r.message });
}

/** Where this lead's review and email stand: the page waits on this after it started one. */
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await requireApiOrg();
  if (!org.ok) return org.response;

  const lead = await prisma.lead.findFirst({ where: { id: params.id, organizationId: org.organizationId }, select: { researchedAt: true, researchClaimedAt: true } });
  if (!lead) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const runs = await prisma.agentRun.findMany({
    where: { organizationId: org.organizationId, period: leadPeriod(params.id), agent: { in: ["researcher", "email_writer"] } },
    select: { agent: true, status: true, headline: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 6,
  });
  const last = (agent: string) => {
    const run = runs.find((r) => r.agent === agent);
    return run ? { at: run.createdAt.toISOString(), ok: run.status === "ok", headline: run.headline } : null;
  };
  return NextResponse.json({
    reviewing: !!lead.researchClaimedAt && Date.now() - lead.researchClaimedAt.getTime() < 10 * 60_000,
    reviewedAt: lead.researchedAt?.toISOString() ?? null,
    review: last("researcher"),
    email: last("email_writer"),
  });
}
