import { prisma } from "@/lib/prisma";
import { writeAuditLog } from "@/lib/audit";
import { cleanMonth, isFinal, monthLabel, monthlyReportTable, STATUS_PLAIN } from "@/lib/reports/monthly-file";
import { previousPeriod } from "@/lib/reports/monthly-draft";
import { matchClient, type RawAction } from "@/lib/team/actions";
import { hasUrduScript, ownerDay, type AnswerLanguage } from "@/lib/team/assistant";
import { deliverFile, type Delivered } from "@/lib/team/deliver";
import { reportFile, type ReportFormat } from "@/lib/team/reports";

/**
 * "Send me this report when it is final." A standing request: the owner asks
 * once, and the tool sends the file by itself when the report leaves Draft.
 * It only ever sends to the owner's own Telegram chat and alerts inbox
 * (deliver.ts), never to a client and never to an address from a request.
 */

const DAY = 86_400_000;
/** A request nobody's report ever satisfied is dropped after this long. */
export const WATCH_DAYS = 90;
/** How often a delivery that failed is tried again before the request is given up. */
export const WATCH_ATTEMPTS = 5;

export type WatchState = "sent_final" | "draft_sent_watching" | "draft_watching" | "none_watching";

const sentAnywhere = (d: Delivered) => d.telegram === "sent" || d.email === "sent";

/** What the tool says after the Assistant's own sentence. Written here, so it cannot claim what did not happen. */
export function watchSentence(language: AnswerLanguage, w: { client: string; month: string; state: WatchState; status?: string }): string {
  const month = monthLabel(w.month);
  const status = w.status ? (STATUS_PLAIN[w.status] ?? w.status) : "";
  if (language === "english") {
    if (w.state === "sent_final") return `${w.client}'s report for ${month} is already final (${status}), so the file has been sent to you now.`;
    if (w.state === "draft_sent_watching") return `${w.client}'s report for ${month} is still a draft. The draft has been sent to you now, and the final file will come by itself as soon as the report is marked final.`;
    if (w.state === "draft_watching") return `${w.client}'s report for ${month} is still a draft. The draft could not be sent just now, but the final file will come by itself as soon as the report is marked final.`;
    return `${w.client}'s report for ${month} has not been written yet. As soon as it is final, the file will come to you by itself.`;
  }
  if (language === "roman_urdu") {
    if (w.state === "sent_final") return `${w.client} ki ${month} ki report pehle se final hai, is liye file abhi aap ko bhej di hai.`;
    if (w.state === "draft_sent_watching") return `${w.client} ki ${month} ki report abhi draft hai. Draft abhi aap ko bhej diya hai, aur jaise hi report final mark hogi, final file khud aap ke paas aa jayegi.`;
    if (w.state === "draft_watching") return `${w.client} ki ${month} ki report abhi draft hai. Draft abhi nahi bheja ja saka, lekin jaise hi report final mark hogi, final file khud aap ke paas aa jayegi.`;
    return `${w.client} ki ${month} ki report abhi likhi nahi gayi. Jaise hi final hogi, file khud aap ke paas aa jayegi.`;
  }
  if (w.state === "sent_final") return `${w.client} کی ${month} کی رپورٹ پہلے سے فائنل ہے، اس لیے فائل ابھی آپ کو بھیج دی ہے۔`;
  if (w.state === "draft_sent_watching") return `${w.client} کی ${month} کی رپورٹ ابھی ڈرافٹ ہے۔ ڈرافٹ ابھی آپ کو بھیج دیا ہے، اور جیسے ہی رپورٹ فائنل مارک ہو گی، فائنل فائل خود آپ کے پاس آ جائے گی۔`;
  if (w.state === "draft_watching") return `${w.client} کی ${month} کی رپورٹ ابھی ڈرافٹ ہے۔ ڈرافٹ ابھی نہیں بھیجا جا سکا، لیکن جیسے ہی رپورٹ فائنل مارک ہو گی، فائنل فائل خود آپ کے پاس آ جائے گی۔`;
  return `${w.client} کی ${month} کی رپورٹ ابھی لکھی نہیں گئی۔ جیسے ہی فائنل ہو گی، فائل خود آپ کے پاس آ جائے گی۔`;
}

export type WatchAsked =
  | { ok: true; state: WatchState; outcome: string; client: string; month: string; delivered: Delivered; file: { kind: string; format: ReportFormat; client: string; month: string; name: string } | null }
  | { ok: false; problem: string; /** Said in the language of the conversation, not in English. */ localized?: boolean };

const whereFor = (deliver: string) => ({ telegram: deliver !== "email", email: deliver !== "telegram" });

/**
 * Whether the owner said anything of this client's name. The Assistant is told
 * never to pick a client for them; this is the check that it did not. A name
 * spoken in Urdu arrives in Urdu letters and cannot be compared, so there the
 * Assistant's reading stands. A misheard name still passes on its first letters.
 */
const squashed = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** The question the tool asks when it does not know whose report is meant. */
export function whoseReport(language: AnswerLanguage, clients: string[]): string {
  const names = clients.join(", ");
  if (language === "english") return `Whose report should I send you when it is final? The clients are: ${names}.`;
  if (language === "roman_urdu") return `Kis client ki report final hone par aap ko bhejun? Clients yeh hain: ${names}.`;
  return `کس کلائنٹ کی رپورٹ فائنل ہونے پر آپ کو بھیجوں؟ کلائنٹس یہ ہیں: ${names}۔`;
}

export function clientWasSaid(name: string, heard: string[]): boolean {
  const text = heard.join(" ");
  if (hasUrduScript(text)) return true;
  const said = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3).some((w) => said.some((s) => s.startsWith(w.slice(0, 3))));
}

/**
 * The owner asked for a client's monthly report "when it is final". A final
 * report is sent now. A draft is sent now too, and remembered so the final
 * file follows. A report that does not exist yet is remembered. `heard` is
 * what the owner said (this question and their earlier ones): a client they
 * never named is asked for, not guessed.
 */
export async function reportWhenFinal(organizationId: string, raw: RawAction, language: AnswerLanguage, now: Date, userId: string | null, heard: string[] = []): Promise<WatchAsked> {
  const clients = await prisma.client.findMany({ where: { organizationId, isDemo: false }, select: { id: true, businessName: true } });
  const ask: WatchAsked = { ok: false, problem: whoseReport(language, clients.map((c) => c.businessName)), localized: true };
  if (!raw.client.trim()) return ask;
  const found = matchClient(raw.client, clients);
  if ("problem" in found) return { ok: false, problem: found.problem };
  let client = found.client;
  if (heard.length > 0 && clients.length > 1 && !clientWasSaid(client.businessName, heard)) {
    // The Assistant took a client the owner did not say. If they said exactly one client's full name, it is that one.
    const text = squashed(heard.join(" "));
    const named = clients.filter((c) => text.includes(squashed(c.businessName)));
    if (named.length !== 1) return ask;
    client = named[0]!;
  }
  const wanted = cleanMonth(raw.month);
  const report = await prisma.report.findFirst({
    where: { organizationId, clientId: client.id, isDemo: false, kind: "monthly", ...(wanted ? { month: wanted } : {}) },
    orderBy: [{ month: "desc" }, { version: "desc" }],
  });
  const month = report?.month ?? (wanted || previousPeriod(now));
  // Later, the file can only go to a channel; "here" means both, so one of them reaches the owner.
  const deliver = raw.deliver === "telegram" || raw.deliver === "email" ? raw.deliver : "both";

  let delivered: Delivered = {};
  let file: Extract<WatchAsked, { ok: true }>["file"] = null;
  if (report) {
    const table = monthlyReportTable(report, client.businessName, now);
    const made = reportFile(table, "pdf", ownerDay(now));
    delivered = await deliverFile(organizationId, made, { title: table.title, text: table.subtitle[0] ?? "" }, whereFor(deliver));
    file = { kind: "monthly_report", format: "pdf", client: client.businessName, month: report.month, name: made.name };
  }
  if (report && isFinal(report.status)) {
    return { ok: true, state: "sent_final", outcome: watchSentence(language, { client: client.businessName, month, state: "sent_final", status: report.status }), client: client.businessName, month, delivered, file };
  }

  const waiting = await prisma.assistantWatch.findFirst({ where: { organizationId, kind: "report_final", clientId: client.id, subject: month, status: "waiting" }, select: { id: true } });
  if (!waiting) {
    const row = await prisma.assistantWatch.create({ data: { organizationId, kind: "report_final", clientId: client.id, subject: month, deliver, requestedBy: userId } });
    await writeAuditLog({ organizationId, userId, action: "assistant.watch_report", entity: "AssistantWatch", entityId: row.id, meta: { client: client.businessName, month } });
  }
  const state: WatchState = !report ? "none_watching" : sentAnywhere(delivered) ? "draft_sent_watching" : "draft_watching";
  return { ok: true, state, outcome: watchSentence(language, { client: client.businessName, month, state }), client: client.businessName, month, delivered, file };
}

export interface WatchTick {
  sent: number;
  waiting: number;
}

/**
 * The scheduler's part: every request whose report has left Draft gets its
 * file sent, once. A delivery that fails is tried again on a later tick.
 */
export async function settleWatches(now: Date = new Date(), organizationId?: string): Promise<WatchTick> {
  const rows = await prisma.assistantWatch.findMany({
    where: { kind: "report_final", status: "waiting", ...(organizationId ? { organizationId } : {}) },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
  let sent = 0;
  let waiting = 0;
  for (const w of rows) {
    if (now.getTime() - w.createdAt.getTime() > WATCH_DAYS * DAY) {
      await prisma.assistantWatch.updateMany({ where: { id: w.id, status: "waiting" }, data: { status: "expired", doneAt: now, outcome: `No final report in ${WATCH_DAYS} days` } });
      continue;
    }
    const report = w.clientId
      ? await prisma.report.findFirst({
          where: { organizationId: w.organizationId, clientId: w.clientId, isDemo: false, kind: "monthly", month: w.subject },
          orderBy: { version: "desc" },
          include: { client: { select: { businessName: true } } },
        })
      : null;
    if (!report || !isFinal(report.status)) {
      waiting++;
      continue;
    }
    // Claimed first, so two ticks at once do not both send it.
    const claimed = await prisma.assistantWatch.updateMany({ where: { id: w.id, status: "waiting" }, data: { status: "sending" } });
    if (claimed.count === 0) continue;
    let delivered: Delivered = {};
    try {
      const table = monthlyReportTable(report, report.client.businessName, now);
      const file = reportFile(table, "pdf", ownerDay(now));
      delivered = await deliverFile(w.organizationId, file, { title: table.title, text: `You asked for this report when it was final. ${table.subtitle[0] ?? ""}` }, whereFor(w.deliver));
    } catch {
      delivered = {};
    }
    if (sentAnywhere(delivered)) {
      sent++;
      await prisma.assistantWatch.update({ where: { id: w.id }, data: { status: "done", doneAt: now, attempts: w.attempts + 1, outcome: `Sent (${STATUS_PLAIN[report.status] ?? report.status})` } });
    } else {
      const attempts = w.attempts + 1;
      waiting += attempts >= WATCH_ATTEMPTS ? 0 : 1;
      await prisma.assistantWatch.update({
        where: { id: w.id },
        data: { status: attempts >= WATCH_ATTEMPTS ? "failed" : "waiting", attempts, outcome: "The file could not be delivered to Telegram or the alerts inbox", ...(attempts >= WATCH_ATTEMPTS ? { doneAt: now } : {}) },
      });
    }
  }
  return { sent, waiting };
}

export const watchLine = (t: WatchTick): string | null => (t.sent > 0 ? `Reports asked for "when final": ${t.sent} sent, ${t.waiting} still waiting` : null);

/** The requests still waiting, for the Assistant to answer "what did I ask you to send me?". */
export async function waitingReportRequests(organizationId: string): Promise<{ client: string; month: string; askedOn: string }[]> {
  const rows = await prisma.assistantWatch.findMany({ where: { organizationId, kind: "report_final", status: "waiting" }, orderBy: { createdAt: "asc" }, take: 20 });
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.clientId).filter((c): c is string => !!c);
  const clients = await prisma.client.findMany({ where: { organizationId, id: { in: ids } }, select: { id: true, businessName: true } });
  const name = Object.fromEntries(clients.map((c) => [c.id, c.businessName]));
  return rows.map((r) => ({ client: (r.clientId && name[r.clientId]) || "A client", month: monthLabel(r.subject), askedOn: r.createdAt.toISOString().slice(0, 10) }));
}
