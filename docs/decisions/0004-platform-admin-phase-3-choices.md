# 0004. Platform admin: choices for phase 3

Status: proposed, 1 January 2027. Item 1 (the exception to hard rule 2) approved by the owner, 1 January 2027.

## Context

Phase 3 adds the platform admin, two-factor login, the /admin surface and organization
creation (SAAS_ARCHITECTURE.md 6.2, 8.1, 9.1). The architecture left these open, or the
code of phases 1 and 2 changed what it assumed.

## Decisions

1. Hard rule 2 gains one exception. Code in `src/lib/admin/` and `src/lib/auth/platform-admin.ts`,
   reached only after `requirePlatformAdmin()`, may use the service role across accounts. It may
   read `accounts`, `profiles`, `plans` and the platform tables, call the `admin_*` functions, and
   count rows elsewhere. It never selects customer content. A guard test enforces both halves.
2. A non-admin gets 404 from the proxy and again from `requirePlatformAdmin()` in every admin page
   and route. The proxy asks `public.is_platform_admin()`, which tells a caller only about themselves.
3. The two-factor level is read from verified token claims. The two-factor step must be under 12 hours old.
4. Enrolment is at `/admin/mfa`, open to a platform admin without two-factor and to nobody else.
5. The owner inserts the first admin by SQL. `service_role` can read `platform_admins` and cannot
   write it. No screen, route or script creates an admin.
6. Migration 081 holds every admin function phase 3 needs. Its review found faults, fixed in 082
   because 081 was already applied, so later migrations start at 084 (083 fixes the trial start).
7. Creating an organization for an email that already has a login is refused, unless that login was
   made by an earlier admin attempt (stamped in `app_metadata`), never signed in, and its account is
   pending and empty.
8. A new organization defaults to the `trial` plan.
9. The create form is a modal on `/admin/organizations`, not a page.
10. Tests that write audit rows through the app run only in CI.
11. The token-hash recovery email ships with the create route, not in task 3.8.
12. Admin routes that change something require a JSON content type and a same-origin `Origin`.
13. The shared service-role client is never used for an auth call that creates a session.

## Consequences

- `AGENTS.md` rule 2 and `.claude/rules/security.md` change; only the owner edits them.
- `supabase/config.toml` gains two-factor, recovery template and link expiry; the local stack must be
  stopped and started once.
- Admin labels are in every customer's message bundle: the 404 hides the page, not its existence.
