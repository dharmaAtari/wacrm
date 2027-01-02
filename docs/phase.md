# Fgito WACRM: phases and tasks

This file turns [SAAS_ARCHITECTURE.md](SAAS_ARCHITECTURE.md) section 18 into tasks you can tick off. That document holds the design; where this file and it disagree, it wins. "§" below means a section of it.

**Sizes** (estimates for one developer, from §18): **S** up to 2 days, **M** 3 to 6 days, **L** 1 to 3 weeks.

**How to use it:** work the phases in order. Tick a task only when its "Done when" is true. A phase is finished when its **Exit check** passes.

## Urgent: dates that do not wait

- [ ] **Set `META_API_VERSION=v25.0` on every live server before 21 January 2027.** Version 21.0, the old default, stops working that day.

## Overview

| Phase | What you get | Size | Needs | Milestone | Status (2 Jan 2027) | Claude build time (rough) |
| --- | --- | --- | --- | --- | --- | --- |
| R | Fix the review findings | M | – | | Built | 2–3 h |
| 0 | Domain, Meta verification, legal and tax answers | runs alongside | – | | Not started (yours) | – |
| 1 | Safety baseline and CI | M | – | | Done, except 1.3 and first CI run | under 1 h |
| 2 | Account states and the write gate | L | 1 | | Done, except your account review | – |
| 3 | Your admin dashboard, creating organizations | L | 2 | You can create a customer | Screens built; 3.9 tests left | about 1 h |
| 4 | Plan limits | M | 3 | | Built; database checks not run (needs CI) | – |
| 5 | Send gate and opt-out | M | 2 | | Built; database checks not run in CI, exit check not run | 2–3 h |
| 6 | Queue, worker, server-side broadcasts | L | 4, 5 | | Not started | 5–7 h |
| 7 | Production server, backups, releases | M | 6 | | Not started | 2–3 h |
| 8 | Trials, email, manual payment, invoices | L | 7 | **Pilot: 3 to 5 businesses** | Not started | 4–6 h |
| 9 | Export and delete | M | 8 | | Not started | 2–3 h |
| 10 | Razorpay | L | 8 | Customers pay by themselves | Not started | 3–5 h |
| 11 | Embedded Signup | L | Meta approval | Customers connect by themselves | Not started | 3–4 h |
| 12 | Scale | L | real load | | Later | depends on use |
| D | New interface design (separate track) | – | your approval | | Partly done | 3–5 h |

---

## Phase R: Fix the review findings (before phase 1)

From [reviews/README.md](reviews/README.md). Each needs a test where one is practical.

- [x] **R.1** Give the message composer a per-conversation key, so drafts cannot follow to another customer.
- [x] **R.2** Correct the "Delete pipeline" warning in all four languages.
- [x] **R.3** Stop contact notes and older messages landing on the wrong chat.
- [x] **R.4** Stop the embeddings key being deleted when its field is focused.
- [x] **R.5** Warn that deleting a contact deletes its chat history.
- [x] **R.6** Escape formulas in CSV exports.
- [x] **R.7** Keep processing a webhook batch after one bad item; add timeouts to Meta calls.
- [x] **R.8** Store a time zone for out-of-office; do not add different currencies together.
- [x] **R.9** Make something call the scheduled jobs until the phase 6 worker exists.
- [x] **R.10** Go through the remaining medium findings and mark each: fix now, later, or accept. *The marks are proposed; you confirm them in [reviews/README.md](reviews/README.md#medium-findings-triage).*

Not tried (2 January 2027): no browser, so the chat switching flows (R.1, R.3) and the changed screens in light, dark and phone width are unseen; the CSV export was not opened in a spreadsheet (R.6); docker was not run, so the `ticker` service has never started there (R.9).

Still open:

- **R.8** the dashboard keeps currencies apart only after migration `086` is applied. Out-of-office conditions stored without a time zone still run in UTC (backend M9).
- The five "fix now" findings in the triage are done (phase R, tasks 8 to 10). Their limits are in the [triage](reviews/README.md#medium-findings-triage).

---

## Phase 0: Your own tasks (start today)

- [ ] **0.1** Choose and buy the domain. `app.<domain>` is permanent, because customers paste it into Meta. *Done when:* you control its DNS.
- [ ] **0.2** Submit Meta business verification. *Done when:* Meta shows the business as verified.
- [ ] **0.3** Ask an accountant: must you register for GST, what invoice number format and service code, and may you invoice other states while unregistered (decisions 7, 8). *Done when:* answers are written down. *Blocks:* 8.4.
- [ ] **0.4** Write the privacy policy, terms (including no part-period refunds) and the stated 6-hour backup window. *Done when:* published on your domain.
- [ ] **0.5** Answer the decisions in [the last section](#decisions-to-make). *Done when:* each has a yes, no or other answer.
- [ ] **0.6** Set up an email sending service on your domain. *Done when:* a test email arrives outside your spam folder. *Blocks:* 7.7.
- [ ] **0.7** Apply for Meta App Review (Advanced access to `whatsapp_business_messaging` and `whatsapp_business_management`) as a Tech Provider. *Needs:* 0.2, 0.4 and a working app to record. *Blocks:* phase 11.

## Phase 1: Safety baseline and CI (M)

- [x] **1.1** Create one service-role client in `src/lib/supabase/admin.ts` and point the five copies at it. *Done when:* no other file builds its own.
- [x] **1.2** Rename `src/middleware.ts` to `src/proxy.ts` and keep `src/middleware.test.ts` passing under its new name.
- [ ] **1.3** Change the default in `src/lib/whatsapp/meta-version.ts` to `v25.0`; update `.env.example`. *Done when:* a send and a template submit work on staging.
- [x] **1.4** Add `supabase/ci/rls-coverage-checks.sql` (§17.1) to `migrations.yml`.
- [x] **1.5** Add `supabase/ci/function-grants-checks.sql`.
- [x] **1.6** Extend `tenant-write-checks.sql` to every table.
- [x] **1.7** Add the guard tests for the service-role import list and route coverage (§17.3).
- [ ] **1.8** Add the `integration` job to `.github/workflows/ci.yml` with `vitest.integration.config.ts` and one login test (§17.4). *Needs:* 1.1. *Built and passing locally; left open until it has run in CI.*
- [x] **1.9** Write the two-organization test: B's session and API key against A's record IDs on every route. *Needs:* 1.8.

**Exit check:** CI runs the SQL checks and a real login; the two-organization test passes for every existing route.

## Phase 2: Account states and the write gate (L)

Ticked items pass locally (1 January 2027). The CI workflows have not run, because nothing is pushed, and the branch review is still to come.

- [x] **2.1** Write `supabase/migrations/077_account_state.sql` (§6, §7). Existing accounts become `active` on `internal`.
- [x] **2.2** Add `write-gate-checks.sql`, `account-columns-checks.sql` and `account-creation-checks.sql`. *Needs:* 2.1.
- [x] **2.3** Create `src/lib/account-state/`: status to "writable" and error code, with unit tests.
- [x] **2.4** Add `requireWritable` to `src/lib/auth/account.ts` and `api-context.ts`. *Needs:* 2.3.
- [x] **2.5** Switch every writing route under `src/app/api/` to it, including `template-route-helpers.ts`, `config/verify-registration/route.ts` and `media/[bucket]/[...path]/route.ts`. Keep safety actions such as revoking an API key allowed. *Done when:* the writable-routes guard test passes.
- [x] **2.6** Check that due automations and the flows cron skip suspended organizations.
- [x] **2.7** Add `GET /api/account/state`, types in `src/types/index.ts`, and the banners, pending page and cancelled page (`dashboard-shell.tsx`, `use-auth.tsx`). *Checked in a headless browser; your own look is still to come.*
- [x] **2.8** Run the sign-up, invite, remove-member and leave flows again. *Done when:* their tests pass. *Sign-up is tested by creating the login directly, not through the sign-up page.*
- [ ] **2.9** *(yours)* On the day 077 is applied, review every existing account and fix any that should not be `internal` (decision 22).

**Exit check:** suspending an organization makes it read-only in the browser, dashboard API and public API; cancelled shows only the reactivate page; setting it back restores everything.

## Phase 3: Admin dashboard and organization creation (L)

- [ ] **3.1** Write `081_platform_admin.sql` (with its review fixes, `082_platform_admin_fixes.sql`).
- [ ] **3.2** Create `src/lib/auth/platform-admin.ts` with required two-factor login.
- [ ] **3.3** Protect `/admin`, `/api/admin` and `/api/internal` in `src/proxy.ts`. *Done when:* a non-admin gets 404 on each.
- [ ] **3.4** Add your own login to `platform_admins` and enrol two-factor.
- [ ] **3.5** Build the create-organization API and page (`src/lib/admin/`, `src/app/api/admin/organizations/`, `src/app/admin/`). *Needs:* 3.1, 3.2.
- [ ] **3.6** Build the organization list, detail, status change and "resend setup email".
- [ ] **3.7** Build the overview, plans, audit log and settings pages, with the `new_orgs_paused` switch.
- [ ] **3.8** Reword the "Reset password" email template; add "Send me a new link" to the login page for `link_expired`.
- [ ] **3.9** Add the end-to-end test (create owner, set password, log in) and the expired-link and admin-access tests.

*Note:* 3.6, 3.7 and 3.8 are built and tested locally. They have not run in CI and have not been used live yet, so their boxes stay unticked.

**Exit check:** you create a customer in `/admin`; they receive the email, set a password and land in a 14-day trial; you can suspend and reactivate them without touching the database.

## Phase 4: Plan limits (M)

- [ ] **4.1** Write `084_plan_limits.sql` and `plan-limits-checks.sql`, including the two-session races.
- [ ] **4.2** Turn each limit refusal into its own message in `src/lib/account-state/`.
- [ ] **4.3** Contacts: form, CSV import, `api/v1/contacts`, `lib/api/v1/contacts.ts` (`created_via`), and the webhook's insert marked `inbound` (never refused).
- [ ] **4.4** Users: invitation create and redeem routes.
- [ ] **4.5** API keys, and automation and flow activation routes.
- [ ] **4.6** Add the usage panel under `src/components/settings/`.
- [ ] **4.7** Storage: refuse uploads over the plan's limit (upload policies) and say so in the interface.
- [ ] **4.8** Broadcast quota: reserve before every server send, give back what never left, and check it in the broadcast wizard.
- [ ] **4.9** API access: on a plan without it, refuse new and existing API keys and stop outgoing webhooks, including the automation webhook step.

Built: 4.1 to 4.9, with unit tests and database checks. Boxes are ticked only after the exit check. Not run or not seen yet: the two-session race script (its first run is CI), the screens in a browser (light, dark, phone width), and the storage limit message against real Supabase Storage (its unit test assumes the text Storage answers with).

**Exit check:** every limit in the plan is refused by the server at the limit, and the usage panel is correct.

## Phase 5: Send gate and opt-out (M)

- [x] **5.1** Write `087_send_gate.sql` and `send-gate-checks.sql`. Also built: `088_opt_out_message_time.sql` and `089_template_category_server_only.sql`, with `template-category-checks.sql`, and `090_template_waba.sql`, with `template-waba-checks.sql`.
- [x] **5.2** Create `src/lib/sending/gate.ts` and `opt-out.ts` with unit tests.
- [x] **5.3** Move every send path through the gate: `send-message.ts`, `broadcast-core.ts`, automations and flows `meta-send.ts`, the `react` and `broadcast` routes.
- [x] **5.4** Handle STOP and START in the webhook, with one fixed confirmation line (decision 9).
- [x] **5.5** Skip opted-out contacts in `broadcast-audience.ts`; add the opt-out badge and "mark opted out".
- [x] **5.6** Add the guard test so only `src/lib/sending/` can call the six send functions.

Built (2 January 2027) with unit tests. The exit check has **not** been run against a live account: nothing was tried against WhatsApp, the SQL checks have never run in CI, and the screens were not seen in light, dark or phone width.

- **Apply order:** 087 to 090 together, before the new code; until it runs, the old code cannot submit, sync or edit templates. Then every account presses "Sync from Meta" once; until then its templates count as Marketing.
- **Behaviour change:** flows and automations keyed on STOP or START words no longer start from them, and the new-contact and first-message triggers are skipped (also later) when the first message is such a word.
- **Yours:** switch on `template_category_update` in the Meta app, and add `src/lib/sending/` to `AGENTS.md` section 6.
- **Open gaps:** [reviews/README.md](reviews/README.md#open-follow-ups-from-phase-5-2-january-2027).

**Exit check:** a suspended organization sends nothing by any path; an opted-out contact gets no template and nothing automatic.

## Phase 6: Queue, worker and broadcasts (L)

- [ ] **6.1** Write `091_jobs_and_inbox.sql` and `jobs-checks.sql`. **Do not apply it yet** (see 6.9).
- [ ] **6.2** Build `src/lib/jobs/` (claim, heartbeat, retry, time budget) with unit tests.
- [ ] **6.3** Add `api/internal/tick/route.ts` and `scripts/ticker.mjs`; add the worker to `Dockerfile` and `docker-compose.yml`.
- [ ] **6.4** Durable inbox: the webhook saves first, processing moves to `src/lib/inbound/`, and the platform verify token is used.
- [ ] **6.5** Move outgoing webhooks (`lib/webhooks/deliver.ts`) onto the queue.
- [ ] **6.6** Add broadcast create, resume and cancel routes; update `api/v1/broadcasts`, `broadcast-core.ts`, `broadcast-resume.ts`.
- [ ] **6.7** Rewrite `src/hooks/use-broadcast-sending.ts` to use them, behind `features.queue_broadcasts`.
- [ ] **6.8** Add the `/admin/system` page and the health route.
- [ ] **6.9** Release in this order: deploy with the flag off, apply 091 **only when the new hook is live**, switch the flag on for your organization, then for others, then delete `api/whatsapp/broadcast/route.ts`.
- [ ] **6.10** Add the durability, broadcast, fairness and worker-crash tests (§17.4).

**Exit check:** a 200-recipient broadcast finishes with every browser closed and survives a restart without a double send; no incoming message is lost when the web container is killed.

## Phase 7: Production (M)

- [ ] **7.1** Production `docker-compose.yml`, `Caddyfile`, `docker-compose.dev.yml`.
- [ ] **7.2** Workflow that builds images; the server pulls them and keeps the previous tag.
- [ ] **7.3** `scripts/backup.sh`: database dump every 6 hours, stored files too, kept 30 days.
- [ ] **7.4** Write `docs/runbook.md`: release, rollback, restore, secrets, server settings (§14.2), pilot WhatsApp connection.
- [ ] **7.5** Roll back to the previous version once on staging.
- [ ] **7.6** Restore a backup with the offline keys and time it. Repeat every 3 months.
- [ ] **7.7** Send login emails from your domain. *Needs:* 0.6.
- [ ] **7.8** Alerts to your phone when the app, worker or backup stops.

**Exit check:** all of 7.5 to 7.8 has actually been done, not only set up.

## Phase 8: Lifecycle, email and manual payment (L)

- [ ] **8.1** Write `092_billing.sql` and `billing-checks.sql`.
- [ ] **8.2** Build `src/lib/email/` and the email job handler.
- [ ] **8.3** Lifecycle, usage-reconcile and prune jobs: reminders, trial end, `past_due`, suspension after 7 days.
- [ ] **8.4** `lib/billing/invoice.ts` with tax split and financial-year tests. *Needs:* 0.3.
- [ ] **8.5** `lib/billing/manual.ts` and the record-payment admin screen. *Done when:* the same reference twice creates one invoice.
- [ ] **8.6** Billing section in Settings with a printable invoice.
- [ ] **8.7** Run the lifecycle tests with dates moved back.
- [ ] **8.8** Manual checks before the pilot (§17.5): real number, STOP and START, broadcast with the browser closed, restart mid-send, restore drill, one organization never seeing another's live messages.
- [ ] **8.9** Onboard 3 to 5 friendly businesses, each with its own Meta app. Note support minutes per week.

**Exit check:** the first pilot customer has paid by transfer and has an invoice. Manage at most 5 pilots (10 at the very most) before Meta approval.

## Phase 9: Export and delete (M)

- [ ] **9.1** Write `093_account_deletion.sql` and create the private `exports` bucket.
- [ ] **9.2** Export job, admin route and button; works for suspended and cancelled organizations.
- [ ] **9.3** Delete job, admin route and button.
- [ ] **9.4** Test both. *Done when:* an export holds only that organization; after deletion no row, file or login remains, but invoices, payments and audit records do.

## Phase 10: Razorpay, after the pilot (L)

- [ ] **10.1** Small migration for `payments.purpose` (next free number).
- [ ] **10.2** `lib/billing/razorpay.ts` with subscribe, change-plan and cancel routes.
- [ ] **10.3** Signed webhook route that is safe against repeated and out-of-order events.
- [ ] **10.4** Daily billing-reconcile job.
- [ ] **10.5** Settings billing screens, setup fee, and the owner's export button.
- [ ] **10.6** Test-mode run: subscribe, renew, fail, recover, change plan by card and by UPI without a double charge, cancel.

## Phase 11: Embedded Signup, after Meta approves (L)

- [ ] **11.1** Write `094_whatsapp_embedded_signup.sql`.
- [ ] **11.2** `api/whatsapp/embedded-signup/complete/route.ts`, sharing a helper with the existing config route.
- [ ] **11.3** "Connect WhatsApp" button; allow Meta's script in `next.config.ts`.
- [ ] **11.4** Token-check job that records `token_status`.

**Exit check:** a stranger connects a number without your help; a failed exchange saves nothing; a number connected elsewhere is refused.

## Phase 12: Scale (L)

- [ ] **12.1** Move rate limits into Postgres.
- [ ] **12.2** Media retention with a warning before deletion.
- [ ] **12.3** Enforce the content security policy.
- [ ] **12.4** Load test at three times current volume.
- [ ] **12.5** Before 40 paying customers, decide: raise prices, hire, or pause new organizations.

## Track D: New interface design

Not part of the architecture. The home page design is on [the design canvas](https://claude.ai/artifact/GynbLjTnyfz7LU3uSSGVPx) (private to you) and the app now uses it, apart from the items noted below.

- [x] **D.1** Design approved; brand colour is violet (`#7c3aed`). Rules are in [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md).
- [x] **D.2** Put colours, radius, type and font into `src/app/globals.css`.
- [x] **D.3** Restyle the shared components in `src/components/ui/`.
- [x] **D.4** New top bar and single-level sidebar (`src/components/layout/`).
- [ ] **D.5** New home page (`src/app/(dashboard)/dashboard/page.tsx`, `src/components/dashboard/`). Header and command bar done; the "At a glance" panel is not built.
- [x] **D.6** Replace side panels with modals.
- [ ] **D.7** Apply to the other screens one at a time: inbox, contacts, pipelines, broadcasts, automations, flows, AI agents, settings. List pages, settings and sign-in are done; detail and builder screens are not.
- [ ] **D.8** Check light, dark and phone width on every screen. Main screens checked with sample data; most modals, loading and error states are not.

D.2 to D.4 are done, so the new admin and billing screens can be built in the new style from the start.

## Decisions to make

Each has the architecture's recommendation (§20), so work is not blocked while you think.

| # | Question | Recommendation | Needed by |
| --- | --- | --- | --- |
| 1 | Domain | `app.<domain>`, permanent | 0.1 |
| 2 | Public sign-up page? | Hide the link, keep the page for invites | Phase 3 |
| 3 | What a trial includes | Growth limits and API, 14 days, 100 broadcast recipients | Phase 2 |
| 4 | Grace, suspended, cancelled periods | 7, 30, 30 days | Phase 2 |
| 5 | Does a suspended number still receive? | Yes, stored but not answered | Phase 5 |
| 6 | Single marketing sends count against the quota? | Yes | Phase 5 |
| 7, 8 | GST and invoice format | Ask the accountant | Phase 8 |
| 9 | Confirm STOP with a reply? | Yes | Phase 5 |
| 10 | Owner may clear an opt-out? | No, only the contact | Phase 5 |
| 11 | Customer ceilings | 5 pilots, about 40 solo | Phase 8 |
| 12 | Extra users at ₹299 | Drop it (nothing bills it) | Before publishing prices |
| 13 | Point-in-time recovery (about ₹9,300 a month) | At 50 customers or ₹1,00,000 monthly revenue | Later |
| 14 | Backup retention | 30 days | Phase 7 |
| 15 | Media retention | 6, 12, 24 months by plan | Phase 12 |
| 16 | Over contact limit from incoming messages | Keep storing, refuse manual adds | Phase 4 |
| 17 | Who pays manually after Razorpay | Yearly payers | Phase 10 |
| 18 | Refunds | None for part periods | 0.4 |
| 19 | Your food business on production? | Yes, on the `internal` plan, through the public API | Phase 8 |
| 20 | Other platform admins | Nobody at first | Phase 3 |
| 21 | Looking at customer data | Only when they invite you | 0.4 |
| 22 | Existing accounts at migration 077 | All `active` on `internal`, review same day | 2.9 |
