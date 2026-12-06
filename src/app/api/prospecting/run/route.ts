import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/api-permission";
import { prisma } from "@/lib/prisma";
import { resolveSerpProvider, runProspectTarget } from "@/lib/prospecting/run-target";
import { prospectRunSchema } from "@/lib/schemas/prospecting";
import { ASKED_BUDGET_MS, runProspectWork } from "@/lib/team/prospect-work";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Run one saved search now. The new prospects are stored at once; their
 * reviews and emails are written after the answer, one lead at a time, and
 * the emails wait in Review & Approvals. Nothing is sent.
 */
export async function POST(req: Request) {
  const org = await requirePermission("lead.write");
  if (!org.ok) return org.response;
  const parsed = prospectRunSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid payload" }, { status: 400 });

  const target = await prisma.prospectTarget.findFirst({
    where: { id: parsed.data.targetId, organizationId: org.organizationId },
  });
  if (!target) return NextResponse.json({ error: "Search not found" }, { status: 404 });

  const provider = await resolveSerpProvider(org.organizationId);
  if (!provider) {
    return NextResponse.json(
      {
        error:
          "No search provider is connected, so the app cannot run this search by itself. Connect Ubersuggest on the Integrations page.",
      },
      { status: 409 },
    );
  }

  const r = await runProspectTarget(target, { provider, maxNew: 8 });
  if (r.status !== "ok") return NextResponse.json({ error: r.error ?? "The search failed." }, { status: 502 });
  if (r.added.length) {
    const first = r.added.map((a) => a.leadId);
    const organizationId = org.organizationId;
    const userId = org.userId;
    after(() => runProspectWork(organizationId, { budgetMs: ASKED_BUDGET_MS, userId, first, maxLeads: 0 }).catch(() => null));
  }
  return NextResponse.json({
    ...r,
    message: r.added.length
      ? `${r.resultsSeen} results checked: ${r.added.length} new prospect${r.added.length === 1 ? "" : "s"}. The Researcher is reviewing ${r.added.length === 1 ? "its website" : "their websites"} now (about a minute each) and the Email Writer drafts the emails for approval.`
      : `${r.resultsSeen} results checked: no new prospect this time.`,
  });
}
