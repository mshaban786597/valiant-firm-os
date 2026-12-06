import Link from "next/link";
import { ClientStatus, TaskStatus } from "@prisma/client";
import { PageShell } from "@/components/layout/page-shell";
import { KpiCard } from "@/components/dashboard/kpi-card";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusBadge } from "@/components/ui/status-badge";
import { AskTeam } from "@/components/team/ask-team";
import { PlanOptionButtons, TaskOptions } from "@/components/team/option-buttons";
import { RunAgentButton } from "@/components/team/run-agent-button";
import { TelegramQuestions } from "@/components/team/telegram-questions";
import { prisma } from "@/lib/prisma";
import { requireSessionOrg } from "@/lib/session-org";
import type { Brief } from "@/lib/team/brief";
import { LEVEL_LABEL, type HealthLevel, type HealthSignal, type HealthWords } from "@/lib/team/client-health";
import { ADVICE_TEXT, optionNumbers } from "@/lib/team/content-plan";
import type { PlanOutput } from "@/lib/team/content-planner";
import { reviewOpenWork } from "@/lib/team/daily";
import { reviewLine } from "@/lib/team/prospect-facts";
import { prospectStatus } from "@/lib/team/prospect-work";
import type { FixPlan } from "@/lib/team/site-fix";
import { TEAM, teamAgent } from "@/lib/team/roster";
import type { SeoAnalysis, SeoFacts } from "@/lib/team/seo-analysis";
import { KIND_LABEL, type StuckKind } from "@/lib/team/work-review";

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
const STUCK_ORDER: StuckKind[] = ["overdue_task", "blocked_task", "waiting_for_check", "stale_task", "approval_waiting", "report_to_review", "lead_unscored"];
const HEALTH_VARIANT: Record<HealthLevel, "success" | "warning" | "danger"> = { ok: "success", watch: "warning", risk: "danger" };
type HealthOut = HealthWords & { level: HealthLevel; signals: HealthSignal[]; notMeasured: string[]; taskCreated: boolean };
type NoteOut = FixPlan & { site: string; issue: string; severity: string; taskId: string | null; taskUpdated: boolean };

export default async function AiTeamPage() {
  const { organizationId } = await requireSessionOrg();
  const since = thirtyDaysAgo();

  // The Assistant's questions are counted in the totals but kept out of the work list, which they would bury.
  const [recent, lastQuestion, monthly, clients, review, lastReport, lastOutreach, prospects] = await Promise.all([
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
    // The open work as it is this minute, so a task you just closed is gone from the list.
    reviewOpenWork(organizationId),
    // Two agents worked before their runs were listed here; their own records say when.
    prisma.report.findFirst({ where: { organizationId, isDemo: false, kind: "monthly" }, orderBy: { createdAt: "desc" }, select: { month: true, createdAt: true, client: { select: { businessName: true } } } }),
    prisma.approvalRequest.findFirst({ where: { organizationId, isDemo: false, kind: "outreach_email" }, orderBy: { createdAt: "desc" }, select: { title: true, createdAt: true } }),
    prospectStatus(organizationId),
  ]);

  const latest = (agent: string, clientId?: string) => recent.find((r) => r.agent === agent && r.status === "ok" && (clientId === undefined || r.clientId === clientId));
  const stat = (agent: string) => monthly.find((m) => m.agent === agent);
  const brief = latest("account_manager");
  const briefOut = brief ? (brief.output as unknown as Brief) : null;
  const stuck = review.items;
  // Tasks first, because those are the ones with options, and a few of each kind so one long kind does not hide the rest.
  const stuckShown = STUCK_ORDER.flatMap((kind) => stuck.filter((i) => i.kind === kind).slice(0, 5));
  const earlier: Record<string, { headline: string; at: Date } | undefined> = {
    report_writer: lastReport ? { headline: `Drafted the ${lastReport.month} report for ${lastReport.client.businessName}.`, at: lastReport.createdAt } : undefined,
    sales_agent: lastOutreach ? { headline: `Drafted: ${lastOutreach.title}.`, at: lastOutreach.createdAt } : undefined,
  };
  const totalCost = monthly.reduce((n, m) => n + Number(m._sum.costEstimate ?? 0), 0);
  const totalRuns = monthly.reduce((n, m) => n + m._count, 0);
  const totalTasks = monthly.reduce((n, m) => n + (m._sum.tasksCreated ?? 0), 0);
  const failed = recent.filter((r) => r.status === "failed" && r.createdAt >= since);

  // The Researcher's latest review of each lead, newest first.
  const reviewedLeads: Record<string, true> = {};
  const reviews = recent.flatMap((r) => {
    const line = r.agent === "researcher" && r.status === "ok" ? reviewLine(r.output, r.createdAt) : null;
    if (!line || reviewedLeads[line.leadId]) return [];
    reviewedLeads[line.leadId] = true;
    return [{ ...line, at: r.createdAt }];
  });

  // The Site Technician's notes, newest first.
  const notes = recent.filter((r) => r.agent === "site_technician" && r.status === "ok");

  // Which of the tasks shown are still open, and which came from a website check (those can be checked by machine).
  const taskIds = Array.from(new Set([...stuck.map((i) => i.taskId), ...notes.map((n) => (n.output as { taskId?: string | null }).taskId)].filter((id): id is string => !!id)));
  const [openTasks, checked] = taskIds.length
    ? await Promise.all([
        prisma.task.findMany({ where: { organizationId, id: { in: taskIds }, status: { not: TaskStatus.Completed } }, select: { id: true } }),
        prisma.incident.findMany({ where: { organizationId, taskId: { in: taskIds } }, select: { taskId: true } }),
      ])
    : [[], []];
  const isOpen = (id: string) => openTasks.some((t) => t.id === id);
  const hasCheck = (id: string) => checked.some((i) => i.taskId === id);

  return (
    <PageShell
      title="AI Team"
      actions={
        <div className="flex flex-wrap gap-2">
          <RunAgentButton label="Run the team now" busyLabel="The team is working…" body={{ agent: "team" }} primary />
          <RunAgentButton label="Send the brief now" busyLabel="Writing the brief…" body={{ agent: "daily_brief" }} />
        </div>
      }
    >
      <div className="rounded-xl border border-card-border bg-card p-4 text-sm text-muted">
        Eleven agents work on a schedule, and the Assistant answers when you ask. They read what the tool has stored, write
        analysis, plans, drafts, tasks and alerts inside the tool, and tell you on the alert channels. The scheduler gives
        them a turn every 15 minutes; <span className="font-semibold text-foreground">Run the team now</span> does whatever
        is due at once.{" "}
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
            const before = last ? undefined : earlier[a.id];
            const s = stat(a.id);
            return (
              <div key={a.id} className="rounded-xl border border-card-border bg-card p-4 shadow-card">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-sm font-semibold">{a.name}</h3>
                  <StatusBadge
                    label={last ? (last.status === "failed" ? "Last run failed" : "Working") : before ? "Working" : a.id === "assistant" ? "Not asked yet" : "Waiting for its turn"}
                    variant={last ? (last.status === "failed" ? "danger" : "success") : before ? "success" : "neutral"}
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
                  ) : before ? (
                    <>
                      <span className="font-semibold text-foreground">Last: </span>
                      {before.headline} <span className="whitespace-nowrap">({when(before.at)})</span>
                      <div className="mt-1">From its own records: its work is listed here from its next run on.</div>
                    </>
                  ) : a.id === "assistant" ? (
                    "No question asked yet."
                  ) : a.id === "task_checker" ? (
                    "Nothing to close or reopen so far. It looks every 15 minutes."
                  ) : (
                    "No work yet. It takes its turn on the scheduler, or press Run the team now."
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
            Stuck work <span className="font-normal text-muted">· as it is now, by the Team Lead&apos;s rules</span>
          </h2>
          {stuck.length === 0 ? (
            <div className="rounded-xl border border-dashed border-card-border bg-card p-4 text-sm text-muted">Nothing is stuck.</div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-card-border bg-card shadow-card">
              <table className="w-full border-collapse text-sm">
                <thead className="bg-background/40 text-left text-xs uppercase tracking-wide text-muted">
                  <tr>
                    <th className="px-3 py-2">What</th>
                    <th className="px-3 py-2">Item</th>
                    <th className="px-3 py-2 text-right">Days</th>
                    <th className="px-3 py-2">Options</th>
                  </tr>
                </thead>
                <tbody>
                  {stuckShown.map((i, n) => (
                    <tr key={n} className="border-t border-card-border">
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-muted">{KIND_LABEL[i.kind as StuckKind] ?? i.kind}</td>
                      <td className="px-3 py-2">
                        <Link href={i.path} className="hover:text-valiant">
                          {i.title}
                        </Link>
                        {i.client ? <span className="text-xs text-muted"> · {i.client}</span> : null}
                      </td>
                      <td className="px-3 py-2 text-right">{i.days}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        {i.taskId ? (
                          <TaskOptions taskId={i.taskId} hasCheck={hasCheck(i.taskId)} />
                        ) : (
                          <Link href={i.path} className="text-xs font-semibold underline">
                            Open
                          </Link>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="border-t border-card-border px-3 py-2 text-xs text-muted">
                {stuck.length > stuckShown.length ? `Showing ${stuckShown.length} of ${stuck.length}, up to five of each kind. ` : ""}A task that came from a website check is closed for you once the check passes. &quot;Mark
                done&quot; on such a task runs the check first.
              </p>
            </div>
          )}
        </section>
      </div>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="section-title">Prospects: website reviews and outreach drafts</h2>
          <RunAgentButton label="Work on prospects now" busyLabel="Starting…" body={{ agent: "prospects" }} />
        </div>
        <p className="text-xs text-muted">
          The Sales Agent finds businesses that rank low on Google. The Researcher then reviews each one&apos;s website (ranking, speed, SEO, how dated the
          design looks, the email address it publishes) and the Email Writer writes that business its own email from the review. One lead is taken every
          few minutes on the schedule. Every email stops in <Link href="/approvals" className="underline">Review &amp; Approvals</Link>; none is sent before
          your yes.
        </p>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <KpiCard label="Waiting for a review" value={String(prospects.toReview)} hint="Leads with a website, not reviewed yet" />
          <KpiCard label="Websites reviewed" value={String(prospects.reviewed)} hint="Each review is on the lead's own page" />
          <KpiCard label="Waiting for an email" value={String(prospects.toWrite)} hint="Reviewed, has an address, no draft yet" />
          <KpiCard label="Drafts for your approval" value={String(prospects.draftsWaiting)} hint="Nothing is sent before your yes" />
        </div>
        {reviews.length === 0 ? (
          <EmptyState title="No website reviewed yet" description="The Researcher starts on the leads that have a website, best score first, one every few minutes." />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-card-border bg-card shadow-card">
            <table className="w-full border-collapse text-sm">
              <thead className="bg-background/40 text-left text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th className="px-4 py-3">Lead</th>
                  <th className="px-4 py-3">Reviewed</th>
                  <th className="px-4 py-3 text-right">Phone speed</th>
                  <th className="px-4 py-3">Design</th>
                  <th className="px-4 py-3">Main problem</th>
                  <th className="px-4 py-3">Email found</th>
                </tr>
              </thead>
              <tbody>
                {reviews.slice(0, 10).map((r) => (
                  <tr key={r.leadId} className="border-t border-card-border">
                    <td className="px-4 py-3">
                      <Link href={`/leads/${r.leadId}`} className="font-semibold text-valiant hover:underline">
                        {r.business}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{when(r.at)}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">{r.speedOnPhone === null ? "—" : `${r.speedOnPhone} / 100`}</td>
                    <td className="whitespace-nowrap px-4 py-3">{r.design}</td>
                    <td className="px-4 py-3">{r.mainProblems[0] ?? "No serious problem found"}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{r.emailFound ? "Yes" : "Not on the site"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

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
                    {o.taskId && isOpen(o.taskId) ? (
                      <p className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-semibold">When it is fixed:</span>
                        <TaskOptions taskId={o.taskId} hasCheck />
                      </p>
                    ) : o.taskId ? (
                      <p className="text-xs text-muted">Its task is closed.</p>
                    ) : null}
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
            const planOut = plan ? (plan.output as unknown as PlanOutput) : null;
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
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                      Content plan · {when(plan.createdAt)} · {plan.provider === "anthropic" ? "written by Claude" : "listed by the built-in rules"}
                    </p>
                    <p className="mt-1 text-sm">{plan.headline}</p>
                    {planOut.skipped ? <p className="mt-1 text-xs text-muted">{planOut.skipped}</p> : null}
                    {planOut.options?.length ? (
                      <div className="mt-2 space-y-2">
                        {planOut.options.map((o, i) => (
                          <div key={i} className="rounded-lg border border-card-border bg-card p-2.5">
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-sm font-medium">
                                  {i + 1}. {o.title}
                                </p>
                                <p className="text-xs text-muted">
                                  {optionNumbers(o)} · {o.evidence.clicks} {o.evidence.clicks === 1 ? "click" : "clicks"} · {o.site}
                                </p>
                              </div>
                              {o.decision === "added" ? (
                                <StatusBadge label="In the Content Pipeline" variant="success" />
                              ) : o.decision === "dismissed" ? (
                                <StatusBadge label="Turned down" variant="neutral" />
                              ) : (
                                <PlanOptionButtons runId={plan.id} index={i} />
                              )}
                            </div>
                            <p className="mt-1 text-xs">
                              <span className="font-semibold">
                                {ADVICE_TEXT[o.page_advice]}
                                {o.existing_page ? `: ${o.existing_page}` : ""}.
                              </span>{" "}
                              {o.why}
                            </p>
                            {o.heading_structure.length || o.secondary_keywords.length || o.faq_questions.length ? (
                              <details className="mt-1 text-xs">
                                <summary className="cursor-pointer font-semibold">Outline and related searches</summary>
                                {o.secondary_keywords.length ? <p className="mt-1 text-muted">Related searches: {o.secondary_keywords.join(", ")}</p> : null}
                                {o.search_intent ? <p className="mt-1 text-muted">What the searcher wants: {o.search_intent}</p> : null}
                                {o.heading_structure.length ? (
                                  <ol className="mt-1 list-decimal space-y-0.5 pl-5">
                                    {o.heading_structure.map((h, k) => (
                                      <li key={k}>{h}</li>
                                    ))}
                                  </ol>
                                ) : null}
                                {o.faq_questions.length ? <p className="mt-1 text-muted">Questions to answer: {o.faq_questions.join(" ")}</p> : null}
                              </details>
                            ) : null}
                          </div>
                        ))}
                        <p className="text-xs text-muted">
                          Impressions are for the 28 days{planOut.period ? ` ${planOut.period.startDate} to ${planOut.period.endDate}` : ""}. &quot;Write this&quot; puts the idea
                          in the Content Pipeline with a writing task in Delivery. Nothing is published, and the outline was written without reading the site.
                        </p>
                      </div>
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
