# Phase 2: account states and the write gate — implementation plan

> Execute with superpowers:subagent-driven-development. Tasks run in order, one builder at a time.

**Goal:** each business account has a lifecycle status; a non-writable one cannot write anywhere, a cancelled one cannot read either, and switching the status back restores everything.

**Architecture:** migration 077 puts the gate in the database (`is_account_member` and `can_write_account`, used by row-level security); the server adds `requireWritable` for routes and a status check in the service-role engines; the UI shows the state.

**Spec:** `docs/SAAS_ARCHITECTURE.md` sections 5.3, 6.1, 7.1, 8, 17, corrected by "Decisions" below. `docs/phase.md` Phase 2. Where this plan and the spec differ, this plan wins. Exact status values, plan rows, column names and function bodies come from section 6.1.

## Global constraints

- `AGENTS.md` hard rules. Unclear means refuse: a missing account, status or state row is not writable.
- Migration 077 is add-only and safe to run twice. Never edit a deployed migration.
- The local database holds the owner's real data. Never reset or wipe. Delete nothing and change no system settings; integration tests removing their own temporary records is the only exception. Never open or print an env file or key. No push. Do not stop or start the owner's server on port 5600. Open no browser window.
- Integration tests run against your own build on port 5610 with `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:45321` in the environment at build and start, and `INTEGRATION_APP_URL=http://localhost:5610`. Stop only that process.
- Every user-facing string is in `messages/` in en, es, pt, ko. UI follows `docs/DESIGN_SYSTEM.md`.
- Error shape for refusals: HTTP 403 with `{ error, code }`, code one of `account_pending`, `account_suspended`, `account_cancelled`.

## Decisions (taken while the owner slept; record as docs/decisions/0003)

1. A self sign-up is `pending`. Until Phase 3 it is activated with `account_transition` in SQL.
2. Webhook: an account that is not writable still stores the incoming contact and message, but runs no automation, flow, AI reply or customer webhook. A cancelled account stores nothing.
3. Own profile edits and marking notifications read are allowed in every status. Avatar upload and replace need a writable account.
4. `touch_presence` is not gated.
5. Disconnecting WhatsApp and deleting the AI key are refused while not writable.
6. Integration tests set a test account's status by a direct service-role update on that account id, so no permanent audit rows enter the owner's database. `account_transition` is tested only in SQL checks inside a rolled-back transaction.
7. `start_trial_if_created` ships in 077; nothing calls it before Phase 3. The UI treats `created` like `pending`.
8. API-access plan limits are enforced in Phase 4, not now.
9. Status is read on every request, never cached in server memory.
10. No account's status is changed by the builder except test accounts. Task 2.9 (review real accounts) is the owner's.

## Review focus

1. A write path left open for a suspended account (a table policy, function, storage policy, route or engine).
2. A new sign-up or an invite that breaks silently (login without profile).
3. The existing account locked out or changed wrongly by 077.
4. A redirect loop between the dashboard and the status pages.
5. A service-role read that ignores `cancelled`.

---

### Task 1: Migration 077 and its checks

**Files:** create `supabase/migrations/077_account_state.sql`, `supabase/ci/write-gate-checks.sql`, `account-columns-checks.sql`, `account-creation-checks.sql`; change `verify-schema.sql`, `rls-coverage-checks.sql`, `function-grants-checks.sql`, `tenant-write-checks.sql`, `cross-account-links-checks.sql`, `former-admin-checks.sql`, `secret-columns-checks.sql`, `automation-loops-checks.sql`, `.github/workflows/migrations.yml`, `tests/integration/helpers/users.ts`, `src/lib/auth/redeem-invitation-migration.test.ts` only if it must read 077.

**Interfaces:** contents of section 6.1, in this order, with these changes:
- Guard every object so a second run changes nothing. The backfill to `active` and plan `internal` runs only when `accounts.status` does not exist yet.
- Slug: `org-` plus all 32 hex characters of the account id. Insert the five plan rows before adding the `plan_id` default.
- `accounts`: revoke INSERT, UPDATE, DELETE; grant UPDATE only on the columns section 6.1 names; column SELECT without `created_by_admin`.
- `is_account_member(target_account_id, min_role)` keeps its parameter names and is one query over `profiles` and `accounts`; add `is_account_member_any_state`, `can_write_account`, `my_account_is_writable`, `my_account_is_readable`, `assert_account_writable`. Each revoked from PUBLIC, anon, authenticated, then granted explicitly. `assert_account_writable` and `account_transition` are server-only.
- Every write policy that uses `is_account_member` moves to `can_write_account`, including storage write policies for `chat-media` and `flow-media` (keep the legacy user-folder clause); avatar insert and update require a writable account (decision 3).
- `account_transition` also expires `running` automation waits and writes a flow run event when it ends a run.
- Gate `redeem_invitation` (latest body 047; raise `account_not_writable`), `set_member_role`, `replace_flow_nodes`, both broadcast delivery lease functions. `dashboard_overview` refuses a cancelled account. Keep leave, remove member and transfer ownership open. Copies keep everything the existing tests assert.
- `claimable_automation_executions` and `list_timed_out_flow_runs` skip non-writable accounts, same names and signatures.
- End with `NOTIFY pgrst, 'reload schema'`.
- Existing SQL checks and `createTestUser` set their probe accounts to `active` before acting as the user.

**Order of work:** write the new checks; show them failing; prove 077 on a throwaway copy of the schema (never the owner's database), run it twice there; then `pg_dump` the owner's database into `.superpowers/backups/` (git-ignored; print nothing from it); record the account count and statuses; apply 077 once; confirm the same accounts exist and are `active` / `internal`; run the read-only checks locally. Writing checks run as the Phase 1 plan's "Database safety" section says.

**Test cases**
1. *Gate, suspended:* for every table with a write policy, an owner of a suspended account cannot insert, update or delete; the row is unchanged.
2. *Gate, active:* the same writes succeed.
3. *Cancelled:* reads return nothing; `accounts` row of their own stays readable.
4. *No policy left behind:* every non-SELECT policy in `public` and `storage` that names `is_account_member` fails the check; the exceptions of decisions 3 and 4 are named with reasons.
5. *Columns:* a member updating `status` or `plan_id` is refused; updating `name` as admin works; `created_by_admin` cannot be selected.
6. *Creation:* a new login gets an account with status `pending`, a unique slug and a profile.
7. *Transition:* allowed moves succeed and write one audit row; a disallowed move raises; suspending expires pending, awaiting and running waits.
8. *Second run:* a suspended account is still suspended after 077 runs again.
9. *Trial:* `start_trial_if_created` moves only `created`.

**Done when:** every SQL check passes on a throwaway copy, the read-only ones on the local database, `npm test`, integration tests, typecheck and lint pass.

### Task 2: Status rules and the route guard

**Files:** create `src/lib/account-state/` (with tests); change `src/lib/auth/account.ts`, `api-context.ts`, `src/types/index.ts`, `src/guards/route-auth.test.ts`, `service-role.test.ts`, `docs/public-api.md`, `messages/*`.

**Interfaces:** `AccountLifecycleStatus` type (not `accountStatus`, already used). Pure functions: `isWritable(status)`, `isReadable(status)`, `writeRefusalCode(status)` returning the three codes; unknown or missing status is neither. `requireWritable(minRole?)` in `account.ts` returns the same context as `requireRole` or throws an error carrying `code`; `toErrorResponse` includes `code`. `getCurrentAccount` / `requireRole` refuse `cancelled` by default; `getCurrentAccountAnyState` exists only for safety actions. `requireApiKey` refuses non-writable accounts for writing scopes and cancelled ones for everything; state comes from the same lookup.

**Test cases:** 1. each status gives the expected writable, readable and code; 2. unknown status refused; 3. `requireWritable` refuses suspended with 403 `account_suspended`; 4. `requireRole` refuses cancelled with `account_cancelled` and allows suspended; 5. role is still checked before status; 6. a suspended account's API key is refused on a POST and allowed on a GET; 7. guard knows `requireWritable`.

**Done when:** tests, typecheck, lint pass.

### Task 3: Switch every writing route

**Files:** routes under `src/app/api/`, `src/lib/whatsapp/template-route-helpers.ts`, `invitations/[token]/redeem`, new guard `src/guards/writable-routes.test.ts`.

**Interfaces:** every POST, PUT, PATCH, DELETE route uses `requireWritable` (or `requireApiKey`), and so do the acting GETs `whatsapp/config/verify-registration`, `whatsapp/health` when it calls Meta. Safety list kept on the any-state check, each with a reason in the guard: `account/api-keys/[id]` DELETE, `account/invitations/[id]` DELETE, `account/members/[userId]` DELETE, `account/leave`, `account/transfer-ownership`, `account` PATCH, `invitations/[token]/redeem` (gated in the database; map `account_not_writable` by message to 403 `account_suspended`). Service-role read routes refuse cancelled: `media/[bucket]/[...path]`, `whatsapp/media/[mediaId]`, `whatsapp/config`, `ai/config`.

**Test cases:** 1. guard fails for a writing route with neither check and is shown failing; 2. guard finds at least 30 routes; 3. integration: a suspended account's writes through dashboard routes and `/api/v1` answer 403 `account_suspended` and change nothing; 4. safety actions still work while suspended; 5. cancelled reads answer `account_cancelled`; 6. switching back to active restores writes.

**Done when:** all checks and integration tests pass.

### Task 4: Engines, webhook and crons

**Files:** `src/app/api/whatsapp/webhook/route.ts`, `src/lib/automations/engine.ts`, `src/lib/flows/engine.ts`, `src/lib/ai/auto-reply.ts`, `src/lib/webhooks/deliver.ts`, both cron routes.

**Interfaces:** one helper in `src/lib/account-state/` loads an account's status with the service role by account id and answers writable and readable; a failed load is not writable. The webhook applies decision 2 after resolving the account. `dispatchWebhookEvent` and the broadcast delivery start skip non-writable accounts. `requeueStalledExecutions` and expiry sweeps skip them.

**Test cases:** 1. suspended: message stored, no automation, flow, AI reply or customer webhook; 2. cancelled: nothing stored; 3. active: unchanged behaviour; 4. state load fails: treated as not writable for actions, message still stored; 5. a stalled run of a suspended account is not requeued.

**Done when:** tests, typecheck, lint pass. A broadcast already sending when suspended keeps sending until Phase 5; record it.

### Task 5: State endpoint and screens

**Files:** `GET /api/account/state` route, `src/hooks/use-auth.tsx`, `dashboard-shell.tsx`, a banner component, pending and cancelled pages outside the `(dashboard)` group, `src/proxy.ts` and its test, `messages/*`, `docs/DESIGN_SYSTEM.md` (add the banner and the full-page status layout in the same change).

**Interfaces:** the route returns `{ status, plan, dates, limits }` using section 8.2 names, no usage yet, and answers in every status, including cancelled. Banner: suspended and past-due style states, status in words, one action. Pending (also `created`) and cancelled pages: centred card like sign-in, no sidebar, light, dark, phone width, loading and error states. The redirect is one-way: status pages never redirect back on their own except when a fresh load says `active`; a failed load shows an error state and never redirects.

**Test cases:** 1. each status returns itself; 2. signed out 401; 3. pending user is sent to the pending page once; 4. failed load shows the error state, no redirect; 5. `/join/[token]` stays reachable while pending; 6. proxy protects the new paths; 7. translations exist in all four languages.

**Done when:** tests, typecheck, lint, build pass. Screens are checked by the owner in a browser; say so.

### Task 6: Flows that must still work, and documents

**Files:** integration tests for sign-up, invite, redeem, remove member, leave; `docs/phase.md`, `docs/SAAS_ARCHITECTURE.md` (stale parts: header, 4.1, 5.2, 5.3, 6.1, 7.1, 17.3), `docs/decisions/0003-account-state-phase-2-choices.md`.

**Test cases:** 1. new sign-up is pending and cannot write; 2. after activation can write; 3. a pending user can redeem an invitation into an active account; 4. redeeming into a suspended account is refused; 5. a removed member lands in a pending account and can read it.

**Done when:** all checks pass; phase.md ticks only what is verified; 2.9 is listed as the owner's.
