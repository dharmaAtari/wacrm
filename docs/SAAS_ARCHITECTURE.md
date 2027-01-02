# Fgito WACRM as a hosted service: architecture

Written 31 December 2026 against branch `rebrand/fgito-wacrm` (app version 0.8.2, Next.js 16.4.6, database migrations 001 to 074). This document stands on its own. It replaces section 14 of [SAAS_PLAN.md](SAAS_PLAN.md), which was an earlier draft; sections 1 to 13 of that file remain the business plan.

**Updated 1 January 2027, after phase 2** (account states and the write gate, migrations 077 to 080). Sections 4.1, 5.2, 5.3, 6.1, 7.1 and 17.3 were corrected to say what was built. The rest is still the plan as written on 31 December, and "new" in those parts may already exist.

**Updated 2 January 2027, after phase 5** (send gate and opt-out, migrations 087 to 090, [decision 0007](decisions/0007-send-gate-phase-5-choices.md)). Sections 4.1, 4.2, 5.3, 6, 6.3, 6.4, 7.6, 9, 10 and 18 were corrected to say what was built, and the planned migrations after it were renumbered from 091. Nothing of phase 5 has been tried against a real WhatsApp account.

How to read it:

- Everything marked **new** does not exist yet. Everything else was checked in the file named beside it.
- *Estimate* marks a starting value to tune, not a measurement.
- *Unverified* marks an outside fact (a price, a rule of Meta, Razorpay, Supabase or tax law) that was not confirmed on an official page. Section 22 lists what was checked and where.
- SQL in this document is the intended design. It has not been run against the project database. Each migration must pass the existing "replay every migration from scratch" job in `.github/workflows/migrations.yml` before it is applied anywhere.

Words used:

| Word | Meaning |
| --- | --- |
| Organization | One customer business. In the code and database it is an **account** (`accounts` table). Both words mean the same thing. |
| Platform admin | You, the operator of the service. Never a role inside a customer's organization. |
| RLS | Row-level security: rules stored in Postgres that decide which rows a logged-in user may read or change. They apply even when the browser talks to the database directly, which this app does. |
| Service role | A master database key held only by the server (`SUPABASE_SERVICE_ROLE_KEY`). Code using it skips RLS and must filter by organization itself. |
| Migration | A numbered SQL file in `supabase/migrations/` that changes the database structure. |
| Webhook | A web address another company calls to tell us something happened (Meta for messages, Razorpay for payments). |
| Job queue | A list of work to do later, kept in a database table. A **worker** takes work from the list and does it. |
| Lease | A time-limited claim on a piece of work. If the worker dies, the lease runs out and someone else may take the work. |
| Writable | An organization whose status is `trial`, `active` or `past_due`. Only writable organizations may change data or send messages. |
| Send gate | The one server function every outgoing WhatsApp message must pass (section 10). |

## 1. Review findings and what was done

Two reviews of the earlier draft raised the points below. Each was checked against the code or an official page before the design was changed.

### 1.1 Independent review

| # | Finding | Checked against | Result | What this design does |
| --- | --- | --- | --- | --- |
| 1 | A `NOT NULL` slug breaks every existing `INSERT INTO accounts`; `handle_new_user` swallows the error; per-account rows must exist however an account arises | `017_account_sharing.sql` lines 240 and 671, `018` line 187, `047` line 167, `055` line 324, `061` line 26 all insert only `(name, owner_user_id)`. The `EXCEPTION WHEN OTHERS` block in `handle_new_user` (017) only raises a warning. | Confirmed | A `BEFORE INSERT` trigger fills `slug` when it is missing, so none of the six inserts change (6.1). An `AFTER INSERT` trigger on `accounts` creates the `account_usage` row for every account, whatever created it (6.3). The admin "create organization" function does not trust the sign-up trigger: it checks, repairs or fails loudly (6.2). |
| 2 | A trigger rejecting changes to invoices blocks `ON DELETE SET NULL` when an organization is deleted | Postgres runs `SET NULL` as an `UPDATE` on the child row, which fires that trigger | Confirmed | `invoices`, `payments`, `billing_events`, `platform_audit_log` and `account_deletions` keep the organization ID as a plain `uuid` with **no foreign key**. Section 6.8 gives the delete rule for every billing table. |
| 3 | Connecting pilots through your Meta app probably needs App Review and Advanced access | Meta "Access levels" page: Standard access permissions "can only be requested from app users who have a role on the requesting app"; "Business Verification is required to get Advanced Access". Tech Provider page: without Advanced access, calls "on accounts not owned by your business return error code 200". | Confirmed | Pilots connect with **each customer's own Meta app** (setup B in `docs/multi-waba.md`). Your app is used for customers only after App Review grants Advanced access (section 13). |
| 4 | Point-in-time recovery costs about $100 a month and was not budgeted | Supabase backups page: 7-day PITR is about $100 a month; Pro keeps 7 daily backups; "you could still lose a day's worth of data" | Confirmed | Launch uses Supabase's daily backups plus your own dump every 6 hours. The data-loss window is stated in 15.4. PITR has a trigger and a budget line. |
| 5 | Migration numbers were not in build order | The draft used 080 and 082 in package 6 and 081 in package 7. `supabase db push` refuses a local migration numbered below one already applied unless forced (*unverified wording; behaviour is the CLI's documented default*). | Confirmed | Migrations are numbered 077 to 094 in the order the work packages ship (6 and 18). |
| 6 | A plan change that creates a second subscription conflicts with "one live subscription", can double charge, and the old subscription's cancel event cancels the organization | Draft 14.8. Razorpay's update API: UPI subscriptions "cannot be updated"; eMandate subscriptions "are immutable post-authentication". | Confirmed | Subscriptions have a **slot** (`current`, `next`, `ended`). Only the `current` one can change the organization. A new price always starts at the next renewal, so nothing is charged twice (12.4). |
| 7 | Export and delete jobs never run for suspended or cancelled organizations | Draft: "the claim function only hands out jobs whose organization is writable" | Confirmed | Jobs carry `ignores_account_state`. Export, delete, billing and lifecycle jobs set it (11.2). |
| 8 | Existing accounts became active on the trial plan; the pending clean-up would delete your own account; deleting an organization left the login, so the email could not be reused | Draft 14.4 and 14.6 | Confirmed | Existing accounts get an `internal` plan with no limits and no trial date. Nothing deletes a confirmed login automatically; only never-confirmed sign-ups are cleaned up, and platform admins are excluded (7.3). Deleting an organization also deletes its members' logins, in a recorded, restartable order (9.9). |
| 9 | Gating `is_account_member` above `viewer` hides admin-only reads and stops a suspended customer revoking an API key or webhook; cancelled "export only" was not enforced | `account_invitations_select` (017 line 639) and `ai_usage_log_select` (033 line 81) are **read** policies that ask for `admin`. `api_keys_update` and `api_keys_delete` ask for `admin`. | Confirmed | `is_account_member` keeps its meaning for reads. A separate `can_write_account()` is used only by write policies, with a named list of safety actions that stay allowed while suspended. `is_account_member` returns false for a `cancelled` organization, which enforces export-only in the database (5.3). |
| 10 | Opt-out and quota checks could be bypassed; several paths send directly | `src/app/api/whatsapp/broadcast/route.ts` sends to any numbers in the request body. `broadcast-core.ts`, `automations/meta-send.ts`, `flows/meta-send.ts`, `send-message.ts` and `react/route.ts` each call `meta-api.ts` themselves. | Confirmed | One send gate (section 10). A test fails the build if any file outside `src/lib/sending/` imports a send function from `meta-api.ts`. |
| 11 | Pilot billing came before trial expiry, reminders and emails; invite links expire before first use | Draft build order. Supabase: each emailed link "expires after 1 hour" by default and the docs advise against more than one day. | Confirmed | Trial expiry, reminders and email sending ship **before** the first payment is taken (work package 8). The owner's setup link can be re-requested by the owner at any time without you (9.2). |
| 12 | You work alone: keep operating work small, plan a customer ceiling, avoid features with no billing mechanism | Plan 6.3 lists "Extra user ₹299 per month" with nothing that would charge it | Agreed | Section 19 sets a ceiling and an operating budget in hours. Extra users are not sold as an add-on (21). Razorpay, self-service export, subdomains, proration and Redis are deferred (2.3). |
| 13 | `META_API_VERSION` falls back to `v21.0`, which expires 21 January 2027 | `src/lib/whatsapp/meta-version.ts`; Meta's version table lists v21.0 "available until January 21, 2027" | Confirmed | Work package 1 sets it explicitly and changes the default in code. Target `v25.0` (available until 29 July 2028) after testing (14.2). |
| 14 | GST registration may only be required above a turnover threshold | Third-party summaries of the GST law: ₹20 lakh a year for services in most states (*unverified, not legal advice*) | Plausible; not assumed either way | Invoicing works with or without GST. A setting records whether you are registered, and invoices and prices follow it (12.6). |

### 1.2 Engineering review

| # | Finding | Checked against | Result | What this design does |
| --- | --- | --- | --- | --- |
| E1 | New SQL functions can be run by everyone by default; a `SECURITY DEFINER` claim or quota function would let one customer drain another's | Postgres grants `EXECUTE` to `PUBLIC` on new functions. Migration `071` line 89 shows the house pattern: revoke, then grant to `service_role`. | Confirmed | Every new function ends with `REVOKE ALL … FROM PUBLIC, anon, authenticated`. A CI check lists every function a browser role can run and compares it with an approved list (17.1). |
| E2 | A member counter breaks sign-up, creation and removal | `handle_new_user` inserts the account, then the profile; `detach_member_to_personal_account` (061) inserts an account then moves the profile | Confirmed | There is **no member counter**. The seat check locks the organization row and counts profiles, so there is nothing to decrement or to pre-create. The first member of an organization always fits (6.3). |
| E3 | Invoices and audit log need no foreign key, or deletion fails | Same as finding 2 | Confirmed | Plain `uuid`, no foreign key (6.8). |
| E4 | Suspended organizations keep sending: automation waits and flow timeouts have no job rows and ignore status | `claimable_automation_executions` (071 lines 63 to 87) and `list_timed_out_flow_runs` (058) do not join `accounts` | Confirmed | Both functions are replaced to return only writable organizations. Every send also passes the send gate. Waits that came due while suspended are expired, not sent late (6.1, 7.1). |
| E5 | The write gate must be a separate function, and must cover RPCs, storage, and routes that do not use `getCurrentAccount` | `verify-registration/route.ts` uses `getSessionUser` and `resolveProfileAccountId`. Template routes use `requireTemplateAdmin`, which does call `requireRole`. Fifteen functions are granted to `authenticated` across the migrations. Storage policies read `profiles` directly (055). | Confirmed | `can_write_account()` for write policies; `assert_account_writable()` inside the write RPCs; storage policies rewritten; one TypeScript module, `src/lib/account-state/`, used by every route (5.3, 4.2). |
| E6 | One server-side send gate on every path, including browser-inserted recipients; do the queue before pilots | `broadcast_recipients_modify` (017 line 537) lets any agent insert recipient rows from the browser | Confirmed | Send gate in work package 5, queue and server-created broadcasts in work package 6, both before the pilot. Browsers lose `INSERT` and `UPDATE` on `broadcasts` and `broadcast_recipients` (6.5). |
| E7 | The durable inbox would mark failed events as done because `processWebhook` swallows database errors | `webhook/route.ts` lines 383 to 390 log and `continue`; lines 780 to 783 log and `return` | Confirmed | Processing errors are thrown, not logged and skipped. The inbox row is leased, not marked done, until processing really finishes. If the inbox insert fails, Meta gets a 500 and retries (9.5). |
| E8 | The existing installation must get an internal unlimited plan | Same as finding 8 | Confirmed | `internal` plan (6.1). |
| E9 | Pending clean-up locks out removed members and orphaned sign-ups | `061_leave_account.sql` gives a removed member a new personal account, which would be `pending` | Confirmed | No automatic deletion of confirmed users (7.3). |
| E10 | Migration numbers follow build order | Same as finding 5 | Confirmed | Done. |
| E11 | One broadcast per organization across workers needs a unique index; leases need a heartbeat; `broadcast_recipients` has no `sending` status | `001_initial_schema.sql` line 325: `pending, sent, delivered, read, replied, failed` | Confirmed | One "broadcast pump" job per organization, enforced by a partial unique index. Job leases are renewed by a heartbeat. The status check gains `sending`; the count trigger already ignores unknown statuses (`005`, `_bcast_cols_for_status`) (6.6, 11). |
| E12 | A loop started in `instrumentation.ts` is not drained on shutdown | Next.js docs: on `SIGTERM` the server "will finish in-flight requests and execute any pending `after()` callbacks". A free-running loop is neither. `register()` "must complete before the server is ready". | Confirmed | No loop inside the app. A tiny **ticker** process calls an internal route; each unit of work is an ordinary request, which Next.js already drains (11.1). |
| E13 | A contact trigger cannot tell webhook inserts from API or CSV inserts by database role | The webhook and `/api/v1` both use the service role | Confirmed | `contacts.created_via`. Only the value `inbound` is exempt from the limit, and browsers cannot set it (6.3). |
| E14 | The accounts guard should be a column allow-list; suspended admins must still edit billing details | `accounts_update` lets an admin update any column; the trigger in 047 protects three | Confirmed | `REVOKE UPDATE` on the table, then `GRANT UPDATE` on eight named columns. The `accounts_update` policy is not write-gated (6.1). |
| E15 | A trial quota keyed by month doubles across two months | Draft 14.7 | Confirmed | Plans have `broadcast_quota_period`; the trial uses `lifetime` (6.3). |
| E16 | Admin action and audit in one database function; manual payment idempotent on its reference | Draft wrote the audit row from the route after the action | Agreed | `admin_*` functions do the change and the audit insert in one transaction. `payments` has a unique index on the manual reference (6.2, 6.7). |
| E17 | Build tagged images in CI, pull them, keep the previous one | Plan section 10 runs `docker compose up -d --build` on the live server | Agreed | 15.6. |
| E18 | `ci.yml` has no database, so route tests cannot run | `.github/workflows/ci.yml` has one job with dummy Supabase settings | Confirmed | A new always-run job starts a local Supabase and runs the integration and end-to-end tests (17.4). |
| E19 | One send-gate module and one account-state module; defer subdomains, Redis, proration, impersonation; consider deferring Razorpay and self-service export | – | Agreed | 4.2 and 2.3. Razorpay and self-service export come after the pilot. |
| E20 | A lost `ENCRYPTION_KEY` needs a documented control | `src/lib/whatsapp/encryption.ts`; `docs/encryption-key-rotation.md` covers rotation, not loss | Agreed | 15.3: two offline copies, a quarterly "can I decrypt" check in the restore drill, and a written recovery procedure. |

## 2. Decisions and scope

### 2.1 Already decided

| Decision | Value |
| --- | --- |
| Address | One shared address, `https://app.yourdomain.com`, for every organization. Subdomains later. |
| Meta's message fees | Each customer pays Meta directly. You add no markup. |
| Service fee per month | Starter ₹999, Growth ₹1,999, Business ₹4,499 |
| Trial | 14 days |
| Setup fee | ₹4,999, waived for the first 10 customers |
| New features | Quoted separately |
| Tenancy | One shared installation and one database; rows are separated by `account_id` (this already exists) |
| Who creates organizations | You, from `/admin` |

### 2.2 Chosen in this document

| Topic | Choice | Why |
| --- | --- | --- |
| Job queue | Tables in the existing Postgres | The load is small (11.5). Nothing extra to run, pay for or back up. |
| Worker | The same Docker image, started a second time with no public port, driven by a ticker | Uses the existing engine code unchanged and shuts down cleanly |
| Pilot payments | Bank transfer or UPI, recorded by you in `/admin` | No payment-gateway work before there is revenue |
| Pilot WhatsApp connection | Each customer's own Meta app | Your app cannot reach other businesses' WhatsApp accounts until Meta grants Advanced access |
| Backups at launch | Supabase daily backups plus your own dump every 6 hours | Point-in-time recovery costs about $100 a month |
| GST | Works both ways, by a setting | Registration may not be required yet |

### 2.3 Deferred on purpose

| Item | When to revisit |
| --- | --- |
| Razorpay subscriptions (work package 10) | After the pilot, when chasing payments by hand takes more than 2 hours a month |
| Self-service data export button | After the pilot. Until then you run the export from `/admin` on request. |
| Embedded Signup (work package 11) | When Meta approves you as a Tech Provider |
| Subdomains and customer domains | When a customer will pay for it |
| Proration (charging the exact difference on a plan change) | Not planned. The rule in 12.4 needs none. |
| Redis | When a second app server is added and a Postgres rate-limit function is measured to be too slow |
| Logging in as a customer (impersonation) | Not planned. A customer can invite your support email as a `viewer` and remove it afterwards, using existing code. |
| Extra users as a paid add-on | Not sold. See section 21. |
| Several WhatsApp numbers per organization; one email in several organizations | Schema changes for a later version |

## 3. System views

### 3.1 System context

Who and what the system talks to.

```mermaid
flowchart TB
  OWN["Customer owner and team<br/>web browser"]
  PA["You, the platform admin<br/>web browser"]
  EXT["Customer's own software<br/>uses an API key"]
  CC["Customer's customers<br/>WhatsApp on their phones"]

  SYS["Fgito WACRM hosted service<br/>app.yourdomain.com"]

  META["Meta WhatsApp Cloud API"]
  MAIL["Email sending service"]
  RZP["Razorpay<br/>after the pilot"]
  AI["AI provider<br/>customer's own key"]
  CUSTHOOK["Customer's webhook address"]
  MON["Uptime monitor"]
  BAK["Off-site backup storage"]

  OWN -->|log in, work| SYS
  PA -->|create and manage organizations| SYS
  EXT -->|REST calls| SYS
  CC <-->|messages| META
  META -->|signed webhook: messages, statuses| SYS
  SYS -->|send messages, manage templates| META
  SYS -->|setup, reminder, invoice emails| MAIL
  RZP -->|signed webhook: payments| SYS
  SYS -->|create subscription| RZP
  SYS -->|draft and auto replies| AI
  SYS -->|signed events| CUSTHOOK
  MON -->|health check every minute| SYS
  SYS -->|encrypted dumps and media copies| BAK
```

### 3.2 Containers

"Container" here means a separately running part. Dashed boxes are new.

```mermaid
flowchart TB
  subgraph Internet
    B["Browsers"]
    M["Meta"]
    R["Razorpay"]
    X["Customer software"]
  end

  subgraph Server["One virtual server, Docker Compose"]
    CADDY["caddy<br/>HTTPS, ports 80 and 443"]
    WEB["web<br/>Next.js image, APP_ROLE=web"]
    WORK["worker<br/>same image, APP_ROLE=worker<br/>no public port"]
    TICK["ticker<br/>same image, runs scripts/ticker.mjs"]
    BKP["backup<br/>cron: pg_dump and media copy"]
  end

  subgraph Supabase["Supabase Cloud project, Mumbai"]
    AUTH["Auth<br/>logins, email links, two-factor"]
    PG[("Postgres<br/>RLS on every table")]
    Q[("jobs, webhook_inbox<br/>tables in the same Postgres")]
    ST["Storage<br/>private buckets"]
    RT["Realtime<br/>live inbox"]
  end

  SMTP["Email service"]
  OFF["Off-site storage"]

  B --> CADDY
  M --> CADDY
  R --> CADDY
  X --> CADDY
  CADDY --> WEB
  B -->|login, direct row reads and writes, uploads| AUTH
  B --> PG
  B --> ST
  RT --> B
  WEB --> PG
  WEB --> Q
  WEB --> ST
  WEB -->|send| M
  TICK -->|POST /api/internal/tick| WORK
  WORK --> Q
  WORK --> PG
  WORK -->|send| M
  WORK --> SMTP
  AUTH --> SMTP
  BKP --> PG
  BKP --> ST
  BKP --> OFF

  classDef new stroke-dasharray: 5 5
  class CADDY,WORK,TICK,BKP,Q,SMTP,OFF new
```

Why each new part is needed, and what it costs:

| New part | Why the existing app and Postgres cannot do it | Extra cost per month |
| --- | --- | --- |
| `caddy` | The app speaks plain HTTP on port 3000 (`Dockerfile`). Something must hold the HTTPS certificate. | ₹0 |
| `worker` and `ticker` | A web app only works while answering a request. Broadcasts, timers and retries need something that keeps going with every browser closed. Same image, same server. | ₹0 |
| `jobs` and `webhook_inbox` | This **is** the existing Postgres doing the job. | ₹0 |
| `backup` | Supabase's database backups do not contain stored files, and its daily backup can lose up to a day. | Off-site storage, *estimate* a few hundred rupees at launch |
| Email service | Supabase's built-in sender is rate-limited and meant for testing (noted in `architecture.md`). | Plan section 7.1, "Email sending" |
| Uptime monitor | A server cannot report that it is down. | Free tiers exist (*unverified*) |
| Razorpay | Postgres cannot charge a card. Deferred. | A percentage of each payment |

### 3.3 Components inside the app

The `web` and `worker` containers run the same code. `APP_ROLE` decides which routes answer.

```mermaid
flowchart LR
  subgraph Routes["src/app"]
    DASH["Dashboard pages<br/>(dashboard)/"]
    ADMP["Admin pages<br/>admin/ NEW"]
    API["Dashboard API<br/>api/whatsapp, api/account, ..."]
    V1["Public API<br/>api/v1"]
    HOOK["Meta webhook<br/>api/whatsapp/webhook"]
    ADMA["Admin API<br/>api/admin NEW"]
    BILL["Billing API<br/>api/billing NEW"]
    TICKR["Internal tick<br/>api/internal/tick NEW"]
  end

  subgraph Lib["src/lib"]
    AUTHL["auth/<br/>account.ts, api-context.ts,<br/>platform-admin.ts NEW"]
    STATE["account-state/ NEW<br/>status, plan, limits"]
    GATE["sending/ NEW<br/>the send gate"]
    JOBS["jobs/ NEW<br/>queue, handlers"]
    INBOX["inbound/ NEW<br/>durable inbox"]
    BILLL["billing/ NEW<br/>invoices, Razorpay"]
    ADML["admin/ NEW<br/>calls admin_ functions"]
    MAILL["email/ NEW"]
    ENG["automations/, flows/, ai/<br/>engines"]
    WA["whatsapp/<br/>meta-api.ts, broadcast-core.ts"]
    SB["supabase/<br/>server.ts, client.ts,<br/>admin.ts NEW"]
  end

  DASH --> AUTHL
  API --> AUTHL
  V1 --> AUTHL
  ADMP --> AUTHL
  ADMA --> AUTHL
  ADMA --> ADML
  BILL --> BILLL
  AUTHL --> STATE
  API --> GATE
  V1 --> GATE
  ENG --> GATE
  JOBS --> GATE
  GATE --> STATE
  GATE --> WA
  HOOK --> INBOX
  INBOX --> ENG
  TICKR --> JOBS
  JOBS --> INBOX
  JOBS --> ENG
  JOBS --> BILLL
  JOBS --> MAILL
  STATE --> SB
  ADML --> SB
  BILLL --> SB
  JOBS --> SB
```

The two arrows that matter most: **everything that sends goes through `sending/`**, and **everything that needs to know whether an organization may act asks `account-state/`**.

## 4. Module boundaries

### 4.1 Existing modules that change

| File | Today | Change |
| --- | --- | --- |
| `src/lib/auth/account.ts` | Loads the account and its status as `lifecycleStatus`. `getCurrentAccount()` and `requireRole(min)` refuse a `cancelled` account. | Built in phase 2: `requireWritable(min)` = `requireRole` plus "the account is writable"; `getCurrentAccountAnyState()` and `requireRoleAnyState(min)` for the safety actions and the state route. Refusals are `403` with `account_pending`, `account_suspended` or `account_cancelled`. |
| `src/lib/auth/api-context.ts` | `requireApiKey(request, scope)` returns a service-role client and the key's account | Built in phase 2: refuses a `cancelled` account for everything, and any other non-writable one for a writing scope or a method other than GET and HEAD (the webhook routes also let it switch off or delete an address). `plan_feature_api` is phase 4. |
| `src/lib/auth/session-user.ts` | `getSessionUser()` for routes that skip `requireRole` | Unchanged. The routes that use it and act also call `requireWritable` (`verify-registration`, and `health` before it calls Meta). |
| `src/lib/whatsapp/meta-api.ts` | Exports `sendTextMessage`, `sendMediaMessage`, `sendTemplateMessage`, `sendInteractiveButtons`, `sendInteractiveList`, `sendReactionMessage` | Unchanged. Since phase 5 only `src/lib/sending/` may import those six (`src/guards/send-gate.test.ts`). |
| `src/lib/whatsapp/send-message.ts` | Sends inbox and API messages | Built in phase 5: one send permit for each message (`withSendPermit`), around the whole phone-variant loop |
| `src/lib/automations/meta-send.ts`, `src/lib/flows/meta-send.ts` | Engine and AI sends | Built in phase 5: each send goes through the gate |
| `src/lib/whatsapp/broadcast-core.ts` | `createBroadcast`, `deliverBroadcast` (in `after()`), 1,000-recipient cap | Built in phase 5: opted-out contacts are dropped before the quota is reserved, and each recipient gets a prepaid permit. Phase 6: `createBroadcast` queues a pump job and `deliverBroadcast` becomes the chunk sender |
| `src/app/api/whatsapp/broadcast/route.ts` | Sends a template to any phone numbers in the body | Built in phase 5: reserves the quota, then gates each recipient; **deleted** in work package 6 |
| `src/app/api/whatsapp/broadcast/[id]/resume/route.ts` | Sends up to 1,000 in `after()` | Becomes "queue the pump job" |
| `src/hooks/use-broadcast-sending.ts` | Browser inserts the broadcast and recipients, then loops over batches of 10 | Calls `POST /api/broadcasts` once, then watches progress through Realtime |
| `src/app/api/whatsapp/webhook/route.ts` | Verifies the signature, saves any STOP, answers 200, processes the rest in `after()`; logs and skips database errors | Phase 6: saves to the inbox first; processing moves to `src/lib/inbound/process.ts` and throws on errors |
| `src/app/api/automations/cron/route.ts`, `src/app/api/flows/cron/route.ts` | Need an outside scheduler | Kept for manual use; the worker calls the same functions |
| `src/lib/webhooks/deliver.ts` | One attempt, 5-second timeout | First failure queues a retry job |
| `src/lib/rate-limit.ts` | Counters in the app's memory | Unchanged until a second `web` server exists |
| `src/proxy.ts` | Login redirects for dashboard paths (renamed from `middleware.ts` in phase 1; phase 2 added the two status pages) | Adds `/admin`, and answers 404 for web-only routes on the worker and for `/api/internal/*` on the web. |
| `src/app/(dashboard)/dashboard-shell.tsx`, `src/hooks/use-auth.tsx` | Shell and session | Built in phase 2: status banners; `pending`, `created` and `cancelled` accounts go to `/account/pending` or `/account/cancelled`. The state is read when the app is opened, not on each page change. |
| `src/app/api/health/route.ts` | Database probe and version | Adds worker heartbeat age |
| `docker-compose.yml`, `Dockerfile` | One `app` service; builds on the server | Section 15 |
| `.github/workflows/ci.yml`, `migrations.yml` | Lint, unit tests, build; migration replay and SQL checks | Section 17 |

Five private copies of the service-role client exist today (`src/lib/flows/admin-client.ts`, `src/lib/automations/admin-client.ts`, `src/lib/ai/admin-client.ts`, and inline in `webhook/route.ts` and `whatsapp/config/route.ts`). They are replaced by one, `src/lib/supabase/admin.ts`.

### 4.2 New modules

| Path | Responsibility | May import | Must not |
| --- | --- | --- | --- |
| `src/lib/supabase/admin.ts` | The only place that creates a service-role client | `@supabase/supabase-js` | Be imported from a client component |
| `src/lib/account-state/` (built in phase 2) | `status.ts`: `isWritable`, `isReadable`, `writeRefusalCode`. `load.ts`: `loadAccountState(db, accountId)` returns `{ status, writable, readable }`, and `writableAccountIds(db, ids)` for sweeps; a failed load is not writable. `view.ts`: the shape of `GET /api/account/state`, and which page and banner the interface shows. Limit errors arrive in phase 4. | `errors.ts`; the caller passes the database client in | Send anything, or cache a status |
| `src/lib/sending/gate.ts` (built in phase 5) | `withSendPermit(ctx, work)`: asks the database `authorize_send(...)`, then hands `work` the only sender that permit allows. The only importer of the six send functions. | `whatsapp/meta-api.ts`, `account-state/`, `supabase/admin.ts` | Be bypassed (17.3 has the test) |
| `src/lib/sending/opt-out.ts` (built) | Recognises STOP and START words; opts a contact out or back in through `set_contact_opt_out` | `supabase/admin.ts` | Take the sender's identity from a contact row or a request body |
| `src/lib/sending/confirmation.ts` (built) | The one reply to a STOP, sent through the gate | `sending/gate.ts` | Throw |
| `src/lib/whatsapp/template-send-category.ts` (built) | Which category a template send counts as | types only | Count a category Meta has not accepted for that language |
| `src/lib/inbound/inbox.ts` | Insert, lease, complete and fail `webhook_inbox` rows | `supabase/admin.ts` | – |
| `src/lib/inbound/process.ts` | The body of today's `processWebhook`, moved, throwing on database errors | engines, `sending/` | Swallow errors |
| `src/lib/jobs/queue.ts` | `enqueue`, `claim`, `heartbeat`, `complete`, `fail` (thin wrappers over SQL functions) | `supabase/admin.ts` | – |
| `src/lib/jobs/run.ts` | One tick: claim, run handlers within a time budget, report | `jobs/handlers/*` | Loop forever |
| `src/lib/jobs/handlers/*.ts` | One file per job kind (11.3) | engines, `sending/`, `billing/`, `email/` | – |
| `src/lib/auth/platform-admin.ts` | `requirePlatformAdmin()` | `supabase/server.ts`, `supabase/admin.ts` | – |
| `src/lib/admin/*.ts` | Typed wrappers over the `admin_*` SQL functions | `supabase/admin.ts` | Select from customer-content tables except to count |
| `src/lib/billing/invoice.ts`, `manual.ts`, `razorpay.ts` | Invoice numbers and totals; manual payment; Razorpay client and event handling | `supabase/admin.ts` | Trust the browser about a payment |
| `src/lib/email/send.ts`, `templates/*.ts` | Lifecycle emails through SMTP | – | – |
| `src/app/admin/**`, `src/app/api/admin/**` | Platform admin pages and API | `auth/platform-admin.ts`, `admin/` | – |
| `src/app/api/billing/**` | Customer billing API, Razorpay webhook | `billing/` | – |
| `src/app/api/broadcasts/route.ts` | Server-side "create broadcast" | `whatsapp/broadcast-core.ts` | – |
| `src/app/api/internal/tick/route.ts` | The worker's entry point | `jobs/run.ts` | Answer on the `web` container |
| `scripts/ticker.mjs` | Plain JavaScript, about 40 lines: call the tick route, wait for the answer, sleep, repeat; stop on `SIGTERM` | Node only | Import app code |
| `scripts/backup.sh` | Dump, encrypt, upload; copy media | – | – |

## 5. Tenancy and access model

### 5.1 Where separation is enforced today

| Layer | How | Where |
| --- | --- | --- |
| Database rows | RLS is on for every table. Policies call `is_account_member(account_id, minimum_role)`, which looks the caller up in `profiles`. | `017_account_sharing.sql` and later |
| Membership | `profiles.account_id` and `profiles.account_role`. A trigger stops users changing them. One user belongs to one organization (`idx_accounts_one_per_owner`). | `017`, `034_fix_profiles_update_rls.sql` |
| Organization identity | A trigger stops browsers changing `accounts.id`, `owner_user_id`, `created_at` | `047_account_membership_integrity.sql` |
| Secrets | Browsers can read only named columns of `whatsapp_config`, `ai_configs`, `webhook_endpoints` | `067`, `074_hide_stored_secrets.sql` |
| Links between rows | A row cannot point at another organization's row | `068`, `072_same_account_row_links.sql` |
| Files | Paths start with `account-<id>/`; buckets are private | `043`, `055`, `069` |
| Dashboard routes | `requireRole()` reads the organization from the caller's profile, never from the request | `src/lib/auth/account.ts` |
| Public API | The API key decides the organization | `src/lib/auth/api-context.ts` |
| Meta webhook | Signature checked, then the organization is found by the unique `phone_number_id`; with several Meta apps, the signing app must be the one behind that organization's token | `src/app/api/whatsapp/webhook/route.ts`, `src/lib/whatsapp/app-binding.ts` |

This is sound and stays. Nothing in this design moves data between organizations or adds a second way to decide who owns a row.

### 5.2 Code that skips RLS

These files use a service-role client. In them, only the `account_id` filter written in the code keeps organizations apart.

| Group | Files |
| --- | --- |
| Webhook and WhatsApp routes | `src/app/api/whatsapp/webhook/route.ts`, `config/route.ts`, `config/verify-registration/route.ts`, `health/route.ts`, `media/[mediaId]/route.ts`, `react/route.ts`, `templates/[id]/route.ts`, `broadcast/route.ts`, `broadcast/[id]/resume/route.ts` |
| Sending and broadcasts | `src/lib/whatsapp/send-message.ts`, `broadcast-resume.ts`, `template-route-helpers.ts`, `src/lib/storage/media-access.ts` |
| Automations | `src/lib/automations/engine.ts`, `due-executions.ts`, `meta-send.ts`, `steps-tree.ts`; routes under `src/app/api/automations/` |
| Flows | `src/lib/flows/engine.ts`, `meta-send.ts`, `types.ts`; routes under `src/app/api/flows/` |
| AI | `src/lib/ai/auto-reply.ts`, `config.ts`; `src/app/api/ai/config/route.ts`, `draft/route.ts` |
| Public API and keys | `src/lib/auth/api-context.ts`, `src/lib/api-keys/store.ts`, every route under `src/app/api/v1/` |
| Other | `src/app/api/quick-replies/`, `src/app/api/health/route.ts` |

Row-level security does not stop this role, so since phase 2 the code that uses it asks for the account status itself, through `src/lib/account-state/load.ts` or the route's own check: the webhook, the automation, flow and AI engines, outgoing webhooks, broadcast delivery, the cron sweeps, and the routes that read with this role (media, WhatsApp config, AI config).

All new admin, billing, job and inbox code joins this list. Two controls keep it honest: one client module (4.2), and a test that compares the list of files importing it with an approved list (17.3).

### 5.3 What each organization status may do, and how the database enforces it

Three database functions answer every access question (built in migration 077).

| Function | True when | Used by |
| --- | --- | --- |
| `is_account_member_any_state(account, role)` | The caller is a member with at least that role. This is the old `is_account_member` under a new name. | Policies that must work in every status: the caller's own `accounts` row, later the billing tables and export requests, and the revoke and delete of migration 079 |
| `is_account_member(account, role)` | As above **and** the organization is not `cancelled` | Every read policy, unchanged. A cancelled organization's data becomes unreadable through the database with no policy edits (two exceptions for admins, below). |
| `can_write_account(account, role)` | `is_account_member` **and** the organization is writable (`trial`, `active`, `past_due`) | Every write policy, through one mechanical rewrite, except the named safety actions |

Also built: `my_account_is_writable()` and `my_account_is_readable()` for storage policies, and `assert_account_writable()` and `account_transition()`, which only the server may call.

What that gives:

| | created | pending | trial, active, past_due | suspended | cancelled |
| --- | --- | --- | --- | --- | --- |
| Log in | Owner, by setup email | Yes | Yes | Yes | Yes |
| Page shown | Welcome, then dashboard | "Waiting for activation" | Dashboard (banner in trial and past_due) | Dashboard, read-only, "pay to continue" | "Reactivate or request export" only |
| Read own data (all roles) | Empty | Empty | Yes | Yes | **No**, except the own `accounts` row and profile; an owner or admin also keeps the API keys and invitations, to revoke them (079) |
| Admin-only reads (invitations list, AI usage) | – | – | Yes | Yes | Invitations only (079) |
| Create or edit contacts, deals, notes, templates, automations, flows | No | No | Yes | No | No |
| Upload files | No | No | Yes, within the storage limit | No | No |
| Send from inbox, API, automations, flows, AI, broadcasts | No | No | Yes, through the send gate | No | No |
| Incoming WhatsApp messages | – | Stored, not answered | Stored and processed | **Stored, not answered** | Not stored |
| Public API | No | Reads; may stop a webhook | If the plan allows (limits in phase 4) | Reads; may stop a webhook | 403 |
| Outgoing webhooks to the customer's systems | No | No | Yes | No | No |
| Connect or change the WhatsApp number | No | No | Yes | No | No |
| Invite a team member | No | No | Yes | No | No |
| **Safety actions**: revoke an API key, delete a pending invitation, remove a member, leave, transfer ownership | – | Yes | Yes | **Yes** | **Yes** (079 for the first two) |
| Switch off or delete a webhook address | – | Yes | Yes | **Yes** | No |
| Edit billing name, GSTIN, address | Yes | Yes | Yes | **Yes** | Yes |
| See plan, payments, invoices | Yes | Yes | Yes | Yes | Yes (owner and admins) |
| Ask for an export | – | – | Yes | Yes | Yes |

`created` and `pending` organizations hold no data, so "read" is empty rather than blocked.

How each path is covered:

| Path | Control | Where |
| --- | --- | --- |
| Browser writes to tables | Write policies call `can_write_account` | Migration 077, one `DO` block that rewrites every non-read policy, with a named exception list; 079 for a cancelled account's revoke and delete |
| Browser changes to `accounts` | Column allow-list (`GRANT UPDATE (…)`) | 077 |
| Browser-callable functions (RPCs) | `assert_account_writable()` added to `redeem_invitation`, `set_member_role`, `replace_flow_nodes` (which `replace_flow_graph` calls first); the two broadcast delivery lease functions ask `can_write_account`. Not added to `remove_account_member`, `leave_account`, `transfer_account_ownership` (safety actions). `dashboard_overview` refuses a cancelled account; the other read functions already check membership. | 077 |
| File uploads, changes, deletes, reads | Storage policies gain `my_account_is_writable()` or `my_account_is_readable()` | 077 |
| Dashboard routes that change or send, and the GETs that call Meta to check or change | `requireWritable(role)` | `src/lib/auth/account.ts` |
| WhatsApp connection check | `GET /api/whatsapp/config` answers from the stored row, without calling Meta, for an account that may not write | `src/app/api/whatsapp/config/route.ts` |
| Template submit and sync | `requireTemplateAdmin()` uses `requireWritable` | `src/lib/whatsapp/template-route-helpers.ts` |
| Reads made with the service role | Refuse a cancelled account | `media/[bucket]/[...path]`, `whatsapp/media/[mediaId]`, `whatsapp/config`, `ai/config` |
| Public API | `requireApiKey` | `src/lib/auth/api-context.ts` |
| Every send | Send gate | Section 10 |
| Automation waits and flow timeouts | The two "what is due" functions return only writable organizations; waits are expired on suspension | 077 |
| Jobs | `claim_jobs` skips non-writable organizations unless the job says otherwise | 091 |
| Incoming messages | The webhook applies the status after it has found the account; engines and outgoing webhooks check again (phase 6 moves this to inbox processing) | `src/app/api/whatsapp/webhook/route.ts`, `src/lib/account-state/load.ts` |
| Live updates | Supabase Realtime applies the same read policies | – |

Since phase 5 every send asks the gate, so a suspension also stops a broadcast that is being delivered: the pass ends and the remaining recipients stay unsent. A running automation or flow asks for the status before each step. A suspended account still records STOP and START. Since migration 089 a browser can read and delete templates but not create or change them; only the server writes them.

One gap stays open until phase 6: if an account is suspended in the middle of a dashboard broadcast, the browser may be unable to record recipients already sent, and a later resume could message them again.

### 5.4 Rules for every new table and function

1. **Tables.** Migration `064_explicit_api_grants.sql` makes every future table readable and writable by logged-in users by default; only RLS stands in the way. So every new table, in the same migration: `ENABLE ROW LEVEL SECURITY`, then `REVOKE ALL … FROM anon, authenticated`, then grant back only what a customer needs.
2. **Functions.** Since migration 076 a new function starts closed to browsers and open to `service_role`. Every new function still ends with `REVOKE ALL ON FUNCTION … FROM PUBLIC, anon, authenticated` and then grants `EXECUTE` to `service_role`, or to `authenticated` only when a browser must call it.
3. **`SECURITY DEFINER` functions** set `search_path = ''` and name every table with its schema.
4. **CI enforces 1 to 3** (17.1), so forgetting is a failed build, not a leak.

## 6. Schema changes

Numbered in the order they ship. The existing convention is a three-digit prefix; 050 and 056 were never used. 077 to 080 are built (phase 2), 081 to 083 (phase 3) 084 to 085 (phase 4), 086 (review fixes) and 087 to 090 (phase 5), so the next free number is 091. The later files are renumbered to match.

| Migration | Ships in work package | Contents |
| --- | --- | --- |
| `075_revoke_leftover_table_privileges.sql` | Done (phase 1) | Removes the table privileges `anon` never needed, and `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` from `authenticated` |
| `076_close_function_access.sql` | Done (phase 1) | No function in `public` runs for `PUBLIC` or `anon` except `peek_invitation`; `authenticated` keeps a named list; new functions start closed; removes the unused write grants on six server-written tables |
| `077_account_state.sql` | 2 | Status, plans, new `accounts` columns, audit log, state functions, write gate |
| `078_same_account_links.sql` | Done (phase 2) | Same-account links and fixes to the write gate |
| `079_cancelled_safety_actions.sql` | Done (phase 2) | A cancelled account's admin can still revoke keys and invitations |
| `080_policy_lock_and_key_hash.sql` | Done (phase 2) | Cancelling with reason `policy` records the lock a payment cannot lift; members cannot read `api_keys.key_hash` |
| `081_platform_admin.sql` | 3 | Platform admins, settings, admin functions |
| `082_platform_admin_fixes.sql` | 3 | Fixes from the review of 081 |
| `083_start_trial_row_lock.sql` | 3 | `start_trial_if_created` reads the status under the account row lock. Built |
| `084_plan_limits.sql` | 4 | Usage tables, limit checks |
| `085_broadcast_header_media.sql` | 4 | `broadcasts.header_media_url`, so a resumed broadcast keeps its header media |
| `086_dashboard_currencies.sql` | R | Dashboard totals per currency. Built |
| `087_send_gate.sql` | 5 | Opt-out columns and lists, `authorize_send`, `set_contact_opt_out`. Built |
| `088_opt_out_message_time.sql` | 5 | STOP and START ordered by the time Meta gives each message. Built |
| `089_template_category_server_only.sql` | 5 | Browsers can no longer create or change templates. Built |
| `090_template_waba.sql` | 5 | Templates record their WhatsApp Business Account. Built |
| `091_jobs_and_inbox.sql` | 6 | Job queue, durable inbox, broadcast changes |
| `092_billing.sql` | 8 | Subscriptions, payments, invoices, manual payment |
| `093_account_deletion.sql` | 9 | Export requests, deletion record |
| `094_whatsapp_embedded_signup.sql` | 11 | Connection method columns |

Money is stored in **paise** (₹1 = 100 paise) as whole numbers.

```mermaid
erDiagram
  plans ||--o{ accounts : "plan_id"
  accounts ||--o{ profiles : "members"
  accounts ||--o| whatsapp_config : "one number"
  accounts ||--|| account_usage : "running totals"
  accounts ||--o{ usage_counters : "per period"
  accounts ||--o{ subscriptions : "has"
  accounts ||--o{ jobs : "work for"
  accounts ||--o{ data_exports : "requests"
  accounts ||--o{ contacts : "owns"
  accounts ||--o{ broadcasts : "owns"
  broadcasts ||--o{ broadcast_recipients : "to"
  platform_admins ||--o{ platform_audit_log : "performs"

  plans {
    text id PK
    int price_monthly_paise
    int max_users
    int max_contacts
    int max_broadcast_recipients
    text broadcast_quota_period
    int max_active_automations
    int storage_mb
    boolean api_access
  }
  accounts {
    uuid id PK
    text slug UK
    account_status_enum status
    text plan_id FK
    timestamptz trial_ends_at
    timestamptz current_period_end
    timestamptz grace_ends_at
    text suspended_reason
    timestamptz delete_after
    jsonb limit_overrides
  }
  account_usage {
    uuid account_id PK
    int contacts_count
    bigint storage_bytes
  }
  usage_counters {
    uuid account_id PK
    text metric PK
    date period_start PK
    bigint value
  }
  subscriptions {
    uuid id PK
    uuid account_id FK
    text slot
    text provider
    text status
    timestamptz current_period_end
  }
  payments {
    uuid id PK
    uuid account_id "no FK"
    uuid subscription_id "no FK"
    int amount_paise
    text reference
  }
  invoices {
    uuid id PK
    uuid account_id "no FK"
    uuid payment_id "no FK"
    text invoice_number UK
    int total_paise
  }
  jobs {
    bigint id PK
    uuid account_id FK
    text kind
    text status
    timestamptz run_at
    timestamptz locked_until
  }
  webhook_inbox {
    bigint id PK
    uuid account_id "no FK"
    text status
    timestamptz locked_until
  }
  platform_admins {
    uuid user_id PK
    text role
  }
  platform_audit_log {
    bigint id PK
    uuid admin_user_id "no FK"
    uuid account_id "no FK"
    text action
  }
  account_deletions {
    uuid account_id PK "no FK"
    text step
  }
  data_exports {
    uuid id PK
    uuid account_id FK
    text status
  }
```

`payments`, `invoices`, `webhook_inbox`, `platform_audit_log` and `account_deletions` are shown without relationship lines on purpose: they hold an organization ID but have no foreign key, so they survive the organization.

### 6.1 Migration 077: account state

**Built.** The files in `supabase/migrations/` are what runs; the SQL below is the design they came from. Where they differ:

- `077_account_state.sql` can run twice (existing accounts are set to `active` only on the first run), and `account_transition` also expires `running` automation waits and records an event on each flow run it ends.
- `078_same_account_links.sql`: a contact note or a deal cannot point at another account's row; a cancelled account reads no notifications; a policy suspension can be recorded on an account already suspended and outlives a cancellation.
- `079_cancelled_safety_actions.sql`: a cancelled account's owner or admin can still revoke an API key and delete an invitation, and for that can see those two tables.
- `080_policy_lock_and_key_hash.sql`: cancelling with reason `policy` records the same lock; members can no longer read `api_keys.key_hash`.

Running 077 again by hand puts back its own `account_transition` and invitation delete policy, so run 078, 079 and 080 after it. Running 078 again needs 080 after it.

```sql
-- 077_account_state.sql

-- ---------- status ----------
CREATE TYPE public.account_status_enum AS ENUM
  ('created', 'pending', 'trial', 'active', 'past_due', 'suspended', 'cancelled');

-- ---------- plans ----------
-- 2147483647 means "no limit".
CREATE TABLE public.plans (
  id                        text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_]{1,30}$'),
  name                      text NOT NULL,
  price_monthly_paise       integer NOT NULL DEFAULT 0 CHECK (price_monthly_paise >= 0),
  price_yearly_paise        integer NOT NULL DEFAULT 0 CHECK (price_yearly_paise >= 0),
  max_users                 integer NOT NULL CHECK (max_users >= 1),
  max_contacts              integer NOT NULL CHECK (max_contacts >= 0),
  max_broadcast_recipients  integer NOT NULL CHECK (max_broadcast_recipients >= 0),
  broadcast_quota_period    text NOT NULL DEFAULT 'month'
                              CHECK (broadcast_quota_period IN ('month', 'lifetime')),
  max_active_automations    integer NOT NULL CHECK (max_active_automations >= 0),
  storage_mb                integer NOT NULL CHECK (storage_mb >= 0),
  api_access                boolean NOT NULL DEFAULT false,
  is_public                 boolean NOT NULL DEFAULT false,
  sort_order                integer NOT NULL DEFAULT 0,
  razorpay_plan_id_monthly  text,
  razorpay_plan_id_yearly   text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.plans FROM anon, authenticated;
GRANT SELECT (id, name, price_monthly_paise, price_yearly_paise, max_users, max_contacts,
              max_broadcast_recipients, broadcast_quota_period, max_active_automations,
              storage_mb, api_access, is_public, sort_order)
  ON TABLE public.plans TO authenticated;
CREATE POLICY plans_select ON public.plans FOR SELECT TO authenticated USING (true);

INSERT INTO public.plans
  (id, name, price_monthly_paise, price_yearly_paise, max_users, max_contacts,
   max_broadcast_recipients, broadcast_quota_period, max_active_automations,
   storage_mb, api_access, is_public, sort_order)
VALUES
  ('internal', 'Internal',      0,       0, 2147483647, 2147483647, 2147483647, 'month',    2147483647, 2147483647, true,  false, 0),
  ('trial',    'Trial',         0,       0,          8,      10000,        100, 'lifetime',         25,       1024, true,  false, 1),
  ('starter',  'Starter',   99900,  999000,          3,       2000,       5000, 'month',             5,       1024, false, true,  2),
  ('growth',   'Growth',   199900, 1999000,          8,      10000,      30000, 'month',            25,       5120, true,  true,  3),
  ('business', 'Business', 449900, 4499000,         20,      50000,     100000, 'month',           100,      25600, true,  true,  4);

-- ---------- accounts: new columns ----------
ALTER TABLE public.accounts
  ADD COLUMN slug               text,
  ADD COLUMN status             public.account_status_enum NOT NULL DEFAULT 'pending',
  ADD COLUMN plan_id            text NOT NULL DEFAULT 'trial' REFERENCES public.plans(id),
  ADD COLUMN trial_days         integer NOT NULL DEFAULT 14 CHECK (trial_days BETWEEN 0 AND 90),
  ADD COLUMN trial_ends_at      timestamptz,
  ADD COLUMN current_period_end timestamptz,
  ADD COLUMN grace_ends_at      timestamptz,
  ADD COLUMN suspended_at       timestamptz,
  ADD COLUMN suspended_reason   text CHECK (suspended_reason IN
                                  ('trial_ended', 'non_payment', 'policy', 'requested')),
  ADD COLUMN cancelled_at       timestamptz,
  ADD COLUMN delete_after       timestamptz,
  ADD COLUMN limit_overrides    jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN features           jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN billing_name       text,
  ADD COLUMN billing_gstin      text CHECK (billing_gstin IS NULL OR
                                  billing_gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  ADD COLUMN billing_address    text,
  ADD COLUMN billing_state_code text CHECK (billing_state_code IS NULL OR
                                  billing_state_code ~ '^[0-9]{2}$'),
  ADD COLUMN billing_email      text,
  ADD COLUMN created_by_admin   uuid;          -- no foreign key on purpose

-- Everything that exists before this migration is yours: keep it working, unlimited.
UPDATE public.accounts SET status = 'active', plan_id = 'internal';

-- slug: filled by a trigger, so the six existing INSERT INTO accounts statements
-- (017, 018, 047, 055, 061) keep working unchanged.
CREATE OR REPLACE FUNCTION public.accounts_fill_slug()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.slug IS NULL OR NEW.slug = '' THEN
    NEW.slug := 'org-' || substr(replace(NEW.id::text, '-', ''), 1, 12);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.accounts_fill_slug() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER accounts_fill_slug
  BEFORE INSERT ON public.accounts
  FOR EACH ROW EXECUTE FUNCTION public.accounts_fill_slug();

UPDATE public.accounts
SET slug = 'org-' || substr(replace(id::text, '-', ''), 1, 12)
WHERE slug IS NULL;

ALTER TABLE public.accounts
  ALTER COLUMN slug SET NOT NULL,
  ADD CONSTRAINT accounts_slug_format
    CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  ADD CONSTRAINT accounts_slug_key UNIQUE (slug);

CREATE INDEX idx_accounts_status ON public.accounts (status);

-- Browsers may change only these columns of their own organization.
-- This replaces "any column the policy allows" with an allow-list.
REVOKE INSERT, UPDATE, DELETE ON TABLE public.accounts FROM anon, authenticated;
GRANT UPDATE (name, default_currency, reply_target_minutes,
              billing_name, billing_gstin, billing_address,
              billing_state_code, billing_email)
  ON TABLE public.accounts TO authenticated;

-- ---------- audit log (created here because state changes write to it) ----------
CREATE TABLE public.platform_audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor         text NOT NULL,            -- 'system', 'razorpay', 'owner', 'admin'
  admin_user_id uuid,                     -- no foreign key: the row outlives the admin
  account_id    uuid,                     -- no foreign key: the row outlives the organization
  action        text NOT NULL,            -- 'org.create', 'org.status', 'payment.record', ...
  details       jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_platform_audit_account ON public.platform_audit_log (account_id, created_at DESC);
CREATE INDEX idx_platform_audit_action  ON public.platform_audit_log (action, created_at DESC);

ALTER TABLE public.platform_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_audit_log FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.reject_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION '% rows cannot be changed or deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
REVOKE ALL ON FUNCTION public.reject_change() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER platform_audit_log_no_change
  BEFORE UPDATE OR DELETE ON public.platform_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.reject_change();
CREATE TRIGGER platform_audit_log_no_truncate
  BEFORE TRUNCATE ON public.platform_audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_change();

-- ---------- the three membership functions ----------
-- Today's is_account_member, under a name that says what it does.
CREATE OR REPLACE FUNCTION public.is_account_member_any_state(
  target_account_id uuid,
  min_role public.account_role_enum DEFAULT 'viewer'
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = (SELECT auth.uid())
      AND p.account_id = target_account_id
      AND CASE p.account_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
          >=
          CASE min_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
  );
$$;

-- Same signature as before, so no read policy changes. A cancelled organization
-- is no longer readable.
CREATE OR REPLACE FUNCTION public.is_account_member(
  target_account_id uuid,
  min_role public.account_role_enum DEFAULT 'viewer'
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.is_account_member_any_state(target_account_id, min_role)
     AND EXISTS (
       SELECT 1 FROM public.accounts a
       WHERE a.id = target_account_id AND a.status <> 'cancelled'
     );
$$;

-- For write policies only. The default role is 'viewer' so that the mechanical
-- rewrite below never changes which role a policy asks for.
CREATE OR REPLACE FUNCTION public.can_write_account(
  target_account_id uuid,
  min_role public.account_role_enum DEFAULT 'viewer'
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.is_account_member_any_state(target_account_id, min_role)
     AND EXISTS (
       SELECT 1 FROM public.accounts a
       WHERE a.id = target_account_id
         AND a.status IN ('trial', 'active', 'past_due')
     );
$$;

-- One user belongs to one organization, so storage policies can ask about "mine".
CREATE OR REPLACE FUNCTION public.my_account_is_writable()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    JOIN public.accounts a ON a.id = p.account_id
    WHERE p.user_id = (SELECT auth.uid())
      AND a.status IN ('trial', 'active', 'past_due')
  );
$$;

CREATE OR REPLACE FUNCTION public.my_account_is_readable()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    JOIN public.accounts a ON a.id = p.account_id
    WHERE p.user_id = (SELECT auth.uid())
      AND a.status <> 'cancelled'
  );
$$;

-- For use inside browser-callable functions.
CREATE OR REPLACE FUNCTION public.assert_account_writable(p_account_id uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = p_account_id AND a.status IN ('trial', 'active', 'past_due')
  ) THEN
    RAISE EXCEPTION 'account_not_writable' USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.is_account_member_any_state(uuid, public.account_role_enum) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_account_member(uuid, public.account_role_enum)           FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_write_account(uuid, public.account_role_enum)           FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.my_account_is_writable()                                    FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.my_account_is_readable()                                    FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.assert_account_writable(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_account_member_any_state(uuid, public.account_role_enum) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_account_member(uuid, public.account_role_enum)           TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_write_account(uuid, public.account_role_enum)           TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_is_writable()                                    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_is_readable()                                    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_account_writable(uuid) TO service_role;

-- ---------- policies that must work in every status ----------
DROP POLICY accounts_select ON public.accounts;
DROP POLICY accounts_update ON public.accounts;
CREATE POLICY accounts_select ON public.accounts FOR SELECT
  USING (public.is_account_member_any_state(id));
CREATE POLICY accounts_update ON public.accounts FOR UPDATE
  USING (public.is_account_member_any_state(id, 'admin'))
  WITH CHECK (public.is_account_member_any_state(id, 'admin'));

-- Invitations: creating needs a writable organization; deleting does not.
-- (UPDATE was already revoked from browsers in migration 073.)
DROP POLICY account_invitations_modify ON public.account_invitations;
CREATE POLICY account_invitations_insert ON public.account_invitations FOR INSERT
  WITH CHECK (public.can_write_account(account_id, 'admin'));
CREATE POLICY account_invitations_delete ON public.account_invitations FOR DELETE
  USING (public.is_account_member(account_id, 'admin'));

-- ---------- every other write policy: is_account_member -> can_write_account ----------
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'public'
      AND cmd <> 'SELECT'
      AND (coalesce(qual, '') LIKE '%is_account_member(%'
           OR coalesce(with_check, '') LIKE '%is_account_member(%')
      -- Safety actions that stay allowed while suspended:
      AND (tablename, policyname) NOT IN (
        ('api_keys', 'api_keys_update'),
        ('api_keys', 'api_keys_delete'),
        ('webhook_endpoints', 'webhook_endpoints_update'),
        ('webhook_endpoints', 'webhook_endpoints_delete'),
        ('account_invitations', 'account_invitations_delete')
      )
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON %I.%I %s %s',
      r.policyname, r.schemaname, r.tablename,
      CASE WHEN r.qual IS NOT NULL
           THEN 'USING (' || replace(r.qual, 'is_account_member(', 'can_write_account(') || ')'
           ELSE '' END,
      CASE WHEN r.with_check IS NOT NULL
           THEN 'WITH CHECK (' || replace(r.with_check, 'is_account_member(', 'can_write_account(') || ')'
           ELSE '' END
    );
  END LOOP;
END;
$$;
```

Notes on the block above:

- `is_account_member_any_state(` does not contain the text `is_account_member(`, so the three policies created just before the loop are not touched by it.
- Some tables have a `FOR ALL` policy next to a separate read policy (for example `contact_tags_modify` and `contact_tags_select`). Rewriting the `FOR ALL` one is safe: Postgres allows a read when **any** policy allows it, and the read policy still does.
- The CI check in 17.1 lists every non-read policy afterwards and fails if one still calls `is_account_member` outside the exception list. That catches a policy this loop missed and any policy a later migration adds.

The rest of migration 077:

> The `account_transition` body below is older than the deployed one. Start any change from `supabase/migrations/080_policy_lock_and_key_hash.sql`, or the `policy` lock on cancellation is lost.

```sql
-- ---------- storage: six write policies and two read policies ----------
-- Each policy is dropped and created again with its existing text from 043 and 055
-- plus one line. Shown for one write policy and one read policy; the other five
-- write policies ("Members can update chat media", "Members can delete chat media",
-- and the three "flow media" ones) and "Members can read flow media" follow the
-- same pattern.
DROP POLICY IF EXISTS "Members can upload chat media" ON storage.objects;
CREATE POLICY "Members can upload chat media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'chat-media'
    AND public.my_account_is_writable()                         -- added
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can read chat media" ON storage.objects;
CREATE POLICY "Members can read chat media"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'chat-media'
    AND public.my_account_is_readable()                         -- added
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

-- ---------- the only way a status changes ----------
CREATE OR REPLACE FUNCTION public.account_transition(
  p_account_id    uuid,
  p_to            public.account_status_enum,
  p_actor         text,                      -- 'system', 'razorpay', 'owner', 'admin'
  p_reason        text  DEFAULT NULL,
  p_admin_user_id uuid  DEFAULT NULL,
  p_details       jsonb DEFAULT '{}'::jsonb
) RETURNS public.account_status_enum
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v public.accounts%ROWTYPE;
BEGIN
  SELECT * INTO v FROM public.accounts WHERE id = p_account_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v.status = p_to THEN
    -- Repeated events change nothing, except that an admin may record that an
    -- account already suspended also broke the rules (078).
    IF p_to = 'suspended' AND p_reason = 'policy' AND p_admin_user_id IS NOT NULL
       AND v.suspended_reason IS DISTINCT FROM 'policy' THEN
      UPDATE public.accounts SET suspended_reason = 'policy' WHERE id = p_account_id;
      INSERT INTO public.platform_audit_log (actor, admin_user_id, account_id, action, details)
      VALUES (p_actor, p_admin_user_id, p_account_id, 'org.status',
              p_details || jsonb_build_object('from', v.status, 'to', p_to, 'reason', p_reason));
    END IF;
    RETURN v.status;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('created',   'trial'),     ('created',   'active'),   ('created',  'suspended'),
      ('pending',   'trial'),     ('pending',   'active'),   ('pending',  'suspended'),
      ('trial',     'active'),    ('trial',     'suspended'), ('trial',   'cancelled'),
      ('active',    'past_due'),  ('active',    'suspended'), ('active',  'cancelled'),
      ('past_due',  'active'),    ('past_due',  'suspended'), ('past_due','cancelled'),
      ('suspended', 'active'),    ('suspended', 'trial'),     ('suspended','cancelled'),
      ('cancelled', 'active'),    ('cancelled', 'suspended')
    ) AS allowed(from_status, to_status)
    WHERE allowed.from_status = v.status::text AND allowed.to_status = p_to::text
  ) THEN
    RAISE EXCEPTION 'invalid_transition: % to %', v.status, p_to
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- A payment must not lift a suspension you imposed for breaking the rules. The
  -- reason outlives a cancellation, so this asks in every status (078).
  IF v.suspended_reason = 'policy' AND p_admin_user_id IS NULL THEN
    RAISE EXCEPTION 'policy_suspension_needs_admin' USING ERRCODE = 'insufficient_privilege';
  END IF;

  UPDATE public.accounts SET
    status = p_to,
    trial_ends_at = CASE
      WHEN p_to = 'trial' AND (trial_ends_at IS NULL OR trial_ends_at < now())
        THEN now() + make_interval(days => trial_days)
      ELSE trial_ends_at END,
    grace_ends_at = CASE
      WHEN p_to = 'past_due' THEN now() + interval '7 days'
      WHEN p_to IN ('active', 'trial') THEN NULL
      ELSE grace_ends_at END,
    suspended_at = CASE
      WHEN p_to = 'suspended' THEN now()
      WHEN p_to IN ('active', 'trial') THEN NULL
      ELSE suspended_at END,
    suspended_reason = CASE
      WHEN p_to = 'suspended' AND suspended_reason = 'policy' THEN suspended_reason
      WHEN p_to = 'suspended' THEN coalesce(p_reason, 'non_payment')
      WHEN p_to IN ('active', 'trial') THEN NULL
      ELSE suspended_reason END,
    cancelled_at = CASE
      WHEN p_to = 'cancelled' THEN now()
      WHEN p_to = 'active' THEN NULL
      ELSE cancelled_at END,
    delete_after = CASE
      WHEN p_to = 'cancelled' THEN now() + interval '30 days'
      WHEN p_to = 'active' THEN NULL
      ELSE delete_after END
  WHERE id = p_account_id;

  -- Nothing that was waiting may fire late, after the customer pays again.
  IF p_to IN ('suspended', 'cancelled') THEN
    UPDATE public.automation_pending_executions
    SET status = 'expired'
    WHERE account_id = p_account_id AND status IN ('pending', 'awaiting_reply');

    UPDATE public.flow_runs
    SET status = 'timed_out', ended_at = now(), end_reason = 'account_' || p_to::text
    WHERE account_id = p_account_id AND status = 'active';

    -- A broadcast in progress stops. Its unsent recipients stay 'pending', so the
    -- customer can choose to resume it after paying; it never restarts by itself.
    UPDATE public.broadcasts
    SET status = 'failed'
    WHERE account_id = p_account_id AND status IN ('scheduled', 'sending');
  END IF;

  INSERT INTO public.platform_audit_log (actor, admin_user_id, account_id, action, details)
  VALUES (p_actor, p_admin_user_id, p_account_id, 'org.status',
          p_details || jsonb_build_object('from', v.status, 'to', p_to, 'reason', p_reason));

  RETURN p_to;
END;
$$;
REVOKE ALL ON FUNCTION public.account_transition(uuid, public.account_status_enum, text, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_transition(uuid, public.account_status_enum, text, text, uuid, jsonb)
  TO service_role;

-- The owner's first visit starts the trial. Browser-callable; acts only on the
-- caller's own organization, only for its owner, only from 'created'.
CREATE OR REPLACE FUNCTION public.start_trial_if_created()
RETURNS public.account_status_enum
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
  v_status public.account_status_enum;
BEGIN
  SELECT a.id, a.status INTO v_account_id, v_status
  FROM public.profiles p
  JOIN public.accounts a ON a.id = p.account_id
  WHERE p.user_id = (SELECT auth.uid()) AND p.account_role = 'owner';

  IF v_account_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_status <> 'created' THEN
    RETURN v_status;
  END IF;
  RETURN public.account_transition(v_account_id, 'trial', 'owner', 'first_login');
END;
$$;
REVOKE ALL ON FUNCTION public.start_trial_if_created() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_trial_if_created() TO authenticated;

-- ---------- timers must skip organizations that may not send ----------
CREATE OR REPLACE FUNCTION public.claimable_automation_executions(
  p_now timestamptz,
  p_total_limit integer,
  p_per_account_limit integer
)
RETURNS SETOF public.automation_pending_executions
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH ranked AS (
    SELECT pe.id,
      row_number() OVER (PARTITION BY pe.account_id ORDER BY pe.run_at, pe.id) AS rn
    FROM public.automation_pending_executions pe
    JOIN public.accounts a ON a.id = pe.account_id
    WHERE pe.status = 'pending'
      AND pe.run_at <= p_now
      AND a.status IN ('trial', 'active', 'past_due')              -- added
  )
  SELECT pe.*
  FROM public.automation_pending_executions pe
  JOIN ranked r ON r.id = pe.id
  WHERE r.rn <= greatest(p_per_account_limit, 1)
  ORDER BY r.rn, pe.run_at, pe.id
  LIMIT greatest(p_total_limit, 0);
$$;
REVOKE ALL ON FUNCTION public.claimable_automation_executions(timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claimable_automation_executions(timestamptz, integer, integer)
  TO service_role;

-- list_timed_out_flow_runs (058): the same change. Copy its body and add
--   JOIN public.accounts a ON a.id = r.account_id
--   ... AND a.status IN ('trial', 'active', 'past_due')

-- ---------- browser-callable functions that write ----------
-- Re-create each with one added line after it has resolved the organization:
--   PERFORM public.assert_account_writable(<the organization id>);
-- redeem_invitation (055): on v_inv.account_id, the organization being joined
-- set_member_role (047): on v_caller_account_id
-- replace_flow_graph, replace_flow_nodes (058): on the flow's account_id
-- acquire_broadcast_delivery_lease, renew_broadcast_delivery_lease (058):
--   replace is_account_member(b.account_id, 'agent') with can_write_account(b.account_id, 'agent')
-- Not changed: remove_account_member, leave_account, transfer_account_ownership.
```

`handle_new_user` is left as it is. With the slug trigger above it no longer fails, a new sign-up lands in `pending` on the `trial` plan by the column defaults, and the admin "create organization" function (6.2) checks the result rather than trusting it.

### 6.2 Migration 081: platform admin

**Built.** The SQL below is the plan. The current functions and grants are those of `081_platform_admin.sql` together with `082_platform_admin_fixes.sql`; start any change from them. 082 replaced `admin_provision_account` (the login must own the new organization alone, else `owner_in_other_account`), `discard_empty_pending_account` (false for a login that has signed in, belongs to another organization or does not exist) and `admin_update_account` (`limit_overrides` and `features` must be objects), and left `service_role` only `SELECT` and `INSERT` on `platform_audit_log` and only `SELECT` on `plans`. Running 064, 077 or 081 again by hand needs 082 after it.

```sql
-- 081_platform_admin.sql

CREATE TABLE public.platform_admins (
  user_id     uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
  email       text NOT NULL,
  role        text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'support')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_admins FROM anon, authenticated;

-- One row of settings for the whole service.
CREATE TABLE public.platform_settings (
  id                boolean PRIMARY KEY DEFAULT true CHECK (id),
  seller_name       text NOT NULL DEFAULT '',
  seller_address    text NOT NULL DEFAULT '',
  seller_state_code text CHECK (seller_state_code IS NULL OR seller_state_code ~ '^[0-9]{2}$'),
  gst_registered    boolean NOT NULL DEFAULT false,
  seller_gstin      text,
  gst_rate_bp       integer NOT NULL DEFAULT 1800 CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  sac_code          text,
  invoice_prefix    text NOT NULL DEFAULT 'FG',
  support_email     text,
  new_orgs_paused   boolean NOT NULL DEFAULT false,   -- the customer ceiling switch, section 19
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT gst_registered OR seller_gstin IS NOT NULL)
);
INSERT INTO public.platform_settings (id) VALUES (true);
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_settings FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.assert_platform_admin(p_admin_user_id uuid, p_need_owner boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_admins pa
    WHERE pa.user_id = p_admin_user_id
      AND pa.disabled_at IS NULL
      AND (NOT p_need_owner OR pa.role = 'owner')
  ) THEN
    RAISE EXCEPTION 'not_platform_admin' USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_platform_admin(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_platform_admin(uuid, boolean) TO service_role;

-- Turn a freshly created login into a customer organization.
-- The route creates the login first; this function does everything else and the
-- audit row in ONE transaction. If it raises, the route deletes the login again.
CREATE OR REPLACE FUNCTION public.admin_provision_account(
  p_admin_user_id uuid,
  p_owner_user_id uuid,
  p_owner_name    text,
  p_owner_email   text,
  p_name          text,
  p_slug          text,
  p_plan_id       text,
  p_trial_days    integer,
  p_ip            inet,
  p_user_agent    text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
  v_status public.account_status_enum;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  IF (SELECT new_orgs_paused FROM public.platform_settings) THEN
    RAISE EXCEPTION 'new_orgs_paused' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_slug IN ('app', 'admin', 'api', 'www', 'mail', 'status', 'help', 'support',
                'billing', 'login', 'signup', 'static', 'cdn', 'staging') THEN
    RAISE EXCEPTION 'slug_reserved' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_owner_user_id) THEN
    RAISE EXCEPTION 'owner_is_platform_admin' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The sign-up trigger should have made the organization. It hides its own
  -- errors, so look, and repair if it did not.
  SELECT a.id, a.status INTO v_account_id, v_status
  FROM public.accounts a WHERE a.owner_user_id = p_owner_user_id
  FOR NO KEY UPDATE;

  IF v_account_id IS NULL THEN
    INSERT INTO public.accounts (name, owner_user_id)
    VALUES (p_name, p_owner_user_id)
    RETURNING id, status INTO v_account_id, v_status;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE user_id = p_owner_user_id) THEN
    INSERT INTO public.profiles (user_id, full_name, email, account_id, account_role)
    VALUES (p_owner_user_id, coalesce(p_owner_name, ''), p_owner_email, v_account_id, 'owner');
  END IF;

  IF v_status <> 'pending' THEN
    RAISE EXCEPTION 'account_already_provisioned' USING ERRCODE = 'unique_violation';
  END IF;

  UPDATE public.accounts
  SET name = p_name, slug = p_slug, plan_id = p_plan_id,
      trial_days = p_trial_days, status = 'created',
      created_by_admin = p_admin_user_id, billing_email = p_owner_email
  WHERE id = v_account_id;                 -- slug uniqueness and format are checked by constraints

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, account_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, v_account_id, 'org.create',
          jsonb_build_object('name', p_name, 'slug', p_slug, 'plan_id', p_plan_id,
                             'trial_days', p_trial_days, 'owner_email', p_owner_email),
          p_ip, p_user_agent);

  RETURN v_account_id;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_provision_account(uuid, uuid, text, text, text, text, text, integer, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_provision_account(uuid, uuid, text, text, text, text, text, integer, inet, text)
  TO service_role;

-- Undo for a creation that failed half-way, and for sign-ups that were never
-- confirmed. The login cannot be deleted while its organization row exists
-- (accounts.owner_user_id is ON DELETE RESTRICT), so this removes the organization
-- first, and only if it is provably unused. Returns true when the login may now
-- be deleted.
CREATE OR REPLACE FUNCTION public.discard_empty_pending_account(p_owner_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_owner_user_id) THEN
    RETURN false;
  END IF;

  SELECT a.id INTO v_account_id
  FROM public.accounts a
  WHERE a.owner_user_id = p_owner_user_id
  FOR UPDATE;

  IF v_account_id IS NULL THEN
    RETURN true;                              -- nothing in the way
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = v_account_id AND status = 'pending')
     OR EXISTS (SELECT 1 FROM public.profiles
                WHERE account_id = v_account_id AND user_id <> p_owner_user_id)
     OR EXISTS (SELECT 1 FROM public.contacts WHERE account_id = v_account_id)
     OR EXISTS (SELECT 1 FROM public.whatsapp_config WHERE account_id = v_account_id)
  THEN
    RETURN false;                             -- in use: leave everything alone
  END IF;

  DELETE FROM public.accounts WHERE id = v_account_id;   -- cascades to the profile
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.discard_empty_pending_account(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.discard_empty_pending_account(uuid) TO service_role;

-- Status change by an admin: the change and the audit row share a transaction
-- because account_transition writes the audit row itself.
CREATE OR REPLACE FUNCTION public.admin_set_account_status(
  p_admin_user_id uuid,
  p_account_id    uuid,
  p_to            public.account_status_enum,
  p_reason        text,
  p_ip            inet,
  p_user_agent    text
) RETURNS public.account_status_enum
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);
  IF EXISTS (
    SELECT 1 FROM public.accounts a
    JOIN public.platform_admins pa ON pa.user_id = a.owner_user_id
    WHERE a.id = p_account_id
  ) THEN
    RAISE EXCEPTION 'account_belongs_to_platform_admin' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN public.account_transition(
    p_account_id, p_to, 'admin', p_reason, p_admin_user_id,
    jsonb_build_object('ip', p_ip, 'user_agent', p_user_agent));
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_account_status(uuid, uuid, public.account_status_enum, text, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_account_status(uuid, uuid, public.account_status_enum, text, inet, text)
  TO service_role;

-- Change plan, trial end, overrides, features, name or slug. p_patch may hold
-- only these keys; anything else is rejected.
CREATE OR REPLACE FUNCTION public.admin_update_account(
  p_admin_user_id uuid,
  p_account_id    uuid,
  p_patch         jsonb,
  p_ip            inet,
  p_user_agent    text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_before jsonb;
  v_bad text;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  SELECT k INTO v_bad FROM jsonb_object_keys(p_patch) AS k
  WHERE k NOT IN ('name', 'slug', 'plan_id', 'trial_ends_at', 'limit_overrides', 'features')
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'field_not_allowed: %', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT jsonb_build_object('name', name, 'slug', slug, 'plan_id', plan_id,
           'trial_ends_at', trial_ends_at, 'limit_overrides', limit_overrides, 'features', features)
    INTO v_before
  FROM public.accounts WHERE id = p_account_id FOR NO KEY UPDATE;
  IF v_before IS NULL THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  UPDATE public.accounts SET
    name            = coalesce(p_patch->>'name', name),
    slug            = coalesce(p_patch->>'slug', slug),
    plan_id         = coalesce(p_patch->>'plan_id', plan_id),
    trial_ends_at   = CASE WHEN p_patch ? 'trial_ends_at'
                           THEN (p_patch->>'trial_ends_at')::timestamptz ELSE trial_ends_at END,
    limit_overrides = coalesce(p_patch->'limit_overrides', limit_overrides),
    features        = coalesce(p_patch->'features', features)
  WHERE id = p_account_id;

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, account_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, p_account_id, 'org.update',
          jsonb_build_object('before', v_before, 'patch', p_patch), p_ip, p_user_agent);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_update_account(uuid, uuid, jsonb, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_account(uuid, uuid, jsonb, inet, text)
  TO service_role;
```

Every other admin action that changes something (`admin_update_plan`, `record_manual_payment` in 6.7, `admin_request_export` and `admin_schedule_deletion` in 6.8) follows the same shape: check the admin, do the change, insert the audit row, all inside one function.

### 6.3 Migration 084: plan limits

Design rules:

- A **race** is two requests arriving together, both seeing "one slot left" and both taking it. Every check below either changes a counter and tests the limit in one statement, or takes a row lock first.
- Counters are used only where counting would be slow (contacts, up to 50,000 rows). Seats and automations are small numbers, so they are counted under a lock. A count cannot drift; a counter can, so a nightly job recomputes `contacts_count`.

```sql
-- 084_plan_limits.sql

-- ---------- one usage row per organization, however the organization arises ----------
CREATE TABLE public.account_usage (
  account_id         uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  contacts_count     integer NOT NULL DEFAULT 0 CHECK (contacts_count >= 0),
  storage_bytes      bigint  NOT NULL DEFAULT 0 CHECK (storage_bytes >= 0),
  storage_checked_at timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.account_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.account_usage FROM anon, authenticated;
GRANT SELECT ON TABLE public.account_usage TO authenticated;
CREATE POLICY account_usage_select ON public.account_usage FOR SELECT
  USING (public.is_account_member_any_state(account_id));

CREATE OR REPLACE FUNCTION public.accounts_create_usage_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.account_usage (account_id) VALUES (NEW.id)
  ON CONFLICT (account_id) DO NOTHING;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.accounts_create_usage_row() FROM PUBLIC, anon, authenticated;

-- Fires for handle_new_user, remove_account_member, leave_account,
-- admin_provision_account and anything written later.
CREATE TRIGGER accounts_create_usage_row
  AFTER INSERT ON public.accounts
  FOR EACH ROW EXECUTE FUNCTION public.accounts_create_usage_row();

-- ---------- counters that reset (or never reset) ----------
CREATE TABLE public.usage_counters (
  account_id   uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  metric       text NOT NULL CHECK (metric IN ('broadcast_recipients', 'messages_sent')),
  period_start date NOT NULL,          -- first day of the month in India time,
                                       -- or 2000-01-01 for a 'lifetime' quota
  value        bigint NOT NULL DEFAULT 0 CHECK (value >= 0),
  PRIMARY KEY (account_id, metric, period_start)
);
ALTER TABLE public.usage_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.usage_counters FROM anon, authenticated;
GRANT SELECT ON TABLE public.usage_counters TO authenticated;
CREATE POLICY usage_counters_select ON public.usage_counters FOR SELECT
  USING (public.is_account_member_any_state(account_id));

-- ---------- the effective limit: override first, then the plan ----------
CREATE OR REPLACE FUNCTION public.account_limit(p_account_id uuid, p_key text)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    (a.limit_overrides ->> p_key)::bigint,
    CASE p_key
      WHEN 'max_users'                THEN p.max_users
      WHEN 'max_contacts'             THEN p.max_contacts
      WHEN 'max_broadcast_recipients' THEN p.max_broadcast_recipients
      WHEN 'max_active_automations'   THEN p.max_active_automations
      WHEN 'storage_mb'               THEN p.storage_mb
    END::bigint)
  FROM public.accounts a
  JOIN public.plans p ON p.id = a.plan_id
  WHERE a.id = p_account_id;
$$;
REVOKE ALL ON FUNCTION public.account_limit(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_limit(uuid, text) TO service_role;

-- ---------- contacts ----------
-- 'inbound' = created because a person messaged the business. Never refused.
ALTER TABLE public.contacts
  ADD COLUMN created_via text NOT NULL DEFAULT 'app'
    CHECK (created_via IN ('app', 'import', 'api', 'inbound'));

-- A browser can never claim the exemption.
CREATE OR REPLACE FUNCTION public.contacts_stamp_created_via()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'authenticated' AND NEW.created_via = 'inbound' THEN
    NEW.created_via := 'app';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_stamp_created_via() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER contacts_stamp_created_via
  BEFORE INSERT ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_stamp_created_via();

-- One check per statement: a 5,000-row import is one counter update, not 5,000.
CREATE OR REPLACE FUNCTION public.contacts_count_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT n.account_id,
           count(*) AS total,
           count(*) FILTER (WHERE n.created_via <> 'inbound') AS limited
    FROM new_rows n
    GROUP BY n.account_id
    ORDER BY n.account_id                      -- fixed lock order
  LOOP
    INSERT INTO public.account_usage (account_id) VALUES (r.account_id)
    ON CONFLICT (account_id) DO NOTHING;

    -- The row lock taken by this UPDATE makes simultaneous inserts wait in line.
    UPDATE public.account_usage u
    SET contacts_count = u.contacts_count + r.total, updated_at = now()
    WHERE u.account_id = r.account_id
      AND (r.limited = 0
           OR u.contacts_count + r.total <= public.account_limit(r.account_id, 'max_contacts'));

    IF NOT FOUND THEN
      RAISE EXCEPTION 'plan_limit_contacts'
        USING ERRCODE = 'check_violation', HINT = 'plan_limit_contacts';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_count_insert() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.contacts_count_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.account_usage u
  SET contacts_count = greatest(u.contacts_count - d.total, 0), updated_at = now()
  FROM (SELECT o.account_id, count(*) AS total FROM old_rows o GROUP BY o.account_id) d
  WHERE u.account_id = d.account_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_count_delete() FROM PUBLIC, anon, authenticated;

LOCK TABLE public.contacts IN SHARE ROW EXCLUSIVE MODE;   -- no contact changes while we count

INSERT INTO public.account_usage (account_id, contacts_count)
SELECT a.id, (SELECT count(*) FROM public.contacts c WHERE c.account_id = a.id)
FROM public.accounts a
ON CONFLICT (account_id) DO UPDATE SET contacts_count = EXCLUDED.contacts_count;

CREATE TRIGGER contacts_count_insert
  AFTER INSERT ON public.contacts
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.contacts_count_insert();
CREATE TRIGGER contacts_count_delete
  AFTER DELETE ON public.contacts
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.contacts_count_delete();

-- ---------- seats: lock, then count. No counter to keep in step. ----------
CREATE OR REPLACE FUNCTION public.enforce_member_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_others integer;
BEGIN
  IF NEW.account_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id THEN
    RETURN NEW;
  END IF;

  -- Two people joining the same organization at once queue up here.
  PERFORM 1 FROM public.accounts WHERE id = NEW.account_id FOR NO KEY UPDATE;

  SELECT count(*) INTO v_others
  FROM public.profiles
  WHERE account_id = NEW.account_id AND user_id <> NEW.user_id;

  -- The first member (the owner of a new or personal organization) always fits.
  -- This is what keeps sign-up, removal and leaving working: each of those
  -- puts one person into an empty organization.
  IF v_others = 0 THEN
    RETURN NEW;
  END IF;

  IF v_others + 1 > public.account_limit(NEW.account_id, 'max_users') THEN
    RAISE EXCEPTION 'plan_limit_users'
      USING ERRCODE = 'check_violation', HINT = 'plan_limit_users';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_member_limit() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER enforce_member_limit
  BEFORE INSERT OR UPDATE OF account_id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_member_limit();

-- ---------- active automations plus active flows: lock, then count ----------
CREATE OR REPLACE FUNCTION public.enforce_active_automation_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_active integer;
BEGIN
  PERFORM 1 FROM public.accounts WHERE id = NEW.account_id FOR NO KEY UPDATE;

  SELECT (SELECT count(*) FROM public.automations
          WHERE account_id = NEW.account_id AND is_active
            AND NOT (TG_TABLE_NAME = 'automations' AND id = NEW.id))
       + (SELECT count(*) FROM public.flows
          WHERE account_id = NEW.account_id AND status = 'active'
            AND NOT (TG_TABLE_NAME = 'flows' AND id = NEW.id))
    INTO v_active;

  IF v_active + 1 > public.account_limit(NEW.account_id, 'max_active_automations') THEN
    RAISE EXCEPTION 'plan_limit_automations'
      USING ERRCODE = 'check_violation', HINT = 'plan_limit_automations';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_active_automation_limit() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER automations_limit_insert
  BEFORE INSERT ON public.automations
  FOR EACH ROW WHEN (NEW.is_active)
  EXECUTE FUNCTION public.enforce_active_automation_limit();
CREATE TRIGGER automations_limit_update
  BEFORE UPDATE OF is_active ON public.automations
  FOR EACH ROW WHEN (NEW.is_active AND NOT OLD.is_active)
  EXECUTE FUNCTION public.enforce_active_automation_limit();
CREATE TRIGGER flows_limit_insert
  BEFORE INSERT ON public.flows
  FOR EACH ROW WHEN (NEW.status = 'active')
  EXECUTE FUNCTION public.enforce_active_automation_limit();
CREATE TRIGGER flows_limit_update
  BEFORE UPDATE OF status ON public.flows
  FOR EACH ROW WHEN (NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active')
  EXECUTE FUNCTION public.enforce_active_automation_limit();

-- ---------- storage ----------
-- storage_bytes is summed nightly by the worker, so this is up to a day old.
CREATE OR REPLACE FUNCTION public.my_account_has_storage_room()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN public.account_usage u ON u.account_id = p.account_id
    WHERE p.user_id = (SELECT auth.uid())
      AND u.storage_bytes < public.account_limit(p.account_id, 'storage_mb') * 1048576
  );
$$;
REVOKE ALL ON FUNCTION public.my_account_has_storage_room() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_account_has_storage_room() TO authenticated, service_role;
-- Then re-create the two upload policies ("Members can upload chat media",
-- "Members can upload flow media") with one more line:
--     AND public.my_account_has_storage_room()

-- ---------- broadcast quota ----------
-- Returns the new total, or NULL when the limit would be passed.
CREATE OR REPLACE FUNCTION public.reserve_quota(p_account_id uuid, p_n integer)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit  bigint;
  v_period date;
  v_new    bigint;
BEGIN
  IF p_n IS NULL OR p_n <= 0 THEN
    RAISE EXCEPTION 'p_n must be positive' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT public.account_limit(a.id, 'max_broadcast_recipients'),
         CASE WHEN p.broadcast_quota_period = 'lifetime'
              THEN DATE '2000-01-01'
              ELSE date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date
         END
    INTO v_limit, v_period
  FROM public.accounts a
  JOIN public.plans p ON p.id = a.plan_id
  WHERE a.id = p_account_id;

  IF v_limit IS NULL OR p_n > v_limit THEN
    RETURN NULL;
  END IF;

  -- Check and take in one statement. A fresh row is always within the limit
  -- because of the test just above; an existing row is updated only if it stays
  -- within the limit.
  INSERT INTO public.usage_counters AS u (account_id, metric, period_start, value)
  VALUES (p_account_id, 'broadcast_recipients', v_period, p_n)
  ON CONFLICT (account_id, metric, period_start)
  DO UPDATE SET value = u.value + EXCLUDED.value
  WHERE u.value + EXCLUDED.value <= v_limit
  RETURNING u.value INTO v_new;

  RETURN v_new;          -- NULL when the DO UPDATE was skipped
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_quota(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_quota(uuid, integer) TO service_role;

-- Give back recipients that never reached Meta.
CREATE OR REPLACE FUNCTION public.release_quota(p_account_id uuid, p_period_start date, p_n integer)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.usage_counters
  SET value = greatest(value - greatest(p_n, 0), 0)
  WHERE account_id = p_account_id
    AND metric = 'broadcast_recipients'
    AND period_start = p_period_start;
$$;
REVOKE ALL ON FUNCTION public.release_quota(uuid, date, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_quota(uuid, date, integer) TO service_role;
```

How each limit behaves:

| Limit | Counted as | Enforced by | Race prevented by | Error code |
| --- | --- | --- | --- | --- |
| Contacts | `account_usage.contacts_count` | Statement trigger on `contacts`, for every path. Inserts the server marks `created_via = 'inbound'` (the webhook only) are counted but never refused. | Conditional `UPDATE` on the usage row | `plan_limit_contacts` |
| Users | Profiles in the organization | Row trigger on `profiles` whenever `account_id` is set or changed, so it also covers `redeem_invitation` | Row lock on the organization | `plan_limit_users` |
| Active automations plus flows | Rows that are active | Row triggers when a row becomes active | Row lock on the organization | `plan_limit_automations` |
| Broadcast recipients | `usage_counters`, per month in India time, or once ever on the trial | Every broadcast path reserves for all its recipients before sending. `authorize_send` takes one unit for a single template that is Marketing or of unknown category. Both use `reserve_quota()` | One `INSERT … ON CONFLICT DO UPDATE … WHERE` | `plan_limit_broadcast_recipients` |
| Storage | `account_usage.storage_bytes`, summed nightly | Upload policies and the media upload route. Incoming customer media is always stored. | Not exact: up to a day of overshoot | `plan_limit_storage` |
| API and webhooks | `plans.api_access` | `requireApiKey()` and the key-creation route | Not a counter | `plan_feature_api` |

Behaviour rules:

- A refused action returns its code so the screen can say "You have reached 2,000 contacts on Starter."
- Settings → Billing shows a bar per limit and warns at 80%.
- **A downgrade never deletes data.** Existing rows stay; new ones are refused until the organization is under the limit; automations already active keep running until switched off.
- `limit_overrides` is for one-off deals you agree by hand, for example `{"max_users": 5}`. It is not a product (section 21).

### 6.4 Migrations 087 to 090: opt-out and the send gate

Built in phase 5. The files in `supabase/migrations/` are the SQL; this section says what they do. [Decision 0007](decisions/0007-send-gate-phase-5-choices.md) gives the reasons.

**Apply order.** 087 and 088 must be applied **before** the new code: without 087 every send fails, and without 088 every delivery that holds a STOP is answered 500. 089 is applied together with them: the old template submit, sync and edit fail under it, so switch to the new code straight after. Running 087 or 088 again brings back an older `set_contact_opt_out`, so run the later files again afterwards. 090 goes **before** the new code, which writes its column; then every account presses "Sync from Meta" once, and until it does its templates count as Marketing.

**Who has opted out.** `contacts.opted_out_at` and `contacts.opt_out_source` (`keyword`, `manual` or `api`), and two lists that outlive the contact row: `contact_opt_outs` (by phone number) and `contact_opt_out_user_ids` (by WhatsApp user id). Only the database's own functions reach the lists; no role, `service_role` included, may read or write them. A contact added or re-imported with a listed number (also in its trunk-0 forms) or user id is opted out again. An account that holds listed opt-outs cannot join another account.

**What a browser can no longer write.**

- It may opt a contact out (stamped `manual`, at the server's time) but never clear or restamp an opt-out.
- Since 089 it cannot insert or update `message_templates` at all. Reading and deleting are unchanged. A deleted row counts as unknown, which is charged.

**Templates and the WhatsApp Business Account.** `message_templates.waba_id` (090) names the account a template was synced from, submitted to or reported for. A send counts the stored category only when that is the account it goes out on, and otherwise as Marketing.

**The two functions**, both executable by `service_role` only:

| Function | In | Out |
| --- | --- | --- |
| `authorize_send(p_account_id, p_contact_id, p_phone, p_kind, p_category, p_source, p_prepaid default false)` | `p_phone` is the exact address being sent to (a number, or a user id). `p_kind`: `session`, `template`, `reaction`. `p_source`: `inbox`, `api`, `automation`, `flow`, `ai`, `broadcast`, `system` | `jsonb` `{ result, status, period }`: `ok` or the refusal, the account's status, and the quota period charged (or null) |
| `set_contact_opt_out(p_account_id, p_contact_id, p_opted_out, p_source, p_phone, p_user_id, p_message_at)` | `p_phone` and `p_user_id` are the identities the signed webhook proves; `p_message_at` is when Meta says the message was sent, and is required to opt back in | `boolean`: whether anything changed |

`authorize_send` raises on a kind or source it does not know, on `system` with anything but `session`, and on a template or automated send that names neither a contact nor an address. A START changes nothing if a STOP naming the same identity was sent at that time or later, and it takes only the proven identities off the lists.

### 6.5 Migration 091, part 1: job queue

```sql
-- 091_jobs_and_inbox.sql

CREATE TABLE public.jobs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id    uuid REFERENCES public.accounts(id) ON DELETE CASCADE,  -- NULL = platform job
  kind          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'ready'
                  CHECK (status IN ('ready', 'running', 'done', 'dead')),
  priority      smallint NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 9),  -- 1 first
  ignores_account_state boolean NOT NULL DEFAULT false,  -- export, delete, billing
  run_at        timestamptz NOT NULL DEFAULT now(),
  attempts      integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  locked_by     text,
  locked_until  timestamptz,
  last_error    text,
  dedupe_key    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

-- At most one live job per dedupe key. 'broadcast.pump:<account id>' makes this
-- the rule "one broadcast sender per organization, however many workers run".
CREATE UNIQUE INDEX jobs_one_live_per_dedupe_key
  ON public.jobs (dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status IN ('ready', 'running');
CREATE INDEX jobs_ready   ON public.jobs (priority, run_at, id) WHERE status = 'ready';
CREATE INDEX jobs_running ON public.jobs (locked_until)         WHERE status = 'running';
CREATE INDEX jobs_account ON public.jobs (account_id, status);

ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.jobs FROM anon, authenticated;

CREATE TABLE public.worker_heartbeats (
  worker_id    text PRIMARY KEY,
  app_version  text,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.worker_heartbeats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.worker_heartbeats FROM anon, authenticated;

-- Add a job. Returns its id, or NULL when a live job with the same key exists.
CREATE OR REPLACE FUNCTION public.enqueue_job(
  p_kind        text,
  p_account_id  uuid        DEFAULT NULL,
  p_payload     jsonb       DEFAULT '{}'::jsonb,
  p_run_at      timestamptz DEFAULT now(),
  p_priority    smallint    DEFAULT 5,
  p_dedupe_key  text        DEFAULT NULL,
  p_ignores_account_state boolean DEFAULT false,
  p_max_attempts integer    DEFAULT 5
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO public.jobs
    (kind, account_id, payload, run_at, priority, dedupe_key, ignores_account_state, max_attempts)
  VALUES
    (p_kind, p_account_id, p_payload, p_run_at, p_priority, p_dedupe_key,
     p_ignores_account_state, p_max_attempts)
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('ready', 'running')
  DO NOTHING
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Hand out work: each organization's first job before anyone's second.
CREATE OR REPLACE FUNCTION public.claim_jobs(
  p_worker        text,
  p_max           integer,
  p_lease_seconds integer DEFAULT 120
) RETURNS SETOF public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- 1. Work whose lease ran out goes back in the queue, or is buried.
  UPDATE public.jobs
  SET status       = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'ready' END,
      finished_at  = CASE WHEN attempts >= max_attempts THEN now() END,
      run_at       = now() + make_interval(secs => 60),
      last_error   = coalesce(last_error || ' | ', '') || 'lease expired',
      locked_by    = NULL,
      locked_until = NULL
  WHERE status = 'running' AND locked_until < now();

  -- 2. Claim.
  RETURN QUERY
  WITH eligible AS (
    SELECT j.id, j.priority, j.run_at,
           row_number() OVER (
             PARTITION BY j.account_id
             ORDER BY j.priority, j.run_at, j.id
           ) AS turn
    FROM public.jobs j
    LEFT JOIN public.accounts a ON a.id = j.account_id
    WHERE j.status = 'ready'
      AND j.run_at <= now()
      AND (j.account_id IS NULL
           OR j.ignores_account_state
           OR a.status IN ('trial', 'active', 'past_due'))
  ),
  picked AS (
    SELECT j.id
    FROM public.jobs j
    JOIN eligible e ON e.id = j.id
    WHERE j.status = 'ready'
    ORDER BY e.turn, e.priority, e.run_at, j.id
    LIMIT greatest(p_max, 0)
    FOR UPDATE OF j SKIP LOCKED          -- two workers never take the same row
  )
  UPDATE public.jobs j
  SET status       = 'running',
      attempts     = j.attempts + 1,
      locked_by    = p_worker,
      locked_until = now() + make_interval(secs => p_lease_seconds)
  FROM picked
  WHERE j.id = picked.id
  RETURNING j.*;
END;
$$;

-- Keep a long job's lease alive. False means the lease was lost: stop working.
CREATE OR REPLACE FUNCTION public.heartbeat_job(p_job_id bigint, p_worker text, p_lease_seconds integer DEFAULT 120)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.jobs
  SET locked_until = now() + make_interval(secs => p_lease_seconds)
  WHERE id = p_job_id AND status = 'running' AND locked_by = p_worker;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_job(p_job_id bigint, p_worker text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.jobs
  SET status = 'done', finished_at = now(), locked_by = NULL, locked_until = NULL
  WHERE id = p_job_id AND status = 'running' AND locked_by = p_worker;
  RETURN FOUND;
END;
$$;

-- Failed: try again later, or bury after the last attempt.
CREATE OR REPLACE FUNCTION public.fail_job(p_job_id bigint, p_worker text, p_error text, p_retry_in_seconds integer)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status text;
BEGIN
  UPDATE public.jobs
  SET status       = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'ready' END,
      finished_at  = CASE WHEN attempts >= max_attempts THEN now() END,
      run_at       = now() + make_interval(secs => greatest(p_retry_in_seconds, 0)),
      last_error   = left(p_error, 2000),
      locked_by    = NULL,
      locked_until = NULL
  WHERE id = p_job_id AND status = 'running' AND locked_by = p_worker
  RETURNING status INTO v_status;
  RETURN v_status;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_job(text, uuid, jsonb, timestamptz, smallint, text, boolean, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_jobs(text, integer, integer)           FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.heartbeat_job(bigint, text, integer)         FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_job(bigint, text)                   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_job(bigint, text, text, integer)        FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_job(text, uuid, jsonb, timestamptz, smallint, text, boolean, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_jobs(text, integer, integer)        TO service_role;
GRANT EXECUTE ON FUNCTION public.heartbeat_job(bigint, text, integer)      TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_job(bigint, text)                TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_job(bigint, text, text, integer)     TO service_role;
```

### 6.6 Migration 091, part 2: durable inbox and broadcast changes

```sql
-- 091_jobs_and_inbox.sql (continued)

-- ---------- every signed webhook delivery is saved before it is answered ----------
CREATE TABLE public.webhook_inbox (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source       text NOT NULL CHECK (source IN ('meta', 'razorpay')),
  signer       text,                         -- which Meta app secret matched
  payload      jsonb NOT NULL,
  account_id   uuid,                         -- filled once resolved; no foreign key
  status       text NOT NULL DEFAULT 'processing'
                 CHECK (status IN ('processing', 'done', 'failed')),
  attempts     integer NOT NULL DEFAULT 1,
  locked_until timestamptz NOT NULL DEFAULT now() + interval '2 minutes',
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  last_error   text
);
CREATE INDEX webhook_inbox_retry ON public.webhook_inbox (locked_until) WHERE status = 'processing';
CREATE INDEX webhook_inbox_account ON public.webhook_inbox (account_id, received_at DESC);
ALTER TABLE public.webhook_inbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.webhook_inbox FROM anon, authenticated;

-- Take over deliveries whose first processing never finished.
CREATE OR REPLACE FUNCTION public.claim_webhook_inbox(p_max integer, p_lease_seconds integer DEFAULT 120)
RETURNS SETOF public.webhook_inbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.webhook_inbox
  SET status = 'failed', processed_at = now(),
      last_error = coalesce(last_error, 'gave up after 5 attempts')
  WHERE status = 'processing' AND locked_until < now() AND attempts >= 5;

  RETURN QUERY
  WITH picked AS (
    SELECT w.id FROM public.webhook_inbox w
    WHERE w.status = 'processing' AND w.locked_until < now()
    ORDER BY w.received_at
    LIMIT greatest(p_max, 0)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.webhook_inbox w
  SET attempts = w.attempts + 1,
      locked_until = now() + make_interval(secs => p_lease_seconds)
  FROM picked
  WHERE w.id = picked.id
  RETURNING w.*;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_webhook_inbox(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_webhook_inbox(integer, integer) TO service_role;

-- A stored incoming message whose follow-up work (flows, automations, AI,
-- customer webhooks) has not finished has this column empty.
ALTER TABLE public.messages ADD COLUMN inbound_handled_at timestamptz;
UPDATE public.messages SET inbound_handled_at = created_at WHERE inbound_handled_at IS NULL;

-- ---------- broadcasts are created and sent by the server only ----------
ALTER TABLE public.broadcasts
  ADD COLUMN quota_reserved     integer NOT NULL DEFAULT 0,
  ADD COLUMN quota_period_start date;

ALTER TABLE public.broadcast_recipients
  ADD COLUMN sending_started_at timestamptz;
ALTER TABLE public.broadcast_recipients
  DROP CONSTRAINT IF EXISTS broadcast_recipients_status_check;
ALTER TABLE public.broadcast_recipients
  ADD CONSTRAINT broadcast_recipients_status_check
  CHECK (status IN ('pending', 'sending', 'sent', 'delivered', 'read', 'replied', 'failed'));
-- The count trigger from migration 005 needs no change: _bcast_cols_for_status()
-- returns no columns for a status it does not know, so 'sending' counts as nothing,
-- exactly like 'pending'.

-- Browsers keep read and delete; they can no longer create a broadcast or add
-- recipients behind the server's back.
REVOKE INSERT, UPDATE ON TABLE public.broadcasts           FROM anon, authenticated;
REVOKE INSERT, UPDATE ON TABLE public.broadcast_recipients FROM anon, authenticated;
```

### 6.7 Migration 092: billing

```sql
-- 092_billing.sql

CREATE TABLE public.subscriptions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id               uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  plan_id                  text NOT NULL REFERENCES public.plans(id),
  provider                 text NOT NULL CHECK (provider IN ('manual', 'razorpay')),
  billing_interval         text NOT NULL CHECK (billing_interval IN ('month', 'year')),
  slot                     text NOT NULL DEFAULT 'current'
                             CHECK (slot IN ('current', 'next', 'ended')),
  status                   text NOT NULL,     -- the provider's own word, section 7.2
  razorpay_subscription_id text UNIQUE,
  razorpay_customer_id     text,
  current_period_start     timestamptz,
  current_period_end       timestamptz,
  cancel_at_period_end     boolean NOT NULL DEFAULT false,
  replaces_subscription_id uuid,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  ended_at                 timestamptz
);
-- One subscription in force, and at most one waiting to take over.
CREATE UNIQUE INDEX subscriptions_one_current ON public.subscriptions (account_id) WHERE slot = 'current';
CREATE UNIQUE INDEX subscriptions_one_next    ON public.subscriptions (account_id) WHERE slot = 'next';

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subscriptions FROM anon, authenticated;
GRANT SELECT (id, account_id, plan_id, provider, billing_interval, slot, status,
              current_period_start, current_period_end, cancel_at_period_end, created_at)
  ON TABLE public.subscriptions TO authenticated;
CREATE POLICY subscriptions_select ON public.subscriptions FOR SELECT
  USING (public.is_account_member_any_state(account_id, 'admin'));

-- Money received. No foreign keys: the record outlives the organization.
CREATE TABLE public.payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL,
  subscription_id     uuid,
  provider            text NOT NULL CHECK (provider IN ('manual', 'razorpay')),
  razorpay_payment_id text,
  reference           text,                 -- bank or UPI reference for manual payments
  method              text,                 -- 'upi', 'bank_transfer', 'card', ...
  amount_paise        integer NOT NULL CHECK (amount_paise > 0),
  status              text NOT NULL CHECK (status IN ('captured', 'failed', 'refunded')),
  plan_id             text NOT NULL,
  period_start        timestamptz NOT NULL,
  period_end          timestamptz NOT NULL,
  paid_at             timestamptz NOT NULL,
  recorded_by         uuid,                 -- platform admin, for manual payments
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end > period_start)
);
CREATE UNIQUE INDEX payments_razorpay_id ON public.payments (razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL;
-- Pressing "Record payment" twice with the same reference records it once.
CREATE UNIQUE INDEX payments_manual_reference ON public.payments (lower(reference))
  WHERE provider = 'manual' AND reference IS NOT NULL;
CREATE INDEX payments_account ON public.payments (account_id, paid_at DESC);

ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payments FROM anon, authenticated;
GRANT SELECT (id, account_id, provider, method, amount_paise, status, plan_id,
              period_start, period_end, paid_at)
  ON TABLE public.payments TO authenticated;
CREATE POLICY payments_select ON public.payments FOR SELECT
  USING (public.is_account_member_any_state(account_id, 'admin'));

-- One invoice per captured payment. Everything is copied in, nothing looked up
-- later, so an invoice never changes.
CREATE TABLE public.invoices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL,           -- no foreign key
  payment_id       uuid NOT NULL UNIQUE,    -- no foreign key
  invoice_number   text NOT NULL UNIQUE,
  financial_year   text NOT NULL,           -- '26-27'
  issued_on        date NOT NULL,
  is_tax_invoice   boolean NOT NULL,        -- false while you are not GST-registered
  seller_name      text NOT NULL,
  seller_address   text NOT NULL,
  seller_gstin     text,
  buyer_name       text NOT NULL,
  buyer_address    text,
  buyer_gstin      text,
  place_of_supply  text,
  description      text NOT NULL,
  sac_code         text,
  taxable_paise    integer NOT NULL CHECK (taxable_paise >= 0),
  cgst_paise       integer NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
  sgst_paise       integer NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
  igst_paise       integer NOT NULL DEFAULT 0 CHECK (igst_paise >= 0),
  total_paise      integer NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (total_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise)
);
CREATE INDEX invoices_account ON public.invoices (account_id, issued_on DESC);

ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.invoices FROM anon, authenticated;
GRANT SELECT ON TABLE public.invoices TO authenticated;
CREATE POLICY invoices_select ON public.invoices FOR SELECT
  USING (public.is_account_member_any_state(account_id, 'admin'));

-- Safe now: with no foreign key, deleting an organization never touches this table.
CREATE TRIGGER invoices_no_change
  BEFORE UPDATE OR DELETE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.reject_change();

CREATE TABLE public.invoice_sequences (
  financial_year text PRIMARY KEY,
  last_number    integer NOT NULL DEFAULT 0
);
ALTER TABLE public.invoice_sequences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.invoice_sequences FROM anon, authenticated;

-- Razorpay events already handled (unused until work package 10).
CREATE TABLE public.billing_events (
  id           text PRIMARY KEY,            -- Razorpay's x-razorpay-event-id
  event_type   text NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  error        text
);
ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_events FROM anon, authenticated;

-- The next number in the year's series. Called only inside the transaction that
-- inserts the invoice, so a number is never skipped and never used twice.
CREATE OR REPLACE FUNCTION public.next_invoice_number(p_issued_on date)
RETURNS TABLE (fy text, number text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_start  integer;
  v_fy     text;
  v_n      integer;
  v_prefix text;
BEGIN
  -- Indian financial year: April to March.
  v_start := CASE WHEN extract(month FROM p_issued_on) >= 4
                  THEN extract(year FROM p_issued_on)::integer
                  ELSE extract(year FROM p_issued_on)::integer - 1 END;
  v_fy := lpad((v_start % 100)::text, 2, '0') || '-' || lpad(((v_start + 1) % 100)::text, 2, '0');

  INSERT INTO public.invoice_sequences AS s (financial_year, last_number)
  VALUES (v_fy, 1)
  ON CONFLICT (financial_year) DO UPDATE SET last_number = s.last_number + 1
  RETURNING s.last_number INTO v_n;

  SELECT ps.invoice_prefix INTO v_prefix FROM public.platform_settings ps;
  RETURN QUERY SELECT v_fy, v_prefix || '/' || v_fy || '/' || lpad(v_n::text, 6, '0');
END;
$$;
REVOKE ALL ON FUNCTION public.next_invoice_number(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_invoice_number(date) TO service_role;

-- Record money received by hand. One transaction: payment, invoice, period,
-- plan, status, audit. Safe to call twice with the same reference.
-- p_amount_paise is what the customer paid, tax included.
CREATE OR REPLACE FUNCTION public.record_manual_payment(
  p_admin_user_id uuid,
  p_account_id    uuid,
  p_amount_paise  integer,
  p_paid_at       timestamptz,
  p_method        text,
  p_reference     text,
  p_plan_id       text,
  p_interval      text,
  p_period_start  timestamptz,
  p_period_end    timestamptz,
  p_notes         text,
  p_ip            inet,
  p_user_agent    text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment_id uuid;
  v_sub_id     uuid;
  v_acc        public.accounts%ROWTYPE;
  v_set        public.platform_settings%ROWTYPE;
  v_taxable    integer;
  v_tax        integer;
  v_same_state boolean;
  v_fy         text;
  v_number     text;
  v_issued     date := (p_paid_at AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);
  IF p_reference IS NULL OR btrim(p_reference) = '' THEN
    RAISE EXCEPTION 'reference_required' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO v_acc FROM public.accounts WHERE id = p_account_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  -- Same reference again: return the payment already recorded, change nothing.
  SELECT id INTO v_payment_id FROM public.payments
  WHERE provider = 'manual' AND lower(reference) = lower(btrim(p_reference));
  IF v_payment_id IS NOT NULL THEN
    RETURN v_payment_id;
  END IF;

  -- The manual subscription in force.
  SELECT id INTO v_sub_id FROM public.subscriptions
  WHERE account_id = p_account_id AND slot = 'current';
  IF v_sub_id IS NULL THEN
    INSERT INTO public.subscriptions
      (account_id, plan_id, provider, billing_interval, slot, status,
       current_period_start, current_period_end)
    VALUES (p_account_id, p_plan_id, 'manual', p_interval, 'current', 'active',
            p_period_start, p_period_end)
    RETURNING id INTO v_sub_id;
  ELSE
    UPDATE public.subscriptions
    SET plan_id = p_plan_id, billing_interval = p_interval, status = 'active',
        current_period_start = p_period_start, current_period_end = p_period_end,
        updated_at = now()
    WHERE id = v_sub_id AND provider = 'manual';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'account_has_razorpay_subscription' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;

  INSERT INTO public.payments
    (account_id, subscription_id, provider, reference, method, amount_paise, status,
     plan_id, period_start, period_end, paid_at, recorded_by, notes)
  VALUES
    (p_account_id, v_sub_id, 'manual', btrim(p_reference), p_method, p_amount_paise, 'captured',
     p_plan_id, p_period_start, p_period_end, p_paid_at, p_admin_user_id, p_notes)
  RETURNING id INTO v_payment_id;

  -- Invoice. With GST: split the tax-inclusive amount. Without: no tax lines.
  SELECT * INTO v_set FROM public.platform_settings;
  IF v_set.gst_registered THEN
    v_taxable := round(p_amount_paise::numeric * 10000 / (10000 + v_set.gst_rate_bp))::integer;
    v_tax     := p_amount_paise - v_taxable;
    v_same_state := v_acc.billing_state_code IS NULL
                    OR v_acc.billing_state_code = v_set.seller_state_code;
  ELSE
    v_taxable := p_amount_paise;
    v_tax     := 0;
    v_same_state := true;
  END IF;

  SELECT n.fy, n.number INTO v_fy, v_number
  FROM public.next_invoice_number(v_issued) n;

  INSERT INTO public.invoices
    (account_id, payment_id, invoice_number, financial_year, issued_on, is_tax_invoice,
     seller_name, seller_address, seller_gstin,
     buyer_name, buyer_address, buyer_gstin, place_of_supply,
     description, sac_code, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise)
  VALUES
    (p_account_id, v_payment_id, v_number, v_fy, v_issued, v_set.gst_registered,
     v_set.seller_name, v_set.seller_address,
     CASE WHEN v_set.gst_registered THEN v_set.seller_gstin END,
     coalesce(v_acc.billing_name, v_acc.name), v_acc.billing_address, v_acc.billing_gstin,
     coalesce(v_acc.billing_state_code, v_set.seller_state_code),
     'WhatsApp CRM service, ' || p_plan_id || ' plan, '
       || to_char(p_period_start AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY') || ' to '
       || to_char(p_period_end   AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY'),
     v_set.sac_code, v_taxable,
     CASE WHEN v_same_state THEN v_tax / 2 ELSE 0 END,
     CASE WHEN v_same_state THEN v_tax - v_tax / 2 ELSE 0 END,
     CASE WHEN v_same_state THEN 0 ELSE v_tax END,
     p_amount_paise);

  UPDATE public.accounts
  SET plan_id = p_plan_id, current_period_end = p_period_end
  WHERE id = p_account_id;

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, account_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, p_account_id, 'payment.record',
          jsonb_build_object('payment_id', v_payment_id, 'invoice_number', v_number,
                             'amount_paise', p_amount_paise, 'reference', btrim(p_reference),
                             'plan_id', p_plan_id, 'period_end', p_period_end),
          p_ip, p_user_agent);

  -- Paying reactivates, but never lifts a policy lock, also not one that was
  -- cancelled since. The admin id passed below would get past the guard in
  -- account_transition, so this function has to ask itself.
  IF v_acc.suspended_reason IS DISTINCT FROM 'policy'
     AND v_acc.status IN ('created', 'pending', 'trial', 'past_due', 'suspended', 'cancelled')
  THEN
    PERFORM public.account_transition(p_account_id, 'active', 'admin', 'payment',
                                      p_admin_user_id, jsonb_build_object('payment_id', v_payment_id));
  END IF;

  RETURN v_payment_id;
END;
$$;
REVOKE ALL ON FUNCTION public.record_manual_payment(uuid, uuid, integer, timestamptz, text, text, text, text, timestamptz, timestamptz, text, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_manual_payment(uuid, uuid, integer, timestamptz, text, text, text, text, timestamptz, timestamptz, text, inet, text)
  TO service_role;
```

### 6.8 Migrations 093 and 094, and the delete rules

```sql
-- 093_account_deletion.sql

CREATE TABLE public.data_exports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  requested_by text NOT NULL,              -- 'admin:<uuid>' or 'owner:<uuid>'
  status       text NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'building', 'ready', 'failed', 'expired')),
  file_path    text,                       -- in the private 'exports' bucket
  size_bytes   bigint,
  expires_at   timestamptz,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.data_exports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.data_exports FROM anon, authenticated;
GRANT SELECT (id, account_id, status, size_bytes, expires_at, created_at)
  ON TABLE public.data_exports TO authenticated;
CREATE POLICY data_exports_select ON public.data_exports FOR SELECT
  USING (public.is_account_member_any_state(account_id, 'owner'));

-- What was deleted, and how far the deletion got. No foreign keys: this row is
-- written before the organization goes and stays after it.
CREATE TABLE public.account_deletions (
  account_id      uuid PRIMARY KEY,
  slug            text NOT NULL,
  name            text NOT NULL,
  member_user_ids uuid[] NOT NULL,
  requested_by    text NOT NULL,
  step            text NOT NULL DEFAULT 'recorded'
                    CHECK (step IN ('recorded', 'whatsapp_disconnected', 'billing_cancelled',
                                    'files_deleted', 'rows_deleted', 'users_deleted', 'done')),
  started_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  last_error      text
);
ALTER TABLE public.account_deletions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.account_deletions FROM anon, authenticated;
```

```sql
-- 094_whatsapp_embedded_signup.sql
ALTER TABLE public.whatsapp_config
  ADD COLUMN connection_method text NOT NULL DEFAULT 'manual'
    CHECK (connection_method IN ('manual', 'embedded_signup')),
  ADD COLUMN business_id      text,
  ADD COLUMN token_status     text CHECK (token_status IN ('ok', 'invalid', 'unknown')),
  ADD COLUMN token_checked_at timestamptz;
-- Browsers read whatsapp_config by a column list (migration 074). Add only
-- connection_method and token_status to that list.
GRANT SELECT (connection_method, token_status) ON TABLE public.whatsapp_config TO authenticated;
```

**What happens to each table when an organization is deleted**

| Table | Link to `accounts` | On delete |
| --- | --- | --- |
| Customer data: `contacts`, `conversations`, `messages`, `broadcasts`, `automations`, `flows`, `whatsapp_config`, `api_keys`, `webhook_endpoints`, AI tables, and the rest | Foreign key, `ON DELETE CASCADE` (existing, checked in 017 and the files that add each table) | Deleted with it |
| `profiles` | Foreign key, cascade (017) | Deleted with it. The logins in `auth.users` are **not**; step 5 of the deletion job removes them (9.9). |
| `account_usage`, `usage_counters`, `jobs`, `data_exports` | Foreign key, cascade | Deleted with it |
| `subscriptions` | Foreign key, cascade | Deleted with it. The money trail is in `payments`. |
| `payments` | Plain `uuid`, no foreign key | **Kept.** |
| `invoices` | Plain `uuid`, no foreign key; rows cannot be changed or deleted | **Kept.** Tax records must outlive the organization. |
| `billing_events` | No link | Kept; old rows are pruned by age (*estimate:* 2 years) |
| `platform_audit_log` | Plain `uuid`, no foreign key; rows cannot be changed | **Kept.** |
| `account_deletions` | Plain `uuid`, no foreign key | **Kept.** It is the record that the deletion happened. |
| `webhook_inbox` | Plain `uuid`, no foreign key | Rows are pruned after 7 days anyway (*estimate*) |
| Files in `chat-media`, `flow-media`, `exports`, and members' avatars | By path | Deleted by the job before the rows |

One existing hazard to know: most data tables also have `user_id … REFERENCES auth.users ON DELETE CASCADE` (`001_initial_schema.sql`). **Deleting one member's login while their organization still exists would delete the contacts, broadcasts and automations that member created.** So a login is only ever deleted after its organization is gone, or when the organization holds nothing (a never-used sign-up). Removing a team member uses `remove_account_member`, which moves them out and deletes nothing.

### 6.9 How this SQL was checked

Every `sql` block in this section was run, in order, against a throwaway in-memory Postgres holding stand-in copies of the existing tables, policies and the `handle_new_user` trigger. Forty-one behaviour checks then passed, among them: the existing sign-up trigger still creates an organization and its usage row; a suspended owner can read, cannot insert, and can still revoke an API key; an owner cannot change `status`; the third contact is refused while an `inbound` one is stored; the fourth member is refused while a move into an empty organization works; a trial's 100 recipients cannot be taken twice; a browser role cannot run `claim_jobs` or `reserve_quota`; the same manual payment reference produces one invoice; deleting the organization leaves the invoice, payment and audit rows.

That is evidence the design is coherent. It is **not** a substitute for running the real migrations through `supabase db reset` in CI, because the stand-in tables are simplified.

## 7. State machines

### 7.1 Organization

```mermaid
stateDiagram-v2
  [*] --> pending: someone signs up, or a member is removed
  [*] --> created: you create it in /admin
  created --> trial: owner's first visit
  pending --> trial: you activate it
  created --> active: you record a payment
  pending --> active: you record a payment
  trial --> active: first payment
  trial --> suspended: trial ended
  active --> past_due: payment failed or paid period ended
  past_due --> active: payment received
  past_due --> suspended: 7 days of grace over
  active --> suspended: you suspend for a rule breach
  suspended --> active: payment, or you reactivate
  suspended --> trial: you extend the trial
  trial --> cancelled: customer cancels
  active --> cancelled: customer cancels, at period end
  past_due --> cancelled: customer cancels
  suspended --> cancelled: 30 days suspended
  cancelled --> active: customer returns and pays
  cancelled --> [*]: deleted 30 days later
```

As of phase 2 only SQL changes a status: a self sign-up stays `pending` until `account_transition` is run. The triggers in the table below that name the admin pages, the worker, payments or emails arrive in later phases; `start_trial_if_created()` is called through `POST /api/account/start-trial` (phase 3).

**The `policy` lock (080).** A suspension or a cancellation with reason `policy` records the lock, and an admin may add it to an account already suspended or cancelled. Only an admin can then change that account's status, so a payment cannot reactivate it.

"Deleted" is not a stored status: the row is gone and `account_deletions` records it. Any status may also go to `suspended` by your hand; the diagram shows the common one.

| From → to | What triggers it | Who calls `account_transition` |
| --- | --- | --- |
| – → `pending` | Any sign-up not made by you; a member who is removed or leaves gets a personal organization (061). This is the column default. | Nobody |
| – → `created` | `admin_provision_account` | Admin API |
| `created` → `trial` | Owner opens the dashboard for the first time. `trial_ends_at` = now + `trial_days`. The clock does not run while the email sits unread. | `start_trial_if_created()`, called by the dashboard layout |
| `pending` → `trial` | You press Activate | Admin API |
| `trial`, `created`, `pending` → `active` | First payment | `record_manual_payment`; later the Razorpay webhook |
| `trial` → `suspended` (`trial_ended`) | `trial_ends_at` passed | Worker, `lifecycle.sweep` |
| `active` → `past_due` | `current_period_end` passed with no new payment; later, Razorpay reports a failed charge. `grace_ends_at` = now + 7 days. | Worker; Razorpay webhook |
| `past_due` → `active` | Payment | As above |
| `past_due` → `suspended` (`non_payment`) | `grace_ends_at` passed | Worker |
| any → `suspended` (`policy`) | You suspend a spammer | Admin API, immediate |
| `suspended` → `active` | Payment (not if the reason is `policy`), or you reactivate | Payment function; Admin API |
| `active` → `cancelled` | Customer asked to cancel and `current_period_end` passed | Worker |
| `suspended` → `cancelled` | 30 days after `suspended_at` | Worker |
| `cancelled` → deleted | `delete_after` passed, or you schedule it sooner at the customer's request | Worker, `account.delete` job |

Effects that happen inside `account_transition`, in the same transaction as the status change:

- Entering `suspended` or `cancelled` expires waiting automation steps, ends active flow runs, and stops broadcasts that are scheduled or in progress. **Nothing fires late after the customer pays again.** A stopped broadcast keeps its unsent recipients and can be resumed by the customer.
- Every change writes an audit row with who, from, to and why.

Emails sent by the worker (each once, recorded in `jobs` by a dedupe key such as `email:trial_ending:<account>`):

| Email | When |
| --- | --- |
| Trial ends soon | 3 days before `trial_ends_at` |
| Trial ended | On suspension for `trial_ended` |
| Payment due | 7 days and 1 day before `current_period_end` (manual payers) |
| Payment overdue | On entering `past_due`, and 2 days before `grace_ends_at` |
| Suspended | On suspension |
| Data will be deleted | 7 days before `delete_after` |

### 7.2 Subscription

Two things are tracked separately: the **slot** (ours) and the **status** (the payment provider's word).

```mermaid
stateDiagram-v2
  [*] --> next: created to replace the current one
  [*] --> current: first subscription
  next --> current: old one ended and this one is authorised
  next --> ended: never authorised within 24 hours
  current --> ended: cancelled, completed, or replaced
  ended --> [*]
```

| Slot | Meaning | May it change the organization's status? |
| --- | --- | --- |
| `current` | The subscription in force. At most one per organization (unique index). | **Yes, the only one that can** |
| `next` | Authorised to take over at the next renewal. At most one. | No |
| `ended` | History | No |

Status values: for `manual`, `active` or `ended`. For `razorpay`, Razorpay's own: `created`, `authenticated`, `active`, `pending`, `halted`, `cancelled`, `completed`, `expired`.

### 7.3 Sign-ups that nobody uses

| Case | What happens |
| --- | --- |
| Sign-up that never confirms its email | The login and its empty `pending` organization are deleted together after 7 days (*estimate*) by `lifecycle.sweep`. An unconfirmed login cannot be used, so nobody is locked out. |
| Confirmed login with a `pending` organization (a stranger, or a member who was removed) | **Never deleted automatically.** They see "You are not part of an active organization. Open an invite link to join one." Accepting an invite works, because `redeem_invitation` allows leaving an empty personal organization. |
| A platform admin's own login | Excluded from every clean-up by a join on `platform_admins`. Its personal organization stays `pending` for ever and `admin_set_account_status` refuses to touch it. |
| A login with no profile or organization (the sign-up trigger failed) | Shown on `/admin/system` as a count. Fixed by creating the organization from `/admin`, which repairs it. |

If fake sign-ups become a nuisance, switch on CAPTCHA in Supabase Auth.

### 7.4 Job

```mermaid
stateDiagram-v2
  [*] --> ready: enqueue_job
  ready --> running: claim_jobs, lease 2 minutes
  running --> running: heartbeat_job extends the lease
  running --> done: complete_job
  running --> ready: fail_job with attempts left, or lease expired
  running --> dead: fail_job or lease expired with no attempts left
  done --> [*]
  dead --> ready: you press Retry in /admin/system
```

### 7.5 Incoming webhook delivery

```mermaid
stateDiagram-v2
  [*] --> processing: saved, leased for 2 minutes
  processing --> done: processed without error
  processing --> processing: lease expired, worker takes over
  processing --> failed: 5 attempts used
  done --> [*]
  failed --> processing: you press Retry
```

### 7.6 Broadcast and recipient

```mermaid
stateDiagram-v2
  state "Broadcast" as B {
    [*] --> scheduled: created with a send time
    [*] --> sending: created to send now
    scheduled --> sending: send time reached
    sending --> sent: no pending recipients left
    sending --> failed: organization suspended, or every recipient failed
    failed --> sending: customer presses Resume
  }
  state "Recipient" as R {
    [*] --> pending
    pending --> sending: marked just before the call to Meta
    sending --> sent: Meta accepted it
    sending --> failed: Meta refused, gate refused, or outcome unknown after 10 minutes
    sent --> delivered
    delivered --> read
    read --> replied
    failed --> pending: Resume with scope "failed"
  }
```

**Built in phase 5** (there is no `sending` recipient state or `scheduled` flow yet; those are phase 6). When the account may no longer send, an API broadcast or resume stops: the broadcast is marked `failed` and the remaining recipients stay `pending`. If the gate cannot answer, the pass stops and they stay `pending`. A recipient who opted out is marked `failed` with the code `contact_opted_out` and is never retried; contacts already opted out when a broadcast is created are left out and not charged. An unknown delivery is never retried and stays charged. The dashboard broadcast route reports recipients it did not try as `not_sent`.

A recipient left in `sending` (the worker died between "mark" and "Meta answered") is **not** sent again by itself. After 10 minutes (*estimate*) it becomes `failed` with the reason `unknown_outcome`, and the customer decides whether to retry. A missed marketing message is better than one the customer pays Meta for twice.

## 8. API contracts

Conventions:

- Dashboard, admin and billing routes answer errors as `{ "error": "<message for people>", "code": "<stable_code>" }`. The existing dashboard routes already return `error`; `code` is new and optional for old routes.
- Public API routes (`/api/v1`) keep their existing shape: `{ "error": { "code": "...", "message": "..." } }` (`docs/public-api.md`).
- All times are ISO 8601 in UTC. All money is in paise.
- "Session" means the Supabase login cookie.

Codes used across routes:

| HTTP | Code | Meaning |
| --- | --- | --- |
| 401 | `unauthorized` | No session or API key |
| 403 | `forbidden` | Role too low |
| 403 | `account_pending`, `account_suspended`, `account_cancelled` | The organization's status does not allow this |
| 403 | `plan_feature_api` | The plan has no API access |
| 402 | `plan_limit_contacts`, `plan_limit_users`, `plan_limit_automations`, `plan_limit_broadcast_recipients`, `plan_limit_storage` | A plan limit was reached. The body also carries `limit` and `used`, both `null` when they are not told: redeeming an invitation, where the caller is not a member of the organization that is full, or when they cannot be read. |
| 409 | `contact_opted_out` | The contact has opted out |
| 404 | `not_found` | Also returned to non-admins for every `/admin` route |
| 409 | `conflict` | Named in each route |
| 422 | `invalid` | Body failed validation; `fields` lists which |
| 429 | `rate_limited` | Existing behaviour, `Retry-After` header |

### 8.1 Platform admin API

Auth for every route: `requirePlatformAdmin()`, which requires (1) a session, (2) the session's assurance level is `aal2` (a two-factor code was entered), (3) a row in `platform_admins` with `disabled_at` empty. Failing (1) or (3) answers **404**. Failing (2) answers `401 { "code": "mfa_required" }`. Changing routes need role `owner`. Every changing route passes the caller's IP and user agent to its SQL function, which writes the audit row. Rate limit: `RATE_LIMITS.adminAction` (30 a minute, existing).

| Method and path | Request body | Success | Errors |
| --- | --- | --- | --- |
| `GET /api/admin/overview` | – | `200 { "by_status": {"trial": 3, …}, "mrr_paise": 0, "trials_ending_7d": [ {id, name, trial_ends_at} ], "past_due": [ … ], "queue": {"ready": 0, "oldest_ready_seconds": 0, "dead": 0}, "inbox": {"processing": 0, "failed": 0}, "worker_last_seen_at": "…" }` | – |
| `GET /api/admin/organizations?search=&status=&plan=&cursor=` | – | `200 { "items": [ {id, name, slug, status, plan_id, owner_email, members, created_at, trial_ends_at, current_period_end} ], "next_cursor": null }` | – |
| `POST /api/admin/organizations` | `{ "name": "Acme Foods", "slug": "acme", "owner_name": "Asha", "owner_email": "asha@acme.in", "plan_id": "starter", "trial_days": 14 }` | `201 { "id": "…", "slug": "acme", "status": "created", "setup_email_sent": true }` | `409 email_in_use` (the email already has a login; one email belongs to one organization), `409 slug_taken`, `422 slug_reserved`, `422 invalid`, `409 new_orgs_paused`, `502 email_failed` (organization exists; use resend) |
| `GET /api/admin/organizations/[id]` | – | `200 { "account": {…all lifecycle and billing columns…}, "plan": {…}, "limits": {"max_users": 3, …}, "usage": {"users": 2, "contacts": 140, "active_automations": 1, "broadcast_recipients": 300, "storage_bytes": 0}, "whatsapp": {"connected": true, "phone_number_id": "…", "token_status": "ok", "last_inbound_at": "…"}, "owner": {email, last_sign_in_at}, "payments": [ … ], "invoices": [ … ] }` | `404` |
| `PATCH /api/admin/organizations/[id]` | Any of `{ "name", "slug", "plan_id", "trial_ends_at", "limit_overrides", "features" }` | `200 { "ok": true }` | `404`, `409 slug_taken`, `422 invalid` |
| `POST /api/admin/organizations/[id]/status` | `{ "to": "trial" \| "active" \| "suspended" \| "cancelled", "reason": "policy" \| "requested" \| "non_payment" \| "…" }` | `200 { "status": "suspended" }` | `404`, `409 invalid_transition`, `409 account_belongs_to_platform_admin` |
| `POST /api/admin/organizations/[id]/resend-setup` | – | `200 { "sent": true }` | `404`, `409 owner_already_active` (owner has logged in; tell them to use "Forgot password"), `502 email_failed` |
| `POST /api/admin/organizations/[id]/payments` | `{ "amount_paise": 117882, "paid_at": "2027-02-01T06:30:00Z", "method": "upi", "reference": "UTR123…", "plan_id": "starter", "interval": "month", "period_start": "…", "period_end": "…", "notes": "" }` | `201 { "payment_id": "…", "invoice_number": "FG/26-27/000001", "already_recorded": false }`. Sending the same `reference` again answers `200` with `already_recorded: true`. | `404`, `409 account_has_razorpay_subscription`, `422 invalid` |
| `POST /api/admin/organizations/[id]/export` | – | `202 { "export_id": "…" }` | `404`, `409 export_in_progress` |
| `GET /api/admin/organizations/[id]/export/[exportId]` | – | `200 { "status": "ready", "download_url": "<signed, 15 minutes>", "expires_at": "…" }` | `404` |
| `POST /api/admin/organizations/[id]/delete` | `{ "confirm_slug": "acme", "when": "now" \| "2027-03-01T00:00:00Z" }` | `202 { "delete_after": "…" }` | `404`, `422 slug_mismatch`, `409 not_cancelled` (cancel first), `409 account_belongs_to_platform_admin` |
| `GET /api/admin/plans` | – | `200 { "items": [ plan ] }` | – |
| `PATCH /api/admin/plans/[id]` | Any limit column, `is_public`, `sort_order`. Prices are changed here **and** in Razorpay by hand. | `200 { "ok": true }` | `404`, `422 invalid` |
| `GET /api/admin/payments?status=&cursor=` | – | `200 { "items": [ payment + account name ], "next_cursor": null }` | – |
| `GET /api/admin/audit?account_id=&action=&cursor=` | – | `200 { "items": [ {id, created_at, actor, admin_email, account_id, action, details} ], "next_cursor": null }` | – |
| `GET /api/admin/system` | – | `200 { "jobs": {"ready": 0, "running": 0, "dead": [ {id, kind, account_id, attempts, last_error} ]}, "inbox": {"processing": 0, "failed": [ … ], "unknown_phone_numbers_24h": 0}, "users_without_profile": 0, "pending_older_than_30d": 0, "workers": [ {worker_id, last_seen_at, app_version} ] }` | – |
| `POST /api/admin/system/jobs/[id]/retry` | – | `200 { "ok": true }` | `404`, `409 not_dead` |
| `GET, PATCH /api/admin/settings` | Columns of `platform_settings` | `200 { … }` | `422 invalid` |

The admin API **never** selects rows from `contacts`, `conversations`, `messages`, `contact_notes`, AI knowledge or templates, except `count(*)`. There is no admin screen for customer content.

Pages: `/admin` (overview), `/admin/organizations`, `/admin/organizations/new`, `/admin/organizations/[id]`, `/admin/plans`, `/admin/payments`, `/admin/system`, `/admin/audit`, `/admin/settings`, `/admin/mfa` (enrol or enter the code).

### 8.2 Customer-facing routes: new

| Method and path | Auth | Request | Success | Errors |
| --- | --- | --- | --- | --- |
| `GET /api/account/state` | Session, any role, any status | – | `200 { "status": "trial", "plan": {id, name}, "writable": true, "trial_ends_at": "…", "grace_ends_at": null, "current_period_end": null, "suspended_reason": null, "limits": {"max_users": 8, "max_contacts": 10000, "max_broadcast_recipients": 100, "max_active_automations": 25, "storage_mb": 1024, "api_access": true}, "usage": {"users": 1, "contacts": 0, "active_automations": 0, "broadcast_recipients": 0, "storage_bytes": 0} }` | `401` |
| `POST /api/account/start-trial` | Session, owner, not cancelled | – | `200 { "status": "trial" }`; a status other than `created` comes back unchanged | `401`, `403`, `429` |
| `GET /api/billing/invoices` | Session, admin or owner, any status | – | `200 { "items": [ {id, invoice_number, issued_on, total_paise, is_tax_invoice} ] }` | `401`, `403` |
| `GET /api/billing/invoices/[id]` | Same | – | `200` the full invoice row, for the printable page | `404` |
| `POST /api/broadcasts` | Session, agent or above, writable | `{ "name": "Diwali offer", "template_name": "diwali_2027", "template_language": "en", "audience": { "contact_ids": ["…"] } \| { "tag_ids": ["…"] } \| { "csv_rows": [ {"phone": "+91…", "params": ["Asha"]} ] }, "variables": {…}, "scheduled_at": null }` | `202 { "broadcast_id": "…", "total_recipients": 480, "skipped": {"opted_out": 3, "invalid_phone": 1}, "status": "sending" }` | `402 plan_limit_broadcast_recipients` (nothing is created), `402 plan_limit_contacts` (CSV rows that would create contacts), `400 whatsapp_not_configured`, `422 invalid`, `403 account_*` |
| `POST /api/broadcasts/[id]/resume` | Same | `{ "scope": "pending" \| "failed" \| "all" }` | `202 { "queued": 120 }` | `404`, `409 already_running`, `402 plan_limit_broadcast_recipients` (for `failed`, which is charged again) |
| `POST /api/broadcasts/[id]/cancel` | Same | – | `200 { "cancelled_recipients": 300, "quota_returned": 300 }` | `404`, `409 not_running` |
| `POST /api/account/export` (after the pilot) | Session, owner, any status | – | `202 { "export_id": "…" }` | `409 export_in_progress` |
| `POST /api/billing/subscribe`, `POST /api/billing/change-plan`, `POST /api/billing/cancel` (work package 10) | Session, owner | Section 12.3 | | |

`POST /api/broadcasts` replaces three things the browser does today: inserting the `broadcasts` row, inserting `broadcast_recipients`, and looping over `/api/whatsapp/broadcast`.

### 8.3 Customer-facing routes: changed

| Route | Change |
| --- | --- |
| `POST /api/whatsapp/send`, `POST /api/whatsapp/react`, `POST /api/v1/messages` | Pass the send gate. New errors `403 account_*`, `409 contact_opted_out`, `402 plan_limit_broadcast_recipients` (marketing template over quota). |
| `POST /api/v1/broadcasts` | Reserves quota and queues the pump instead of sending in `after()`. The 1,000-recipient cap stays as a request-size limit. Same `202` response as today. |
| `POST /api/whatsapp/broadcast` | Work package 5: every recipient passes the gate. Work package 6: removed; answers `410 { "code": "gone" }`. |
| `POST /api/whatsapp/broadcast/[id]/resume` | Becomes an alias of `POST /api/broadcasts/[id]/resume`, then removed |
| `POST /api/v1/contacts`, CSV import | New error `402 plan_limit_contacts`. They insert with `created_via = 'api'` or `'import'`. |
| `POST /api/account/invitations` | Needs a writable organization. Warns early with `402 plan_limit_users` when members plus open invitations already fill the plan; the trigger is still the real check. |
| `POST /api/invitations/[token]/redeem` | New errors `402 plan_limit_users`, `403 account_suspended` (the organization being joined) |
| `POST /api/account/api-keys` | `403 plan_feature_api` on plans without API access |
| Every `/api/v1/*` route | `403 account_suspended` or `403 plan_feature_api` from `requireApiKey` |
| `POST /api/whatsapp/config`, template submit and sync, `verify-registration`, AI routes, automations and flows routes that write | `requireWritable` |
| `GET /api/whatsapp/webhook` (Meta's address check) | Checks `META_WEBHOOK_VERIFY_TOKEN` first; per-organization tokens stay for customers on their own Meta app |
| `POST /api/whatsapp/webhook` | `200 { "status": "received" }` only after the delivery is saved. `500` if saving fails, so Meta retries. `401` for a bad signature, as today. |
| `GET /api/health` | Adds `"worker": { "last_seen_seconds": 4 }`; status is `degraded` (still HTTP 200) when over 120 seconds |

### 8.4 Internal

| Method and path | Auth | Request | Success | Notes |
| --- | --- | --- | --- | --- |
| `POST /api/internal/tick` | Header `Authorization: Bearer <WORKER_TICK_SECRET>`, compared in constant time. Answers 404 unless `APP_ROLE=worker`. Not routed by Caddy at all. | `{ "budget_ms": 20000 }` | `200 { "claimed": 3, "done": 3, "failed": 0, "idle": false }` | The ticker waits for the answer before calling again, so ticks never overlap on one worker |

### 8.5 Razorpay webhook (work package 10)

`POST /api/billing/razorpay/webhook`. No session. The raw body's HMAC-SHA256 with `RAZORPAY_WEBHOOK_SECRET` must equal the `X-Razorpay-Signature` header, or the answer is `401`. The body is saved to `webhook_inbox` with source `razorpay`; if that fails the answer is `500`. Otherwise `200 { "status": "received" }`. Handling is in 12.3.

## 9. Sequences

### 9.1 Creating an organization

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant AP as Admin page
  participant API as POST /api/admin/organizations
  participant AU as Supabase Auth
  participant DB as Postgres
  participant EM as Email service
  You->>AP: Name, slug, owner name and email, plan, trial days
  AP->>API: Submit
  API->>API: requirePlatformAdmin, two-factor checked
  API->>AU: Create user, email marked confirmed, no email sent
  alt email already has a login
    AU-->>API: Already registered
    API-->>AP: 409 email_in_use
  else new login
    AU->>DB: Insert auth user
    DB->>DB: Trigger handle_new_user makes a pending organization and profile
    DB->>DB: Triggers fill slug and create the usage row
    AU-->>API: User id
    API->>DB: admin_provision_account
    DB->>DB: Check or repair organization and profile
    DB->>DB: Set name, slug, plan, status created, write audit row
    alt function raised an error
      DB-->>API: Error, nothing changed
      API->>DB: discard_empty_pending_account
      API->>AU: Delete the user
      API-->>AP: 409 or 422 with the reason
    else success
      DB-->>API: Organization id
      API->>AU: Send password setup email
      AU->>EM: Email with one-time link
      API-->>AP: 201 created, setup email sent
    end
  end
```

Details a developer needs:

- Step 4 uses `auth.admin.createUser({ email, email_confirm: true, user_metadata: { full_name } })`. Nothing is emailed by this call.
- Step 13 is needed because `accounts.owner_user_id` is `ON DELETE RESTRICT`: the login cannot be deleted while its organization row exists. `discard_empty_pending_account(p_owner_user_id)` (6.2) deletes the organization only if it is `pending` and has no other member, no contacts and no WhatsApp connection. It also refuses a login that has ever signed in, belongs to another organization or does not exist (082).
- Step 17 uses `auth.resetPasswordForEmail(email, { redirectTo: SITE + '/auth/callback?next=/reset-password' })`. The Supabase "Reset password" email template must use the token-hash link form described in `docs/auth-emails.md`, because the owner opens it in a browser that never visited the app. Reword that template to read "Set or reset your password", since it now serves both purposes.
- If step 17 fails, the organization still exists in `created`. The page shows "Created, but the email could not be sent" and a Resend button.

### 9.2 Owner's first login

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant EM as Owner's mailbox
  participant APP as Web app
  participant AU as Supabase Auth
  participant DB as Postgres
  Owner->>EM: Opens the setup email
  Owner->>APP: Clicks the link to /auth/callback
  APP->>AU: Verify the one-time code
  alt link expired or already used
    AU-->>APP: otp_expired
    APP-->>Owner: Login page, "This link has expired"
    Owner->>APP: Forgot password, enters email
    APP->>AU: Send a new link
    AU->>EM: New email
    Note over Owner,EM: Back to step 1. You are not involved.
  else valid
    AU-->>APP: Session
    APP-->>Owner: Redirect to /reset-password
    Owner->>APP: Chooses a password
    APP->>AU: Update password
    APP-->>Owner: Redirect to /dashboard
    Owner->>APP: Dashboard loads
    APP->>DB: start_trial_if_created
    DB->>DB: created to trial, trial_ends_at set, audit row
    APP-->>Owner: Dashboard with "14 days left" and a getting-started list
  end
```

Why the setup link is not a problem any more: Supabase's emailed links last 1 hour by default and its documentation advises against more than a day. Set "Email OTP expiration" to 86,400 seconds, and rely on the `alt` branch above for everyone who opens the email later. The login page already turns `otp_expired` into `/login?error=link_expired` (`src/lib/auth/callback.ts`); add a "Send me a new link" button to that message. The trial clock starts at step 16, not when you created the organization.

Known risk: some company mail systems open every link in an email to scan it, which uses up a one-time link before the person clicks. If a customer reports that every link "has expired", add a page that shows a Continue button and verifies the code only when it is pressed. Not built at launch.

### 9.3 Inviting a team member

```mermaid
sequenceDiagram
  autonumber
  actor Admin as Owner or admin
  actor Mate as Teammate
  participant APP as Web app
  participant AU as Supabase Auth
  participant DB as Postgres
  Admin->>APP: POST /api/account/invitations with a role
  APP->>APP: requireWritable admin
  APP->>DB: Count members and open invitations against max_users
  alt already full
    APP-->>Admin: 402 plan_limit_users
  else room left
    APP->>DB: Insert invitation, token stored hashed
    APP-->>Admin: Link https://app.yourdomain.com/join/TOKEN, valid 7 days
  end
  Admin->>Mate: Sends the link by WhatsApp or email
  Mate->>APP: Opens the link
  APP->>DB: Peek: is it valid, which organization
  Mate->>AU: Signs up with email and password
  AU->>DB: Insert user, trigger makes a personal pending organization
  AU->>Mate: Confirmation email
  Mate->>APP: Confirms, returns to /join/TOKEN
  Mate->>APP: POST /api/invitations/TOKEN/redeem
  APP->>DB: redeem_invitation
  DB->>DB: assert_account_writable for the organization being joined
  DB->>DB: Move profile, seat trigger locks the organization and counts
  alt no seat left
    DB-->>APP: plan_limit_users, nothing changed
    APP-->>Mate: "This team is full. Ask the owner to upgrade."
  else seat available
    DB->>DB: Mark invitation used, delete the empty personal organization
    APP-->>Mate: Redirect to /dashboard
  end
```

This is the existing flow (`src/app/api/account/invitations/route.ts`, `055_authz_membership_holes.sql`) with three additions: `requireWritable`, the early seat warning at step 3, and the two checks inside the database at steps 15 and 16. The early warning is a courtesy; the trigger is the real limit, because two people can redeem at the same moment.

### 9.4 Sending a message

```mermaid
sequenceDiagram
  autonumber
  actor Agent
  participant R as POST /api/whatsapp/send
  participant S as send-message.ts
  participant G as sending/gate.ts
  participant DB as Postgres
  participant M as Meta
  Agent->>R: Conversation id and message
  R->>R: requireWritable agent, per-user rate limit
  R->>S: sendMessageToConversation
  S->>DB: Load conversation, contact, WhatsApp token
  S->>G: withSendPermit with account, contact, address, kind, template category, source
  G->>DB: authorize_send
  alt refused
    DB-->>G: account_not_writable, contact_opted_out or plan_limit_broadcast_recipients
    G-->>S: Refusal, Meta is not called
    S-->>R: Error with the code
    R-->>Agent: 403, 409 or 402
  else ok
    DB-->>G: ok, counters updated
    G->>M: POST messages
    M-->>G: WhatsApp message id
    G-->>S: Result
    S->>DB: Insert message row
    R-->>Agent: 200 with the message
  end
```

The same steps 5 to 13 run for `/api/v1/messages`, for every automation step, every flow node, every AI reply, every reaction and every broadcast recipient. Only `p_source` differs.

### 9.5 Incoming message

```mermaid
sequenceDiagram
  autonumber
  participant M as Meta
  participant W as POST /api/whatsapp/webhook
  participant DB as Postgres
  participant P as inbound/process.ts
  participant E as Flows, automations, AI
  participant G as Send gate
  participant K as Worker
  M->>W: Signed delivery
  W->>W: Read raw body, check signature
  alt bad signature
    W-->>M: 401
  else good
    W->>DB: Insert webhook_inbox row, status processing, lease 2 minutes
    alt insert failed
      W-->>M: 500, Meta will retry
    else saved
      W-->>M: 200 received
      W->>P: Process after the response
      P->>DB: Find organization by phone number id, write it on the inbox row
      alt organization cancelled or number unknown
        P->>DB: Inbox row done, nothing stored
      else
        P->>DB: Upsert contact as inbound, insert message, update conversation
        P->>DB: STOP or START word: set or clear the opt-out
        alt organization suspended
          P->>DB: Message marked handled, inbox row done
        else writable
          P->>E: Flows, then automations, then AI reply
          E->>G: Each reply goes through the gate
          P->>DB: Deliver customer webhook or queue its retry
          P->>DB: Message marked handled, inbox row done
        end
      end
    end
  end
  Note over P,DB: Any database error is thrown. The row stays processing.
  K->>DB: claim_webhook_inbox: rows whose lease ran out
  K->>P: Process again
  P->>DB: Message already stored and not marked handled: run the follow-up steps
```

Since phase 5 one part of this differs from the diagram and already runs: a STOP is saved **before** Meta is answered, and if it cannot be saved the delivery is answered 500 so that Meta sends it again. START is recorded during processing.

What changes in the code, and why:

| Today (`src/app/api/whatsapp/webhook/route.ts`) | New |
| --- | --- |
| Answers 200, then processes in `after()`. A crash in between loses the delivery. | Saves the delivery, then answers. |
| On a database error while looking up the number (lines 383 to 390) it logs and `continue`s. On a failed message insert (lines 780 to 783) it logs and `return`s. Either would let a retry design mark the delivery done. | Those branches `throw`. Only two outcomes exist: processing finished, or the row stays leased and is retried. "No organization has this number" is a finished outcome, counted for `/admin/system`. |
| A replayed delivery finds the message already stored and stops, so a crash after storing but before the automations means no automatic reply. | `messages.inbound_handled_at` is set only after the follow-up steps finish. A retry that finds the message stored but not handled runs them. |
| Contact created with no marker. | `created_via = 'inbound'`, so it is never refused by the contact limit. |

One honest limit: if the worker dies **between** two follow-up steps (say the flow replied but the automation did not), the retry runs all of them again, so the customer's customer may get the flow reply twice. This is rare, and a doubled reply is better than a lost one. Five attempts, then the row is `failed` and shows in `/admin/system`.

Deliveries are kept 7 days (*estimate*) and then deleted by the nightly job. They contain message text, so they are covered by the same privacy rules as `messages`.

### 9.6 Broadcast

```mermaid
sequenceDiagram
  autonumber
  actor Agent
  participant R as POST /api/broadcasts
  participant DB as Postgres
  participant T as Ticker
  participant K as Worker tick
  participant G as Send gate
  participant M as Meta
  Agent->>R: Template, audience, optional send time
  R->>R: requireWritable agent
  R->>DB: Resolve audience, drop opted-out and invalid numbers
  R->>DB: reserve_quota for the number of recipients
  alt over the monthly limit
    DB-->>R: Refused
    R-->>Agent: 402 with limit and used, nothing created
  else reserved
    R->>DB: Insert broadcast and recipients in one function
    R->>DB: enqueue_job broadcast.pump, dedupe key per organization
    R-->>Agent: 202 with counts
  end
  loop every 2 seconds
    T->>K: POST /api/internal/tick
    K->>DB: claim_jobs, one turn per organization
    DB-->>K: This organization's pump job
    K->>DB: Take the oldest sending broadcast, next 50 pending recipients, mark sending
    loop each recipient
      K->>G: withSendPermit, prepaid
      G->>M: Template message
      M-->>G: Accepted or refused
      K->>DB: Recipient sent or failed
    end
    K->>DB: heartbeat_job between recipients
    alt recipients remain
      K->>DB: complete_job, then enqueue the pump again
    else broadcast finished
      K->>DB: Broadcast sent, release_quota for recipients that never reached Meta
      K->>DB: complete_job, enqueue again if another broadcast is waiting
    end
  end
  DB-->>Agent: Progress through Realtime on the broadcasts row
```

- The browser can be closed after step 9.
- Between two chunks of one organization's broadcast, every other organization's work gets a turn.
- If a pump job cannot be queued at the moment another one finishes (a rare timing overlap), `lifecycle.sweep` finds any organization with a `sending` broadcast, pending recipients and no live pump job, and queues one. It runs every minute.
- Scheduled broadcasts: the same job with `run_at` set to the send time. This makes the existing `scheduled` status work.

### 9.7 Billing: manual payment (launch) and Razorpay (later)

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  actor You
  participant K as Worker
  participant EM as Email service
  participant A as Admin API
  participant DB as Postgres
  K->>EM: "Your trial ends in 3 days" with plan prices and how to pay
  Owner->>You: Pays by UPI or bank transfer, sends the reference
  You->>A: POST payments with amount, date, reference, plan, period
  A->>DB: record_manual_payment
  DB->>DB: Same reference seen before? Return it and stop
  DB->>DB: Subscription row, payment row, next invoice number, invoice row
  DB->>DB: Plan and current_period_end set, status active, audit rows
  A-->>You: 201 with the invoice number
  K->>EM: "Payment received" with a link to the invoice
  Note over K,DB: 7 days and 1 day before current_period_end
  K->>EM: "Payment due"
  Note over K,DB: current_period_end passes with no payment
  K->>DB: active to past_due, grace 7 days
  K->>EM: "Payment overdue"
```

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant B as Billing API
  participant RZ as Razorpay
  participant W as Razorpay webhook route
  participant DB as Postgres
  participant K as Worker
  Owner->>B: POST /api/billing/subscribe with plan and interval
  B->>RZ: Create subscription, organization id in notes
  RZ-->>B: Subscription id
  B->>DB: Insert subscription, slot current, status created
  B-->>Owner: Checkout details
  Owner->>RZ: Approves the mandate, first payment
  RZ->>W: subscription.activated and subscription.charged, signed
  W->>W: Check signature on the raw body
  W->>DB: Save delivery to webhook_inbox
  W-->>RZ: 200
  K->>DB: Insert billing_events row by event id
  alt already there
    K->>DB: Stop, repeated delivery
  else first time
    K->>RZ: Fetch the subscription as it is now
    RZ-->>K: Current state and latest payment
    K->>DB: Update subscription, insert payment and invoice
    K->>DB: If slot is current: plan, period end, status active
  end
  Note over RZ,K: Each renewal repeats from step 7
```

### 9.8 Suspension and recovery

```mermaid
sequenceDiagram
  autonumber
  participant K as Worker, lifecycle.sweep
  participant DB as Postgres
  participant EM as Email service
  actor Owner
  participant APP as Web app
  participant M as Meta
  actor You
  K->>DB: Organizations in past_due with grace_ends_at in 2 days
  K->>EM: "Service will pause in 2 days"
  K->>DB: Organizations in past_due with grace_ends_at passed
  K->>DB: account_transition to suspended, non_payment
  DB->>DB: Waiting automation steps expired, flow runs ended, broadcasts stopped
  K->>EM: "Service paused. Your data is safe for 30 days."
  Owner->>APP: Logs in
  APP-->>Owner: Dashboard, read-only, banner "Pay to continue"
  Owner->>APP: Tries to send a message
  APP-->>Owner: 403 account_suspended
  M->>APP: A customer of theirs writes in
  APP->>DB: Message stored, no automatic reply
  Owner->>APP: Revokes an API key
  APP->>DB: Allowed, a safety action
  Owner->>You: Pays
  You->>DB: record_manual_payment
  DB->>DB: suspended to active
  APP-->>Owner: Full access. Stored messages are in the inbox. Nothing fires late.
```

### 9.9 Deleting an organization

```mermaid
sequenceDiagram
  autonumber
  participant K as Worker, account.delete job
  participant DB as Postgres
  participant M as Meta
  participant RZ as Razorpay
  participant ST as Storage
  participant AU as Supabase Auth
  K->>DB: Insert account_deletions with slug, name, member user ids
  K->>M: Unsubscribe the app from the WhatsApp account, best effort
  K->>DB: Delete whatsapp_config row, step whatsapp_disconnected
  K->>RZ: Cancel any live subscription
  K->>DB: Step billing_cancelled
  K->>ST: Delete files under account-ID in chat-media, flow-media, exports, and member avatars
  K->>DB: Step files_deleted
  K->>DB: Delete the accounts row, cascades to all customer data and profiles
  K->>DB: Step rows_deleted
  loop each recorded member user id
    K->>AU: Delete the login
  end
  K->>DB: Step users_deleted, then done, audit row
```

- The job has `ignores_account_state = true`, so it runs for a cancelled organization.
- Each step is recorded, so a crashed job starts again at the first unfinished step. Step 1 is what makes that possible after the organization row is gone.
- The logins are deleted **after** the organization row. Before it, `accounts.owner_user_id` blocks deleting the owner, and deleting any member would cascade into rows they created (6.8).
- After step 10 the email addresses are free to be used again.
- Invoices, payments, the audit log and the `account_deletions` row remain.
- Backups still hold the data until they expire: 7 days for Supabase's, and your own retention (15.4). Say so in the privacy policy.

## 10. The send gate

**Rule: no code may call Meta to send a message except through `src/lib/sending/gate.ts`.** Built in phase 5.

```ts
// src/lib/sending/gate.ts
export async function withSendPermit<T>(
  ctx: {
    accountId: string;
    contactId: string | null;
    phone: string | null;     // the exact address being sent to
    kind: 'session' | 'template' | 'reaction';
    templateCategory: string | null;
    source: 'inbox' | 'api' | 'automation' | 'flow' | 'ai' | 'broadcast' | 'system';
    prepaid?: boolean;        // broadcast recipients, whose quota is already reserved
  },
  work: (sender: Sender) => Promise<T>,  // text, template, media, buttons, list, reaction
): Promise<T>;
```

`withSendPermit` calls `authorize_send(...)` with the service role. Unless the answer is `ok` it throws and `work` does not run. One permit is one message:

- The sender refuses another address (other forms of the same number are allowed), another kind, a second send after a success or an unknown delivery, and two sends at once. `template` and `media` also refuse another account.
- It closes when `work` ends.
- A unit charged for a template is given back only if no request was handed to Meta and no delivery is unknown.

A refusal is a `SendRefusedError`: `account_pending`, `account_suspended` or `account_cancelled` (403), `contact_opted_out` (409), `plan_limit_broadcast_recipients` (402), `contact_not_found` (404). A database error or an answer the code does not know is a plain error, and nothing is sent.

| Path | File | Source, and what is particular |
| --- | --- | --- |
| Inbox send, public API send | `src/lib/whatsapp/send-message.ts` | `inbox` or `api` |
| Reaction | `src/app/api/whatsapp/react/route.ts` | `inbox`, kind `reaction` |
| Automation step | `src/lib/automations/meta-send.ts` | `automation` |
| Flow node and AI auto-reply | `src/lib/flows/meta-send.ts` | `flow` or `ai`. The AI reply also skips an opted-out contact before calling the model |
| API broadcast, resume | `src/lib/whatsapp/broadcast-core.ts` | `broadcast`, prepaid |
| Dashboard broadcast | `src/app/api/whatsapp/broadcast/route.ts` | `broadcast`, prepaid: the route reserves for all recipients first |
| STOP confirmation | `src/lib/sending/confirmation.ts` | `system`, free-form text only |
| Typing indicator, template submit and edit, media upload | `src/lib/whatsapp/meta-api.ts` | Not message sends; not gated |

What the gate decides, in order:

1. **Status.** Not writable → refused.
2. **Ownership.** A named contact must belong to the organization.
3. **Opt-out.** Found by the contact, by the number (also its trunk-0 forms) or by the WhatsApp user id, inside the one organization. An opted-out contact gets no template from any source, and nothing from automations, flows, AI or broadcasts. A person (inbox) and the public API may still send free-form messages and reactions, which Meta allows only inside the 24-hour window.
4. **Quota.** A template that is not prepaid takes one unit unless its category is Utility or Authentication.
5. **Count.** `messages_sent` counts authorisations, not deliveries.

**Which category counts** (`src/lib/whatsapp/template-send-category.ts`): the row's own only when Meta accepted it (it has a Meta id) and its language is exactly the one sent. Any other send with a row counts as Marketing, and a send without a row is charged too. A change Meta makes is stored by its `template_category_update` webhook, which must be switched on in the Meta app; otherwise it arrives only with "Sync from Meta". A category changed by an edit, and every category after the WhatsApp Business Account changes, counts as Marketing until Meta reports it again.

**STOP and START** (`src/lib/sending/opt-out.ts`, handled in the webhook). The whole message, case and extra spaces ignored: `STOP`, `UNSUBSCRIBE`, `STOP ALL`, `बंद`, `रोको` opt out; `START`, `SUBSCRIBE` opt back in. For a tapped template quick-reply button, the label decides when it is one of these words. Under any other label, a hidden payload that is a STOP word still opts out, but a START payload does not opt back in; a payload opts back in only when the button has no label. A reply button or list row we sent counts by its title and can only opt out. A STOP is saved before Meta is answered, ends the contact's active flow runs and waiting automations, and is confirmed once (only when the state changes and the account may send). A STOP to a cancelled account is not recorded. Only the contact can clear an opt-out, by sending START.

**This changes what existing automations and flows do:**

- A flow or automation keyed on one of these words no longer starts. This includes a menu button labelled "Stop".
- When a contact's first message is such a word, the new-contact and first-message triggers are skipped, and they do not fire later either: the contact and its first message already count as seen.

The `message.received` webhook of the public API is still sent.

**Open gaps**

- With several Meta apps, a delivery whose app cannot be confirmed is dropped with 200, so a STOP in it is lost.
- The SQL checks (`supabase/ci/`) have never run in CI, and nothing has been tried against a real WhatsApp account or looked at in a browser.
- Meta's own "stop marketing messages" setting (`user_preferences` webhook) is not handled. Meta refuses those sends (error 131050), and a single send to such a user still uses a quota unit.

The other accepted limits are listed under "What follows" in decision 0007.

How the rule is kept true:

- `src/guards/send-gate.test.ts` reads every file under `src/` and fails if one outside `src/lib/sending/` loads one of the six send functions.
- Browsers can still create broadcasts and recipient rows until phase 6 (6.6). Every send from the server passes the gate, whatever the row says.

---
## 11. Background work

### 11.1 Worker and ticker

Today (checked in the code): incoming processing and API broadcasts run in `after()` inside the web process; dashboard broadcasts are sent by the browser tab, 10 per call; automation waits and flow timeouts need an outside scheduler to call `/api/automations/cron` and `/api/flows/cron`, and nothing in the repository does; scheduled broadcasts have a status but no launcher; outgoing customer webhooks are tried once.

Design:

```mermaid
flowchart LR
  subgraph Producers
    A["Web routes<br/>create broadcast, webhook retry"]
    B["Worker timers<br/>inside the tick"]
  end
  Q[("jobs")]
  I[("webhook_inbox")]
  APE[("automation_pending_executions<br/>already a queue")]
  TK["ticker.mjs<br/>POST tick, wait, sleep 2 s"]
  subgraph Worker["worker container, Next.js"]
    RT["/api/internal/tick"]
    RUN["jobs/run.ts<br/>budget 20 s"]
    H["handlers"]
  end
  M["Meta"]
  A --> Q
  B --> Q
  TK --> RT
  RT --> RUN
  RUN -->|claim_jobs| Q
  RUN -->|claim_webhook_inbox| I
  RUN -->|claimable_automation_executions| APE
  RUN --> H
  H -->|send gate| M
  H -->|complete, fail, heartbeat| Q
```

- **`worker`** is the same image as `web`, started with `APP_ROLE=worker` and no published port. `src/proxy.ts` makes it answer 404 for everything except `/api/internal/*` and `/api/health`, and makes `web` answer 404 for `/api/internal/*`.
- **`ticker`** is the same image running `node scripts/ticker.mjs`: call the tick route, wait for the answer, sleep 2 seconds if the answer said `idle`, otherwise call again at once. About 40 lines of plain JavaScript with no dependencies. The `Dockerfile` copies `scripts/ticker.mjs` into the final image.
- **Why not a loop inside the app** (`instrumentation.ts`): Next.js requires `register()` to finish before the server accepts requests, and on shutdown it finishes only in-flight requests and `after()` callbacks. A free-running loop is neither, so it would be cut off mid-send. With the ticker, every unit of work **is** an in-flight request, and Next.js's own graceful shutdown covers it.
- **Shutdown.** `docker compose stop` sends `SIGTERM`. The ticker stops calling. The worker finishes the tick in progress (at most the 20-second budget plus one send). Both services get `stop_grace_period: 60s`. Anything still unfinished is protected by its lease and is retried.
- **One tick** does, in order: write the worker heartbeat; claim and process overdue inbox rows; run due automation waits (the function `/api/automations/cron` uses, every tick but at most every 15 seconds); run flow timeouts (at most once a minute); queue the periodic jobs below if they are due; then `claim_jobs` and run handlers until the budget is used.
- **A second worker** is another `worker` plus `ticker` pair. Safe by design: `FOR UPDATE SKIP LOCKED`, the dedupe index and conditional claims mean two workers never do the same work.

### 11.2 Fairness and safety

| Concern | Mechanism |
| --- | --- |
| One customer's huge broadcast delays others | `claim_jobs` ranks ready jobs per organization and takes everyone's first before anyone's second. A broadcast is sent 50 recipients at a time and goes back to the end of the line after each chunk. |
| Two workers sending the same organization's broadcast | One pump job per organization, by the partial unique index on `dedupe_key` |
| Urgent work stuck behind bulk work | `priority`: 1 incoming retries, 3 automation and customer-webhook retries, 5 default, 7 broadcast pump, 9 nightly work |
| A worker dies mid-job | The lease runs out; `claim_jobs` returns the job to `ready` or buries it |
| A long job outlives its lease | `heartbeat_job` every 30 seconds; if it returns false the handler stops at once |
| Suspended organizations | Not claimed, unless `ignores_account_state` |
| A job that always fails | Waits 1, 5, 30, 120 minutes between attempts (*estimate*); after `max_attempts` it is `dead`, alerts you, and waits for Retry |
| Old rows piling up | Nightly: delete `done` jobs older than 7 days, `dead` older than 30, inbox rows older than 7 (*estimates*) |

### 11.3 Job kinds

| Kind | Queued by | Does | `ignores_account_state` |
| --- | --- | --- | --- |
| `broadcast.pump` | `POST /api/broadcasts`, `/api/v1/broadcasts`, resume, the sweep | Next 50 recipients of the organization's oldest `sending` broadcast | No |
| `outbound_webhook.deliver` | `src/lib/webhooks/deliver.ts` on a first failure | Retries a customer's webhook. The existing rule (disable after 15 failures in a row) stays. | No |
| `lifecycle.sweep` | Tick, every minute, dedupe key by minute | Trial ended, grace ended, period ended, 30 days suspended, deletion due; reminder emails; stuck `sending` recipients; missing pump jobs; unconfirmed sign-ups | Platform job |
| `email.send` | Lifecycle and billing code | One email through SMTP; dedupe key stops repeats | Yes |
| `usage.reconcile` | Tick, nightly | Recount `contacts_count`; sum file sizes per organization into `storage_bytes` | Platform job |
| `whatsapp.token_check` | Tick, nightly | Calls Meta with each stored token; writes `token_status` (after migration 094; before it, logs only) | Platform job |
| `maintenance.prune` | Tick, nightly | Deletes old jobs, inbox rows, expired exports | Platform job |
| `account.export` | Admin route (later the owner's button) | Builds a zip of the organization's rows as JSON lines plus a file list; stores it in the private `exports` bucket; link valid 7 days | **Yes** |
| `account.delete` | Admin route; the sweep when `delete_after` passes | Section 9.9 | **Yes** |
| `billing.reconcile` (work package 10) | Tick, nightly | Fetches every live Razorpay subscription and corrects differences | Platform job |
| `media.retention` (work package 12) | Tick, nightly | Deletes media older than the plan's retention period | Platform job |

Automation waits and flow timeouts add no job rows: `automation_pending_executions` and `flow_runs` already are their queues, and the tick calls the existing functions directly.

### 11.4 What the handlers must guarantee

- **Run twice safely.** A job may run again after a crash. Sends are protected by marking the recipient `sending` first; emails by a dedupe key; billing by the event ID; deletion by the recorded step.
- **Never hold a database transaction across a call to Meta.** Mark, call, record.
- **Stop when the lease is lost.**

### 11.5 Why Postgres is enough

Plan section 7.1 assumes about 10,000 messages per customer per month. At 100 customers that is 1 million a month, about 0.4 per second on average; at 500 customers, about 2 per second (*estimates*). A Postgres table handles this without strain, is backed up with everything else, and costs nothing extra. Redis would add a service to run, monitor and pay for, with no benefit at this size.

## 12. Billing

### 12.1 What is built when

| Stage | How customers pay | Work package |
| --- | --- | --- |
| Pilot and early customers | UPI or bank transfer to you. You record it in `/admin`. The system issues the invoice, sets the paid period, reminds, and suspends if the next payment does not come. | 8 |
| When chasing takes more than about 2 hours a month | Razorpay subscriptions for those who want autopay. Manual stays available. | 10 |

Trial expiry, reminders and email sending are in the **same** work package as the first payment, so nobody is ever charged by a system that cannot also remind and suspend.

### 12.2 Prices

Stored in `plans` in paise, before tax: 99,900, 199,900 and 449,900 a month; yearly is ten months' price. What the customer actually pays depends on your GST status (12.6):

| | Starter | Growth | Business |
| --- | --- | --- | --- |
| Not GST-registered: customer pays | ₹999 | ₹1,999 | ₹4,499 |
| GST-registered, 18%: customer pays | ₹1,178.82 | ₹2,358.82 | ₹5,308.82 |

The setup fee (₹4,999) is waived for the first 10 customers, so nothing in the system handles it at launch. Before customer 11, add a `purpose` column to `payments` (`service` or `setup`) and a matching argument to `record_manual_payment`, so that a setup payment gets its own invoice without extending the paid period. It is listed in work package 10.

### 12.3 Razorpay (work package 10)

Set up once: one Razorpay plan per price and interval, their IDs stored in `plans.razorpay_plan_id_monthly` and `_yearly`; one webhook pointing at `/api/billing/razorpay/webhook`.

Rules:

1. **Verify the raw body.** `X-Razorpay-Signature` is an HMAC-SHA256 of the body with the webhook secret. Reuse the approach in `src/lib/whatsapp/webhook-signature.ts` and `webhook-body.ts`.
2. **Handle each event once.** Razorpay sends an `x-razorpay-event-id` header. It is the primary key of `billing_events`; a second delivery stops there.
3. **Do not trust the event's contents or order.** Fetch the subscription from Razorpay and write what it says now. Running this twice, or with events out of order, ends in the same state.
4. **Only the `current` subscription can change the organization.** An event for a `next` or `ended` subscription updates that row and nothing else. This is what stops the old subscription's "cancelled" event from cancelling a customer who has just changed plan.
5. **The browser is never believed** about a payment. Only the webhook, the nightly reconcile, or you.

| Razorpay state of the `current` subscription | What we do |
| --- | --- |
| `authenticated` | Save it. Nothing else. |
| `active`, with a new captured payment | Insert `payments` and `invoices`; set `current_period_end`; organization → `active` (unless suspended for `policy`) |
| `pending` (a charge failed; Razorpay is retrying) | Organization → `past_due`. `account_transition` sets the 7-day grace once; repeats change nothing because the status is already `past_due`. Email the owner. |
| `halted` (Razorpay stopped retrying) | Stay `past_due`; the sweep suspends when the grace ends |
| `cancelled`, `completed`, `expired` | Subscription → `ended`. If a `next` subscription exists and is `authenticated` or `active`, it becomes `current` and the organization continues. Otherwise the organization continues until `current_period_end`, then → `cancelled`. |

Razorpay retries failed charges itself; its documentation does not say how many times, so the grace period does not depend on it. The nightly `billing.reconcile` job covers a webhook that never arrived.

API for the customer:

| Method and path | Request | Success | Errors |
| --- | --- | --- | --- |
| `POST /api/billing/subscribe` | `{ "plan_id": "growth", "interval": "month" }` | `200 { "subscription_id": "sub_…", "key_id": "rzp_…" }` for Razorpay Checkout | `409 already_subscribed`, `422 invalid` |
| `POST /api/billing/change-plan` | `{ "plan_id": "business", "interval": "month" }` | `200 { "mode": "updated" }` or `200 { "mode": "authorise", "subscription_id": "sub_…", "key_id": "…" }` | `409 no_subscription`, `409 change_pending` |
| `POST /api/billing/cancel` | – | `200 { "ends_at": "…" }` | `409 no_subscription` |

### 12.4 Changing plan without charging twice

One rule for every payment method: **a new price starts at the next renewal. An upgrade's higher limits apply immediately; a downgrade's lower limits apply at the renewal.** You give away at most the rest of one month's difference on an upgrade, and in return there is no proration to compute, explain or get wrong.

| Payment method | Razorpay allows changing the subscription? | What `change-plan` does |
| --- | --- | --- |
| Card | Yes | `PATCH /v1/subscriptions/{id}` with the new plan and `schedule_change_at: "cycle_end"`. The subscription stays the same row and slot. |
| UPI | No ("subscriptions cannot be updated when payment mode is UPI") | Replacement, below |
| eMandate | No ("immutable post-authentication") | Replacement, below |
| Manual | – | You record the next payment against the new plan |

Replacement, in an order that cannot double charge or strand the customer:

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant B as Billing API
  participant RZ as Razorpay
  participant DB as Postgres
  participant K as Worker
  Owner->>B: change-plan to Business
  B->>RZ: Create subscription on the new plan, first charge on the old one's period end
  B->>DB: Insert subscription, slot next, replaces the current one
  B-->>Owner: Checkout to authorise the new mandate
  alt owner abandons
    K->>RZ: After 24 hours cancel the unauthorised subscription
    K->>DB: Slot next to ended. Old subscription untouched.
  else owner authorises
    RZ->>K: New subscription authenticated
    K->>DB: Upgrade only: plan_id switches now
    K->>RZ: Cancel the old subscription at the end of its cycle
    Note over RZ,K: Period end arrives
    RZ->>K: Old subscription cancelled
    K->>DB: Old slot ended, next becomes current, plan_id switches if a downgrade
    RZ->>K: New subscription charged
    K->>DB: Payment, invoice, new period end
  end
```

The old subscription is cancelled only **after** the new one is authorised, so a customer who closes the checkout window keeps what they had. The new one's first charge is dated at the old one's period end, so no period is paid twice. Whether Razorpay takes a small refundable authorisation amount at step 4 depends on the payment method (*unverified; confirm in Razorpay test mode*).

### 12.5 Cancelling

`POST /api/billing/cancel` cancels the Razorpay subscription at the end of the cycle and sets `cancel_at_period_end`. For manual payers, you set it in `/admin`. The organization stays `active` until `current_period_end`; the sweep then moves it to `cancelled`, which sets `delete_after` 30 days ahead and emails the owner. No refunds for part-months is the simplest policy; put it in the terms.

### 12.6 Invoices, with or without GST

*Have an accountant confirm this section before the first invoice. It is a design, not tax advice.*

Whether you must register for GST depends on your yearly turnover and state; third-party summaries of the law put the threshold for services at ₹20 lakh in most states (*unverified*). At the planned prices that is roughly 85 to 90 paying customers on the plan's assumed mix (*estimate*). So the system must work on both sides of registration:

| `platform_settings.gst_registered` | Document | Amount charged | Tax lines |
| --- | --- | --- | --- |
| `false` | "Invoice" (not "Tax invoice"), no GSTIN of yours, no tax lines | The plan price | None. `taxable_paise = total_paise`. |
| `true` | "Tax invoice" with your GSTIN, the buyer's GSTIN if given, service code | Plan price plus 18% | CGST plus SGST when the buyer's state is yours, IGST otherwise |

- One invoice per captured payment, numbered from `invoice_sequences`, one series per financial year (April to March): `FG/26-27/000001`. The number is taken inside the transaction that inserts the invoice, so none repeats and none is skipped.
- Seller and buyer details are copied into the invoice. It never changes afterwards; the database refuses.
- A mistake is corrected by a credit note and a new invoice. Credit notes are not built at launch: do the first ones by hand with your accountant.
- Customers download invoices from Settings → Billing as a printable page.
- **The day you register**, three things change together: switch the setting; tell customers the price now carries 18% GST; and, if Razorpay is live, create new Razorpay plans at the tax-inclusive amounts and move subscribers at their next renewal using 12.4. Registering voluntarily before launch avoids this step and lets business customers claim the tax back. That is decision 7 in section 20.

## 13. WhatsApp connection

### 13.1 Pilot: each customer's own Meta app

Why not your app: with Standard access, Meta lets an app use a permission only for "app users who have a role on the requesting app", and calls on WhatsApp accounts your business does not own "return error code 200". Reaching other businesses needs Advanced access, which needs business verification and App Review. Until that is granted, each pilot customer uses a Meta app in their own business. The code already supports this (setup B in `docs/multi-waba.md`, `src/lib/whatsapp/app-binding.ts`).

Per pilot customer, on a screen-share (about an hour, *estimate*):

1. In the customer's Meta business: create an app with the WhatsApp product, add the phone number, create a system user and a permanent token with `whatsapp_business_messaging` and `whatsapp_business_management`.
2. In the app's WhatsApp settings: webhook address `https://app.yourdomain.com/api/whatsapp/webhook`, the verify token, subscribe to `messages`.
3. In your server: add the app's secret to the comma-separated `META_APP_SECRET` and restart `web` and `worker` (a few seconds; do it outside business hours).
4. In the customer's CRM, Settings → WhatsApp: Phone Number ID, WhatsApp Business Account ID, token, PIN. The app verifies the number, registers it and subscribes the account.
5. The customer adds a payment method in WhatsApp Manager.

Costs of this route, stated plainly: you hold customers' app secrets in your server settings, each new customer needs a restart, and it does not scale past a handful. It is a pilot route only. Keep a private list of which secret belongs to which customer so a departed customer's secret can be removed.

### 13.2 After Meta's approval: your app, then Embedded Signup

Once App Review grants Advanced access, new customers give your app access to their WhatsApp account instead of creating their own app: one secret, no restarts. Embedded Signup (work package 11) then removes the screen-share: the customer clicks "Connect WhatsApp", logs in to Meta in a pop-up and picks a number. Meta deprecated Embedded Signup versions 2 and 3 on 15 October 2026; build on version 4. Per Meta's Tech Provider guide, all server to server:

1. The browser posts the returned code, WhatsApp account ID and phone number ID to `POST /api/whatsapp/embedded-signup/complete` (admin role, writable).
2. The server exchanges the code for the customer's business token (`GET /oauth/access_token` with your app ID and secret). Do it at once; Meta does not publish how long the code lasts.
3. `POST /<WABA_ID>/subscribed_apps`.
4. `POST /<PHONE_NUMBER_ID>/register` with a six-digit PIN.
5. Save `whatsapp_config` with `connection_method = 'embedded_signup'`, token encrypted.
6. Show "Add a payment method in WhatsApp Manager" as a checklist step; Meta says the customer is fully onboarded only after that.

Steps 3 to 5 already exist inside `src/app/api/whatsapp/config/route.ts`; move them to a shared helper and call it from both routes. Errors: `400 code_exchange_failed` (nothing saved), `409 number_in_use` (already connected to another organization; the unique index from migration 013 guarantees this).

### 13.3 Webhook

- **One address for everyone**, routed by `phone_number_id` after the signature check. Exists and is sound.
- **Durable** (9.5).
- **Address check.** Today the `GET` handler decrypts every organization's verify token and accepts a match with any of them. With many organizations that is slow, and any customer's token validates your address. Add `META_WEBHOOK_VERIFY_TOKEN`, checked first. Keep the per-organization tokens only for customers on their own Meta app.
- **Unknown numbers.** Deliveries whose phone number matches no organization are counted and shown in `/admin/system`. They usually mean a half-finished connection.

### 13.4 Tokens

Already in place and kept: AES-256-GCM encryption with `ENCRYPTION_KEY` (`src/lib/whatsapp/encryption.ts`); browsers cannot read the columns (074); rotation with `npm run secrets:reencrypt`.

Added: the nightly `whatsapp.token_check` job, so a broken connection shows in `/admin` and in the customer's dashboard before they notice missing messages; and the key-loss control in 15.3.

### 13.5 Meta API version

`src/lib/whatsapp/meta-version.ts` falls back to `v21.0`, which Meta lists as available until 21 January 2027: three weeks after this document's date. After that date Meta does not return an error; it silently serves the call with the oldest supported version. In work package 1: change `DEFAULT_META_API_VERSION` to `v25.0` (available until 29 July 2028), set `META_API_VERSION=v25.0` explicitly on the server, and test send, template submit, media upload and the webhook on staging first. Put a calendar reminder for March 2028 to move again.

### 13.6 What to tell every customer before they pay

Meta limits how many people a new business can message per day, and the limit rises with verification and good quality (plan section 5 has the figures). They pay Meta directly for messages. Marketing messages need an approved template. A contact who sends STOP receives no templates until they send START.

## 14. Configuration

### 14.1 Environment variables

| Variable | Read when | Exists today | Purpose |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Build | Yes | Supabase project. Baked into the image, so staging and production need separate images. |
| `NEXT_PUBLIC_SITE_URL` | Build | Yes | `https://app.yourdomain.com`. Without it, invite links are built from the request's `Host` header. |
| `NEXT_PUBLIC_APP_LOCALE` | Build | Yes | Interface language |
| `SUPABASE_SERVICE_ROLE_KEY` | Run | Yes | Service role |
| `ENCRYPTION_KEY`, `ENCRYPTION_KEYS` | Run | Yes | Encrypts stored tokens; the second holds old keys during rotation |
| `META_APP_SECRET` | Run | Yes | Comma-separated list of Meta app secrets |
| `META_APP_ID` | Run | Yes | Your Meta app |
| `META_API_VERSION` | Run | Yes | Set to `v25.0` (13.5) |
| `ALLOWED_INVITE_HOSTS` | Run | Yes | `app.yourdomain.com` |
| `AUTOMATION_CRON_SECRET` | Run | Yes | Protects the two cron routes, kept for manual use |
| `TRUSTED_CLIENT_IP_HEADER` | Run | Yes | `x-forwarded-for`, so rate limits see the visitor's address behind Caddy |
| `WHATSAPP_TEMPLATES_DRY_RUN`, `AI_REQUEST_TIMEOUT_MS`, `AI_CONTEXT_MESSAGE_LIMIT`, `AI_PROVIDER_ALLOWED_PRIVATE_HOSTS` | Run | Yes | Unchanged. Leave the last one empty on a shared service. |
| `APP_ROLE` | Run | **New** | `web` or `worker`. Default `web`. |
| `WORKER_TICK_SECRET` | Run | **New** | Shared by `worker` and `ticker`. At least 32 random bytes. |
| `WORKER_ID` | Run | **New** | Name written into leases and heartbeats, for example `worker-1` |
| `WORKER_TICK_URL` | Run (ticker) | **New** | `http://worker:3000/api/internal/tick` |
| `META_WEBHOOK_VERIFY_TOKEN` | Run | **New** | The platform's own verify token |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` | Run | **New** | Lifecycle emails. The same service is also entered in Supabase Auth's SMTP settings for login emails. |
| `ADMIN_ALERT_EMAIL` | Run | **New** | Where dead-job and failed-inbox alerts go |
| `BACKUP_DATABASE_URL`, `BACKUP_PASSPHRASE`, `BACKUP_BUCKET`, `BACKUP_ACCESS_KEY`, `BACKUP_SECRET_KEY` | Run (backup) | **New** | Only in the `backup` container |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Run | **New, work package 10** | Razorpay |
| `NEXT_PUBLIC_META_CONFIG_ID` | Build | **New, work package 11** | Embedded Signup configuration |

The app must refuse to start in production when `APP_ROLE=worker` and `WORKER_TICK_SECRET` is missing, and must log a clear warning when `META_API_VERSION` is unset.

### 14.2 Settings that live outside the repository

Keep these written down in `docs/runbook.md`, because a restore does not bring them back:

| Where | Setting |
| --- | --- |
| Supabase Auth | Site URL and redirect list (`https://app.yourdomain.com/**`); SMTP service; email templates in token-hash form (`docs/auth-emails.md`); "Email OTP expiration" 86,400 seconds; "Email OTP length" 10; two-factor (TOTP) enabled; CAPTCHA if needed |
| Supabase project | Region Mumbai; Postgres version matching `supabase/config.toml`; database password |
| Meta | App webhook address and verify token; subscribed fields; app secrets |
| DNS | `app.yourdomain.com` → server; sender records (SPF, DKIM, DMARC) for the email service |
| Razorpay (later) | Plans; webhook address and secret |
| `platform_settings` row | Seller details, GST status, invoice prefix, support email |

### 14.3 Per-organization switches

`accounts.features` (jsonb, server-only) holds switches for risky releases, for example `{"queue_broadcasts": true}`. `loadAccountState()` returns them. Use one to release a risky change to your own food-business organization first.

## 15. Deployment and operations

### 15.1 Launch setup

| Part | Choice | Notes |
| --- | --- | --- |
| Database, logins, files, live updates | One Supabase Cloud project, Mumbai, Pro plan | Seven daily backups included |
| Server | One virtual server, 4 GB memory, Docker Compose: `caddy`, `web`, `worker`, `ticker`, `backup` | One machine to look after |
| Staging | A second Supabase project (the free plan may do; check its current limits) and the same Compose file on a small server or your own computer, with a test WhatsApp number | A release is never first tried on customers |
| Email | One SMTP service, used by Supabase Auth and by the worker | Sender records on your domain |
| Images | Built by GitHub Actions, stored in the GitHub container registry | The server never builds |
| Monitoring | An outside uptime monitor plus email alerts from the worker | |

Running cost is as in plan section 7.1, with one correction: that table's "monitoring, backups, point-in-time recovery, domain" line cannot include point-in-time recovery, which alone is about $100 (about ₹9,300) a month. This design launches without it (15.4).

### 15.2 Compose services

| Service | Image | Command | Ports | Key settings |
| --- | --- | --- | --- | --- |
| `caddy` | `caddy:2` | default | 80, 443 public | Forwards `app.yourdomain.com` to `web:3000`. Answers 404 itself for `/api/internal/*`. Adds `X-Forwarded-For`. |
| `web` | `${APP_IMAGE}` | `node server.js` | none public | `APP_ROLE=web`, `stop_grace_period: 60s`, existing health check |
| `worker` | `${APP_IMAGE}` | `node server.js` | none public | `APP_ROLE=worker`, `WORKER_ID=worker-1`, `stop_grace_period: 60s` |
| `ticker` | `${APP_IMAGE}` | `node scripts/ticker.mjs` | none | `WORKER_TICK_URL`, `WORKER_TICK_SECRET`, `depends_on: worker (healthy)` |
| `backup` | Small image with `pg_dump`, `gpg` and an S3-compatible client | cron | none | Only the `BACKUP_*` variables. It does not get `ENCRYPTION_KEY`. |

`Dockerfile` change: copy `scripts/ticker.mjs` into the final stage. `docker-compose.yml` changes: replace `build:` with `image: ${APP_IMAGE}`; remove the published port from the app; add the services above. Keep a separate `docker-compose.dev.yml` with `build:` for local work.

### 15.3 Secrets

| Secret | Lives | If leaked | If lost |
| --- | --- | --- | --- |
| `SUPABASE_SERVICE_ROLE_KEY` | Server `.env.local`, readable by one user | Every customer's data is exposed. Rotate in Supabase at once. | Copy again from Supabase |
| `ENCRYPTION_KEY` | Server, **and two offline copies** | Rotate with `npm run secrets:reencrypt` (`docs/encryption-key-rotation.md`) | See below |
| `META_APP_SECRET` values | Server; your private list of which belongs to whom | Rotate in Meta using the comma-separated overlap | Copy again from Meta |
| `WORKER_TICK_SECRET`, `AUTOMATION_CRON_SECRET`, `META_WEBHOOK_VERIFY_TOKEN` | Server | Rotate | Generate new |
| SMTP, backup storage, Razorpay keys | Server | Rotate at the provider | Generate new |
| `BACKUP_PASSPHRASE` | `backup` container, **and the same two offline copies** | Re-encrypt future backups with a new one | Old backups are unreadable |
| Supabase database password, dashboard logins | Password manager with two-factor | Rotate | Reset by email |

**Control for a lost `ENCRYPTION_KEY`.** If this key is lost, every stored WhatsApp token, AI key and webhook secret is unreadable, and every customer must reconnect. Backups do not help, because they hold the same encrypted values. So:

1. Two offline copies: your password manager, and a printed copy in a sealed envelope somewhere other than your desk. The same for `BACKUP_PASSPHRASE`.
2. The quarterly restore drill (15.5) uses the **offline** copy, not the one on the server, and must end with "a WhatsApp token decrypts". That proves the offline copy is the right key.
3. The key and the database dumps are never stored in the same place. The `backup` container does not receive the key.
4. Written recovery, if it happens anyway: set a new key; mark every `whatsapp_config`, `ai_configs` and `webhook_endpoints` secret as needing re-entry; email every owner the reconnect steps; incoming messages for a customer resume once they reconnect. Expect a day of support work per ten customers (*estimate*).

Turn on two-factor login for Supabase, Meta, GitHub, the server provider, the DNS provider, the email service and Razorpay. Each of those accounts can reach every customer.

### 15.4 Backups and how much could be lost

| What | How | How often | Kept |
| --- | --- | --- | --- |
| Database, by Supabase | Automatic daily backup (Pro plan) | Daily | 7 days |
| Database, by you | `backup` container: `pg_dump` in custom format, encrypted with `gpg`, uploaded off-site | **Every 6 hours** | 6-hourly for 7 days, one a day for 30 days |
| Media files | Copy the buckets to off-site storage. Database backups do not include file contents. | Nightly | 30 days after deletion |
| `.env.local`, both keys | Offline copies | On every change | – |
| Dashboard settings (14.2) | `docs/runbook.md` | On every change | – |

**Data-loss window at launch (stated plainly):**

| Failure | Restore from | Worst case lost |
| --- | --- | --- |
| A bad migration or a mistaken delete | Your latest 6-hourly dump | Up to 6 hours of everything customers did, plus the time the dump took |
| Your off-site copies are also unusable | Supabase's daily backup | Up to 24 hours |
| Media | Nightly copy | Up to 24 hours of uploaded and received files |

What "lost" means for messages: WhatsApp messages received in that window are gone from the CRM. Meta does not resend deliveries it already got a 200 for. Customers would have to ask their contacts to write again. Tell pilot customers this in writing.

**Point-in-time recovery** (restore to any minute; Supabase states a worst case of two minutes) costs about $100 a month for 7 days. Turn it on at the first of: 50 paying customers, monthly revenue above ₹1,00,000, or a customer whose contract requires it (*suggested triggers*). At ₹93 to the dollar it is about 9% of revenue at 50 customers (*estimate*).

Backup retention is capped at 30 days so that "your data is gone from our backups within 30 days of deletion" is a promise you can keep.

### 15.5 Restore drill

Before the first paying customer, then every three months. Target: under 4 hours (*estimate; the drill replaces it with a measurement*).

1. Create an empty Supabase project.
2. Download the latest dump, decrypt it with the **offline** passphrase, restore with `pg_restore`.
3. Re-enter the Auth settings from `docs/runbook.md`.
4. Start the staging Compose file against it with the **offline** `ENCRYPTION_KEY`, with `ticker` stopped and no Meta webhook pointed at it, so nothing is sent to real people.
5. Log in as a test organization. Check: contacts load; a WhatsApp token decrypts (Settings → WhatsApp shows "connected"); an invoice opens; a media file opens after copying one bucket folder back.
6. Write down the elapsed time and anything that was missing. Fix the runbook.
7. Delete the project.

### 15.6 Releases

```mermaid
flowchart LR
  A["Pull request"] --> B["CI: lint, unit tests, build,<br/>migration replay, SQL checks,<br/>integration tests"]
  B --> C["Merge to main"]
  C --> D["CI builds two images<br/>staging-SHA and prod-SHA"]
  D --> E["Staging: db push, pull, up"]
  E --> F["Smoke test on staging"]
  F --> G["Production: run backup now"]
  G --> H["supabase db push"]
  H --> I["Set APP_IMAGE=prod-SHA,<br/>docker compose pull, up -d"]
  I --> J["Smoke test"]
  J -->|problem| K["Set APP_IMAGE to the previous tag,<br/>up -d"]
```

Rules:

- **Images are built in CI and pulled.** Two tags per commit because the `NEXT_PUBLIC_*` values are baked in at build time and differ between staging and production. Those values are public by nature; keep them as GitHub Actions variables, not secrets.
- **The previous tag is the rollback.** Write the current tag into `docs/runbook.md` (or a `PREVIOUS_APP_IMAGE` line in `.env`) before every release. Keep the last five images.
- **Migrations are additive.** A migration must work with the app version that is still running while it is applied, and a rollback of the app must work with the migrated database. Add first; remove in a later release. No migration in this document removes or renames anything an old app version uses, with one exception flagged in work package 6 (browsers lose `INSERT` on `broadcasts`), which is why that release must ship the new app and the migration in the order given there.
- **Numbering.** One migration per release where possible, always the next free number. `supabase db push` applies local files that the remote has not seen and refuses when a local file is numbered below one already applied; never work around that with a force flag on production.
- `web`, `worker` and `ticker` are one image and are always released together.
- `up -d` restarts the containers: a few seconds during which Meta's deliveries are not accepted. Meta retries deliveries it gets no answer for (noted in the webhook route's comments), and work accepted before the stop is finished within the 60-second stop period. Confirm on staging that a message sent during a restart still arrives. Release outside business hours.
- Smoke test after each release: `/api/health` is `ok` with a fresh worker heartbeat; log in; send one message; receive one; create one organization on staging.

### 15.7 Monitoring

| Watch | How | Alert when |
| --- | --- | --- |
| Is it up | Outside monitor on `/api/health` every minute | 2 failures in a row |
| Is the worker alive | `worker_heartbeats`, reported by `/api/health` | No heartbeat for 2 minutes |
| Queue | `/admin/system`; the sweep emails `ADMIN_ALERT_EMAIL` | Oldest ready job over 5 minutes; any dead job |
| Incoming messages | `webhook_inbox` | Any row `failed`; any row `processing` for over 5 minutes |
| Backups | The `backup` container writes a heartbeat row after each successful upload | No successful dump for 8 hours |
| Errors | Container logs with rotation; a daily count of error lines emailed to you | Sudden rise |
| Server | Provider's graphs | Disk over 80%, memory over 85% |
| Database | Supabase usage page | Any measure above 70% of the plan |
| Money | `/admin` overview | Daily glance |
| Certificate and domain | The uptime monitor's certificate check; a calendar reminder | 14 days before expiry |
| Meta API version | Calendar reminder | March 2028 |

Logs can contain phone numbers. Keep them on the server, readable only by you, for 30 days.

### 15.8 Scaling steps

| Step | Do it when | What it involves |
| --- | --- | --- |
| 1. Bigger server | CPU above 70% for long periods | Resize; no code change |
| 2. Second worker | Oldest ready job regularly over 1 minute | Another `worker` and `ticker` pair |
| 3. Bigger database | Supabase shows CPU, memory or connection pressure | Upgrade compute |
| 4. Point-in-time recovery | The triggers in 15.4 | A setting and about $100 a month |
| 5. Media retention | Storage becomes a visible line in the bill | Switch on `media.retention` |
| 6. Second web server | You need releases with no pause, or one server is not enough after step 1 | A load balancer; move `worker` to its own server; **first** move per-minute rate limits from memory (`src/lib/rate-limit.ts`) into a Postgres function |
| 7. Redis | That Postgres function or the job table is a measured bottleneck | Only then |
| 8. A separate installation | A large customer requires it and pays for it | Same code, own Supabase project and server |

No load test has been run. Before 100 customers, simulate a few hundred organizations sending and receiving and correct these triggers. One thing to measure in that test: `is_account_member` now does one more lookup per call.

## 16. Security: threats and controls

Threats that exist because many customers share one system.

| # | Threat | Control | Status |
| --- | --- | --- | --- |
| 1 | A user reads or changes another organization's rows through the database | RLS on every table; two-organization tests on every pull request (17.2) | Exists; tests extended |
| 2 | Server code with the service role forgets the organization filter | One client module; an approved list of files that may import it; route tests with a second organization's IDs | New |
| 3 | A new table is created without RLS and is open to every customer (the default grants in migration 064) | Rule 5.4; CI check | New |
| 4 | A new function can be run by any customer | Rule 5.4; CI check against an approved list of browser-callable functions | New |
| 5 | A customer changes their own status, plan or limits | Column allow-list on `accounts`; test | New |
| 6 | A customer moves themselves into another organization or raises their role | Trigger on `profiles` | Exists (034) |
| 7 | A suspended customer keeps sending through a path that skips the check | One send gate, import test, status-aware timers, queue claim | New |
| 8 | A customer exceeds a limit by racing two requests, or through a path the limit forgot | Limits inside the database, atomic; race tests | New |
| 9 | Your platform admin login is stolen | Separate email used for nothing else; two-factor required and checked on every request; 404 to everyone else; no customer-content screens; audit log that cannot be edited; optional Caddy rule allowing `/admin*` only from your IP address | New |
| 10 | A stolen admin session creates a second admin | No screen or API creates admins. The first is inserted by SQL once. | New |
| 11 | Fake webhook deliveries, or one organization's phone number ID sent by another | Meta signature on the raw body; unique `phone_number_id`; signing app bound to the token's app | Exists |
| 12 | Fake "payment succeeded" | Razorpay signature; event stored once; state fetched from Razorpay; the browser is never believed | New, with work package 10 |
| 13 | The worker's tick route is called from outside | Not routed by Caddy; 404 unless `APP_ROLE=worker`; bearer secret compared in constant time | New |
| 14 | One customer's heavy use slows everyone | One turn per organization in the queue; one broadcast sender per organization; per-minute limits; plan limits | Partly exists |
| 15 | One customer spams and Meta acts against the number, or against your app if many do | Opt-out handling; quota on all marketing templates; trial cap of 100 recipients in total; acceptable-use terms; a suspend button that takes effect at once and that payment cannot undo | New |
| 16 | A script injected into the shared site runs in every customer's session | Enforce the content security policy. Today `next.config.ts` sends it as report-only, which blocks nothing. Fix what it reports, then enforce (work package 12). | To do |
| 17 | A leaked link to a media file or an export | Private buckets; links signed for 15 minutes; exports expire after 7 days | Exists; exports new |
| 18 | A leaked API key | Stored hashed, scoped, revocable (also while suspended), limited per minute, plan-gated | Mostly exists |
| 19 | Customer-supplied addresses (webhook targets, AI provider URL) used to reach your internal network, including the worker | Private and reserved addresses refused; connection pinned to the checked address (`src/lib/webhooks/ssrf.ts`, `pinned-fetch.ts`). Keep `AI_PROVIDER_ALLOWED_PRIVATE_HOSTS` empty. | Exists |
| 20 | Invite links pointing at an attacker's site through a forged `Host` header | `NEXT_PUBLIC_SITE_URL` and `ALLOWED_INVITE_HOSTS` set | Configure |
| 21 | A stolen database copy reveals WhatsApp tokens | Encrypted with a key that is not in the database or in the backups | Exists |
| 22 | A backup or log leaks every customer at once | Backups encrypted before upload; passphrase offline; logs kept 30 days on the server only | New |
| 23 | Meta's address check accepts any customer's verify token | Platform verify token | New |
| 24 | A removed team member keeps access through keys or webhooks they made | Clean-up on membership change | Exists (073) |
| 25 | Mass fake sign-ups | A self-made organization is `pending` and can write nothing; unconfirmed sign-ups are deleted after 7 days; CAPTCHA if abused | New |
| 26 | Deleting one login wipes rows that member created (existing cascade from `auth.users`) | Logins are deleted only after their organization, or when it is empty; no admin screen deletes a single member's login | New rule |
| 27 | Customer data read by you without need | No admin screen shows content; direct database access is for fixing a reported problem only, and you note it in the audit log by hand | Policy |

Privacy checklist (not legal advice; see plan section 11): you are a processor of your customers' contact data; data sits in Supabase Mumbai and passes through Meta, and through an AI provider only if the customer switches AI on with their own key; export on request in any status; deletion on request or 30 days after cancelling, gone from backups within 30 more days; invoices and the audit log are kept for the period your accountant gives.

## 17. Test plan

### 17.1 SQL checks, run by `.github/workflows/migrations.yml` after replaying every migration

New files in `supabase/ci/`, in the style of the seven that exist:

| File | Fails when |
| --- | --- |
| `rls-coverage-checks.sql` | Any table in `public` has RLS off. Any table not on an approved list grants anything to `anon`. Any of `jobs`, `webhook_inbox`, `worker_heartbeats`, `platform_admins`, `platform_settings`, `platform_audit_log`, `billing_events`, `invoice_sequences`, `account_deletions` grants anything to `authenticated`. |
| `function-grants-checks.sql` | The set of functions `authenticated` or `anon` may execute differs from an approved list. (At the end of migration 094 that list is the ones granted today, plus `is_account_member_any_state`, `can_write_account`, `my_account_is_writable`, `my_account_is_readable`, `my_account_has_storage_room`, `start_trial_if_created`.) Any `SECURITY DEFINER` function lacks a fixed `search_path`. |
| `write-gate-checks.sql` | Any non-read policy in `public` still calls `is_account_member(` and is not on the exception list. As a suspended organization's owner: reading works; insert, update and delete on every data table fail or affect no rows; revoking an API key works; an upload is refused. As a cancelled organization's owner: every data table reads as empty; the own `accounts` row and invoices are readable. |
| `account-columns-checks.sql` | An owner can update `status`, `plan_id`, `trial_ends_at`, `limit_overrides`, `features`, `slug` or any lifecycle date. An owner **cannot** update `billing_name`. |
| `account-creation-checks.sql` | After each of: a sign-up (insert into `auth.users`), `remove_account_member`, `leave_account`, `admin_provision_account`, the new organization lacks a slug, a usage row, or a member. Covers findings 1, E2 and E8. |
| `plan-limits-checks.sql` | The contact, seat and automation limits are not refused at the limit; an `inbound` contact is refused; a browser manages to insert `created_via = 'inbound'`; a trial can reserve more than its 100 recipients across two calls; moving the last member out and a new one in miscounts. |
| `send-gate-checks.sql` | `authorize_send` answers `ok` for a suspended organization, an opted-out contact with a template, another organization's contact, or a marketing template over quota. A browser clears an opt-out. |
| `jobs-checks.sql` | Two sessions claim the same job; a second pump job with the same key is accepted; a suspended organization's ordinary job is claimed; its export job is **not** claimed; an expired lease is not reclaimed; `claimable_automation_executions` returns a suspended organization's wait. |
| `billing-checks.sql` | The same manual reference creates two payments or two invoices; two payments get the same invoice number; an invoice can be updated; deleting the organization fails or removes the invoice, payment or audit rows; a payment lifts a `policy` suspension. |
| `tenant-write-checks.sql` (exists) | Extended to every table, including the new customer-readable ones (`account_usage`, `usage_counters`, `subscriptions`, `payments`, `invoices`, `data_exports`): organization B's owner can read or change A's rows. |

Race tests need two database sessions. Use two `psql` processes from the workflow step, one holding a transaction open while the other tries.

### 17.2 Unit tests (Vitest, no database, existing `npm test`)

- `account-state`: every status maps to the right `writable` and the right error code.
- `sending/gate`: Meta is not called when the database refuses; each refusal becomes the right HTTP status.
- `sending/opt-out`: word matching, case and spacing.
- `billing/invoice`: tax split and rounding with and without GST; financial-year boundaries (31 March, 1 April).
- `jobs/run`: stops at the time budget; stops when a heartbeat returns false; retry delays.
- `inbound/process`: a thrown database error leaves the row unfinished; "unknown number" finishes it.
- `scripts/ticker.mjs`: stops on `SIGTERM`; does not overlap calls.

### 17.3 Guard tests (Vitest, read the source tree)

| Test | Fails when |
| --- | --- |
| Service-role allow-list | A file not on the approved list imports `src/lib/supabase/admin.ts` |
| Send functions | A file outside `src/lib/sending/` imports one of the six send functions from `meta-api.ts` |
| Route coverage | A route file under `src/app/api/` (other than the webhook, health and public peek routes) calls none of `requireRole`, `requireWritable`, `requireApiKey`, `requirePlatformAdmin`, `getSessionUser` |
| Writable routes (`src/guards/writable-routes.test.ts`) | A writing method, or a GET that calls Meta to check or change something, uses neither `requireWritable`, `requireApiKey` nor `requireTemplateAdmin` and is not named with a reason; an any-state check is used outside the named routes; a service-role read does not refuse a cancelled account |
| Proxy rules | `/admin`, `/api/admin`, `/api/internal` are missing from `src/proxy.ts` handling (extends `src/middleware.test.ts`) |

### 17.4 Integration and end-to-end tests (new CI job)

`ci.yml` today has dummy Supabase settings and no database, so nothing that needs a real login can run. Add a second job, `integration`, that runs on **every** pull request (no path filter):

1. `supabase start` (database, Auth, API and the local mail catcher; the repository's `supabase/config.toml` already sets ports).
2. `supabase db reset --local --no-seed`.
3. `npm run build`, then start the app twice: `APP_ROLE=web` on port 3000 and `APP_ROLE=worker` on 3001, with the local keys.
4. `npm run test:integration` (a second Vitest project, `vitest.integration.config.ts`).

| Test | Proves |
| --- | --- |
| **End to end: create owner, set password, log in.** Insert a platform admin, enrol and verify a TOTP factor through the Auth API, call `POST /api/admin/organizations`, read the setup email from the mail catcher, open its link at `/auth/callback`, set a password, sign in with it, load the dashboard, check the status is `trial`. | Findings 1, 11, E2, E16 together |
| Expired link | An expired setup link lands on `/login?error=link_expired`, and "Forgot password" sends a new one that works |
| Admin access | No session → 404. Session without two-factor → `mfa_required`. Customer owner → 404. |
| Two organizations | With B's session and B's API key, every dashboard and `/api/v1` route called with A's record IDs answers 404 or 403 |
| Suspended | Send, API, broadcast create, template submit, WhatsApp config and `verify-registration` refuse; reads work; API key revoke works; an incoming webhook is stored with no reply |
| Cancelled | Dashboard API reads answer `account_cancelled`; invoices load |
| Team invite | Redeem into a full organization answers `plan_limit_users`; into a suspended one, `account_suspended` |
| Incoming durability | A signed delivery whose processing is made to fail leaves an inbox row; a tick processes it; the message exists once and its follow-up ran. Inbox insert failure answers 500. |
| Broadcast | Create, tick until done with a stubbed Meta, counts are right, quota used equals recipients sent; cancel returns quota; an opted-out contact is skipped; over-quota creates nothing |
| Fairness | Organization A queues 500 recipients, B queues 20; B finishes before A |
| Worker crash | Kill the worker mid-chunk; after the lease, the job resumes; no recipient is sent twice; recipients caught mid-send end as `failed: unknown_outcome` |
| Lifecycle | With dates moved into the past: trial → suspended with one email; past_due → suspended after grace; each reminder sent once |
| Manual payment | Record, invoice exists, period set, status active; same reference again changes nothing |
| Delete | After the job: no row and no file with that organization ID; logins gone; the email can sign up again; invoice, payment, audit and deletion rows remain |

Meta is replaced in these tests by a local stub server whose address is injected through an environment variable read only when `NODE_ENV=test`.

### 17.5 Manual checks before the pilot

A real number on staging: connect with a customer-owned Meta app, send and receive, STOP and START, a 200-recipient broadcast with the browser closed, a restart in the middle of it, the restore drill, and a Realtime check that organization B's browser receives nothing when A gets a message.

## 18. Work packages

Sizes for one developer (*estimates*): S up to 2 days, M 3 to 6 days, L 1 to 3 weeks. Packages are in the order to build them. A pilot customer may be connected after package 8.

| # | Package | Size | Files | Migration | Done when |
| --- | --- | --- | --- | --- | --- |
| 0 | **Paperwork and deadlines** (start today, runs alongside) | – | – | – | Domain bought. Meta business verification submitted. Accountant has answered decisions 7 and 8 in section 20. Privacy policy and terms drafted. **`META_API_VERSION` set on any live server before 21 January 2027.** |
| 1 | **Safety baseline and CI** | M | New `src/lib/supabase/admin.ts`; the five service-role copies point at it. `src/middleware.ts` → `src/proxy.ts`. `src/lib/whatsapp/meta-version.ts` default `v25.0`. `.env.example`. `.github/workflows/ci.yml` (new `integration` job), `migrations.yml`. New `supabase/ci/rls-coverage-checks.sql`, `function-grants-checks.sql`; extend `tenant-write-checks.sql`. Guard tests in 17.3 (service-role list, route coverage). | 075, 076 | CI runs the SQL checks and one integration test that logs in against a local Supabase. The two-organization route test passes for every existing route. A send and a template submit work on staging with `v25.0`. |
| 2 | **Account state and the write gate** | L | New `src/lib/account-state/`. `src/lib/auth/account.ts` (`requireWritable`), `api-context.ts`. Every writing route under `src/app/api/` switched. `template-route-helpers.ts`, `config/verify-registration/route.ts`, `media/[bucket]/[...path]/route.ts`. `src/lib/automations/due-executions.ts` and `src/app/api/flows/cron/route.ts` (no code change needed if the SQL functions keep their names; verify). `dashboard-shell.tsx`, `use-auth.tsx`: banners and the pending, cancelled pages. New `GET /api/account/state`. `src/types/index.ts`. | `077_account_state.sql` | Setting an organization to `suspended` with `account_transition` in SQL makes it read-only in the browser, the dashboard API and the public API, with API-key revoke still working; `cancelled` shows only the reactivate page; setting it back restores everything. `write-gate-checks.sql`, `account-columns-checks.sql` and `account-creation-checks.sql` pass. Existing sign-up, invite, remove and leave flows still pass their tests. |
| 3 | **Platform admin and organization creation** | L | New `src/lib/auth/platform-admin.ts`, `src/lib/admin/`, pages under `src/app/admin/`, routes under `src/app/api/admin/` (overview, organizations, status, resend-setup, plans, audit, settings). `src/proxy.ts`. Login page: "Send me a new link" on `link_expired`. Supabase "Reset password" template reworded. | `081_platform_admin.sql` | You create a customer in `/admin`; they get the email, set a password, land in a 14-day trial; you can suspend and reactivate them; none of it touches the database by hand. The end-to-end test in 17.4 passes. A non-admin gets 404 on every admin address. |
| 4 | **Limits** | M | `src/lib/account-state/` (limit errors to messages). `src/components/contacts/` (form and CSV import), `src/app/api/v1/contacts/route.ts`, `src/lib/api/v1/contacts.ts` (`created_via`), the webhook's contact insert (`inbound`), `src/app/api/account/invitations/route.ts`, `src/app/api/invitations/[token]/redeem/route.ts`, `src/app/api/account/api-keys/route.ts`, automations and flows activate routes, new usage panel under `src/components/settings/`. | `084_plan_limits.sql` | Every limit in plan section 6.3 is refused by the server at the limit with its own message; the usage panel is right; `plan-limits-checks.sql` passes, including the two-session races. |
| 5 | **Send gate and opt-out** (built 2 January 2027; exit check not run against a live account) | M | `src/lib/sending/` (`gate.ts`, `opt-out.ts`, `confirmation.ts`), `src/lib/whatsapp/send-message.ts`, `broadcast-core.ts`, `broadcast-resume.ts`, `template-send-category.ts`, `src/lib/automations/meta-send.ts`, `src/lib/flows/meta-send.ts`, the `react` and `broadcast` routes, the template routes, the webhook (STOP and START), `src/lib/broadcast-audience.ts`, the opt-out badge and "mark opted out", `src/guards/send-gate.test.ts`. | `087_send_gate.sql`, `088_opt_out_message_time.sql` (both before the new code), `089_template_category_server_only.sql` (with or after it) | No file outside `src/lib/sending/` can send. A suspended organization sends nothing by any path, including a waiting automation and a flow timeout. An opted-out contact gets no template and nothing automatic. A marketing template over quota is refused on every path. |
| 6 | **Queue, worker, server-side broadcasts, durable inbox** | L | New `src/lib/jobs/`, `src/lib/inbound/`, `src/app/api/internal/tick/route.ts`, `scripts/ticker.mjs`, `src/app/api/broadcasts/` (create, resume, cancel). Rewrite `src/hooks/use-broadcast-sending.ts`. `src/app/api/v1/broadcasts/route.ts`, `src/lib/whatsapp/broadcast-core.ts`, `broadcast-resume.ts`. `src/app/api/whatsapp/webhook/route.ts` (save first; platform verify token; processing moved out). `src/lib/webhooks/deliver.ts`. `src/app/api/health/route.ts`. `/admin/system` page and API. `Dockerfile`, `docker-compose.yml`. Delete `src/app/api/whatsapp/broadcast/route.ts`. | `091_jobs_and_inbox.sql`. **Release order:** deploy the new app with `features.queue_broadcasts` off; apply the migration; switch the flag on per organization, yours first; then remove the old route. The migration takes `INSERT` on `broadcasts` away from browsers, so the old browser code stops working the moment it is applied: apply it only when the new hook is live. | A 200-recipient broadcast finishes with every browser closed and survives a worker restart without a double send. Automation waits fire with no outside scheduler. Killing the web container mid-delivery loses no incoming message. `/admin/system` shows an empty backlog. The fairness and crash tests in 17.4 pass. |
| 7 | **Production** | M | `docker-compose.yml`, new `Caddyfile`, `docker-compose.dev.yml`, image build workflow, `scripts/backup.sh`, new `docs/runbook.md` (release, rollback, restore, secrets, the settings in 14.2, pilot WhatsApp connection steps). | None | Images are pulled, not built, on the server. A rollback to the previous tag has been done once on staging. The restore drill has been done with the offline keys and timed. Alerts reach your phone when the app, the worker or the backup stops. Login emails arrive from your domain. |
| 8 | **Lifecycle, email and manual payment** | L | New `src/lib/email/`, `src/lib/jobs/handlers/lifecycle.ts`, `email.ts`, `usage-reconcile.ts`, `prune.ts`. New `src/lib/billing/invoice.ts`, `manual.ts`. `src/app/api/admin/organizations/[id]/payments/route.ts`, `/api/admin/payments`, `/api/billing/invoices`. Billing section in Settings with the printable invoice. | `092_billing.sql` | With dates moved on staging: a trial reminds at 3 days, suspends at the end, and each email is sent once. Recording a payment issues the next invoice number, sets the period and reactivates. The paid period ending leads to reminders, `past_due`, then suspension after 7 days. `billing-checks.sql` passes. **The pilot can start: 3 to 5 friendly businesses, each on its own Meta app, paying by transfer.** |
| 9 | **Export and delete, run by you** | M | `src/lib/jobs/handlers/export.ts`, `delete.ts`; admin routes and buttons; private `exports` bucket. | `093_account_deletion.sql` | One click in `/admin` produces an export containing only that organization, also for a suspended or cancelled one. After a deletion no row or file with that ID remains, the logins are gone, the email can sign up again, and the invoice, payment, audit and deletion records remain. |
| 10 | **Razorpay** (after the pilot) | L | `src/lib/billing/razorpay.ts`, `src/app/api/billing/subscribe`, `change-plan`, `cancel`, `razorpay/webhook`; `src/lib/jobs/handlers/billing-reconcile.ts`; Settings → Billing; owner's export button; `payments.purpose` for the setup fee. | A small migration, next free number, for `payments.purpose` | In Razorpay test mode a stranger subscribes, is charged monthly, fails, recovers, changes plan by card and by UPI without a double charge, and cancels, with no action from you. Bad signatures are refused; repeated and out-of-order events end in the right state. |
| 11 | **Embedded Signup** (after Meta's approval) | L | `src/app/api/whatsapp/embedded-signup/complete/route.ts`; shared helper pulled out of `src/app/api/whatsapp/config/route.ts`; "Connect WhatsApp" button; Meta's script allowed in `next.config.ts`; `token-check` handler writes `token_status`. | `094_whatsapp_embedded_signup.sql` | A stranger connects a number without your help. A failed code exchange saves nothing. A number connected elsewhere is refused. |
| 12 | **Scale** | L | Rate limits to a Postgres function; `media.retention`; enforce the content security policy; load-test scripts. | Next free number | A load test passes at three times current volume. |

What is deliberately **not** a work package: subdomains, customer domains, proration, impersonation, Redis, several numbers per organization.

## 19. Operating load and the customer ceiling

You are one person who also builds the product. The design tries to keep your routine work under **6 hours a week** (*target, estimate*).

| Routine | How often | Time (*estimates*) | What keeps it small |
| --- | --- | --- | --- |
| Look at `/admin` overview and `/admin/system` | Daily | 5 minutes | Alerts come to you by email; the glance is only a habit |
| Onboard a pilot customer (own Meta app, screen-share, restart) | Per customer | 2 hours | A written checklist in `docs/runbook.md`. Falls to about 30 minutes with Embedded Signup. |
| Record a payment | Per customer per month | 3 minutes | One form; the invoice and reminders are automatic |
| Support questions | Ongoing | About 20 minutes per customer per month | Help pages; clear refusal messages ("You have reached 2,000 contacts"); the customer's own delivery-failure reasons, which the app already shows |
| Release | Every 1 to 2 weeks | 30 minutes | Pulled images, one command, a written smoke test |
| Restore drill | Every 3 months | Half a day | Written steps |
| Meta version, domain, certificate | Yearly | 1 hour | Calendar reminders |

Ceilings:

| Stage | Ceiling | Why | What lifts it |
| --- | --- | --- | --- |
| Pilot, before Meta's approval | **5 organizations** (10 at most) | Each needs its own Meta app, its secret in your server settings, and a restart | Advanced access from App Review |
| Solo, manual payments | **40 paying organizations** (*estimate*) | 40 × 20 minutes is about 13 hours of support a month, plus 2 hours of payment recording, plus onboarding. More than that and development stops. | Razorpay (removes payment work); Embedded Signup (cuts onboarding); help pages |
| Solo, with both of those | About **80** (*estimate*) | Support time alone reaches about 6 hours a week | A part-time support person, or higher prices for new customers |

At 40 organizations on the plan's assumed mix, revenue is about ₹75,000 a month before tax (*estimate*: average ₹1,874). Plan section 7.2 prices a support person at ₹80,000 a month, so hiring at 40 would use all of it. Decide **before** reaching the ceiling which of these you will do: raise prices for new customers, finish work packages 10 and 11, or pause. The switch `platform_settings.new_orgs_paused` makes `/admin` refuse to create organizations, so a pause is a decision you take once, not a temptation you resist daily.

Rules that keep the load flat as customers grow:

- No per-customer configuration on the server, apart from the pilot's Meta app secrets.
- No feature is sold that the system cannot bill for, limit and switch off by itself.
- A custom feature for one customer is quoted separately (decided) and built behind `accounts.features`, so it costs nothing to carry for everyone else.
- Measure it: note support minutes per week for the first two months. If the 20-minute figure is wrong, move the ceilings.

## 20. Open decisions

Questions only you can answer. Each has a recommendation so that work is not blocked.

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Which domain, and is `app.yourdomain.com` permanent for the webhook and the API? | Yes, permanent. Customers paste those addresses into Meta and into their own software. Choose it before the first pilot. |
| 2 | Is the sign-up page public? | Hide the link to it; keep the page, because team invites use it. A self-made organization stays `pending` and can do nothing. |
| 3 | What does a trial include? | Growth limits and the API for 14 days, with 100 broadcast recipients in total. |
| 4 | Grace period, time suspended before cancelling, time cancelled before deletion | 7 days, 30 days, 30 days |
| 5 | Does a suspended customer's number still receive messages? | Yes: stored, not answered. Tell customers their own customers get no reply while suspended. |
| 6 | Do marketing templates sent one at a time (inbox, API, automation) count against the monthly broadcast quota? | Yes. Otherwise the quota is avoided with a loop. Say "marketing messages per month" on the price page. |
| 7 | Register for GST before launch, or only when the law requires it? | **Ask your accountant first.** If registration is not yet required: stay unregistered at launch, because most target customers are small shops that cannot claim the tax back, and 18% is a real price rise for them. The system supports both, and 12.6 lists what changes on the day you register. |
| 8 | Invoice number format, service code, and whether you may invoice customers in other states while unregistered | Accountant, before work package 8 |
| 9 | Does the server answer STOP with a confirmation? | Yes, one fixed line, so the person knows it worked and how to return. |
| 10 | May an owner clear a contact's opt-out by hand? | No. Only the contact (START) can. It protects the customer's number and your app. |
| 11 | Customer ceilings | 5 pilots; 40 while solo on manual payments (section 19). Decide now what happens at 40. |
| 12 | Extra users at ₹299 a month | Drop it. A customer who needs more seats moves up a plan. One-off exceptions go in `limit_overrides`, agreed and invoiced by hand. |
| 13 | When to pay for point-in-time recovery | At 50 paying customers, ₹1,00,000 monthly revenue, or a contract that needs it. Until then tell customers the 6-hour window in writing. |
| 14 | How long backups are kept | 30 days, so the deletion promise is simple. |
| 15 | Media retention per plan | *Suggestion:* 6 months Starter, 12 Growth, 24 Business, with a warning before deletion. Publish from day one; build in work package 12. |
| 16 | Over the contact limit because people keep writing in | Keep storing; show an upgrade banner; refuse only manual adding, imports and the API. |
| 17 | Who pays manually once Razorpay exists | Anyone who pays yearly; monthly only where you choose. |
| 18 | Refunds | None for part periods. Put it in the terms. |
| 19 | Is your food business on the production system? | Yes, as a normal organization on the `internal` plan, using only the public API, so it tests what customers get. |
| 20 | Who else is a platform admin? | Nobody at first. Later a `support` role (read-only) with their own login and two-factor. |
| 21 | Do you ever look inside a customer's data? | Only when they invite your support email as a viewer themselves. |
| 22 | Existing accounts on the current installation when migration 077 runs | All become `active` on `internal`. Review the list in `/admin` the same day and set any that are not yours to the right plan or to `pending`. |

## 21. Where this differs from SAAS_PLAN.md

`SAAS_PLAN.md` was not edited. These are the points where it and this document disagree; this document is the one to build from.

| Plan section | It says | This document |
| --- | --- | --- |
| 14 (all) | The earlier architecture draft | Superseded. The findings in section 1 explain why. |
| 14.9 and decision 12 | Pilots connect through **your** Meta app | Not possible before Advanced access. Pilots use each customer's own Meta app (13.1). |
| 5, "Now (manual)" row | Treats your app and the customer's app as equal options | Only the customer's own app works before approval. |
| 6.3 | "Extra user ₹299 per month" | Nothing bills it. Not sold (decision 12). |
| 6.3 | Trial "limited to 100 broadcast recipients" | Kept, and made exact: 100 in total, not per month. |
| 6.3 | "Broadcast recipients per month" | Counts every marketing template, however it is sent (decision 6). |
| 7.1 | One line for "monitoring, backups, point-in-time recovery, domain": ₹1,700 at 20 customers | Point-in-time recovery alone is about ₹9,300 a month. Not bought at launch (15.4). |
| 8 | Meta API version must be fixed by "first sale" | It must be fixed by 21 January 2027 on any live server, whether or not anything has been sold. |
| 8 and 9 | Server-side job queue at phase 7, after the pilot | Before the pilot (work package 6). Without it the quota and opt-out rules can be bypassed and a broadcast needs its browser tab. |
| 9 | Billing (phase 5) after the pilot | Manual billing, with trial expiry and reminders, before the pilot. Razorpay after. |
| 10 | Release by `git pull` and `docker compose up -d --build` on the server | Images built in CI and pulled; the previous tag kept for rollback (15.6). |
| 11 | "GST registration and invoices at 18%: required to sell software services" | May depend on turnover. Not assumed; ask the accountant (decision 7). |
| 4.5 and 13 | Self-made organizations stay `pending` "until you activate it or a payment arrives" | Agreed, and nothing deletes a confirmed login automatically (7.3). |
| 7.2 | Staff cost starts at 100 customers | A solo ceiling of about 40 comes first (section 19). |

## 22. Outside facts

Checked on 31 December 2026 on the pages named:

| Fact | Source |
| --- | --- |
| Graph API v21.0 is available until 21 January 2027; v25.0 until 29 July 2028; v26.0 is the newest | [Meta Graph API versions](https://developers.facebook.com/docs/graph-api/changelog/versions) |
| Standard access works only for app users with a role on the app; business verification is required for Advanced access | [Meta access levels](https://developers.facebook.com/docs/graph-api/overview/access-levels/) |
| Tech Provider steps; Advanced access to `whatsapp_business_messaging` and `whatsapp_business_management`; error code 200 on accounts your business does not own | [Meta: get started for Tech Providers](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers) |
| Code exchange, `subscribed_apps`, `register`, customer payment method; Embedded Signup v2 and v3 deprecated 15 October 2026; the page does not say how long the code lasts or whether the business token expires | [Meta: onboarding customers as a Tech Provider](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider) |
| Pro keeps 7 daily backups; "you could still lose a day's worth of data"; 7-day point-in-time recovery is about $100 a month with a worst case of two minutes; database backups do not include stored files | [Supabase backups](https://supabase.com/docs/guides/platform/backups) |
| Emailed one-time links expire after 1 hour by default; the docs advise against more than 86,400 seconds | [Supabase passwordless email](https://supabase.com/docs/guides/auth/auth-email-passwordless) |
| A subscription is updated with `PATCH /v1/subscriptions/{id}`; `schedule_change_at` may be `now` or `cycle_end`; UPI subscriptions cannot be updated; eMandate subscriptions are immutable after authentication; only `authenticated` or `active` subscriptions can be updated | [Razorpay: update a subscription](https://razorpay.com/docs/api/payments/subscriptions/update-subscription/) |
| `proxy.ts` replaces `middleware.ts`; `register()` in `instrumentation.ts` must complete before the server accepts requests; on `SIGTERM` the server finishes in-flight requests and pending `after()` callbacks | The Next.js 16.4.6 documentation shipped in `node_modules/next/dist/docs/` |

Carried over from the earlier draft's checks and not re-read today: Razorpay's `X-Razorpay-Signature` and `x-razorpay-event-id` headers and its subscription states; Supabase's free TOTP two-factor and the `aal` claim; Caddy's automatic HTTPS.

**Unverified. Confirm before relying on them:**

- The GST registration threshold and the rules for invoicing other states while unregistered (third-party summaries only; this is a question for an accountant).
- The exact message `supabase db push` gives for an out-of-order migration.
- Whether Razorpay takes an authorisation amount when a subscription's first charge is in the future, and its fees.
- Free-tier terms of uptime monitors; prices of off-site storage and of the email service.
- How long Meta keeps retrying a webhook it gets no answer for.
- Whether Meta business tokens from Embedded Signup expire.
- Every figure marked *estimate*: sizes, ceilings, minutes, retry delays, retention periods.

Not referred to anywhere in this design: `AGENTS.md`, which `CLAUDE.md` points to but which does not exist in the repository.
