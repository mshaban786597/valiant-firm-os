import { Bell, Plug, Send } from "lucide-react";
import { IconChip } from "@/components/dashboard/kpi-card";
import Link from "next/link";
import { ApprovalStatus, IncidentStatus } from "@prisma/client";
import { PageShell } from "@/components/layout/page-shell";
import { StatusBadge } from "@/components/ui/status-badge";
import { EmptyState } from "@/components/ui/empty-state";
import { AddWebsiteButton, RunAllButton } from "@/components/automation/site-actions";
import { INTEGRATIONS, integrationState } from "@/lib/integrations/catalog";
import { signedInTools } from "@/lib/integrations/oauth-state";
import { channelStatus } from "@/lib/notifications/channels";
import { AGENTS, DISPATCH_OWNER, agentStatus } from "@/lib/agents/registry";
import { claudeCodeStatus, computers, fixQueue, queueCounts } from "@/lib/agents/claude-code";
import { ConnectComputer } from "@/components/automation/connect-computer";
import { reachableSites } from "@/lib/sites/site-fixer";
import { prisma } from "@/lib/prisma";
import { requireSessionOrg } from "@/lib/session-org";
import { getDataScope } from "@/lib/scope";

export const dynamic = "force-dynamic";

/**
 * The VF AI Automation System control plane: websites → monitor → analyze →
 * plan → execute → test → report, with every number read from the database.
 */
export default async function AutomationSystemPage() {
  const { organizationId } = await requireSessionOrg();
  const isDemo = getDataScope().isDemo;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const open = { in: [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED] };

  const [monitors, checks24h, openIncidents, incidents24h, resolved24h, openTasks, pendingApprovals, reports, alertsSent, clients] =
    await Promise.all([
      prisma.monitor.findMany({
        where: { organizationId, isDemo },
        select: { id: true, name: true, target: true, type: true, kind: true, lastStatus: true, lastCheckAt: true, enabled: true },
        orderBy: { createdAt: "asc" },
        take: 500,
      }),
      prisma.monitorCheck.count({ where: { organizationId, observedAt: { gte: since }, monitor: { isDemo } } }),
      prisma.incident.count({ where: { organizationId, isDemo, status: open } }),
      prisma.incident.count({ where: { organizationId, isDemo, firstSeenAt: { gte: since } } }),
      prisma.incident.count({ where: { organizationId, isDemo, resolvedAt: { gte: since } } }),
      prisma.task.count({ where: { organizationId, isDemo, serviceType: "Monitoring", status: { not: "Completed" } } }),
      prisma.approvalRequest.count({ where: { organizationId, isDemo, status: ApprovalStatus.PENDING } }),
      prisma.report.count({ where: { organizationId, isDemo } }).catch(() => 0),
      prisma.notificationLog.count({ where: { organizationId, isDemo, status: "sent", createdAt: { gte: since } } }),
      prisma.client.findMany({
        where: { organizationId, isDemo },
        select: { id: true, businessName: true },
        orderBy: { businessName: "asc" },
      }),
    ]);

  // Group monitors into websites by target.
  const siteOrder: string[] = [];
  const sites: Record<string, { target: string; total: number; ok: number; fail: number; lastCheckAt: Date | null }> = {};
  monitors.forEach((m) => {
    if (!m.kind && (m.type === "LEAD_ROUTE" || m.type === "CUSTOM")) return;
    let host = m.target;
    try {
      host = new URL(m.target.startsWith("http") ? m.target : `https://${m.target}`).host;
    } catch {
      /* keep raw target */
    }
    if (!sites[host]) {
      sites[host] = { target: host, total: 0, ok: 0, fail: 0, lastCheckAt: null };
      siteOrder.push(host);
    }
    const s = sites[host]!;
    s.total++;
    if (m.lastStatus === "ok") s.ok++;
    if (m.lastStatus === "fail") s.fail++;
    if (m.lastCheckAt && (!s.lastCheckAt || m.lastCheckAt > s.lastCheckAt)) s.lastCheckAt = m.lastCheckAt;
  });

  // Claude Code works from the owner's computer: its status is its last visit to the fix queue.
  const queue = await fixQueue(organizationId, new Date(), { light: true });
  const codeComputers = await computers(organizationId);
  // Which websites' files sit on the tool's own server: those it can fix with every computer off.
  const ownReach = await reachableSites(siteOrder);
  const code = claudeCodeStatus(queue.lastCheckIn ? new Date(queue.lastCheckIn) : null);
  const waiting = queueCounts(queue);

  const signedIn = await signedInTools(organizationId);
  const connectedTools = INTEGRATIONS.filter((t) => integrationState(t, process.env, signedIn) === "connected").length;
  const channels = channelStatus();
  const channelNames = (["email", "telegram"] as const).filter((c) => channels[c]);

  const steps = [
    { n: 1, title: "Monitor", value: checks24h, unit: "checks in the last 24h", href: "/monitoring" },
    { n: 2, title: "Analyze", value: incidents24h, unit: "issues detected in the last 24h", href: "/monitoring" },
    { n: 3, title: "Plan", value: openTasks, unit: "open fix tasks", href: "/delivery" },
    { n: 4, title: "Execute", value: pendingApprovals, unit: "changes waiting for your review", href: "/approvals" },
    { n: 5, title: "Test", value: resolved24h, unit: "issues confirmed fixed in the last 24h", href: "/monitoring" },
    { n: 6, title: "Report", value: reports, unit: "reports generated", href: "/reports" },
  ];

  return (
    <PageShell
      title="Automation System"
      actions={
        <div className="flex gap-2">
          <RunAllButton />
          <AddWebsiteButton clients={clients} />
        </div>
      }
    >
      {/* Workflow */}
      <section className="space-y-2">
        <h2 className="section-title">Workflow</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          {steps.map((s) => (
            <Link
              key={s.n}
              href={s.href}
              className="rounded-xl border border-card-border bg-card p-4 shadow-card transition-colors hover:border-valiant/40"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">
                {s.n}. {s.title}
              </div>
              <div className="mt-1 text-2xl font-semibold">{s.value}</div>
              <div className="text-xs text-muted">{s.unit}</div>
            </Link>
          ))}
        </div>
      </section>

      {/* Websites */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="section-title">Your websites</h2>
          <span className="text-xs text-muted">
            {openIncidents} open issue{openIncidents === 1 ? "" : "s"}
          </span>
        </div>
        {siteOrder.length === 0 ? (
          <EmptyState
            title="No websites yet"
            description="Add a website to start uptime, speed, security, indexing, broken link and content checks."
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-card-border bg-card shadow-card">
            <table className="w-full border-collapse text-sm">
              <thead className="bg-background/40 text-left text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th className="px-4 py-3">Website</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Checks passing</th>
                  <th className="px-4 py-3">Last checked</th>
                </tr>
              </thead>
              <tbody>
                {siteOrder.map((host) => {
                  const s = sites[host]!;
                  const checked = s.ok + s.fail > 0 || s.lastCheckAt !== null;
                  return (
                    <tr key={host} className="border-t border-card-border">
                      <td className="px-4 py-3 font-semibold">{host}</td>
                      <td className="px-4 py-3">
                        <StatusBadge
                          label={!checked ? "Not checked yet" : s.fail > 0 ? "Needs attention" : "Healthy"}
                          variant={!checked ? "neutral" : s.fail > 0 ? "danger" : "success"}
                        />
                      </td>
                      <td className="px-4 py-3 text-muted">
                        {s.ok}/{s.total}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                        {s.lastCheckAt ? s.lastCheckAt.toLocaleString() : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Agents */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="section-title">Agents</h2>
          <span className="text-xs text-muted">Dispatch owner: {DISPATCH_OWNER}</span>
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {AGENTS.map((a) => {
            const isCode = a.id === "claude-code";
            const st = isCode ? { runtimeConnected: code.connected, servedBy: code.servedBy } : agentStatus(a);
            const badge = isCode
              ? { label: code.label, variant: code.variant }
              : { label: st.runtimeConnected ? "Runtime connected" : "Runtime not connected", variant: st.runtimeConnected ? ("success" as const) : ("neutral" as const) };
            return (
              <div key={a.id} className="rounded-xl border border-card-border bg-card p-4 shadow-card">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold">{a.name}</div>
                    <div className="text-xs text-muted">{a.role}</div>
                  </div>
                  <StatusBadge label={badge.label} variant={badge.variant} />
                </div>
                <dl className="mt-3 space-y-1 text-xs text-muted">
                  <div><dt className="inline font-semibold">Served by: </dt><dd className="inline">{st.servedBy}</dd></div>
                  <div><dt className="inline font-semibold">Input: </dt><dd className="inline">{a.input}</dd></div>
                  <div><dt className="inline font-semibold">Output: </dt><dd className="inline">{a.output}</dd></div>
                  <div><dt className="inline font-semibold">Evidence: </dt><dd className="inline">{a.evidence}</dd></div>
                  <div><dt className="inline font-semibold">Budget: </dt><dd className="inline">{a.budget}</dd></div>
                </dl>
                {isCode ? (
                  <div className="mt-3 grid grid-cols-2 gap-2 border-t border-card-border pt-3 text-xs">
                    <Link href="/monitoring" className="rounded-lg border border-card-border bg-background/40 p-2 hover:border-valiant/40">
                      <div className="text-base font-semibold text-foreground">{waiting.toPlan}</div>
                      <div className="text-muted">open issues with no fix written yet</div>
                    </Link>
                    <Link href="/approvals" className="rounded-lg border border-card-border bg-background/40 p-2 hover:border-valiant/40">
                      <div className="text-base font-semibold text-foreground">{waiting.waitingForApproval}</div>
                      <div className="text-muted">fixes waiting for your yes</div>
                    </Link>
                    <Link href="/approvals" className="rounded-lg border border-card-border bg-background/40 p-2 hover:border-valiant/40">
                      <div className="text-base font-semibold text-foreground">{waiting.toApply}</div>
                      <div className="text-muted">approved, waiting for Claude Code</div>
                    </Link>
                    <Link href="/approvals" className="rounded-lg border border-card-border bg-background/40 p-2 hover:border-valiant/40">
                      <div className="text-base font-semibold text-foreground">{waiting.toVerify}</div>
                      <div className="text-muted">changed, check not passed yet</div>
                    </Link>
                  </div>
                ) : null}
                {isCode ? <ConnectComputer computers={codeComputers} /> : null}
                {isCode && ownReach.onServer ? (
                  <div className="mt-3 border-t border-card-border pt-3 text-xs text-muted">
                    <div className="font-semibold text-foreground">With every computer off</div>
                    {ownReach.reachable.length > 0 ? (
                      <p className="mt-1">
                        The tool itself fixes missing security headers on {ownReach.reachable.length} of {ownReach.total} websites (their files are on its own server): {ownReach.reachable.join(", ")}. It writes the fix, waits for your yes in Review &amp; Approvals, then makes the change, checks the website and puts the old file back if anything goes wrong. Every other fix waits for Claude Code on a computer.
                      </p>
                    ) : (
                      <p className="mt-1">The tool cannot reach any website&apos;s files from its server, so every fix waits for Claude Code on a computer.</p>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      {/* System status */}
      <section className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Link href="/integrations" className="rounded-xl border border-card-border bg-card p-4 shadow-card hover:border-valiant/40">
          <div className="flex items-start justify-between gap-2">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted">Tool integrations</div>
            <IconChip icon={Plug} tone="info" size="sm" />
          </div>
          <div className="mt-1 text-2xl font-semibold">
            {connectedTools}/{INTEGRATIONS.length}
          </div>
          <div className="text-xs text-muted">connected</div>
        </Link>
        <Link href="/integrations" className="rounded-xl border border-card-border bg-card p-4 shadow-card hover:border-valiant/40">
          <div className="flex items-start justify-between gap-2">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted">Alert channels</div>
            <IconChip icon={Bell} tone="wait" size="sm" />
          </div>
          <div className="mt-1 text-2xl font-semibold">{channelNames.length}/3</div>
          <div className="text-xs capitalize text-muted">
            {channelNames.length ? channelNames.join(", ") : "none connected — alerts stay in the app"}
          </div>
        </Link>
        <Link href="/approvals" className="rounded-xl border border-card-border bg-card p-4 shadow-card hover:border-valiant/40">
          <div className="flex items-start justify-between gap-2">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted">Alerts delivered (24h)</div>
            <IconChip icon={Send} tone="money" size="sm" />
          </div>
          <div className="mt-1 text-2xl font-semibold">{alertsSent}</div>
          <div className="text-xs text-muted">by email or Telegram</div>
        </Link>
      </section>
    </PageShell>
  );
}
