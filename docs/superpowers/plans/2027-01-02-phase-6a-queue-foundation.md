# Phase 6a: queue foundation - task plan

> For agentic workers: build with superpowers:subagent-driven-development, one task at a time. This plan has no code on purpose (`CLAUDE.md`).

**Goal:** a job queue in Postgres, a worker that empties it, and the database objects the broadcast and inbox work needs. No customer sees a change.

**Architecture:** migration 091 holds the tables and functions. `src/lib/jobs/` runs jobs. `scripts/ticker.mjs` calls `POST /api/internal/tick` on a second copy of the app started with `APP_ROLE=worker`.

**Spec:** `docs/decisions/0008-queue-and-inbox-phase-6-choices.md`. Where it differs from `docs/SAAS_ARCHITECTURE.md`, the record wins. Where this plan is more exact than either, this plan wins.

**Not in this plan** (next plans): broadcast create, resume and cancel routes, the `broadcast.pump` handler, the inbox reader and webhook change, `/admin/system`, the worker line in `/api/health`, migration 092, any screen.

## Global constraints

- Hard rules in `AGENTS.md` section 4. Every task here except 9 needs a SAFE from `security-reviewer`.
- Migration 091 only adds. The app running today must keep working after it is applied. It must be safe to run twice.
- 091 is one file built by Tasks 1, 2 and 3 in that order. It may be edited until it is first applied outside a throwaway database, and never after.
- Builders never apply 091 to the owner's local database (`postgres` in the container) and never start the worker or ticker against it: due automations would message real people. Use a separate throwaway database in the same container; the race scripts take its name as their second argument.
- Every new function is `SECURITY DEFINER` with an empty `search_path` and schema-qualified names. Two kinds are not `SECURITY DEFINER` but keep the rest: the immutable helpers (`valid_job_payload`, `broadcast_recipient_handed`) and the guard trigger functions. Every new function is revoked from PUBLIC, anon and authenticated, and granted to `service_role` only.
- "Writable" means status `trial`, `active` or `past_due`.
- No new dependencies. Do not run `npm run format`. Do not touch `AGENTS.md`.
- Next.js 16 differs from older versions: read `node_modules/next/dist/docs/` before using an API you are unsure of.

## Review focus

1. A browser that gets free sends by editing a queued broadcast, its recipients or its quota columns.
2. A job of a suspended account that survives and fires after payment.
3. A recipient claimed while its broadcast is being stopped, so it is sent but not charged.
4. Two workers, or two ticks of one worker, both believing they hold a job.
5. Message text, phone numbers or secrets in a job payload, `last_error`, a log or a response.
6. The `web` copy answering `/api/internal/*`, or the worker answering anything else.

---

### Task 1: Migration 091, part 1: jobs and heartbeats

**Files:** create `supabase/migrations/091_jobs_and_inbox.sql`, `supabase/ci/jobs-checks.sql`, `supabase/ci/jobs-race.sh`; change `.github/workflows/migrations.yml`, `supabase/ci/rls-coverage-checks.sql`, `supabase/ci/verify-schema.sql`. `function-grants-checks.sql` needs no new entry, because no browser role may run any new function; do not add one.

**Tables:**

- `public.jobs`: the columns and defaults of architecture section 6.5, with these decisions:
  - `account_id` references accounts with cascade delete; null means a platform job.
  - `kind` matches lower-case words joined by one dot, for example `maintenance.prune`.
  - `payload` passes a new immutable function `public.valid_job_payload(jsonb)`: an object of at most 10 keys, every value a UUID text or a whole number from 0 to 2147483647. Nothing else, so no text, phone number, list or nested object.
  - `status` in `ready`, `running`, `done`, `dead`; `priority` 1 to 9, default 5; `max_attempts` at least 1, default 5.
  - Indexes: unique on `dedupe_key` for `ready` and `running` rows; plain on `dedupe_key` where not null; ready by (priority, run_at, id); running by `locked_until`; (account_id, status).
- `public.worker_heartbeats`: `worker_id` text primary key, `app_version` text, `last_seen_at` timestamptz default now.
- Both: RLS on, no policies, all rights revoked from PUBLIC, anon, authenticated **and** service_role, then SELECT only to service_role. All rights on `jobs_id_seq` revoked from the same four roles and not granted back.

**Functions:**

- `enqueue_job(p_kind text, p_account_id uuid default null, p_payload jsonb default '{}', p_run_at timestamptz default now(), p_priority smallint default 5, p_dedupe_key text default null, p_ignores_account_state boolean default false, p_max_attempts integer default 5)` returns the job id, or null when a live job has the same key. With an account: read its status with a `FOR SHARE` row lock; unknown account raises `account_not_found`; not writable and not ignoring the state raises `account_not_writable` (insufficient_privilege).
- `enqueue_periodic_job(p_kind text, p_every_seconds integer)` returns the job id or null. `p_every_seconds` is 60 to 86400, else raise. The time slot is the epoch seconds divided by `p_every_seconds`, rounded down. The key is `periodic:`, the kind, `:` and the slot. It adds a platform job with priority 9 only when **no job in any status** has that key, under a transaction advisory lock on the key. (The live-only index would let a finished job be queued again two seconds later.)
- `claim_jobs(p_worker text, p_max integer, p_lease_seconds integer default 120)` returns the claimed rows. Empty `p_worker`, `p_max` outside 1 to 50 or a lease outside 30 to 900 raises. In order:
  1. Running jobs whose lease ended: deleted when the account is not writable and the job does not ignore the state; otherwise `dead` when attempts are used up, else `ready` in 60 seconds. `last_error` becomes `lease_expired`.
  2. Ready jobs of accounts that are not writable, and that do not ignore the state, are deleted.
  3. Claim as in section 6.5: every account's first job before anyone's second, then priority, `run_at`, id; `FOR UPDATE SKIP LOCKED`; attempts plus one; `locked_by` is `p_worker`.
- `heartbeat_job(p_job_id bigint, p_worker text, p_lease_seconds integer default 120)` returns boolean. `complete_job(p_job_id bigint, p_worker text)` returns boolean. Both act only on a running job held by `p_worker` whose lease has not ended; otherwise false.
- `fail_job(p_job_id bigint, p_worker text, p_error text, p_retry_in_seconds integer)` returns `ready`, `dead`, `dropped`, or null when the caller does not hold the job. `last_error` is the first 200 characters.
- `requeue_job(p_job_id bigint, p_worker text, p_run_in_seconds integer default 0)` returns `ready`, `dropped`, or null. For a job that did its share of the work and has more: the same row goes back to `ready`, attempts 0, `last_error` null, `run_at` now plus the seconds. The dedupe key stays held throughout.
- `fail_job` and `requeue_job` lock the account row `FOR SHARE` **before** the job row, then read the status. Not writable and not ignoring the state: the job is deleted and the answer is `dropped`. The lock makes them wait for a suspension in progress.
- `record_worker_heartbeat(p_worker_id text, p_app_version text)` returns nothing; inserts or updates the row with now(). An empty id, or one over 100 characters, raises.
- `admin_retry_job(p_admin_user_id uuid, p_job_id bigint, p_ip inet, p_user_agent text)` returns nothing. First `assert_platform_admin` with owner needed. Refusals: `job_not_found`, `job_not_dead`, `account_not_writable` (same rule as `enqueue_job`), `job_already_live` (a live job has the key). Sets `ready`, attempts 0, `run_at` now, `finished_at` null. Writes `platform_audit_log`: actor `admin`, action `job.retry`, the job's account, details with job id and kind only, ip and user agent.

**CI changes:** a step "Check the job queue" running `jobs-checks.sql` (BEGIN and ROLLBACK, probe ids ending 91, emails at `ci.test`) after the send gate step. `jobs-race.sh` is the last step, in the shape of `plan-limits-race.sh`, with the same refusal of a database that has real logins. Add 091 twice at the end of the "can run twice" list. In `rls-coverage-checks.sql` add both tables to the server-only list for members, and a new block that fails when `service_role` lacks SELECT or holds any other right, by table or column, on a named list of server tables that now holds these two. In `verify-schema.sql` assert both tables and the unique key index exist, inside its one DO block.

**Test cases (`jobs-checks.sql`):**

1. A member: reading `jobs` or `worker_heartbeats`, and running each function above, is refused with insufficient_privilege.
2. `service_role`: a direct insert, update or delete on `jobs` and `worker_heartbeats` is refused; select works.
3. A payload with text `hello`, a phone number as a 12-digit number, a nested object, or a list: refused. A UUID and a whole number: accepted.
4. Same key twice: the second answer is null and one row exists. After the first is done, the key can be used again.
5. `enqueue_periodic_job` twice for one slot, also after the first is done: one row. Seconds of 59: raises.
6. Suspended account: `enqueue_job` raises `account_not_writable`; with `p_ignores_account_state` it is added.
7. A has 3 ready jobs, B has 1 added later, same priority: claiming 2 gives one of each.
8. A job placed directly for an account then suspended with a plain status update: `claim_jobs` returns nothing and the row is gone. Its job that ignores the state is claimed.
9. Expired lease, attempts left: `ready`, `run_at` in the future, `last_error` is `lease_expired`. Attempts used up: `dead`.
10. Another worker name: heartbeat and complete answer false, fail and requeue answer null, and the row is unchanged. Same for the right name after the lease ended.
11. `fail_job` with attempts left: `ready`; on the last attempt: `dead` with `finished_at` set; on a suspended account: `dropped` and the row is gone.
12. `requeue_job` at attempts 5 of 5: `ready`, attempts 0; enqueueing its key during all this answers null.
13. `admin_retry_job`: a non-admin and a support admin are refused; a `done` job gives `job_not_dead`; a dead job of a suspended account gives `account_not_writable`; a dead job becomes `ready` with exactly one audit row that holds no payload.

**Race cases (`jobs-race.sh`):** 1 session A claims the only job and keeps its transaction open; B claims at once and gets nothing. 2 A enqueues a key and waits; B enqueues the same key, waits for A, then answers null. 3 A suspends the account with a plain status update and waits; B fails that account's running job, waits for A, then answers `dropped`.

**Done when:** on a throwaway database with 001 to 090, 091 applies twice without error, and `jobs-checks.sql`, `jobs-race.sh`, `rls-coverage-checks.sql`, `function-grants-checks.sql` and `verify-schema.sql` pass. State in the report which of them were run.

### Task 2: Migration 091, part 2: broadcasts, quota and suspension

**Files:** change `091_jobs_and_inbox.sql`, `jobs-race.sh`, `verify-schema.sql`, `.github/workflows/migrations.yml`, `src/lib/broadcast-retry.ts` and its test; create `supabase/ci/broadcast-queue-checks.sql`.

**Columns and constraints:**

- `broadcasts.queued_at` timestamptz null: set only by the server; null means the browser sends it, as today.
- `broadcasts.quota_reserved` integer not null default 0, at least 0. `broadcasts.quota_period_start` date null. A named check: a reservation above 0 needs a period.
- `broadcasts.quota_handed_base` integer not null default 0, at least 0: how many recipients already counted as handed when the current reservation was made. Without it, a resume would count earlier recipients against the new reservation and never give anything back.
- `broadcasts_status_check` gains `cancelled`. `broadcast_recipients_status_check` gains `sending`. Replace each only when the new value is missing from it.
- `broadcast_recipients.sending_started_at` timestamptz null.
- Indexes: `idx_broadcast_recipients_contact` on (contact_id); `idx_broadcast_recipients_pending` on (broadcast_id, id) for `pending` rows.
- The count triggers stay unchanged: `_bcast_cols_for_status` returns nothing for `sending`.

**Guard triggers** (not security definer: they must see the caller). A browser still holds INSERT and UPDATE on both tables until 092, so these close the new columns now. "The server" is `current_user` in `service_role` or `postgres`, the same test as `contacts_stamp_created_via` in 084; it also covers cascades and definer functions. All refusals raise `broadcast_server_managed` (insufficient_privilege).

- `guard_queued_broadcast`, BEFORE INSERT, UPDATE or DELETE on `broadcasts`, for anyone but the server:
  - insert with any of the four new columns different from its default: refused;
  - update that changes any of the four: refused;
  - any update of a row whose `queued_at` is set: refused;
  - delete of a row whose `queued_at` is set and whose status is `scheduled` or `sending`: refused. Other deletes work as today.
- `guard_queued_broadcast_recipient`, BEFORE INSERT, UPDATE or DELETE on `broadcast_recipients`, for anyone but the server: refused when the old or the new parent broadcast has `queued_at` set, or when `sending_started_at` is set or changed. A parent the caller cannot see is left to row-level security, which refuses it.

**Functions:**

- `broadcast_recipient_handed(p_status text, p_error text)` returns boolean, immutable. False for `pending`, and for `failed` with one of exactly these codes: `contact_opted_out`, `no_valid_phone`, `broadcast_cancelled`, `send_refused`. True for everything else, so `sending`, `delivery_unknown`, any Meta refusal and a null error on `failed` count as handed.
- `settle_broadcast_quota(p_account_id uuid, p_broadcast_id uuid)` returns the units given back. Locks the broadcast row `FOR UPDATE`, matched on both ids; not found raises `broadcast_not_found`. Status `scheduled` or `sending`: returns 0 and changes nothing, because it can still send. Otherwise: handed now minus `quota_handed_base`, not below 0, is what the reservation used; the rest of `quota_reserved`, not below 0, goes back through `release_quota` into `quota_period_start`; then `quota_reserved` is 0. The other quota columns stay. A second call returns 0.
- `claim_broadcast_recipient(p_account_id uuid, p_broadcast_id uuid)` returns exactly one row: `result`, `recipient_id`, `contact_id`, `template_params`. First lock the broadcast row `FOR NO KEY UPDATE`, matched on both ids, status `sending` and `queued_at` set; no match: `result` is `stopped`, the rest null. Then take the lowest-id `pending` recipient with `FOR UPDATE SKIP LOCKED`; none: `empty`. Else set `sending`, `sending_started_at` now and `error_message` null, and answer `claimed`. Locking the parent first makes a suspension or cancel wait, and then count this recipient as handed.
- `account_transition`: same signature, replaced starting from the body in migration **080**, with only these two additions in the block for `suspended` and `cancelled`:
  1. delete the account's jobs that are `ready` and do not ignore the account state (running ones are dropped by Task 1's functions);
  2. the existing broadcast stop stays word for word in effect; for each broadcast it stopped with `quota_reserved` above 0, call `settle_broadcast_quota`.

**TypeScript:** `broadcast-retry.ts` gains `NO_VALID_PHONE_ERROR`, `BROADCAST_CANCELLED_ERROR`, `SEND_REFUSED_ERROR` and the list `NOT_HANDED_ERRORS` (these three and `OPTED_OUT_ERROR`), with the code texts above. Nothing uses them yet; no other behaviour changes, and `src/types/index.ts` is not touched.

**CI changes:** a step "Check the broadcast queue and its quota" after Task 1's step. In the "can run twice" block assert that `account_transition` still names `public.jobs`, that `service_role` cannot insert into `jobs`, and that a member cannot run `settle_broadcast_quota`. Extend `verify-schema.sql` with the four columns, both indexes and both triggers. Correct the workflow comment that says which migration holds the newest `account_transition`.

**Test cases (`broadcast-queue-checks.sql`):**

1. A member, own account, not queued: insert, update and delete of a broadcast and its recipients work as today.
2. A member inserts a broadcast with `queued_at`, or with `quota_reserved` 1000 and a period: refused. Updating each of the four columns: refused.
3. A queued broadcast, as its owner: setting status `sending`, changing the template, adding a recipient, setting a failed recipient to `pending`, moving a recipient to another broadcast, deleting a sent recipient: each refused.
4. A member deletes a queued `sending` broadcast: refused. A queued `sent` one: deleted with its recipients.
5. A member deletes a contact who is a recipient of a queued broadcast: works, and the recipient's `contact_id` is null.
6. Claim with another account's id: `stopped`, and nothing changes. Claim on a broadcast without `queued_at`, or with status `failed`: `stopped`.
7. Two pending: two claims give two different recipients, the third says `empty`. `sent_count` and `failed_count` stay 0.
8. Reserved 10 with 3 sent, 1 `sending`, 1 failed by Meta, 1 `delivery_unknown`, 1 opted out, 1 `no_valid_phone`, 2 pending, status `failed`: settle returns 4, the counter drops by 4, and `quota_reserved` is 0. Again: 0, counter unchanged.
9. Same broadcast while `sending`: settle returns 0 and keeps the reservation. Another account's id: raises `broadcast_not_found`.
10. Resume: 6 handed, base 6, reserved 4, then 1 of the 4 is sent: settle returns 3.
11. Suspending an account with two ready jobs, one running job, one ready job that ignores the state and one queued `sending` broadcast: the two are gone, the other two remain, the broadcast is `failed`, its pending recipients stay `pending`, and the unused quota is back. After setting it `active`, `claim_jobs` returns only the job that ignores the state.
12. The same for `cancelled`. Every case in `account-creation-checks.sql` and `platform-admin-checks.sql` still passes.
13. A member running any of the three new functions: refused.

**Race case (add to `jobs-race.sh`):** a queued broadcast with one pending recipient and 1 reserved. A claims the recipient and waits; B suspends the account with `account_transition` and waits for A. Afterwards the recipient is `sending` and the quota counter is still 1.

**Unit test:** `NOT_HANDED_ERRORS` equals the codes named in `broadcast_recipient_handed` in the migration file.

**Done when:** as Task 1, plus the new checks; `npm test`, `npm run typecheck` and `npm run lint` pass.

### Task 3: Migration 091, part 3: the inbox tables

Only the database side. Nothing calls it yet.

**Files:** change `091_jobs_and_inbox.sql`, `.github/workflows/migrations.yml`, `rls-coverage-checks.sql`, `verify-schema.sql`; create `supabase/ci/webhook-inbox-checks.sql`.

**Table `public.webhook_inbox`** (one row per change in a delivery, so a row belongs to one account):

- `id` bigint identity; `source` `meta` or `razorpay`; `signer` text: a fingerprint of the signing secret, exactly 64 lower-case hex characters; `payload` jsonb; `account_id` uuid null, no foreign key;
- `status` `processing`, `done` or `failed`; `attempts` integer default 1; `lease_token` uuid not null; `locked_until`; `has_open_stop` boolean default false (a STOP in it is not recorded yet); `received_at`; `processed_at`; `last_error`.
- A named check: `payload` is null exactly when `status` is `done`.
- Indexes: `locked_until` for `processing` rows; (account_id, received_at descending).
- Access exactly as `jobs`, its sequence included.

`messages.inbound_stage` smallint null, 0 to 99. Null means no follow-up work is outstanding, which is right for every existing and every outgoing message, so nothing is backfilled. The inbox plan gives the numbers their meaning.

**Functions:**

- `save_webhook_inbox(p_source text, p_signer text, p_changes jsonb, p_lease_seconds integer default 120)` returns (`id`, `lease_token`), one per change in the order given. `p_changes` is a list of 1 to 1000 objects with `payload` (an object), `account_id` (UUID or null) and `has_open_stop` (true or false); anything else raises and saves nothing.
- `claim_webhook_inbox(p_max integer, p_lease_seconds integer default 120)` returns rows: expired `processing` rows with 5 or more attempts become `failed` (`last_error` is kept, or `gave_up`); then the oldest expired ones are taken with `SKIP LOCKED`, attempts plus one, a **new** lease token. `p_max` 1 to 50, lease 30 to 900.
- `renew_webhook_inbox(p_id bigint, p_lease_token uuid, p_lease_seconds integer default 120, p_account_id uuid default null, p_stop_settled boolean default false)` returns boolean. Extends the lease, fills `account_id` when it is empty, and clears `has_open_stop` when told. A different account than the stored one raises `inbox_account_mismatch`.
- `finish_webhook_inbox(p_id bigint, p_lease_token uuid)` returns boolean: `done`, payload null. Raises `stop_not_settled` while `has_open_stop` is true.
- `fail_webhook_inbox(p_id bigint, p_lease_token uuid, p_error text, p_retry_in_seconds integer default 60)` returns `processing`, `failed` or null. 5 attempts used: `failed`. Otherwise the lease ends after the given seconds. First 200 characters of the error.
- The last three act only on a `processing` row with that token whose lease has not ended; otherwise false or null.
- `admin_retry_webhook_inbox(p_admin_user_id uuid, p_inbox_id bigint, p_ip inet, p_user_agent text)` returns nothing: owner check as Task 1; `inbox_not_found`, `inbox_not_failed`; sets `processing`, attempts 0, lease already ended, so the next claim takes it. Audit action `webhook.retry`, details with the inbox id only.
- `prune_queue()` returns jsonb with `jobs`, `inbox` and `heartbeats` counts. Deletes: `done` jobs finished over 7 days ago; `dead` jobs finished over 30 days ago; `done` inbox rows processed over 7 days ago; `failed` inbox rows received over 7 days ago **without** an open STOP; heartbeats older than 7 days. A failed row with an open STOP is never deleted here.

**CI changes:** a step "Check the webhook inbox". Add the table to both lists in `rls-coverage-checks.sql` (Task 1's new block included) and to `verify-schema.sql`.

**Test cases:** 1 a member cannot read the table or run any function; `service_role` cannot insert, update or delete directly. 2 two changes saved: two rows, two tokens, in order. One bad change among two: raises, no rows. A signer that is not 64 hex characters: refused. 3 a live lease is not claimed; an ended one is, with a new token; the old token then gets false, false and null. 4 finish: payload null, status `done`; with an open STOP: raises, row unchanged. 5 renew with another account: raises; with `p_stop_settled`, finish then works. 6 fifth failure: `failed`, payload kept. 7 admin retry by a support admin: refused; of a `done` row: refused; of a failed row: claimable at once, with one audit row that holds no payload. 8 prune: each of the five ages above, one row just inside and one just outside; the failed row with an open STOP stays after 60 days.

**Done when:** as Task 1, with every check file of the workflow passing on the throwaway database.

### Task 4: `src/lib/jobs/`

**Files:** create `queue.ts`, `run.ts`, `handlers/index.ts`, `handlers/prune.ts` in `src/lib/jobs/`, with tests; change `src/guards/service-role.test.ts` (approve only `lib/jobs/queue.ts`: platform worker, works across accounts on purpose, each job carries its account from the database).

**Interfaces:**

- `queue.ts` is the only file that uses `supabaseAdmin`. One wrapper per function of Task 1: `enqueueJob`, `enqueuePeriodicJob`, `claimJobs`, `heartbeatJob`, `completeJob`, `failJob`, `requeueJob`, `recordWorkerHeartbeat`, and `pruneQueue`. Named arguments in camel case; answers as the database gives them. A database error throws a plain error with the function name and code only.
- `ClaimedJob`: `id`, `kind`, `accountId` (or null), `payload` (names to text or number), `attempts`, `maxAttempts`.
- `JobHandler`: takes the job and a context with `signal` (aborted when the lease is lost), `deadline` (epoch milliseconds) and `keepLease()` (renews now, answers whether the lease is still held). Resolves to `{ type: 'done' }` or `{ type: 'again', inSeconds }`. A handler takes the account from `job.accountId`, never from the payload.
- `handlers/index.ts`: `JOB_HANDLERS`, a map from kind to handler. It holds only `maintenance.prune`, which calls `pruneQueue` and answers done.
- `run.ts`: `runJobs({ worker, deadline, handlers })` resolves to `{ claimed, done, failed, requeued }`; `handlers` defaults to `JOB_HANDLERS`.

**Rules for `runJobs`:**

- `worker` is unique to this call (Task 6 makes it), so two ticks of one process never share a lease.
- Claim **one** job at a time, lease 120 seconds, until the deadline has passed or nothing is claimed. The handler decides when to stop inside a job; the runner never cuts one off at the deadline.
- While a handler runs, renew every 30 seconds. An answer of false aborts the signal at once. A renewal that throws is tried again at the next beat; 90 seconds without a successful one aborts. After 10 minutes stop renewing and abort.
- After an abort: no complete, fail or requeue call. Counted as failed.
- Done: `completeJob`. Again: `requeueJob`. A thrown error or an unknown kind (`unknown_job_kind`): `failJob` with `errorForLog(error)`, never the message. Retry after 60, 300, 1800, then 7200 seconds, chosen by `attempts` minus one, the last value repeating.
- Complete or requeue answering false or null counts as failed. `dropped` counts as done.
- One job's failure never stops the loop. A failing `claimJobs` ends it by throwing.
- Logs: kind, job id and `errorForLog` only.

**Test cases:** 1 two jobs, then none: both complete; claimed 2, done 2. 2 deadline already passed: nothing is claimed. 3 the deadline passes during job 1: it completes and job 2 is not claimed. 4 handler throws an error whose message holds a phone number: `failJob` gets the name only, and no log holds the number. 5 attempts 1, 2, 3, 4 and 7 give 60, 300, 1800, 7200 and 7200. 6 unknown kind: failed, loop goes on. 7 heartbeat false: signal aborted, and no complete, fail or requeue. 8 one heartbeat throws and the next succeeds: not aborted; none succeeds for 90 seconds: aborted. 9 `again` in 5 seconds: requeued once, never completed. 10 complete answers false: counted failed. 11 a handler of account A given a payload that names account B is still passed A as `accountId`. Use fake timers for 7 and 8.

**Done when:** `npm test`, `npm run typecheck`, `npm run lint` pass.

### Task 5: The two cron jobs as functions

The worker must do what the ticker's two calls do today, or waits and flow timeouts stop when Task 7 lands.

**Files:** create `src/lib/automations/drain-due.ts`, `src/lib/flows/sweep-timeouts.ts` and tests; change `src/app/api/automations/cron/route.ts`, `src/app/api/flows/cron/route.ts`, `src/guards/service-role.test.ts` (the flows entry moves from the route to the new file, same reason).

**Interfaces:**

- `drainDueExecutions({ deadline })`, `deadline` optional, resolves to `{ processed, expired, requeued }`. The route's code from `expireAwaitingReplies` on, moved unchanged. With a deadline it claims no further execution once that time has passed; the unclaimed stay pending. A failed load throws with the database code only.
- `sweepTimedOutFlowRuns(now)`, `now` defaulting to the current time, resolves to `{ swept, failed }`. The route's loop, page sizes included, moved unchanged; a failed scan logs the code and answers `failed: true` with the count so far.
- Both routes keep their path, secret check, status codes and response bodies exactly.

**Test cases:** 1 all existing tests of both routes pass without changed expectations. 2 wrong secret: 401 and neither function is called. 3 three due executions with the deadline passing after the first: one claimed, two untouched. 4 failed load: the function throws, and the route answers 500 with the generic text. 5 failed scan on page 2: `failed` true with page 1's count.

**Done when:** tests, typecheck and lint pass.

### Task 6: The tick route and the worker role

**Files:** create `src/lib/auth/worker-tick.ts`, `src/lib/jobs/tick.ts`, `src/app/api/internal/tick/route.ts`, `src/instrumentation.ts`, `src/instrumentation-node.ts`, with tests; change `src/proxy.ts`, `src/proxy.test.ts`, `src/guards/route-methods.ts`, `route-auth.test.ts`, `writable-routes.test.ts`.

**Interfaces:**

- `workerTickSecret()` returns the secret, or null when `WORKER_TICK_SECRET` is unset or under 32 bytes in UTF-8. Used as it is, not trimmed.
- `requireWorkerTick(request)`, async, resolves to nothing or throws `WorkerTickRefusedError` with a `status`:
  1. `APP_ROLE` is not exactly `worker`: 404. The proxy refuses this too; neither relies on the other.
  2. secret null: 401, and logs one fixed line without the value;
  3. the `Authorization` header is not `Bearer `, one space, then the secret: 401. Compare SHA-256 digests of both with `timingSafeEqual`, so length shows nothing. Case matters for the secret and for `Bearer`.
- `POST /api/internal/tick`: `await requireWorkerTick(request)` first, then `runTick`. The body is never read and there is no `budget_ms`; the budget is fixed in code. Answers 200, or 500 when `errors` is above 0, with `{ claimed, done, failed, requeued, idle, errors }` (numbers; `idle` is true when nothing was claimed). A refusal answers its status with the existing translated `Api.common.notFound` or `unauthorized`; anything else goes through `toErrorResponse`. Header `Cache-Control: no-store`. No other method.
- `runTick({ appVersion, now })`: budget 20 seconds. In order, each step caught by itself and counted in `errors`, so one failing step never stops the rest:
  1. `recordWorkerHeartbeat` with `WORKER_ID` (default `worker-1`; a value other than 1 to 40 letters, digits, `.`, `_` or `-` counts as the default);
  2. `drainDueExecutions`, at most every 15 seconds per process, deadline 10 seconds after the tick began;
  3. `sweepTimedOutFlowRuns`, at most every 60 seconds per process; `failed: true` counts as an error;
  4. `enqueuePeriodicJob` for `maintenance.prune`, every 86400 seconds;
  5. `runJobs` with worker name `WORKER_ID`, `:` and a new random UUID.
  The last-run times are kept in memory and set when a step **starts**. The inbox step is added by the inbox plan, between 1 and 2.
- `instrumentation.ts`: `register` loads `instrumentation-node.ts` only when `NEXT_RUNTIME` is `nodejs`. That file ends the process with code 1, after one fixed log line, when `NODE_ENV` is `production`, `APP_ROLE` is `worker` and `workerTickSecret()` is null. In every other case it does nothing.
- `src/proxy.ts`: when `APP_ROLE` is exactly `worker`, the first thing it does is: `/api/internal` and below, and `/api/health` and below, pass on without creating a Supabase client; every other path gets the existing `notFound`. When it is not `worker`, nothing changes. The matcher stays; static files and images it skips are public on `web` already, and the worker has no published port.

**Guards:** add `requireWorkerTick` from `@/lib/auth/worker-tick` to `CHECKS`. In `route-auth.test.ts` add: every method under `internal/` calls it, and no route outside `internal/` does, each with a failing sample. In `writable-routes.test.ts` add `internal/tick/route.ts POST` to `GATED_ELSEWHERE`: the worker has no session; the queue and the engines refuse an account that may not write. Do not add the route to `PUBLIC`.

**Test cases:**

1. Role unset, `web`, `WORKER` or `worker ` with the right secret: 404, `runTick` not called.
2. Secret unset, empty, or 31 bytes, and a header that repeats it exactly: 401, not called.
3. No header, wrong secret, same-length wrong secret, secret with one character more, lower-case `bearer`, secret in the `x-cron-secret` header or in the address: 401 each.
4. Right role and secret: 200 with the counts, and the heartbeat is recorded.
5. No response or log in cases 1 to 3 holds the secret or the header.
6. The heartbeat throws: the other four steps still run, 500, `errors` 1.
7. Two ticks 5 seconds apart: the drain runs once; 20 seconds apart: twice. The sweep: once within 60 seconds.
8. Two ticks use different worker names with the same start.
9. Proxy on the worker: `/`, `/dashboard`, `/admin`, `/api/whatsapp/webhook`, `/api/v1/me`, `/api/automations/cron`, `/api/healthy` and `/api/internals` are hidden; `/api/health` and `/api/internal/tick` pass; no Supabase client is created for any.
10. Proxy on `web`: all existing tests pass unchanged.
11. Instrumentation: production worker without a secret ends with 1; the same with a good secret, as `web`, or in development does not.

**Done when:** tests, typecheck, lint and `npm run build` pass.

### Task 7: Ticker, Compose and Dockerfile

**Files:** rewrite `scripts/ticker.mjs` and `src/lib/ticker.test.ts`; change `Dockerfile`, `docker-compose.yml`, `.env.example`, `docs/docker.md`.

**Ticker:** Node built-ins only. It no longer calls the cron routes.

- Exports `startTicker({ url, secret, idleMs, failureMs, timeoutMs, log })`, defaults 2000, 10000 and 180000 milliseconds, returning `stop()`, which starts no new call and resolves when the running one has ended. Keeps `plainHttpWarning`.
- One loop: POST to `url` with the `Authorization` header, no body, redirects not followed. Never a second call while one runs. 200 with `idle` exactly false: call again at once. 200 otherwise, or a body it cannot read: wait `idleMs`. Any other status, a timeout or a network error: log `tick failed:` and the status or error name, wait `failureMs`.
- Start checks, each ending with code 1 and naming the variable but never its value: `WORKER_TICK_SECRET` missing or under 32 bytes; `WORKER_TICK_URL` (default `http://worker:3000/api/internal/tick`) not http or https, with a user name or password, or with a path other than `/api/internal/tick`, a query or a fragment.
- The plain-http warning names `WORKER_TICK_URL`; hosts without a warning are `worker`, `localhost`, `127.0.0.1`.
- `SIGTERM` and `SIGINT`: call `stop()`, wait for it, end with code 0.

**Dockerfile:** the last stage also copies `scripts/ticker.mjs` to `/app/scripts/ticker.mjs`, owned by `nextjs`. Nothing else changes.

**Compose:** three services from one image, `fgito-wacrm-app`, sharing one build block through a YAML anchor:

- `app`: as today, plus `APP_ROLE: web`, `WORKER_TICK_SECRET` set to empty (the web copy does not need it) and `stop_grace_period: 60s`. The service name stays `app`.
- `worker`: `.env.local`, `PORT: 3000`, `APP_ROLE: worker`, `WORKER_ID: worker-1`, the same health check, `restart: unless-stopped`, `stop_grace_period: 60s`, **no ports**.
- `ticker`: runs `node scripts/ticker.mjs`; environment only `WORKER_TICK_SECRET` and `WORKER_TICK_URL`, no `env_file`; `init: true`; no health check; depends on `worker` being healthy; `stop_grace_period: 60s`. The script mount, `AUTOMATION_CRON_SECRET` and `CRON_BASE_URL` go.

**`.env.example`:** add `WORKER_TICK_SECRET` (with the `openssl rand -hex 32` command), `WORKER_TICK_URL`, `WORKER_ID` and `APP_ROLE` (set by Compose; leave empty elsewhere), all commented out. Remove `CRON_BASE_URL`. Say that `AUTOMATION_CRON_SECRET` is now only for calling the two routes by hand or from an outside scheduler.

**`docs/docker.md`:** rewrite "Scheduled jobs" for the worker and ticker. Keep the warning about waits that fell due earlier and its two SQL snippets. Add the upgrade order: set `WORKER_TICK_SECRET`, apply 087 to 091, then start the new version. Say what happens without 091: waits and flow timeouts still run, and the ticker logs `tick failed: 500` until it is applied. Say a reverse proxy must never forward `/api/internal/`.

**Test cases:** 1 no secret, or 31 bytes: code 1, names the variable. 2 a bad address of each kind above: code 1, value not printed. 3 the call is a POST with the right header. 4 `idle` true: the next call comes after `idleMs`; `idle` false: at once. 5 500: logged without the secret, next call after `failureMs`. 6 redirect: not followed, logged. 7 no second call while one hangs; then `TimeoutError` is logged. 8 `stop()` during a call: resolves after it ends, no further call. 9 a bad secret that makes the header fail: its text is not logged. 10 the existing plain-http tests, with the new names. 11 `SIGTERM` ends the process with 0 (skipped on Windows, and the report says so).

**Done when:** tests, typecheck and lint pass, and this prints nothing and ends with 0:

```bash
docker compose --env-file .env.example config -q
```

Say in the report whether the image was built. Do not start the stack.

### Task 8: Account feature flags

**Files:** create `src/lib/account-state/features.ts` and test; change `src/lib/account-state/view.ts`, `src/app/api/account/state/route.ts` and their tests, and any fixture typecheck names.

**Interfaces:**

- `ACCOUNT_FEATURES`: a fixed list, for now `queue_broadcasts` only. `AccountFeatures`: each name to true or false.
- `readFeatures(value)`: true only for a stored `true`; missing, null, another type or a non-object gives false. Names not in the list are left out.
- `loadAccountFeatures(db, accountId)`: reads `accounts.features` by id, for server code. A database error or a missing account **throws** (code only), so a caller never picks a send path by accident. `accountId` comes from a checked source.
- `AccountStateResponse` gains `features: AccountFeatures`. The route adds `features` to its select, still with the session client (members may already read the column, migration 077). `AccountRow` gains `features` of unknown type.
- The flag only chooses a path; it grants nothing. Only a platform admin can change it, through the existing `admin_update_account`. No screen reads it yet.

**Test cases:** 1 `{}`: false. 2 stored `true`: true. 3 `"true"`, 1, null, a list: false. 4 an extra flag `ai: true` is not in the response. 5 the loader with a database error, and with no row: throws. 6 the route answers `features` for an active and for a cancelled account. 7 signed out: 401 and no flags. 8 the loader filters by the given account id.

**Done when:** tests, typecheck and lint pass.

### Task 9: Documents

Plain English, no code changes. Describe what is built as built and the rest as planned.

**Files and changes:**

- `docs/SAAS_ARCHITECTURE.md`:
  - header: a line "Updated 2 January 2027, phase 6a", naming record 0008 and the sections changed.
  - Renumber **every** mention of a later file: 092 is `092_broadcasts_server_only.sql` (takes INSERT and UPDATE on broadcasts and recipients from browsers), billing is 093, account deletion 094, embedded signup 095. This touches sections 6, 6.7, 6.8, 11.3, 17.1, 18 and the finding table in 1.
  - 4.2: the files of Tasks 4 to 6 as built. 5.3: suspension deletes waiting jobs and settles quota.
  - 6.5 and 6.6: replace the SQL with a description, in the manner of 6.4: tables, functions with in and out, who may run them, the guard triggers, apply order. 6.6 keeps the two-migration order.
  - 7.4: `dropped`, and `requeue_job`. 7.5: one row per change, lease token, payload removed when done. 7.6: `cancelled`, recipient `sending`, not sent before claimed one at a time, unknown outcome uses the existing code `delivery_unknown` (not `unknown_outcome`).
  - 8.2: `features` in the state response; cancel allowed while suspended; a cancelled recipient is not resumed. 8.4: no request body, the response of Task 6, 401 and 404.
  - 9.5: save, then record STOP, then answer, and 200 when saved but STOP failed; one row per change; stages instead of repeating all steps. Remove the note that a retry may double the flow reply. 9.6: claim one recipient at a time, `settle_broadcast_quota`, a scheduled broadcast has no job until the sweep starts it. 9.8: waiting jobs deleted.
  - 11.1 to 11.3: tick order of Task 6, periodic jobs by slot in any status, a job is claimed one at a time, no lifecycle sweep yet, `broadcast.pump` uses `requeue_job`.
  - 14.1: the new variables as they exist, `CRON_BASE_URL` gone. 14.3: `loadAccountFeatures`, not `loadAccountState`.
  - 15.2: what Compose holds today (`app`, `worker`, `ticker`) and what phase 7 adds. 17.1: the new check files. 17.4: queue tests run against the throwaway CI database with Meta replaced in the test process; no environment variable points Meta elsewhere.
  - 18: row 6 split into 6a (built) and the rest.
- `docs/phase.md`: phase 6 rewritten to match. Tick 6.1, 6.2, 6.3 when Tasks 1 to 7 are merged; note that no worker has run against a live account and, if true, that the SQL checks have not run in CI. 6.9 becomes: apply 091, deploy with the flag off, switch the flag on account by account, delete the old route, then apply 092. Renumber 8.1, 9.1 and 11.1. Phase 9 gains: delete the account's inbox and job rows.
- `docs/SAAS_PLAN.md`: the migration numbers and the `jobs`, `webhook_inbox`, `broadcasts` rows; the worker row no longer says `src/instrumentation.ts` holds a loop.
- `docs/decisions/0007-...md` item 9 and `0002-...md`: one line each, "Changed by record 0008" with the item number (8 and 16). Do not edit 0008.
- `docs/reviews/README.md`: backend M15 fixed (091). M12 and M13: the worker drains waits every 15 seconds; M12 stays open for "a brief database error fails a wait". The others stay as they are.

**Done when:** these show no stale text (the second may list only real uses of the new numbers):

```bash
grep -rn "CRON_BASE_URL\|unknown_outcome\|budget_ms" docs --include=*.md --exclude-dir=superpowers
grep -rnE "09[1-5]_|migration 09[1-5]" docs --include=*.md --exclude-dir=superpowers
```

## For the next plans

- Create and resume must set `queued_at`, `quota_reserved`, `quota_period_start` and `quota_handed_base` together, under a `FOR UPDATE` lock on the broadcast. The base is the number of handed recipients counted **after** the resumed rows are back to `pending`.
- Until the pump exists nothing may set `queued_at` or the flag `queue_broadcasts` to true: such a broadcast would wait for ever.
- The resume code stores the sentence "No valid phone number on contact"; for a queued broadcast it must store `no_valid_phone`. Screens must translate the three new codes and the two new statuses.
- An account suspended between a claim and the gate's refusal loses one quota unit.
- A pump that finishes at the same moment a new broadcast is queued leaves no live job; the sweep must find it.

## Owner items (not built here)

- Record 0008 is still "proposed".
- Add `src/lib/jobs/` and `src/lib/sending/` to `AGENTS.md` section 6.
- Apply 091 (backup first) before the new version starts, and set `WORKER_TICK_SECRET` on the server.
- Decide which old automation waits to expire before the first worker starts (`docs/docker.md`).
