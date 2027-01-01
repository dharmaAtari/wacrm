# Phase 3 (part 1): platform admin and create organization

> **For agentic workers:** use superpowers:subagent-driven-development, one task at a time. Steps use checkboxes.

**Goal:** the owner signs in with two-factor at `/admin`, creates an organization, and its owner receives a setup email, sets a password and starts a 14-day trial.

**Architecture:** one add-only migration holds every admin database function. A platform-admin check in the proxy and again in every admin page and route. The service role is used for admin work only inside `src/lib/admin/`.

**Spec:** `docs/SAAS_ARCHITECTURE.md` 6.2, 8.1, 9.1, 9.2; `docs/phase.md` tasks 3.1, 3.2, 3.3, 3.5; `docs/decisions/0004-platform-admin-phase-3-choices.md`. Where `SAAS_PLAN.md` 14.5 differs, the architecture wins.

## Global constraints

- `AGENTS.md` hard rules. Migrations add-only and safe to run twice. Every string in en, es, pt and ko. Screens follow `docs/DESIGN_SYSTEM.md`; extend it in the same change for anything new.
- Never reset the local database; back it up into `.superpowers/backups/` before applying a migration. Do not stop the server on port 5600 or the local stack.
- Tests that write audit rows through the app run only in CI. Locally, `admin_*` functions are tested in SQL inside `BEGIN ... ROLLBACK`.
- `AGENTS.md` and `.claude/rules/` are edited by the owner only.

## Owner approvals

| Needed for | Approval |
|---|---|
| Tasks 4 onward | Exception to hard rule 2 (decision 0004 item 1), written into `AGENTS.md` and `.claude/rules/security.md` |
| Trying two-factor and the setup email | Stop and start of the local Supabase stack after Task 3 |
| 3.4 | Owner adds own login as platform admin and enrols two-factor |

Tasks 1 to 3 need no approval.

## Review focus

1. A signed-in business owner who is not a platform admin asks for any `/admin` or `/api/admin` path, including one ending in an image extension: gets the framework's 404.
2. A platform admin with password only (no two-factor, or one older than 12 hours) creates an organization: refused.
3. Creating an organization for an email that signed up by itself: 409, that login is untouched.
4. The setup email fails to send: the organization exists in `created`, the screen says so.
5. Double submit or a retry after a crash: never two organizations, never a login that cannot be provisioned.

---

### Task 1: Broadcast delivery lock is renewed (carried from Phase 2)

**Files:** modify `src/lib/whatsapp/broadcast-resume.ts`, `src/lib/whatsapp/broadcast-core.ts`, `src/app/api/whatsapp/broadcast/route.ts` only if it holds the lock, `src/app/api/v1/broadcasts/route.ts`, `docs/reviews/README.md`; tests beside them.

**Interfaces:**
- Consumes: the lease functions of migration 058 (`acquire_broadcast_delivery_lease`, `renew_broadcast_delivery_lease`); read 058 and 078 first and use what exists, with no new migration.
- Produces: during a delivery pass the lease is renewed at the same 25-recipient step as the status re-read; release frees only a lease this pass owns.

- [ ] Test cases, shown failing first:
  1. "lost lease stops the pass": renewal reports the lease is not ours, after 25 recipients; no further Meta send.
  2. "renewed each step": 60 recipients; renewal called twice.
  3. "release leaves another owner's lease": pass loses the lease, ends; release does not free it.
  4. "API says when not claimed": claim fails in `POST /api/v1/broadcasts`; response is still 202, `status` is `pending`, nothing sent, and the broadcast id is logged with no message text.
- [ ] Remove the follow-up from `docs/reviews/README.md`. Run `npm test`, `npm run typecheck`, `npm run lint`. Commit.

### Task 2: Migration 081 platform admin (task 3.1)

**Files:** create `supabase/migrations/081_platform_admin.sql`, `supabase/ci/platform-admin-checks.sql`; modify `supabase/ci/rls-coverage-checks.sql` (server-only list), `tenant-write-checks.sql` (reasons list), `verify-schema.sql`, `account-creation-checks.sql`, `function-grants-checks.sql`, `.github/workflows/migrations.yml` (new check file; 081 added to the run-twice step).

**Interfaces (names exact; parameters as in architecture 6.2):**
- Tables `platform_admins`, `platform_settings` (one row). RLS on, no policy; `PUBLIC`, `anon`, `authenticated` have nothing; `service_role` gets `SELECT` only on `platform_admins` and `SELECT` on `platform_settings`.
- `assert_platform_admin(p_admin_user_id, p_need_owner)`, `admin_provision_account`, `discard_empty_pending_account`, `admin_set_account_status`, `admin_update_account`: as 6.2, `service_role` only.
- `is_reserved_slug(p_slug text) returns boolean`: the one copy of the reserved list; used by `admin_provision_account` and `admin_update_account`.
- `admin_update_settings(p_admin_user_id uuid, p_patch jsonb, p_ip inet, p_user_agent text)`: patch keys are the `platform_settings` columns except `id` and `updated_at`; audit action `settings.update` with before and patch.
- `admin_update_plan(p_admin_user_id uuid, p_plan_id text, p_patch jsonb, p_ip inet, p_user_agent text)`: patch keys are the limit columns of `plans`, `is_public`, `sort_order`; never prices or `id`; audit `plan.update`.
- `admin_record_action(p_admin_user_id uuid, p_account_id uuid, p_action text, p_details jsonb, p_ip inet, p_user_agent text)`: accepts only `org.resend_setup`.
- `is_platform_admin() returns boolean`: for `auth.uid()`, row present and `disabled_at` empty. `SECURITY DEFINER`, empty `search_path`, execute for `authenticated` only.
- Errors keep distinct messages: `slug_reserved`, `new_orgs_paused`, `account_already_provisioned`, `owner_is_platform_admin`, `not_platform_admin`, `field_not_allowed`.

- [ ] SQL cases, shown failing first on a throwaway database copy:
  1. "browser roles get nothing": `anon` and `authenticated` cannot read either table or execute any `admin_*`, `assert_platform_admin` or `discard_empty_pending_account`.
  2. "service role cannot create an admin": insert and update on `platform_admins` as `service_role` refused.
  3. "non-admin refused": `admin_provision_account` with a user not in the table raises `not_platform_admin`; nothing changed.
  4. "disabled admin refused": same with `disabled_at` set.
  5. "provision": a pending account becomes `created` with name, slug, plan, trial days, and one `org.create` audit row.
  6. "reserved slug" on create and on update to `admin`: refused.
  7. "paused": `new_orgs_paused` true refuses.
  8. "already provisioned": second call raises `account_already_provisioned`.
  9. "discard keeps a used account": with a contact, returns false and deletes nothing.
  10. "is_platform_admin" true only for an enabled admin asking about themself.
- [ ] Prove run-twice safe. Back up, apply once to the owner database, run read-only checks. Commit.

### Task 3: Local auth settings and the recovery email (needed before 3.4 and 3.5)

**Files:** modify `supabase/config.toml`, `docs/auth-emails.md`; create `supabase/templates/recovery.html`, `docs/runbooks/platform-admin.md`.

**Decisions:**
- `config.toml`: `[auth.mfa.totp]` with `enroll_enabled` and `verify_enabled` true; `[auth.email]` `otp_expiry = 86400`; `[auth.email.template.recovery]` with subject "Set or reset your password" and the template file.
- Template link: `{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=recovery&next=/reset-password`.
- `docs/auth-emails.md`: correct the stale lines about `[auth]` and port 3000.
- Runbook, in the owner's words: restart the local stack (`supabase stop` then `supabase start`, no reset); create a login used for nothing else; the one `INSERT INTO public.platform_admins` statement with placeholders; open `/admin/mfa` in the same sitting and enrol two factors; how to remove a lost factor by SQL.

- [ ] Do not restart the stack. Check `auth/callback` handles `type=recovery` with `token_hash` (add a test if none). Commit.

### Task 4: Platform-admin check and guards (task 3.2) — needs the rule 2 approval

**Files:** create `src/lib/auth/platform-admin.ts` and its test; modify `src/guards/route-methods.ts`, `route-auth.test.ts`, `writable-routes.test.ts`, `service-role.test.ts`; create `src/guards/admin-pages.test.ts`, `src/guards/admin-no-content.test.ts`.

**Interfaces:**
- `requirePlatformAdmin(options?: { role?: 'owner' }): Promise<{ userId: string; email: string; role: 'owner' | 'support' }>`. Throws `NotFoundError` (404) for no session, no row, disabled row, or wrong role; throws `MfaRequiredError` (401, `code: 'mfa_required'`) when the verified claims are not `aal2` or the newest `totp` entry in `amr` is older than 12 hours.
- `requirePlatformAdminEnrolment(): Promise<{ userId: string; email: string }>`: session and enabled row only. A guard allows it only in `src/app/admin/mfa/`.
- The level is read from `auth.getClaims()` (verified), never `getSession()`. The admin row is read with the service role, filtered by the claims' `sub`.

- [ ] Test cases: 1 no session → 404. 2 not in table → 404. 3 disabled → 404. 4 `support` on an owner-only call → 404. 5 `aal1` → `mfa_required`. 6 `aal2` with `totp` 13 hours old → `mfa_required`. 7 `aal2`, 1 hour old → returns the admin. 8 lookup error → refused. 9 enrolment check passes at `aal1` for an admin and refuses a non-admin.
- [ ] Guards: every `src/app/admin/**/page.tsx` calls `requirePlatformAdmin` (only `/admin/mfa` uses the enrolment check); every method under `src/app/api/admin/` calls it; no route there imports `supabaseAdmin`; `src/lib/admin/` never selects from `contacts`, `conversations`, `messages`, `contact_notes`, AI knowledge or template tables except a head count. Each guard has a fixture case that must fail. Commit.

### Task 5: Proxy protection (task 3.3)

**Files:** modify `src/proxy.ts`, `src/proxy.test.ts`.

**Decisions:** paths are exactly `/admin` or start `/admin/`, and the same for `/api/admin` and `/api/internal`. Matcher entries for `/admin/:path*` and `/api/:path*` so an image-like suffix cannot skip the proxy. No session or `is_platform_admin()` not true → rewrite to a path that does not exist (the framework's 404). An error → 404. `/api/internal` → 404 unless `APP_ROLE` is exactly `worker`. The proxy uses the existing anon client only.

- [ ] Test cases: 1 visitor on `/admin` → 404. 2 non-admin on `/api/admin/organizations` → 404. 3 non-admin on `/admin/x.png` → 404. 4 admin passes. 5 `/administrator` is unaffected. 6 RPC error → 404. 7 `/api/internal/tick` with `APP_ROLE` unset → 404. 8 existing protected paths unchanged. Commit.

### Task 6: Create organization server (task 3.5, part 1)

**Files:** create `src/lib/admin/organizations.ts`, `src/lib/admin/request.ts`, `src/app/api/admin/organizations/route.ts`, tests beside them.

**Interfaces:**
- `createOrganization(admin, input, meta): Promise<{ id, slug, status: 'created', setupEmailSent: boolean }>`; input `{ name, slug, ownerName, ownerEmail, planId, trialDays }`; meta `{ ip: string | null, userAgent: string | null }`.
- `listOrganizations(admin, { search?, cursor? }): Promise<{ items: { id, name, slug, status, planId, ownerEmail, createdAt, trialEndsAt }[], nextCursor: string | null }>`, 50 per page, newest first.
- `requestMeta(request)`: `ip` only when it parses as an IP address; user agent cut to 300 characters. `assertSameOriginJson(request)`: JSON content type and `Origin` equal to the site origin, else 403.
- `GET` and `POST /api/admin/organizations` as architecture 8.1. `POST` needs role `owner`, `RATE_LIMITS.adminAction` keyed by admin user id.

**Decisions:** validation: name 1 to 100 characters, slug as the database constraint, owner name 1 to 100, a valid email stored lower-case, plan existing (default `trial`), trial days 0 to 90 (default 14). Steps as 9.1. `createUser` sets `app_metadata.provisioned_by_admin` to the admin id. On "already registered", continue only if that login has the stamp, never signed in, and its account is `pending` with no other member, contact or WhatsApp connection; otherwise `409 email_in_use`. On a function error call `discard_empty_pending_account`, then delete the login only if it returned true. The shared service-role client is used only for `auth.admin.*`, `resetPasswordForEmail`, table reads and rpc. No email address, token or link in logs or error bodies.

- [ ] Test cases (library mocked for routes, client mocked for library): 1 success → 201, email sent. 2 existing unstamped login → 409 `email_in_use`, nothing deleted. 3 stamped unused login → adopted. 4 stamped login that has signed in → 409. 5 `slug_taken` → 409, login deleted. 6 `slug_reserved` → 422. 7 paused → 409. 8 email fails → 502 `email_failed`, nothing deleted. 9 discard returns false → login kept, generic 500. 10 wrong `Origin` → 403, no call made. 11 non-admin → 404. 12 bad body → 422. Commit.

### Task 7: Two-factor page and admin screens (ui-implementer)

**Files:** create `src/app/admin/layout.tsx`, `page.tsx` (redirects to `/admin/organizations`), `mfa/page.tsx`, `organizations/page.tsx`, components under `src/components/admin/`; modify `messages/*.json`, `docs/DESIGN_SYSTEM.md`.

**Decisions:** an admin shell outside `(dashboard)` with a visible "Platform admin" label and one menu item, Organizations; no `loading.tsx` above the checks. `/admin/mfa` three states: enrol (QR code and secret, then code), enter code, already verified (offers "add a second factor" and a link to `/admin`); unverified leftover factors are removed before enrolling; adding a second factor needs `aal2`. Organizations: table (name, slug, owner email, status, plan, created), "New organization" in the command bar opens a 600px modal with the six fields; the slug is suggested from the name and editable; the button is disabled while sending; result states for created, created but email failed, and each error code. Loading, empty and error states; light, dark, phone width. Customer text is rendered as text only.

- [ ] Component-logic tests for the slug suggestion, error-code-to-message mapping and the enrolment state choice. Check screens headless. Open no browser window. Commit.
- [ ] Test changing the password with two-factor on, as `docs/runbooks/platform-admin.md` section 5 describes: open the recovery link, enter a code at `/admin/mfa`, then open `/reset-password` and save. Expected: the new password works. Also: saving at `/reset-password` before entering a code is refused. If the screens behave differently, correct the runbook.

### Task 8: `created` starts the trial

**Files:** modify `src/lib/account-state/view.ts`, the dashboard shell, and add `src/app/api/account/start-trial/route.ts` (or the place 0003 item 7 points to); tests.

**Interfaces:** `POST /api/account/start-trial`: session, role owner, calls `start_trial_if_created()` as the caller; `200 { "status": "trial" }`; any other status is returned unchanged. The shell calls it once when the state is `created`, then reloads the state.

- [ ] Test cases: 1 owner of a `created` account → `trial`. 2 agent → 403, unchanged. 3 `pending` account → unchanged. 4 failure → the "waiting" screen with a retry, no loop. Commit.

## Done when

`npm test`, typecheck, lint and build pass; SQL checks pass; `security-reviewer` SAFE on Tasks 1, 2, 4, 5, 6, 8; screens looked at. Left for the next plan: 3.6, 3.7, the rest of 3.8, 3.9.
