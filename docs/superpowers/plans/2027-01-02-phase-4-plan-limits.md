# Phase 4: plan limits

**Goal:** every plan limit is refused by the server, and Settings shows usage.
**Spec:** `docs/SAAS_ARCHITECTURE.md` 6.3 and 8, **as corrected here and in decision `0006`** (this plan wins).
**Branch:** `feat/phase-4-plan-limits`.

## Rules for every task

- Test first. One commit per task. Never push. Do not stage `AGENTS.md`. Never edit a migration before 084.
- Limit refusals: dashboard routes `402 { error, code, limit, used }`, public API `402 { error: { code, message } }`,
  API access `403 plan_feature_api`. Codes: `plan_limit_contacts|users|automations|broadcast_recipients|storage`.
- Recognise a database refusal by its message or hint `plan_limit_*`, never by SQLSTATE 23514 alone.
- `account_id` comes from the checked session, key or webhook, never from the body. `created_via` never comes from a body.
- All text in the four files in `messages/`. Refusal text names the limit and the number.
- Do not read `.env*`. Do not start or stop the server on port 5600. Never reset the database. Do not run `npm run format`.
- Done when: `npm test` passes (`--testTimeout=30000` for slow timeouts), `npm run lint` has 0 errors, no `tsc` error under `src/`.

## Task 1: migration 084 and database checks — implementer

Follow the `db-migration` skill. Safe to run twice. Back up before applying locally.

**Files:** `supabase/migrations/084_plan_limits.sql`, `supabase/ci/plan-limits-checks.sql`, `supabase/ci/plan-limits-race.sh`
(pattern: `start-trial-race.sh`), `migrations.yml`, extend `rls-coverage-checks.sql`, `tenant-write-checks.sql`,
`account-creation-checks.sql`, `function-grants-checks.sql`; `src/app/api/account/api-keys/route.ts` (+test).

**Contents:** the SQL of 6.3 with these changes:
- New tables: `REVOKE ALL` from `PUBLIC, anon, authenticated, service_role`, then `SELECT` to `authenticated` (own account) and to `service_role` only.
- `account_limit`: an override counts only when `jsonb_typeof = 'number'`.
- `account_has_api_access(uuid) returns boolean` (override `api_access` boolean, else plan), `service_role` only.
- Seat and automation triggers are AFTER row triggers: lock the account, count including the new row, refuse when `count > limit` **or the limit is null**. First member of an empty account always fits.
- `contacts_stamp_created_via`: only `service_role` and `postgres` may set `inbound`; also fires on `UPDATE OF created_via`.
- `account_storage_bytes(uuid) returns bigint` (`service_role`): sum of object sizes under `account-<id>/` in chat-media and flow-media. `my_account_has_storage_room()` uses it for the caller's account and is false when anything cannot be read.
- Add the storage check to the INSERT **and UPDATE** policies of chat-media and flow-media, starting from their 077 definitions (keep `my_account_is_writable()`).
- `api_keys`: BEFORE INSERT trigger raising `plan_feature_api` when no access; `REVOKE INSERT` from `authenticated`. The key route then inserts with the service role, `account_id` and `created_by` from the session, after its existing role check and validation.
- `reserve_quota(uuid, integer) returns date` (period charged, null if refused); `release_quota(uuid, date, integer)`. `service_role` only.
- Re-create `admin_update_plan` (from 081) refusing `internal` with `internal_plan_locked`.
- `valid_limit_overrides(jsonb)`, `valid_account_features(jsonb)` as CHECK constraints on `accounts`, also checked in `admin_update_account` (re-created from 082).

**Test cases (SQL):** 1 contact at limit refused, inbound accepted; 2 browser cannot set `inbound`; 3 batch insert over limit adds none; 4 delete lowers the count; 5 second member over limit refused, removal and leaving still work; 6 activating one automation or flow over limit refused; 7 missing limit refuses; 8 override number honoured, text ignored or rejected by the constraint; 9 `authenticated` cannot insert an api key; 10 insert refused on a plan without API; 11 upload refused when full, allowed with room; 12 quota reserve, refuse, release, lifetime vs month; 13 `admin_update_plan('internal')` refused; 14 one account cannot read another's usage.
Race script: two sessions take the last contact, seat, automation and quota; exactly one wins each.
**Route tests:** key creation refused for viewer and on a plan without API; body `account_id` ignored.

## Task 2: refusals in the server paths — implementer

**Files:** `src/lib/account-state/` (map refusals), `api/v1/contacts` path (`lib/api/v1/contacts.ts`), `lib/whatsapp/resolve-conversation.ts`, `api/whatsapp/webhook/route.ts`, `api/invitations/[token]/redeem`, `api/account/invitations`, `api/automations` and `[id]`, `api/flows/[id]` and `/activate`.

- One helper turns a database error into the refusal (code, limit, used) or null.
- `findOrCreateContact`, `resolve-conversation`: at the limit answer 402. The webhook inserts with `created_via: 'inbound'`; `api` for API paths.
- Redeem: `plan_limit_users` is 402, not 500. Invitation creation answers 402 when members plus open invitations reach the limit.
- Automation and flow activation: 402, including `replace_flow_graph`.

**Test cases:** each route above at the limit answers its 402 and code; an unrelated 23514 stays 500; the webhook stores a message from a new number when contacts are full.

## Task 3: API access — implementer

**Files:** `lib/auth/api-context.ts`, `lib/api-keys/store.ts`, `lib/webhooks/deliver.ts` (+tests).

- `requireApiKey`: 403 `plan_feature_api` for every method when `account_has_api_access` is not true (error included).
- Outgoing webhooks are not delivered for such accounts. Revoking a key still works.

**Test cases:** refused on a plan without API; allowed with override true; refused when the check errors; no webhook sent.

## Task 4: broadcast quota — implementer

**Files:** `api/whatsapp/broadcast/route.ts`, `lib/whatsapp/broadcast-core.ts`, `api/v1/broadcasts`, `api/whatsapp/broadcast/[id]/resume`, `broadcast-resume.ts`.

- Reserve before any send: the send route (recipients in the request), `createBroadcast` (deduplicated count), resume (`planned.length`, every scope). Null answers 402 and sends nothing.
- Release what was never handed to Meta (insert failure, suspension, lost lock).

**Test cases:** over quota sends nothing on all three; release on insert failure; resume after browser-inserted recipients is charged; a failed reserve call refuses.

## Task 5: usage panel and screen messages — ui-implementer

**Files:** `api/account/usage/route.ts`, `components/settings/` usage panel, `components/contacts/contact-form.tsx`, `import-modal.tsx`, `hooks/use-broadcast-sending.ts`, `lib/storage/upload-media.ts`, messages.

- `GET /api/account/usage` (any member) → `{ plan: {id,name}, users, contacts, active_automations, broadcast_recipients: {used,limit,period}, storage_bytes, api_access }`, each count as `{used, limit}`; the `internal` plan's maximum shows as unlimited.
- Panel in Settings: a bar per limit, warning from 80%, loading, empty and error states, light, dark, phone.
- Contact form and import show the limit message; import stops at the first limit refusal (no row-by-row retry). The broadcast wizard checks remaining quota before sending. A refused upload shows the storage message.
- `docs/phase.md`: add the storage, broadcast quota, API access and outgoing webhook work under phase 4.

**Test cases:** route gives only the caller's account; panel warns at 80%; import stops on refusal.
