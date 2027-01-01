# Phase 3, part 2: manage organizations from /admin

**Goal:** tasks 3.6, 3.7 and the rest of 3.8 in `docs/phase.md`.
**Spec:** `docs/SAAS_ARCHITECTURE.md` 6.2, 7.1, 8.1 and decision `0004`.
**No migration.** Every database function needed exists (081, 082, 083). Do not add or edit a file in `supabase/`.

## Decisions (Task 1 records them in `docs/decisions/0005-admin-management-choices.md`)

1. Organization details open in a modal on `/admin/organizations`, not a page `/admin/organizations/[id]` (design system: details open in a modal).
2. The owner email in details and "resend setup email" is the login email (`auth.admin.getUserById`), never `profiles.email`, which the user can edit.
3. Usage shows counts only: users, contacts, automations, and whether WhatsApp is connected. No broadcast, storage or active-automation figure (no table for the first two; the third needs a wider guard).
4. Overview shows only what exists: organizations by status, trials ending in 7 days, payment due. No revenue, queue or worker figures until phases 6 and 8.
5. The `internal` plan cannot be edited. Prices cannot be edited.
6. Payments, invoices, export, delete, system page: later phases.

## Rules for every task

- Test first. One commit per task, on branch `feat/phase-3-admin`. Never push. Do not stage `AGENTS.md` or `.gitignore`.
- Follow decision 0004: service role only for `accounts`, `profiles`, `plans`, platform tables, `admin_*` functions, and `head: true` counts filtered only on the columns `src/guards/admin-no-content.test.ts` allows. **No guard may be weakened.** Adding a new `lib/admin` file to the lists in `src/guards/service-role.test.ts` and `route-errors.test.ts` is required.
- Every route: `requirePlatformAdmin()` first (`{ role: 'owner' }` on changing routes), then for changes `assertSameOriginJson`, then `checkRateLimit` with `RATE_LIMITS.adminAction`, then validation. Every change passes `requestMeta(request)` to its function.
- Errors: `{ error, code }` with text from `messages/` (`Api.admin.*`). Unknown errors become a generic 500. No email, link or error text in logs.
- Move the route error mapping of `organizations/route.ts` into one shared helper `src/lib/admin/route-errors.ts` and use it in every admin route.
- A malformed id (not a UUID) answers 404.
- Text in all four files in `messages/`.
- Run with `--testTimeout=30000` if a slow test times out. Do not start or stop the server on port 5600. Do not run `npm run format`. Do not read `.env*`.

**Done when (every task):** `npm test` passes, `npm run lint` shows 0 errors, `npx tsc --noEmit` shows no error under `src/`.

## Task 1: read, edit, status and resend (server) — implementer

**Files:** create `src/lib/admin/organization-detail.ts` (+test), `src/lib/admin/route-errors.ts`, `src/app/api/admin/organizations/[id]/route.ts`, `[id]/status/route.ts`, `[id]/resend-setup/route.ts` (+tests), the decision record; change `src/lib/admin/organizations.ts` (list filters) and `organizations/route.ts`.

**Interfaces:**
- `GET /api/admin/organizations?search=&cursor=&status=&plan=`: new optional `status` (one of the seven statuses, else 422 `invalid`) and `plan` (plan id of at most 100 characters).
- `GET [id]` → `{ account: { id, name, slug, status, plan_id, trial_days, trial_ends_at, current_period_end, grace_ends_at, suspended_at, suspended_reason, cancelled_at, delete_after, created_at }, plan: { id, name, max_users, max_contacts, max_active_automations } , usage: { users, contacts, automations, whatsapp_connected }, owner: { email, last_sign_in_at } }`. `whatsapp_connected` is a head count of `whatsapp_config` with `account_id` and `status = 'connected'` above zero.
- `PATCH [id]`: any of `name` (1 to 100, no control characters), `slug` (the create form's rule), `plan_id` (an existing plan), `trial_ends_at` (ISO time in the future, at most 365 days ahead). Any other key, or an empty body, is 422. Calls `admin_update_account`. → `200 { ok: true }`. `slug_taken` 409, `slug_reserved` 422, `account_not_found` 404.
- `POST [id]/status` `{ to, reason }`: `to` is `trial|active|suspended|cancelled`; `reason` is required for `suspended` (`policy|non_payment|requested`) and for `cancelled` (`policy|requested`), and refused for `trial` and `active`. Calls `admin_set_account_status`. → `200 { status }`. 409 `invalid_transition`, 409 `account_belongs_to_platform_admin`, 404.
- `POST [id]/resend-setup` (body `{}`): 404 unknown; 409 `owner_already_active` if the owner has signed in; also 409 `not_provisioned` if the account status is `pending`. Rate limit additionally per organization: 3 an hour. Order: `admin_record_action` with `org.resend_setup` first, then the email (reuse `sendSetupEmail`). → `200 { sent: true }` or `502 email_failed`.

**Test cases** (route level, mocked clients):
1. Non-admin on each of the four routes → 404, no database call after the check.
2. Role `support` on PATCH, status, resend → 404; GET → 200.
3. Missing or foreign `Origin` on the three changing routes → 403, nothing called.
4. GET returns the login email even when `profiles.email` differs.
5. GET calls no `from` on a content table except head counts.
6. PATCH with `status`, `features` or `limit_overrides` → 422, no rpc.
7. PATCH with past `trial_ends_at` → 422.
8. Status `suspended` without reason → 422; `active` with reason → 422.
9. Status on a platform admin's organization → 409.
10. Resend when owner has signed in → 409, no audit, no email.
11. Resend: audit fails → no email sent.
12. List with `status=evil` → 422.

## Task 2: overview, plans, activity log, settings (server) — implementer

**Files:** create `src/lib/admin/platform.ts` (+test) and routes `src/app/api/admin/{overview,plans,plans/[id],audit,settings}/route.ts` (+tests).

**Interfaces:**
- `GET overview` → `{ by_status: { <status>: n }, trials_ending_7d: [{id,name,trial_ends_at}], past_due: [{id,name,grace_ends_at}] }`. Counts are head counts per status; each list at most 50, soonest first.
- `GET plans` → `{ items: [all plan columns] }` ordered by `sort_order`.
- `PATCH plans/[id]`: any of `max_users`, `max_contacts`, `max_broadcast_recipients`, `max_active_automations`, `storage_mb` (integers 0 to 2147483647; `max_users` at least 1), `api_access`, `is_public` (booleans). Calls `admin_update_plan`. `internal` → 422 `internal_plan`; unknown plan → 404.
- `GET audit?account_id=&action=&cursor=` → `{ items: [{id, created_at, actor, admin_email, account_id, account_name, action, details}], next_cursor }`, newest first, 50 a page, cursor validated like the organization cursor (never put raw text in a filter). `admin_email` from `platform_admins`. The IP and user agent are not returned.
- `GET settings` → the columns of `platform_settings` except `id`. `PATCH settings`: any of `seller_name` (≤200), `seller_address` (≤500), `seller_state_code` (two digits or null), `gst_registered` (boolean), `seller_gstin` (15 characters `^[0-9]{2}[A-Z0-9]{13}$` or null), `gst_rate_bp` (0 to 10000), `sac_code` (≤20 or null), `invoice_prefix` (1 to 10 letters, digits, `-`), `support_email` (email or null), `new_orgs_paused` (boolean). GST on without a GSTIN → 422. Calls `admin_update_settings`.

**Test cases:** non-admin 404 on every route; `support` refused on both PATCHes; missing `Origin` refused; unknown key → 422 with no rpc on both PATCHes; `internal` plan refused; bad `account_id`, `action` (only `^[a-z_.]{1,60}$`) and cursor → 422; GST on without GSTIN → 422; audit response carries no `ip` or `user_agent`.

## Task 3: organization details and actions (screens) — ui-implementer

**Files:** `src/components/admin/organization-dialog.tsx` (+ small files for the edit and status modals), `organizations.tsx`, `organizations-table.tsx`, messages, `docs/DESIGN_SYSTEM.md` if a new pattern is needed.

- The organization name is a button that opens the details modal (800px): details list, usage, owner with last sign-in ("Never signed in").
- Command bar of the list gains a status filter and a plan filter (right side).
- In the modal, for role `owner` only: "Edit" (form modal: name, slug, plan, trial end date), "Suspend" (destructive confirm naming the organization, reason select), "Reactivate" (to `active`) and "Restart trial" (to `trial`) where 7.1 allows them, "Cancel organization" (destructive confirm, reason), "Resend setup email" only while the owner has never signed in and status is not `pending`.
- After a change, reload the modal and the list. A 401 `mfa_required` sends to `/admin/mfa`.
- Loading, error with retry, and phone width.

**Test cases:** modal shows the four usage values; no action buttons for `support`; suspend sends `{to:'suspended',reason}` only after confirm; a 409 shows its message and keeps the modal; resend hidden after first sign-in.

## Task 4: overview, plans, activity log, settings (screens) — ui-implementer

**Files:** `src/app/admin/page.tsx` (overview instead of redirect), `src/app/admin/{plans,audit,settings}/page.tsx`, components under `src/components/admin/`, `admin-shell.tsx`, messages, `docs/DESIGN_SYSTEM.md` (admin menu items).

- One menu level: Overview, Organizations, Plans, Activity log, Settings. Active item by exact path for Overview.
- Every page calls `requirePlatformAdmin()` itself, as `organizations/page.tsx` does.
- Overview: status counts as cards, two short lists. Plans: table; "Edit" opens a modal (not for `internal`, not for `support`); limits of 2147483647 read "Unlimited". Activity log: table with "Load more"; a row button opens its details. Settings: read list with "Edit" modal; the "Pause new organizations" switch is in that modal.

**Test cases:** each new page refuses a non-admin (extend `pages.test.tsx`); menu has five items; `internal` has no Edit; settings save sends only changed fields.

## Task 5: expired link and documents — implementer

- On `/login` with `error=link_expired`, add a "Send me a new link" link to `/forgot-password` under the message (new key in `LoginPage`, four languages). Test: shown for `link_expired`, not for `link_invalid`.
- `docs/runbooks/platform-admin.md`: add short "Suspend, reactivate, resend" steps.
- `docs/phase.md`: add a note under phase 3 that 3.6, 3.7, 3.8 are built and tested locally, not in CI and not yet used live. Do not tick boxes whose "Done when" is not true.
