# CLAUDE.md — Valiant Firm Agency OS

Architecture, conventions, and commands for future sessions. Read this first.

## STOP before any deploy or Hostinger setting change (since 2026-12-12)
This folder is **not** the source of the live tool any more. Its `origin`
(`mshaban786597/valiant-firm-os`) is the owner's old copy. The live tool at
app.valiantfirm.net is built from Valiant's own repository, `Valiant-Firm/agency-os`,
branch `main`, and uses Valiant's own database. The rules are in Jira **BA-52** and
**BA-47** (valiantfirm.atlassian.net): read them first.

- **Do not deploy from this folder** (`hosting_deploy` with a `git archive` of this
  branch). On 2026-12-10 that replaced the live tool with this older copy.
- **Do not run `hosting_nodejs_replace-environment-variables`** for app.valiantfirm.net.
  It is a full replace and the live values are masked, so the old `DATABASE_URL` in
  `.env.hostinger.local` went back to the server unnoticed on 2026-12-10 and the tool ran
  on the old database for 29 hours. Those lines are commented out in that file now.
  A single setting is changed in hPanel, or by the session that works in the real repository.
- New work: clone `Valiant-Firm/agency-os`, branch from `main`, push the branch there.
  This computer's GitHub account had no access to it on 2026-12-12 (ask Joel).
- After any deploy, `GET /api/health` must still show `"db":"4eb8601a"`.
- The local `.env` here points at the **retired** database (`ep-silent-dawn`), not the
  live one. Nothing checked against it says anything about the live tool.

## Stack
Next.js 16.4 (App Router) · React 19 · TypeScript (strict) · Prisma 5.22 (Postgres, Neon) ·
NextAuth v4 (Credentials + JWT) · Zod 4 · Tailwind · Recharts · Vitest ·
Playwright (E2E). API routes run on the **Node.js runtime** (Prisma/bcrypt).

Live at https://app.valiantfirm.net on Hostinger (Node.js 22). The build script is
`next build --webpack`: Turbopack cannot build on that host. `next build` no longer
lints; run `npm run lint` (`eslint .`). The local `.env` pointed at the live database until
2026-12-11 (now the retired one, see above): still never run `npm run pilots` or
`npm run db:seed:demo` against it, and no sample data anywhere.

## Layout
- `src/app/(app)/*` — authenticated pages (server components fetch via Prisma).
- `src/app/api/*` — route handlers. `src/app/login`, `src/app/portal/[token]` public.
- `src/lib/*` — shared logic. Key modules:
  - `auth.ts` / `auth-secret.ts` / `env.ts` — NextAuth config, secret, env status.
  - `api-org.ts` (`requireApiOrg`) + `api-permission.ts` (`requirePermission`).
  - `permissions.ts` — RBAC matrix (`can(role, action)`); `status.ts` — lifecycle
    state machines; `deals.ts`, `money.ts` — pure domain math.
  - `rate-limit.ts` — DB-backed login throttle; `webhooks.ts` — HMAC verify.
  - `automations/*` — workflow engine (`types.ts` lists every trigger and action;
    `signals.ts` + `scheduled.ts` hold the time-based ones); `integrations/*` — Google
    (GSC, GA4, GBP, Ads), Ubersuggest.
  - `monitoring/*` — site checks, incidents, the daily site report (`digest.ts`).
  - `reports/*` — incident reports and the monthly report draft (`monthly-draft.ts`).
  - `notifications/*` — alerts by email and Telegram. Keep sending code out of modules
    that pages import.
  - `team/*` — the AI team (`roster.ts` lists the agents; `tick.ts` is its share of the
    scheduler, one piece of work per tick; `ask.ts` + `assistant.ts` answer the owner's
    questions, read-only). Each agent is a pure module (facts type, prompt, checks, rules
    fallback: `seo-analysis`, `site-fix`, `client-health`, `content-plan`) plus a runner
    that reads the database. Every piece of work is an `AgentRun` row with the facts it was
    given. Nothing an agent writes leaves the tool on its own.
    `task-check.ts` closes a task that came from a website check once the check passes
    and reopens one marked done whose check still fails (rules only). The owner's options
    on the AI Team page go through `/api/team/task` and `/api/team/content-option`.
    The Assistant can add a payment, a task or a lead when told to: `actions.ts` (what Claude
    fills in, payment rules) + `act.ts` (proposal, then save on the owner's yes via
    `/api/team/act`). It never saves without that confirmation, and only in the app, not Telegram.
    `voice.ts` reads answers aloud through Google Text-to-Speech when the device has no voice.
    Reports as files: `reports.ts` (kinds, PDF/Excel) + `report-data.ts` (rows) + `deliver.ts`
    (only to TELEGRAM_CHAT_ID and ALERT_EMAIL_TO, never an address from a request);
    `GET /api/team/report`. Approve/reject goes through `lib/approvals/decide.ts`, the same
    code as the page's button; by voice it refuses to approve outreach while live sending is on.
    A client's monthly report is a file too (`reports/monthly-file.ts`, kind `monthly_report`).
    "Send it when it is final" is a standing request (`watches.ts`, model `AssistantWatch`):
    final means the report has left Draft; the file goes out when that happens (the report
    route, the Assistant's own status change, or the `run-monitors` tick). `set_report_status`
    changes a report only after the owner's yes. `office-facts.ts` tells the Assistant which
    reports exist, what it was asked to send later, and where the website fixes stand. The
    Assistant must do the thing or send the file, never send the owner to a page for it.
    Prospects: the Researcher (`research.ts` pure + `researcher.ts` runner) reviews one lead's
    website with `research/*` and saves a dossier; the Email Writer (`email-writing.ts` pure +
    `email-writer.ts` runner) writes one email per lead from that dossier and leaves it PENDING
    in Review & Approvals. It never schedules or sends. Both use the senior model
    (`ANTHROPIC_SENIOR_MODEL`). `prospect-work.ts` is the queue (one lead per call,
    `prospectTick`); `dispatch.ts` lets the Assistant put an agent to work (`run_agent`), and
    `find_prospects` searches after the owner's yes. Work that takes minutes is returned as
    `background` and run with `after()` by the route.
  - `research/*` — what the Researcher measures: `site-audit.ts` (findings, each "measured"
    or "source"), `crawl.ts` (a few pages of one site), `psi.ts` (Google's speed test),
    `screenshot.ts` (pictures, kept in `LeadScreenshot`, never in `AgentRun.facts`). A finding
    that could not be confirmed never reaches the Email Writer.
  - `telegram/*` — the alerts bot answering questions: `POST /api/telegram/webhook`
    (secret-gated, only the alerts chat is answered), voice notes via Google Speech-to-Text.
  - `agents/*` — the Automation System page's agent cards (`registry.ts`) and the website
    fix queue Claude Code works from the owner's computers (`claude-code.ts`,
    `claude-code-work.ts`, `scripts/claude-code-queue.ts`, `changes/lifecycle.ts` +
    `changes/recheck.ts`). A computer without the repository connects with a code
    (`computer-keys.ts`, model `AgentComputer`, `/api/claude-code/*`).
  - `sites/*` — the one website fix the tool makes itself, on the server, with every
    computer off: missing security headers in a site's `.htaccess` (`header-fix.ts` pure,
    `site-files.ts` reads/writes that one file for websites on the tool's own hosting
    account, `site-fixer.ts` plans and applies). A proposal the tool will apply carries
    `payload.auto`; it is applied only after the owner's yes, a copy is kept in
    `~/agency-os-backups/<approvalId>/`, and the old file goes back if the home page
    errors or the check still fails. Never add a Content-Security-Policy this way.
  - `audit.ts`, `telemetry.ts`, `api-logger.ts` — audit + observability.
- `src/lib/schemas/*` — Zod input/output schemas. `src/components/ui/*` — shared UI.
- `prisma/schema.prisma` — 71 models. `prisma/seed.ts` (system-only, production-safe),
  `prisma/seed-demo.ts` (dev sample data). `tests/*` — vitest. `e2e/*` — Playwright.
  `scripts/*` — data + auth ops.

## Installable app
The tool is a PWA: `src/app/manifest.ts`, icons in `public/app/`, `public/sw.js` (offline
notice only, caches nothing from the tool), `components/shell/install-app.tsx` (install
banner + Settings card). Do not add caching of pages or API responses to the service worker.

## Non-negotiable conventions
- **Multi-tenant:** every operational row has `organizationId`; every query filters
  by it. Reads → `requireApiOrg`; writes → `requirePermission("<action>")` (403 +
  audited on denial). Never trust org/role from the request body.
- **Audit every write** via `writeAuditLog`. **Validate every input** with Zod.
- **AI:** prompts in `ai/prompts.ts`, schemas in `schemas/`, chain in `ai/llm-json.ts`
  (Claude → deterministic fallback in `ai/fallbacks.ts`). Works with no key.
- **External calls fail safe:** integrations/email/webhooks gate on env; empty env
  var = "not configured" (never crash). Webhooks are **fail-closed** (reject when the
  signing secret is unset unless `ALLOW_UNVERIFIED_WEBHOOKS=true`).
- **No secrets in code.** New keys via `process.env`, documented in `.env.example`.
- **UI:** reuse `src/components/ui/*` (`data-table`, `status-badge`, `empty-state`,
  `modal`), accent `#D30404`, Tailwind tokens. Truthful zero states — never fabricate
  metrics (no `Math.random`, no hardcoded dashboard numbers).

## Quality gates (must pass every phase)
```bash
npx tsc --noEmit      # strict typecheck
npx vitest run        # unit tests (add tests for every new feature)
npm run build         # production build
```

## Commands
```bash
npm run dev                          # local dev server
npm run db:seed                      # system config only (safe for prod)
npm run db:seed:demo                 # full dev sample data
npx prisma migrate deploy            # apply migrations (DB must be reachable)
npm run data:audit-demo              # dry-run report of demo rows
npm run data:clean-demo -- --confirm # back up + remove demo rows (transactional)
npm run auth:reset-founder           # rotate founder password (prints once, local)
npm run data:backup                  # copy every table to backups/ (read-only, verified)
npm run lint                         # eslint (the build does not lint)
npm run cc:queue -- status           # Claude Code's website fix queue (see below)
npm run test:e2e                     # Playwright (needs: playwright install + dev server)
```

## Env (see .env.example)
Required for auth: `DATABASE_URL`, `NEXTAUTH_SECRET` (or `AUTH_SECRET`), `NEXTAUTH_URL`.
Optional (empty = feature off): `ANTHROPIC_API_KEY`, `RESEND_API_KEY`,
`WEBHOOK_SECRET*`, `CRON_SECRET`, `ALLOW_OUTBOUND_WEBHOOKS`, `ALLOW_UNVERIFIED_WEBHOOKS`.
Health check: `GET /api/health` reports server/db/schema/authConfigured (no secret values).

## Scheduled work
Hostinger cron jobs call secret-gated `/api/cron/*` endpoints (list in
`docs/PRODUCTION_READINESS.md`). The 15-minute `run-monitors` tick also fires the
"report due" trigger, sends the daily site report (from 04:00 UTC) and, from the 3rd of
the month, drafts last month's client reports. It also sends any report the owner asked for
"when final" that has become final, and runs the site fixer (`cron.site-fixes`): approved
header fixes are made, new ones are proposed. `run-monitors` and `process-outreach` each
work on one prospect per call after responding (website review, then the email draft). Email to prospects stays off unless
`OUTREACH_LIVE_SENDING` is set; campaigns are locked to the allowed recipient list.

## Claude Code: website fixes
When the owner says "do the website fixes" ("website fixes karo"), you are the tool's
Claude Code agent. The tool cannot start you; you go to its queue. The Automation System
page shows you as connected from your last visit (`lib/agents/claude-code.ts`).

1. `npm run cc:queue -- status` records the visit and prints the queue.
2. `toApply` first (the owner approved these in Review & Approvals). For each one:
   read its scope; change only the site and the files it names; keep a copy of every file
   before you change it (`backups/site-fixes/<approvalId>/`); make the change; then
   `npm run cc:queue -- executed <approvalId> "<what you changed>"` and
   `npm run cc:queue -- verify <approvalId>` (re-runs the check that found the issue).
   If the check still fails because of your change, put the copy back and record
   `rolledback`. If you cannot do it inside the scope, record `failed` with the reason.
   Never widen the scope yourself.
3. `toVerify`: run `verify` again; a speed check can need a few minutes after a change.
4. `toPlan` (open issues with no fix written): look, read-only, at the site's real files
   (Hostinger connection: `hosting_files_website-content`) and the live page until you know
   the cause. Then write one proposal per issue (format at the top of
   `scripts/claude-code-queue.ts`) and file it with `propose`. It waits for the owner's yes;
   change nothing. If `earlier` shows a rejected proposal, do not file the same one again.
   A proposal marked `"byTool": true` is the tool's own (it applies it itself): leave it.
   If you cannot find the cause, tell the owner instead of guessing.
5. Tell the owner, in Roman Urdu, what was fixed, what failed and what waits for their yes.

Another computer of the owner's needs neither this repository nor the database address: on
the Automation System page, "Connect a computer" makes a connection code (only its hash is
kept) and a message to paste into Claude Code there. That computer then works the same queue
through `/api/claude-code/queue|propose|change` with the code as a Bearer token, and is given
the same rules with the queue (`remoteRules`). A code can read the queue, file proposals and
record stages on an approved one; nothing else. Each computer is listed on the card by name
from its check-ins (this script records the computer's own name).

Hard rules: no change to any website without an approved, unexpired proposal
(`executed` is refused without one, but the website would already be changed, so check
`status` first). A static deploy replaces the whole site: deploy only from that site's
complete, current source, and compare it with the live files first. Use a site's `dev.`
subdomain first when it has one. Never DNS, email, databases, deletions or a client's
Google accounts under a website fix.

## Adding a feature (checklist)
1. Prisma model (+ `organizationId`, indexes on org/client/status/date) → migration.
2. Zod schema in `src/lib/schemas/`. 3. API route: `requirePermission` → validate →
mutate → `writeAuditLog`. 4. Server page + client workspace reusing `ui/*`.
5. Add to sidebar nav + `src/proxy.ts` protected prefixes + `permissions.ts` actions.
6. Unit tests in `tests/`. 7. Run all three gates.
