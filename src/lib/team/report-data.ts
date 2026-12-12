import { cleanMonth, monthLabel, monthlyReportTable } from "@/lib/reports/monthly-file";
import { ApprovalStatus, IncidentStatus, MonitorType, TaskStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { matchClient } from "@/lib/team/actions";
import { LEVEL_LABEL, type HealthLevel, type HealthSignal } from "@/lib/team/client-health";
import type { PlanOutput } from "@/lib/team/content-planner";
import { REPORT_LABEL, columns, hostOf, speedFromDetail, type ReportKind, type ReportTable } from "@/lib/team/reports";
import { VERDICT_LABEL } from "@/lib/team/research";
import type { ResearchOutput } from "@/lib/team/researcher";

/**
 * The rows of each report the Assistant can make, read from what the tool
 * holds at that moment. Read-only, and always for one organization.
 */

const DAY = 86_400_000;
const day = (d: Date) => d.toISOString().slice(0, 10);
const daysSince = (d: Date, now: Date) => String(Math.max(0, Math.floor((now.getTime() - d.getTime()) / DAY)));
const OPEN = [IncidentStatus.OPEN, IncidentStatus.ACKNOWLEDGED];

export type LoadedReport = { ok: true; table: ReportTable } | { ok: false; problem: string };

/** Every page-speed check with its latest result, slowest first. Also what the Assistant is told about site speed. */
export async function siteSpeeds(organizationId: string, clientId?: string) {
  const monitors = await prisma.monitor.findMany({
    where: { organizationId, isDemo: false, enabled: true, environment: "production", type: MonitorType.PAGE_SPEED, ...(clientId ? { clientId } : {}) },
    select: { id: true, target: true, lastStatus: true, lastCheckAt: true, client: { select: { businessName: true } } },
    take: 300,
  });
  if (monitors.length === 0) return [];
  const checks = await prisma.monitorCheck.findMany({
    where: { monitorId: { in: monitors.map((m) => m.id) } },
    orderBy: { observedAt: "desc" },
    distinct: ["monitorId"],
    select: { monitorId: true, detail: true },
  });
  return monitors
    .map((m) => {
      const reading = speedFromDetail(checks.find((c) => c.monitorId === m.id)?.detail);
      return { site: hostOf(m.target), client: m.client?.businessName ?? null, slow: m.lastStatus === "fail", checkedOn: m.lastCheckAt ? day(m.lastCheckAt) : null, ...reading };
    })
    .sort((a, b) => Number(b.slow) - Number(a.slow) || (a.score ?? 101) - (b.score ?? 101));
}

/**
 * Build one report. `clientName` narrows it to a client when the owner named
 * one; a name that matches no client, or more than one, is not guessed.
 */
export async function loadReport(organizationId: string, kind: ReportKind, clientName: string, now: Date = new Date(), month = ""): Promise<LoadedReport> {
  let client: { id: string; businessName: string } | null = null;
  // A monthly report is always one client's: with no name, the owner is asked which.
  if (clientName.trim() || kind === "monthly_report") {
    const clients = await prisma.client.findMany({ where: { organizationId, isDemo: false }, select: { id: true, businessName: true } });
    const found = matchClient(clientName, clients);
    if ("problem" in found) return { ok: false, problem: found.problem };
    client = found.client;
  }
  const scope = client ? ` for ${client.businessName}` : "";
  const made = `Made ${now.toISOString().slice(0, 16).replace("T", " ")} UTC from Agency OS.`;
  // Each line under the title is one short sentence: the PDF does not wrap them.
  const table = (title: string, about: string[], sections: ReportTable["sections"]): LoadedReport => ({
    ok: true,
    table: { kind, title: `${title}${scope}`, subtitle: [...about, made], sections, count: sections[0]?.rows.length ?? 0 },
  });
  const byClient = client ? { clientId: client.id } : {};

  if (kind === "monthly_report") {
    const wanted = cleanMonth(month);
    const report = await prisma.report.findFirst({
      where: { organizationId, clientId: client!.id, isDemo: false, kind: "monthly", ...(wanted ? { month: wanted } : {}) },
      orderBy: [{ month: "desc" }, { version: "desc" }],
    });
    if (!report) {
      return {
        ok: false,
        problem: `${client!.businessName} has no monthly report${wanted ? ` for ${monthLabel(wanted)}` : ""} in the tool yet. Reports are drafted from the 3rd of each month; say "write ${client!.businessName}'s report" to have last month's drafted now.`,
      };
    }
    return { ok: true, table: monthlyReportTable(report, client!.businessName, now) };
  }

  if (kind === "slow_sites") {
    const sites = await siteSpeeds(organizationId, client?.id);
    const slow = sites.filter((s) => s.slow);
    const fine = sites.filter((s) => !s.slow);
    const secs = (n: number | null) => (n === null ? "-" : `${n}s`);
    return table(REPORT_LABEL[kind], [`Websites whose latest page-speed check failed: ${slow.length} of ${sites.length} checked.`, "Score is Lighthouse performance out of 100. LCP is the seconds until the main content shows."], [
      {
        heading: "Slow websites",
        columns: columns([["Website", 170], ["Client", 150], ["Score", 50, "right"], ["LCP", 55, "right"], ["Checked", 98]]),
        rows: slow.map((s) => [s.site, s.client ?? "-", s.score === null ? "-" : String(s.score), secs(s.lcpSeconds), s.checkedOn ?? "-"]),
        emptyText: "No website fails its page-speed check right now.",
      },
      {
        heading: "What each check says is slow",
        columns: columns([["Website", 118], ["In the check's own words (the Excel file has the full text)", 405]]),
        rows: slow.map((s) => [s.site, s.cause || "-"]),
        emptyText: "Nothing.",
      },
      {
        heading: "Websites that pass",
        columns: columns([["Website", 200], ["Client", 150], ["Score", 50, "right"], ["LCP", 50, "right"], ["Checked", 73]]),
        rows: fine.map((s) => [s.site, s.client ?? "-", s.score === null ? "-" : String(s.score), secs(s.lcpSeconds), s.checkedOn ?? "-"]),
        emptyText: "None.",
      },
    ]);
  }

  if (kind === "site_issues") {
    const [issues, notes] = await Promise.all([
      prisma.incident.findMany({
        where: { organizationId, isDemo: false, environment: "production", status: { in: OPEN }, ...byClient },
        select: { id: true, title: true, severity: true, firstSeenAt: true, client: { select: { businessName: true } }, monitor: { select: { name: true, target: true } } },
        orderBy: { firstSeenAt: "asc" },
        take: 500,
      }),
      prisma.agentRun.findMany({ where: { organizationId, agent: "site_technician", status: "ok" }, select: { period: true, headline: true }, orderBy: { createdAt: "desc" }, take: 500 }),
    ]);
    return table(REPORT_LABEL[kind], [`Every website issue that is open now: ${issues.length}.`, "The last column is the Site Technician's reading of the likely cause, where it has written one."], [
      {
        heading: "Open website issues",
        columns: columns([["Website", 100], ["Client", 76], ["Issue", 150], ["Severity", 48], ["Days", 30, "right"], ["Likely cause", 119]]),
        rows: issues.map((i) => {
          const name = i.monitor?.name ?? "";
          return [
            i.monitor ? hostOf(i.monitor.target) : "-",
            i.client?.businessName ?? "-",
            name && i.title.startsWith(`${name}: `) ? `${name.split(" — ").pop()}: ${i.title.slice(name.length + 2)}` : i.title,
            i.severity,
            daysSince(i.firstSeenAt, now),
            notes.find((n) => n.period === `incident:${i.id}`)?.headline ?? "-",
          ];
        }),
        emptyText: "No website issue is open.",
      },
    ]);
  }

  if (kind === "open_tasks") {
    const tasks = await prisma.task.findMany({
      where: { organizationId, isDemo: false, status: { not: TaskStatus.Completed }, ...byClient },
      select: { title: true, status: true, priority: true, dueDate: true, createdAt: true, client: { select: { businessName: true } } },
      orderBy: [{ client: { businessName: "asc" } }, { createdAt: "asc" }],
      take: 1000,
    });
    return table(REPORT_LABEL[kind], [`Tasks that are not completed: ${tasks.length}.`], [
      {
        heading: "Open tasks",
        columns: columns([["Client", 96], ["Task", 232], ["Status", 58], ["Priority", 48], ["Due", 56], ["Days old", 33, "right"]]),
        rows: tasks.map((t) => [t.client.businessName, t.title, t.status, t.priority, t.dueDate ? day(t.dueDate) : "-", daysSince(t.createdAt, now)]),
        emptyText: "No open task.",
      },
    ]);
  }

  if (kind === "approvals") {
    const waiting = await prisma.approvalRequest.findMany({ where: { organizationId, status: ApprovalStatus.PENDING }, select: { kind: true, title: true, createdAt: true }, orderBy: { createdAt: "asc" }, take: 500 });
    return table(REPORT_LABEL[kind], [`What is waiting for your yes or no in Review & Approvals: ${waiting.length}.`], [
      {
        heading: "Waiting for approval",
        columns: columns([["Kind", 96], ["Item", 357], ["Days waiting", 70, "right"]]),
        rows: waiting.map((a) => [a.kind.replace(/_/g, " "), a.title, daysSince(a.createdAt, now)]),
        emptyText: "Nothing is waiting.",
      },
    ]);
  }

  const clients = await prisma.client.findMany({
    where: { organizationId, isDemo: false, ...(client ? { id: client.id } : {}) },
    select: { id: true, businessName: true, status: true, monthlyValue: true },
    orderBy: { businessName: "asc" },
  });
  const ids = clients.map((c) => c.id);

  if (kind === "client_health" || kind === "content_plan" || kind === "clients") {
    const runs = await prisma.agentRun.findMany({
      where: { organizationId, status: "ok", agent: { in: ["client_health", "content_planner"] }, clientId: { in: ids } },
      select: { agent: true, clientId: true, output: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 400,
    });
    const latest = (agent: string, clientId: string) => runs.find((r) => r.agent === agent && r.clientId === clientId);

    if (kind === "client_health") {
      return table(REPORT_LABEL[kind], ["Each client's level from Client Health's latest weekly check.", "The level is set by fixed rules from measured facts. How the client feels is not measured."], [
        {
          heading: "Client health",
          columns: columns([["Client", 112], ["Level", 52], ["Reasons", 289], ["Checked", 70]]),
          rows: clients.map((c) => {
            const run = latest("client_health", c.id);
            const out = (run?.output ?? {}) as { level?: HealthLevel; signals?: HealthSignal[] };
            return [c.businessName, out.level ? LEVEL_LABEL[out.level] : "Not checked", (out.signals ?? []).map((s) => s.evidence).join(" ") || (out.level ? "Nothing measured is wrong." : "-"), run ? day(run.createdAt) : "-"];
          }),
          emptyText: "No client.",
        },
      ]);
    }

    if (kind === "content_plan") {
      const rows = clients.flatMap((c) => {
        const options = ((latest("content_planner", c.id)?.output ?? {}) as PlanOutput).options ?? [];
        return options.map((o) => [
          c.businessName,
          o.title,
          o.target_keyword,
          String(o.totalImpressions),
          String(o.evidence.avgPosition),
          o.decision === "added" ? "In pipeline" : o.decision === "dismissed" ? "Turned down" : "To pick",
        ]);
      });
      return table(REPORT_LABEL[kind], ["The Content Planner's latest ideas per client, most impressions first.", "Impressions are for 28 days, the target search and its related searches together."], [
        {
          heading: "Content ideas",
          columns: columns([["Client", 92], ["Idea", 168], ["Search", 138], ["Impr.", 42, "right"], ["Pos.", 34, "right"], ["Status", 49]]),
          rows,
          emptyText: "No content plan yet.",
        },
      ]);
    }

    const [gsc, ga4, tasks, issues] = await Promise.all([
      prisma.gscProperty.findMany({ where: { organizationId, clientId: { in: ids }, dataSource: "live", disconnectedAt: null }, select: { clientId: true, clicks28d: true } }),
      prisma.ga4Property.findMany({ where: { organizationId, clientId: { in: ids }, syncState: "ok" }, select: { clientId: true, sessions28d: true } }),
      prisma.task.groupBy({ by: ["clientId"], where: { organizationId, isDemo: false, status: { not: TaskStatus.Completed }, clientId: { in: ids } }, _count: true }),
      prisma.incident.groupBy({ by: ["clientId"], where: { organizationId, isDemo: false, status: { in: OPEN }, clientId: { in: ids } }, _count: true }),
    ]);
    const sum = <T extends { clientId: string | null }>(rows: T[], id: string, pick: (r: T) => number) => {
      const mine = rows.filter((r) => r.clientId === id);
      return mine.length ? String(mine.reduce((n, r) => n + pick(r), 0)) : "-";
    };
    return table(REPORT_LABEL[kind], ["One line per client. Clicks and visits are for the last 28 days of synced data.", "A dash means nothing is connected or recorded."], [
      {
        heading: "Clients",
        columns: columns([["Client", 118], ["Status", 58], ["Monthly fee", 62, "right"], ["Clicks", 48, "right"], ["Visits", 48, "right"], ["Tasks", 42, "right"], ["Issues", 42, "right"], ["Health", 105]]),
        rows: clients.map((c) => {
          const out = (latest("client_health", c.id)?.output ?? {}) as { level?: HealthLevel };
          return [
            c.businessName,
            c.status,
            c.monthlyValue == null ? "-" : `$${Number(c.monthlyValue).toLocaleString("en-US")}`,
            sum(gsc, c.id, (r) => r.clicks28d),
            sum(ga4, c.id, (r) => r.sessions28d),
            String(tasks.find((t) => t.clientId === c.id)?._count ?? 0),
            String(issues.find((i) => i.clientId === c.id)?._count ?? 0),
            out.level ? LEVEL_LABEL[out.level] : "Not checked",
          ];
        }),
        emptyText: "No client.",
      },
    ]);
  }

  if (kind === "prospect_research") {
    const reviews = await prisma.agentRun.findMany({ where: { organizationId, agent: "researcher", status: "ok" }, select: { output: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 300 });
    const seen: Record<string, true> = {};
    const latest = reviews.flatMap((r) => {
      const out = r.output as unknown as Partial<ResearchOutput> | null;
      if (!out?.dossier || !out.leadId || seen[out.leadId]) return [];
      seen[out.leadId] = true;
      return [{ out: out as ResearchOutput, on: r.createdAt.toISOString().slice(0, 10) }];
    });
    const found = await prisma.lead.findMany({ where: { organizationId, id: { in: latest.map((l) => l.out.leadId) } }, select: { id: true, city: true, state: true, email: true } });
    return table(REPORT_LABEL[kind], [`Websites of leads the Researcher has reviewed: ${latest.length}, newest first.`, "Speed is the score out of 100 in Google's speed test on a phone. A dash means the test did not run."], [
      {
        heading: "Reviews",
        columns: columns([["Business", 104], ["Place", 66], ["Reviewed", 50], ["Speed", 34, "right"], ["Design", 62], ["Main problem", 122], ["Email", 85]]),
        rows: latest.map(({ out, on }) => {
          const lead = found.find((l) => l.id === out.leadId);
          return [
            out.business,
            [lead?.city, lead?.state].filter(Boolean).join(", ") || "-",
            on,
            out.scores?.speedOnPhone == null ? "-" : String(out.scores.speedOnPhone),
            VERDICT_LABEL[out.dossier.design.verdict] ?? "-",
            out.dossier.problems.find((p) => p.basis !== "unconfirmed")?.title ?? "No serious problem found",
            lead?.email ?? "-",
          ];
        }),
        emptyText: "No lead's website has been reviewed yet.",
      },
    ]);
  }

  // leads
  const leads = await prisma.lead.findMany({
    where: { organizationId, isDemo: false },
    select: { businessName: true, city: true, state: true, leadScore: true, status: true, phone: true, email: true },
    orderBy: [{ leadScore: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: 500,
  });
  return table(REPORT_LABEL[kind], [`The leads in the tool, best score first: ${leads.length}.`], [
    {
      heading: "Leads",
      columns: columns([["Business", 150], ["Place", 92], ["Score", 38, "right"], ["Status", 58], ["Phone", 84], ["Email", 101]]),
      rows: leads.map((l) => [l.businessName, [l.city, l.state].filter(Boolean).join(", ") || "-", l.leadScore === null ? "-" : String(l.leadScore), l.status, l.phone ?? "-", l.email ?? "-"]),
      emptyText: "No lead.",
    },
  ]);
}
