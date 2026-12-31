# Phase 1: Safety baseline and CI

**Goal:** every later SaaS change is checked by tests that catch cross-business access.

**Spec:** `docs/SAAS_ARCHITECTURE.md` sections 17 and 18 (package 1); tasks in `docs/phase.md`.

**For builders:** this plan has no code (see `CLAUDE.md`, "Writing task plans"). One task, one commit.

## Global constraints

- No product behaviour changes, except the default Meta API version (Task 3).
- No new dependencies. No migrations.
- Never reset, wipe or re-seed the local database. SQL checks that write must end in `ROLLBACK`.
- Tests that create data in the local database delete it again, also when they fail.
- Never print, log or commit a key. Never read an `.env` file.
- Never push.

## Order and limits

- Phase 1 goes before Phase R at the owner's request. Phase R stays open and is required before any real customer.
- `docs/phase.md` 1.3 and the Phase 1 exit check stay unticked until a real send and template submit are done, and CI has run on a pull request.
- Every task ends only after `task-reviewer` approves and, for security-reviewed code, `security-reviewer` returns SAFE.

## Database safety (Tasks 4, 5, 6, 8, 9; see decision 0002)

- SQL files that write run only this way, as one session: `docker exec -i <container> psql -U postgres -d postgres -v ON_ERROR_STOP=1 < file`, where the container is the running `supabase_db_fgito-wacrm`. No other runner.
- To prove a check can fail, create a new probe object inside a transaction that is rolled back. Never alter, grant on or disable anything that already exists. Put the output in the task report.
- If a check finds a real fault that needs a migration: report it and stop. Do not add it to an approved list.

## Review focus

1. A route that answers another business's record id with data or a change.
2. A new table or function that a browser user can reach without row-level security.
3. A guard test that passes because it matches nothing (empty file list, wrong folder).
4. A check that cannot fail: each new check is shown failing once against a deliberate breakage.
5. Signed-out access after the middleware rename.

---

### Task 1: One service-role client

**Files:** create `src/lib/supabase/admin.ts` and its test. Change `src/lib/ai/admin-client.ts`, `src/lib/automations/admin-client.ts`, `src/lib/flows/admin-client.ts`, `src/app/api/whatsapp/config/route.ts`, `src/app/api/whatsapp/webhook/route.ts`.

**Interfaces:** `supabaseAdmin()` in the new file, no arguments, returns one shared Supabase client built from `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`, created on first call. The three `admin-client` files only re-export it, so existing imports and test mocks keep working. The two routes drop their own copies and import it.

**Test cases**

1. *Created once:* two calls return the same object and the client is built once, with the two environment values.
2. *Nothing at import:* importing the module with both variables unset builds no client and does not throw.
3. *Single source:* reading `src/`, the only non-test file that mentions `SUPABASE_SERVICE_ROLE_KEY` is `src/lib/supabase/admin.ts`.

The type is `SupabaseClient`. Where that surfaces type errors in the two routes, fix the types without changing behaviour.

4. *Refuses:* with the service key unset, the first call throws, the message holds no key, and it never falls back to the anon key.
5. *Server only:* a file marked `use client` that imports the module fails a test.

**Rules:** hard rules 2, 7 and 9.

**Done when:** `npm test`, `npm run typecheck`, `npm run lint` pass.

### Task 2: Rename middleware to proxy

**Files:** `src/middleware.ts` to `src/proxy.ts`; `src/middleware.test.ts` to `src/proxy.test.ts`. Change the path in `AGENTS.md` section 6, `.claude/rules/security.md`, `architecture.md` and any comment that names the old file.

**Interfaces:** the exported function is named `proxy`, same input and output. The matcher config is unchanged. Read `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/proxy.md` first.

**Test cases:** every existing middleware test passes under the new name with the same assertions. No assertion is removed or weakened.

**Done when:** tests, typecheck, lint and `npm run build` pass, the build output lists the proxy, and no reference to `src/middleware` remains outside `docs/reviews/`, the SaaS documents and this plan. Task 8 also proves the proxy really loads.

### Task 3: Meta API default v25.0

**Files:** `src/lib/whatsapp/meta-version.ts`, its test, any test that expects `v21.0` in a URL, `.env.example`.

**Interfaces:** `DEFAULT_META_API_VERSION` is `v25.0`. `META_API_VERSION` still overrides it.

**Test cases**

1. *Default:* no variable set gives a base address ending `/v25.0`.
2. *Override:* `v24.0` gives `/v24.0`.
3. *Malformed:* `24` gives `/v25.0`.

**Before building:** `meta-researcher` reports what changed between v21.0 and v25.0 for the calls in `src/lib/whatsapp/meta-api.ts`; its findings are passed to the builder.

**Done when:** tests, typecheck and lint pass. A send and a template submit on a real number are **not** verified by this task; the owner checks them when a number is connected.

### Task 4: Row-level security coverage check

**Files:** create `supabase/ci/rls-coverage-checks.sql`; add its step to `.github/workflows/migrations.yml`.

**Interfaces:** a SQL file that raises an error naming the object, and passes silently otherwise. Read-only.

**Test cases** (the rules of section 17.1 that apply to today's tables)

1. A table in `public` with row-level security off fails.
2. A table on which `anon` has any effective privilege and that is not on an approved list in the file fails. The list is judged against a database built only from the migrations, each entry with a reason. If more than a few tables need listing, report that as a finding and stop.

**Done when:** it passes on the local database, and each rule is shown failing inside a transaction that is rolled back.

### Task 5: Function grants check

**Delivered** together with migration `076_close_function_access.sql`, which the owner approved after this check found functions open to browser roles. The check also covers trigger functions, new functions, unused write grants and behaviour as real roles.

**Files:** create `supabase/ci/function-grants-checks.sql`; add its step to the same workflow.

**Test cases**

1. The set of `public` functions that `authenticated` or `anon` can execute (effective privilege, `has_function_privilege`), compared with an approved list in the file, fails on any extra or missing function. Extension-owned and trigger functions are left out. A function a browser role can run but no migration grants on purpose is a finding, not a list entry.
2. Any `SECURITY DEFINER` function in `public` with no `search_path` setting fails. Any setting passes for now.

If today's database breaks either rule, report it as a finding and stop. Do not add it to the list without saying so.

**Done when:** as Task 4.

### Task 6: Cross-business checks for every table

**Files:** `supabase/ci/tenant-write-checks.sql`.

**Test cases:** for every table in `public` that holds business data, business B's owner, acting as `authenticated`:

1. reading A's row sees nothing;
2. updating A's row changes nothing;
3. deleting A's row removes nothing;
4. inserting a row into A's account is refused.

A table that cannot be reached by browser users at all is asserted as refused. The four cases are driven by one list (table, how to find A's row) in a loop, so a listed table is a tested table. Before B acts, A's row exists exactly once; after B acts, it is checked unchanged as `postgres`. A final check fails if a table in `public` is neither in the list nor on a skip list with a reason. The whole file ends in `ROLLBACK`.

**Done when:** it passes on the local database. A real leak is reported as a finding, not worked around.

### Task 7: Guard tests

**Files:** create `src/guards/service-role.test.ts` and `src/guards/route-auth.test.ts`.

**Interfaces:** they read the source tree; no database.

**Test cases**

1. *Service role:* a non-test file that imports `@/lib/supabase/admin` or any `admin-client` module, and is not on the approved list in the test, fails.
2. *Route auth:* an exported method in a `route.ts` under `src/app/api/` that calls none of `requireRole`, `requireApiKey`, `getSessionUser`, `getCurrentAccount`, `requireTemplateAdmin`, and is not on the public list (webhook, health, invitation peek, the two cron routes, each with its own reason), fails. An import alone does not count. A method that only calls `auth.getUser` proves a login, not an account: it goes on a separate named list with a reason.
3. *Not empty:* each test fails if it finds fewer than 30 files to check.
4. *Stale list:* an approved entry that no longer exists or no longer needs to be listed fails.

**Done when:** tests, typecheck and lint pass.

### Task 8: Integration test job

**Files:** create `vitest.integration.config.ts`, `tests/integration/helpers`, `tests/integration/login.test.ts`; add script `test:integration` to `package.json`; add job `integration` to `.github/workflows/ci.yml`.

**Interfaces:** tests take the Supabase address, anon key, service key and app address from environment variables and skip nothing: a missing variable is a failure. Locally the vitest config loads the existing env file itself when present; nobody opens it or prints a value. The helper creates a user (which creates its account) and returns a cookie header for that session, built with `@supabase/ssr`.

**Safety:** the helper refuses to run unless the Supabase address is `127.0.0.1` or `localhost`. Test logins use the domain `@integration.test`; the run fails at the start if any already exist. Clean-up removes only what this run created, by exact id, account before login, and any uploaded file by exact path. A database reset appears only in the workflow file. The app is started once (the worker process of section 17.4 does not exist yet). The CI job starts Supabase, resets that throwaway database, builds and starts the app, then runs the script. `npm test` does not run these files.

**Test cases**

1. *Login:* a created user signs in with the right password and `GET /api/account` answers 200 with that user's account.
2. *Wrong password:* sign-in is refused.
3. *Signed out:* `GET /api/account` answers 401.
4. *Proxy loads:* signed out, `GET /dashboard` redirects to `/login` and `GET /api/whatsapp/config` answers 401.

**Rules:** local run uses the running stack and dev server settings; keys are passed in the environment without being printed.

**Done when:** `npm run test:integration` passes locally and leaves no user or account behind. The CI job itself is unverified until a pull request to `main`.

### Task 9: Two-business route test

**Files:** `tests/integration/two-organizations.test.ts` and helpers.

**Interfaces:** business A is seeded with one record of each kind that a route takes an id for. Business B gets a session, an API key with every scope (made through `POST /api/account/api-keys`), and its own fake WhatsApp connection so routes do not stop before the ownership check.

**Never called:** the cron routes, `automations/engine` and the webhook (they act on every account and can send real messages). A route that reaches Meta is tested for refusal only, with no control call, and is named on the skip list for controls with that reason.

**Test cases**

1. For every exported method of every dashboard and `/api/v1` route that takes a record id, in the path or the body, B calling it with A's id gets 404 or 403, and A's record is unchanged. 400, 401, 429 and 500 are failures. Read the route files and list the body ids by route and field name in the test.
2. For every list route, B's result holds none of A's ids.
3. An exported method with a dynamic segment or a body id that the test neither calls nor names on a skip list with a reason fails the test.
4. *Control:* for every method tested, apart from the Meta ones, the same request succeeds when made by A. B goes first, then A.

A leak is reported as a finding and fixed in its own commit with a failing test first.

**Done when:** as Task 8.
