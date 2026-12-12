import Link from "next/link";
import { LeadResearchButtons } from "@/components/leads/lead-research-buttons";
import { StatusBadge } from "@/components/ui/status-badge";
import { AREA_LABEL } from "@/lib/research/site-audit";
import { VERDICT_LABEL, type DossierProblem } from "@/lib/team/research";
import type { ResearchOutput } from "@/lib/team/researcher";

const BASIS: Record<DossierProblem["basis"], { label: string; variant: "success" | "info" | "warning"; note: string }> = {
  measured: { label: "Measured", variant: "success", note: "Rests on something the tool measured." },
  seen: { label: "Seen in the pictures", variant: "info", note: "A design point from the pictures of the site." },
  unconfirmed: { label: "Check on the site first", variant: "warning", note: "Only not found in the page's code. It is kept out of the email until someone has looked." },
};

const VERDICT_VARIANT = { modern: "success", acceptable: "info", dated: "warning", very_dated: "danger", not_seen: "neutral" } as const;

function Score({ label, value }: { label: string; value: number | null }) {
  const tone = value === null ? "text-muted" : value >= 90 ? "text-emerald-700 dark:text-emerald-400" : value >= 50 ? "text-amber-700 dark:text-amber-400" : "text-valiant dark:text-red-300";
  return (
    <div className="rounded-lg border border-card-border bg-background/40 p-3">
      <div className="text-xs text-muted">{label}</div>
      <div className={`mt-1 text-lg font-semibold ${tone}`}>{value === null ? "—" : `${value} / 100`}</div>
    </div>
  );
}

const title = "text-xs font-semibold uppercase tracking-[0.14em] text-muted";

/**
 * The Researcher's review of a lead's website: what it measured, what it saw
 * in the pictures, the contact details the site publishes, and what to
 * offer. Server-rendered from the stored review; the buttons start a new one.
 */
export function LeadResearchCard({
  leadId,
  hasWebsite,
  review,
  shots,
  email,
}: {
  leadId: string;
  hasWebsite: boolean;
  review: { createdAt: Date; provider: string; output: ResearchOutput } | null;
  shots: { view: string; width: number; height: number }[];
  /** The Email Writer's latest work for this lead, when there is some. */
  email: { headline: string; createdAt: Date; ok: boolean } | null;
}) {
  const out = review?.output;
  const d = out?.dossier;
  const shot = (view: string) => shots.find((s) => s.view === view);
  return (
    <div className="rounded-xl border border-card-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className={title}>Researcher&apos;s review of the website</div>
          <p className="mt-1 text-xs text-muted">
            {review
              ? `Reviewed ${review.createdAt.toISOString().slice(0, 10)} · ${review.provider === "anthropic" ? "written by Claude from what the tool measured and the pictures" : "from the measurements only: Claude was not available, so the design was not judged"}`
              : hasWebsite
                ? "Not reviewed yet. The Researcher takes leads in turn on the schedule, or review this one now."
                : "This lead has no website, so there is nothing to review. Add the website under Record actions."}
          </p>
        </div>
        <LeadResearchButtons leadId={leadId} hasWebsite={hasWebsite} hasReview={!!review} />
      </div>

      {out && d ? (
        <div className="mt-4 space-y-5">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Score label="Speed on a phone" value={out.scores.speedOnPhone} />
            <Score label="Speed on a desktop" value={out.scores.speedOnDesktop} />
            <Score label="Google's SEO check" value={out.scores.googleSeoCheck} />
            <Score label="Accessibility" value={out.scores.accessibility} />
          </div>
          <p className="-mt-3 text-xs text-muted">
            Scores are from Google&apos;s page test, which loads the home page on a mid-range phone over a slow connection. A dash means the test did not run.
            {out.platform ? ` Built with ${[out.platform, out.pageBuilder].filter(Boolean).join(" and ")}.` : ""}
          </p>

          <div>
            <p className="text-sm">{d.summary}</p>
            <p className="mt-2 text-xs text-muted">
              <span className="font-semibold text-foreground">Fit: </span>
              {d.fit}
              {d.fitReason ? `. ${d.fitReason}` : ""}
            </p>
          </div>

          <div>
            <div className={title}>Problems found ({d.problems.length})</div>
            {d.problems.length === 0 ? (
              <p className="mt-2 text-sm text-muted">No problem worth raising with the owner.</p>
            ) : (
              <ol className="mt-2 space-y-2">
                {d.problems.map((p, i) => (
                  <li key={i} className="rounded-lg border border-card-border bg-background/40 p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{p.title}</span>
                      <StatusBadge label={AREA_LABEL[p.area] ?? p.area} variant="neutral" />
                      <span title={BASIS[p.basis].note}>
                        <StatusBadge label={BASIS[p.basis].label} variant={BASIS[p.basis].variant} />
                      </span>
                    </div>
                    {p.why ? (
                      <p className="mt-1 text-xs text-muted">
                        <span className="font-semibold text-foreground">Why it matters: </span>
                        {p.why}
                      </p>
                    ) : null}
                    {p.fix ? (
                      <p className="mt-1 text-xs text-muted">
                        <span className="font-semibold text-foreground">Fix: </span>
                        {p.fix}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <div className={title}>Design</div>
                <StatusBadge label={VERDICT_LABEL[d.design.verdict]} variant={VERDICT_VARIANT[d.design.verdict]} />
              </div>
              {d.design.looksLike ? <p className="mt-2 text-sm">{d.design.looksLike}</p> : null}
              {d.design.observations.length ? (
                <ul className="mt-2 space-y-1.5 text-xs text-muted">
                  {d.design.observations.map((o, i) => (
                    <li key={i}>
                      <span className="text-foreground">{o.what}</span> ({o.view === "both" ? "desktop and phone" : o.view}){o.cost ? `: ${o.cost}` : ""}
                    </li>
                  ))}
                </ul>
              ) : null}
              {d.strengths.length ? (
                <>
                  <div className={`${title} mt-4`}>What already works</div>
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-muted">
                    {d.strengths.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
            <div>
              <div className={title}>The pictures it looked at</div>
              {shot("desktop") || shot("mobile") ? (
                <div className="mt-2 flex gap-3">
                  {shot("desktop") ? (
                    <div className="max-h-96 min-w-0 flex-1 overflow-y-auto rounded-lg border border-card-border">
                      {/* eslint-disable-next-line @next/next/no-img-element -- a stored picture served by this app's own route */}
                      <img src={`/api/leads/${leadId}/screenshot?view=desktop`} alt="The top of the home page on a desktop screen" width={shot("desktop")!.width} height={shot("desktop")!.height} loading="lazy" className="h-auto w-full" />
                    </div>
                  ) : null}
                  {shot("mobile") ? (
                    <div className="max-h-96 w-28 shrink-0 overflow-y-auto rounded-lg border border-card-border sm:w-36">
                      {/* eslint-disable-next-line @next/next/no-img-element -- a stored picture served by this app's own route */}
                      <img src={`/api/leads/${leadId}/screenshot?view=mobile`} alt="The top of the home page on a phone" width={shot("mobile")!.width} height={shot("mobile")!.height} loading="lazy" className="h-auto w-full" />
                    </div>
                  ) : null}
                </div>
              ) : (
                <p className="mt-2 text-xs text-muted">No picture could be taken, so the design was not looked at.</p>
              )}
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div>
              <div className={title}>Contact details the site publishes</div>
              <dl className="mt-2 space-y-1.5 text-xs text-muted">
                <div>
                  <dt className="inline font-semibold text-foreground">Email: </dt>
                  <dd className="inline">
                    {out.contact.emails.length ? out.contact.emails.map((e) => e.email).join(", ") : "none published on the pages read"}
                    {out.emailAdded ? " (added to the lead)" : ""}
                  </dd>
                </div>
                <div>
                  <dt className="inline font-semibold text-foreground">Phone: </dt>
                  <dd className="inline">{out.contact.phones.length ? out.contact.phones.join(", ") : "none found"}</dd>
                </div>
                <div>
                  <dt className="inline font-semibold text-foreground">Owner: </dt>
                  <dd className="inline">{d.owner ? `${d.owner.name} (the site says: “${d.owner.quote}”)` : "not named on the site"}</dd>
                </div>
                <div>
                  <dt className="inline font-semibold text-foreground">Contact form: </dt>
                  <dd className="inline">{out.contact.contactForm ? "yes" : "none found in the pages read"}</dd>
                </div>
                {out.contact.social.length ? (
                  <div>
                    <dt className="inline font-semibold text-foreground">Social: </dt>
                    <dd className="inline">{out.contact.social.join(", ")}</dd>
                  </div>
                ) : null}
              </dl>
            </div>
            <div>
              <div className={title}>Google ranking seen</div>
              {out.ranking.length ? (
                <ul className="mt-2 space-y-1 text-xs text-muted">
                  {out.ranking.slice(0, 5).map((r, i) => (
                    <li key={i}>
                      <span className="text-foreground">{r.position === null ? "Not in the results read" : `Position ${r.position}`}</span> for “{r.search}” in {r.place}, seen {r.seenOn}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-xs text-muted">No Google position is stored for this lead.</p>
              )}
              {d.services.length ? (
                <p className="mt-3 text-xs text-muted">
                  <span className="font-semibold text-foreground">Services on the site: </span>
                  {d.services.slice(0, 8).join(", ")}
                  {d.serviceArea ? `. Area: ${d.serviceArea}` : ""}
                </p>
              ) : null}
            </div>
          </div>

          {d.offer || d.angle ? (
            <div className="rounded-lg border border-valiant/30 bg-valiant-soft p-3 text-sm">
              {d.offer ? (
                <p>
                  <span className="font-semibold">What to offer: </span>
                  {d.offer}
                </p>
              ) : null}
              {d.angle ? (
                <p className="mt-1">
                  <span className="font-semibold">How to open: </span>
                  {d.angle}
                </p>
              ) : null}
            </div>
          ) : null}

          <details className="text-xs text-muted">
            <summary className="cursor-pointer font-semibold text-foreground">Everything measured ({out.findings.length}) and what could not be checked</summary>
            <ul className="mt-2 space-y-1">
              {out.findings.map((f) => (
                <li key={f.id}>
                  <span className="text-foreground">{AREA_LABEL[f.area] ?? f.area}: </span>
                  {f.finding}
                  {f.basis === "source" ? " (not found in the page's code; check on the site)" : ""}
                </li>
              ))}
            </ul>
            {out.gaps.length ? (
              <ul className="mt-2 list-disc space-y-1 pl-5">
                {out.gaps.map((g, i) => (
                  <li key={i}>{g}</li>
                ))}
              </ul>
            ) : null}
            <p className="mt-2">Pages read: {out.pagesRead.join(", ") || "none"}</p>
          </details>
        </div>
      ) : null}

      {email ? (
        <p className="mt-4 border-t border-card-border pt-3 text-xs text-muted">
          <span className="font-semibold text-foreground">Email Writer: </span>
          {email.headline} ({email.createdAt.toISOString().slice(0, 10)}).{" "}
          {email.ok ? (
            <Link href="/approvals" className="underline">
              Read it in Review &amp; Approvals
            </Link>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
