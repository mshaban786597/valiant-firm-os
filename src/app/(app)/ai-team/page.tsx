import Link from "next/link";
import { ClientStatus } from "@prisma/client";
import { PageShell } from "@/components/layout/page-shell";
import { KpiCard } from "@/components/dashboard/kpi-card";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusBadge } from "@/components/ui/status-badge";
import { AskTeam } from "@/components/team/ask-team";
import { RunAgentButton } from "@/components/team/run-agent-button";
import { TelegramQuestions } from "@/components/team/telegram-questions";
import { prisma } from "@/lib/prisma";
import { requireSessionOrg } from "@/lib/session-org";
import type { Brief } from "@/lib/team/brief";
import { LEVEL_LABEL, type HealthLevel, type HealthSignal, type HealthWords } from "@/lib/team/client-health";
import type { ContentBrief } from "@/lib/team/content-plan";
import type { FixPlan } from "@/lib/team/site-fix";
import { TEAM, teamAgent } from "@/lib/team/roster";
import type { SeoAnalysis, SeoFacts } from "@/lib/team/seo-analysis";
import { KIND_LABEL, type StuckItem, type StuckKind } from "@/lib/team/work-review";

export const dynamic = "force-dynamic";

const DAY = 86_400_000;
/** The start of the 30-day window the totals cover. */
const thirtyDaysAgo = () => new Date(Date.now() - 30 * DAY);
const when = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
const money = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "under $0.01" : `$${n.toFixed(2)}`);
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

const IMPACT: Record<string, { label: string; variant: "success" | "danger" | "neutral" }> = {
  good: { label: "Good", variant: "success" },
  bad: { label: "Needs attention", variant: "danger" },
  neutral: { label: "For information", variant: "neutral" },
};
const PRIORITY: Record<string, "danger" | "warning" | "neutral"> = { High: "danger", Medium: "warning", Low: "neutral" };
const HEALTH_VARIANT: Record<HealthLevel, "success" | "warning" | "danger"> = { ok: "success", watch: "warning", risk: "danger" };
const APPROVAL_LABEL: Record<string, { label: string; variant: "warning" | "success" | "neutral" }> = {
  PENDING: { label: "Waiting for your yes or no", variant: "warning" },
  APPROVED: { label: "Approved, in the Content Pipeline", variant: "success" },
  REJECTED: { label: "Turned down", variant: "neutral" },
};
type HealthOut = HealthWords & { level: HealthLevel; signals: HealthSignal[]; notMeasured: string[]; taskCreated: boolean };
type PlanOut = { skipped?: string; approvalId?: string; brief?: ContentBrief };
type NoteOut = FixPlan & { site: string; issue: string; severity: string; taskId: string | null; taskUpdated: boolean };

export default async function AiTeamPage() {
  const { organizationId } = await requireSessionOrg();
  const since = thirtyDaysAgo();

  // The Assistant's questions are counted in the totals but kept out of the work list, which they would bury.
  const [recent, lastQuestion, monthly, clients] = await Promise.all([
    prisma.agentRun.findMany({
      where: { organizationId, agent: { not: "assistant" } },
      orderBy: { createdAt: "desc" },
      take: 400,
      include: { client: { select: { businessName: true } } },
    }),
    prisma.agentRun.findFirst({ where: { organizationId, agent: "assistant" }, orderBy: { createdAt: "desc" } }),
    prisma.agentRun.groupBy({ by: ["agent"], where: { organizationId, createdAt: { gte: since } }, _count: true, _sum: { costEstimate: true, tasksCreated: true } }),
    prisma.client.findMany({
      where: { organizationId, isDemo: false, status: { in: [ClientStatus.Active, ClientStatus.AtRisk] } },
      select: { id: true, businessName: true },
      orderBy: { businessName: "asc" },
    }),
  ]);

  const latest = (agent: string, clientId?: string) => recent.find((r) => r.agent === agent && r.status === "ok" && (clientId === undefined || r.clientId === clientId));
  const stat = (agent: string) => monthly.find((m) => m.agent === agent);
  const brief = latest("account_manager");
  const lead = latest("team_lead");
  const briefOut = brief ? (brief.output as unknown as Brief) : null;
  const stuck = lead ? (((lead.output as { items?: StuckItem[] }).items ?? []) as StuckItem[]) : [];
  const stuckTotal = lead ? ((lead.output as { total?: number }).total ?? stuck.length) : 0;
  const totalCost = monthly.reduce((n, m) => n + Number(m._sum.costEstimate ?? 0), 0);
  const totalRuns = monthly.reduce((n, m) => n + m._count, 0);
  const totalTasks = monthly.reduce((n, m) => n + (m._sum.tasksCreated ?? 0), 0);
  const failed = recent.filter((r) => r.status === "failed" && r.createdAt >= since);

  // The Site Technician's notes, newest first, and where each content brief stands.
  const notes = recent.filter((r) => r.agent === "site_technician" && r.status === "ok");
  const briefIds = recent.flatMap((r) => (r.agent === "content_planner" ? [(r.output as PlanOut).approvalId ?? ""] : [])).filter(Boolean);
  const briefStatus = briefIds.length
    ? await prisma.approvalRequest.findMany({ where: { organizationId, id: { in: briefIds } }, select: { id: true, status: true } })
    : [];

  return (
    <PageShell title="AI Team" actions={<RunAgentButton label="Send the brief now" busyLabel="Writing the brief…" body={{ agent: "daily_brief" }} primary />}>
      <div className="rounded-xl border border-card-border bg-card p-4 text-sm text-muted">
        Eight agents work on a schedule, and the Assistant answers when you ask. They read what the tool has stored, write
        analysis, drafts, tasks and alerts inside the tool, and tell you on the alert channels.{" "}
        <span className="font-semibold text-foreground">Nothing they write goes to a client, a prospect or a website on its own:</span>{" "}
        that waits for you in <Link href="/approvals" className="underline">Review &amp; Approvals</Link>. Every analysis is
        shown with the numbers it was given, so you can check it.
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="xl:col-span-2">
          <AskTeam />
        </div>
        <TelegramQuestions />
      </div>

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <KpiCard label="Pieces of work (30 days)" value={String(totalRuns)} hint="The whole team, questions included" />
        <KpiCard label="Tasks added (30 days)" value={String(totalTasks)} hint="By the SEO Analyst and Client Health" />
        <KpiCard label="Claude cost (30 days)" value={money(totalCost)} hint="From real token counts" />
        <KpiCard label="Failed (30 days)" value={String(failed.length)} hint={failed.length ? "See Recent work below" : "Nothing failed"} />
      </div>

      <section className="space-y-2">
        <h2 className="section-title">The team</h2>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {TEAM.map((a) => {
            const last = a.id === "assistant" ? lastQuestion : recent.find((r) => r.agent === a.id);
            const s = stat(a.id);
            return (
              <div key={a.id} className="rounded-xl border border-card-border bg-card p-4 shadow-card">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-sm font-semibold">{a.name}</h3>
                  <StatusBadge
                    label={!last ? (a.id === "assistant" ? "Not asked yet" : "Not worked yet") : last.status === "failed" ? "Last run failed" : "Working"}
                    variant={!last ? "neutral" : last.status === "failed" ? "danger" : "success"}
                  />
                </div>
                <p className="mt-1 text-sm">{a.role}</p>
                <dl className="mt-3 space-y-1.5 text-xs text-muted">
                  <div>
                    <dt className="inline font-semibold text-foreground">When: </dt>
                    <dd className="inline">{a.schedule}</dd>
                  </div>
                  <div>
                    <dt className="inline font-semibold text-foreground">How: </dt>
                    <dd className="inline">{a.how}</dd>
                  </div>
                  <div>
                    <dt className="inline font-semibold text-foreground">Makes: </dt>
                    <dd className="inline">{a.produces}</dd>
                  </div>
                  <div>
                    <dt className="inline font-semibold text-foreground">Needs you: </dt>
                    <dd className="inline">{a.needsYou}</dd>
                  </div>
                </dl>
                <div className="mt-3 border-t border-card-border pt-2 text-xs text-muted">
                  {last ? (
                    <>
                      <span className="font-semibold text-foreground">{a.id === "assistant" ? "Last question: " : "Last: "}</span>
                      <span dir="auto">{last.headline}</span> <span className="whitespace-nowrap">({when(last.createdAt)})</span>
                      <div className="mt-1">
                        {s?._count ?? 0} in 30 days · {money(Number(s?._sum.costEstimate ?? 0))}
                      </div>
                    </>
                  ) : (
                    "No work recorded yet."
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <div className="grid gap-4 xl:grid-cols-2">
        <section className="space-y-2">
          <h2 className="section-title">
            This morning&apos;s brief {brief ? <span className="font-normal text-muted">· {when(brief.createdAt)}</span> : null}
          </h2>
          {!briefOut ? (
            <EmptyState title="No brief yet" description="The Account Manager writes one every day from 04:00 UTC. Press Send the brief now to get today's." />
          ) : (
            <div className="rounded-xl border border-card-border bg-card p-4 shadow-card">
              <p className="text-sm font-semibold">{briefOut.headline}</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
                {briefOut.lines.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
              {briefOut.decisions.length ? (
                <>
                  <p className="mt-3 text-xs font-semibold uppercase tracking-wide text-muted">Needs you</p>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
                    {briefOut.decisions.map((d, i) => (
                      <li key={i}>{d}</li>
                    ))}
                  </ul>
                </>
              ) : null}
              <p className="mt-3 text-xs text-muted">Written by {brief!.provider === "anthropic" ? "Claude" : "the built-in rules"} from this morning&apos;s facts.</p>
            </div>
          )}
        </section>

        <section className="space-y-2">
          <h2 className="section-title">
            Stuck work {lead ? <span className="font-normal text-muted">· Team Lead, {when(lead.createdAt)}</span> : null}
          </h2>
          {!lead ? (
            <EmptyState title="Not checked yet" description="The Team Lead checks the open work every day from 04:00 UTC." />
          ) : stuck.length === 0 ? (
            <div className="rounded-xl border border-dashed border-card-border bg-card p-4 text-sm text-muted">Nothing is stuck.</div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-card-border bg-card shadow-card">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-background/40 text-left text-xs uppercase tracking-wide text-muted">
                  <tr>
                    <th className="px-3 py-2">What</th>
                    <th className="px-3 py-2">Item</th>
                    <th className="px-3 py-2 text-right">Days</th>
                  </tr>
                </thead>
                <tbody>
                  {stuck.slice(0, 12).map((i, n) => (
                    <tr key={n} className="border-t border-card-border">
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-muted">{KIND_LABEL[i.kind as StuckKind] ?? i.kind}</td>
                      <td className="px-3 py-2">
                        <Link href={i.path} className="hover:text-valiant">
                          {i.title}
                        </Link>
                        {i.client ? <span className="text-xs text-muted"> · {i.client}</span> : null}
                      </td>
                      <td className="px-3 py-2 text-right">{i.days}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {stuckTotal > 12 ? <p className="border-t border-card-border px-3 py-2 text-xs text-muted">Showing 12 of {stuckTotal}.</p> : null}
            </div>
          )}
        </section>
      </div>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="section-title">Website issues: the Technician&apos;s notes</h2>
          <RunAgentButton label="Write the next note" busyLabel="Reading the issue…" body={{ agent: "site_technician" }} />
        </div>
        {notes.length === 0 ? (
          <EmptyState title="No note written yet" description="The Site Technician writes one for each website issue that has stayed open two hours, one per scheduler tick." />
        ) : (
          <div className="space-y-2">
            {notes.slice(0, 8).map((n) => {
              const o = n.output as unknown as Partial<NoteOut>;
              return (
                <details key={n.id} className="rounded-xl border border-card-border bg-card p-3 shadow-card">
                  <summary className="cursor-pointer text-sm">
                    <span className="font-semibold">{o.site || n.client?.businessName || "Site"}</span>
                    {n.client ? <span className="text-xs text-muted"> · {n.client.businessName}</span> : null}
                    <span className="text-xs text-muted"> · {when(n.createdAt)}</span>
                    <div className="mt-1">{n.headline}</div>
                  </summary>
                  <div className="mt-3 space-y-2 text-sm">
                    {o.issue ? (
                      <p className="text-xs text-muted">
                        <span className="font-semibold text-foreground">The check said: </span>
                        {o.issue}
                      </p>
                    ) : null}
                    <p>
                      <span className="font-semibold">Likely cause: </span>
                      {o.likely_cause}
                    </p>
                    {o.how_to_confirm?.length ? (
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted">Confirm first</p>
                        <ol className="mt-1 list-decimal space-y-0.5 pl-5">
                          {o.how_to_confirm.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ol>
                      </div>
                    ) : null}
                    {o.fix_steps?.length ? (
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted">Fix</p>
                        <ol className="mt-1 list-decimal space-y-0.5 pl-5">
                          {o.fix_steps.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ol>
                      </div>
                    ) : null}
                    <p className="text-xs text-muted">
                      Who: {o.who}. Effort: {o.effort}. If left: {o.if_left}
                      {o.cannot_tell?.length ? ` Not known from the check: ${o.cannot_tell.join(" ")}` : ""}
                    </p>
                    <p className="text-xs text-muted">
                      Written by {n.provider === "anthropic" ? "Claude" : "the built-in rules"} from the monitoring check&apos;s results, not from the site itself.{" "}
                      {o.taskUpdated ? (
                        <>
                          The note is in the issue&apos;s task in <Link href="/delivery" className="underline">Delivery</Link>.
                        </>
                      ) : (
                        "This issue has no open task, so the note is only here and in the issue's history."
                      )}
                    </p>
                  </div>
                </details>
              );
            })}
            {notes.length > 8 ? <p className="text-xs text-muted">Showing the latest 8 of {notes.length} notes.</p> : null}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="section-title">By client</h2>
        {clients.length === 0 ? (
          <EmptyState title="No active client" description="The SEO Analyst, Client Health and the Content Planner work on active clients." />
        ) : (
          clients.map((c) => {
            const run = latest("seo_analyst", c.id);
            const out = run ? (run.output as unknown as Partial<SeoAnalysis> & { tasksCreated?: string[]; skipped?: string }) : null;
            const facts = run?.facts ? (run.facts as unknown as SeoFacts) : null;
            const health = latest("client_health", c.id);
            const healthOut = health ? (health.output as unknown as Partial<HealthOut>) : null;
            const plan = latest("content_planner", c.id);
            const planOut = plan ? (plan.output as unknown as PlanOut) : null;
            const planStatus = planOut?.approvalId ? briefStatus.find((b) => b.id === planOut.approvalId)?.status : undefined;
            return (
              <div key={c.id} className="rounded-xl border border-card-border bg-card p-4 shadow-card">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                      {c.businessName}
                      {healthOut?.level ? <StatusBadge label={LEVEL_LABEL[healthOut.level]} variant={HEALTH_VARIANT[healthOut.level]} /> : null}
                    </h3>
                    <p className="text-xs text-muted">
                      {run
                        ? `Analysed ${when(run.createdAt)}${run.period ? ` · data ${run.period.replace("..", " to ")}` : ""} · written by ${run.provider === "anthropic" ? "Claude" : "the built-in rules"}`
                        : "SEO not analysed yet. Each agent takes one client per scheduler tick."}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <RunAgentButton label="Analyse now" busyLabel="Analysing…" body={{ agent: "seo_analyst", clientId: c.id }} />
                    <RunAgentButton label="Check health" busyLabel="Checking…" body={{ agent: "client_health", clientId: c.id }} />
                    <RunAgentButton label="Plan content" busyLabel="Planning…" body={{ agent: "content_planner", clientId: c.id }} />
                  </div>
                </div>

                {health && healthOut ? (
                  <div className="mt-3 rounded-lg border border-card-border bg-background/40 p-2.5">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted">Client health · checked {when(health.createdAt)}</p>
                    <p className="mt-1 text-sm">{healthOut.headline}</p>
                    {healthOut.signals?.length ? (
                      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-muted">
                        {healthOut.signals.map((s, i) => (
                          <li key={i}>{s.evidence}</li>
                        ))}
                      </ul>
                    ) : null}
                    {healthOut.actions?.length ? (
                      <p className="mt-1 text-xs">
                        <span className="font-semibold">To do: </span>
                        {healthOut.actions.join(" ")}
                      </p>
                    ) : null}
                    <p className="mt-1 text-xs text-muted">
                      The level is set by fixed rules; the wording is by {health.provider === "anthropic" ? "Claude" : "the rules"}.
                      {healthOut.taskCreated ? " A check-in task was added to Delivery." : ""} {healthOut.notMeasured?.join(" ")}
                    </p>
                  </div>
                ) : null}

                {plan && planOut ? (
                  <div className="mt-3 rounded-lg border border-card-border bg-background/40 p-2.5">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted">Content plan · {when(plan.createdAt)}</p>
                    <p className="mt-1 text-sm">{plan.headline}</p>
                    {planOut.skipped ? <p className="mt-1 text-xs text-muted">{planOut.skipped}</p> : null}
                    {planOut.approvalId ? (
                      <p className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                        <StatusBadge label={APPROVAL_LABEL[planStatus ?? ""]?.label ?? "Brief written"} variant={APPROVAL_LABEL[planStatus ?? ""]?.variant ?? "neutral"} />
                        <Link href={planStatus === "APPROVED" ? "/content" : "/approvals"} className="underline">
                          {planStatus === "APPROVED" ? "Open the Content Pipeline" : "Read the brief in Review & Approvals"}
                        </Link>
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {out?.skipped ? <p className="mt-3 text-sm text-muted">{out.skipped}</p> : null}

                {out?.headline && !out.skipped ? (
                  <>
                    <p className="mt-3 text-sm font-semibold">{out.headline}</p>
                    {out.summary ? <p className="mt-1 text-sm">{out.summary}</p> : null}

                    {out.findings?.length ? (
                      <div className="mt-3 space-y-2">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted">What it found</p>
                        {out.findings.map((f, i) => (
                          <div key={i} className="rounded-lg border border-card-border bg-background/40 p-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium">{f.title}</span>
                              <StatusBadge label={IMPACT[f.impact]?.label ?? f.impact} variant={IMPACT[f.impact]?.variant ?? "neutral"} />
                            </div>
                            <p className="mt-1 text-xs text-muted">{f.evidence}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    <div className="mt-3 space-y-2">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted">What to do</p>
                      {out.actions?.length ? (
                        out.actions.map((a, i) => (
                          <div key={i} className="rounded-lg border border-card-border bg-background/40 p-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium">{a.title}</span>
                              <StatusBadge label={a.priority} variant={PRIORITY[a.priority] ?? "neutral"} />
                              {out.tasksCreated?.includes(a.title) ? <StatusBadge label="Task added" variant="info" /> : null}
                            </div>
                            <p className="mt-1 text-xs text-muted">{a.why}</p>
                          </div>
                        ))
                      ) : (
                        <p className="text-sm text-muted">Nothing worth acting on this week.</p>
                      )}
                    </div>

                    {out.data_gaps?.length ? (
                      <p className="mt-3 text-xs text-muted">
                        <span className="font-semibold text-foreground">Not measured: </span>
                        {out.data_gaps.join(" ")}
                      </p>
                    ) : null}

                    {facts ? (
                      <details className="mt-3 text-xs">
                        <summary className="cursor-pointer font-semibold">The numbers it was given</summary>
                        <div className="mt-2 overflow-x-auto">
                          <table className="w-full border-collapse">
                            <thead className="text-left text-muted">
                              <tr>
                                <th className="py-1 pr-3">Source</th>
                                <th className="py-1 pr-3 text-right">Last 7 days</th>
                                <th className="py-1 pr-3 text-right">7 days before</th>
                                <th className="py-1 pr-3 text-right">Change</th>
                              </tr>
                            </thead>
                            <tbody>
                              {facts.search.flatMap((s) => [
                                { k: `${s.site} · search clicks`, a: s.last7Days.clicks, b: s.previous7Days.clicks },
                                { k: `${s.site} · impressions`, a: s.last7Days.impressions, b: s.previous7Days.impressions },
                              ]).concat(
                                facts.analytics.flatMap((a) => [
                                  { k: `${a.property} · sessions`, a: a.last7Days.sessions, b: a.previous7Days.sessions },
                                  { k: `${a.property} · key events`, a: a.last7Days.keyEvents, b: a.previous7Days.keyEvents },
                                ]),
                              ).map((row, i) => (
                                <tr key={i} className="border-t border-card-border">
                                  <td className="py-1 pr-3">{row.k}</td>
                                  <td className="py-1 pr-3 text-right">{row.a.toLocaleString()}</td>
                                  <td className="py-1 pr-3 text-right">{row.b.toLocaleString()}</td>
                                  <td className="py-1 pr-3 text-right">{signed(row.a - row.b)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <p className="mt-2 text-muted">
                          Weeks compared: {facts.period.last7Days.startDate} to {facts.period.last7Days.endDate} against{" "}
                          {facts.period.previous7Days.startDate} to {facts.period.previous7Days.endDate}.
                          {facts.search.map((s) => ` ${s.site}: ${s.biggestMovesUp.length} notable moves up, ${s.biggestMovesDown.length} down.`).join("")}
                          {facts.siteIssues.length ? ` ${facts.siteIssues.length} open site ${facts.siteIssues.length === 1 ? "issue" : "issues"}.` : ""} The full
                          list is on <Link href="/seo/rank-tracking" className="underline">Rank tracking</Link>.
                        </p>
                      </details>
                    ) : null}
                  </>
                ) : null}
              </div>
            );
          })
        )}
      </section>

      <section className="space-y-2">
        <h2 className="section-title">Recent work</h2>
        {recent.length === 0 ? (
          <EmptyState title="No work recorded yet" description="Each agent's work appears here as it runs." />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-card-border bg-card shadow-card">
            <table className="w-full border-collapse text-sm">
              <thead className="bg-background/40 text-left text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th className="px-4 py-3">When</th>
                  <th className="px-4 py-3">Agent</th>
                  <th className="px-4 py-3">What it did</th>
                  <th className="px-4 py-3">Written by</th>
                  <th className="px-4 py-3 text-right">Cost</th>
                </tr>
              </thead>
              <tbody>
                {recent.slice(0, 25).map((r) => (
                  <tr key={r.id} className="border-t border-card-border">
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{when(r.createdAt)}</td>
                    <td className="whitespace-nowrap px-4 py-3">{teamAgent(r.agent)?.name ?? r.agent}</td>
                    <td className="px-4 py-3">
                      {r.headline}
                      {r.status === "failed" ? (
                        <div className="mt-1 text-xs text-valiant dark:text-red-300">Failed{r.error ? `: ${r.error}` : ""}</div>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{r.provider === "anthropic" ? "Claude" : "Rules"}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-muted">{r.costEstimate === null ? "—" : money(Number(r.costEstimate))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </PageShell>
  );
}
