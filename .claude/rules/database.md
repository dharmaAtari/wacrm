---
paths:
  - "supabase/**"
---

# Database rules

- A new file, next number, for every change. Never edit a deployed migration.
- Guard statements so the file can run twice (`IF NOT EXISTS`, `OR REPLACE`).
- A new business table has `account_id`, row-level security, policies using `is_account_member`, and explicit grants.
- Every new function needs an explicit `GRANT EXECUTE` to the roles that call it (it starts closed, see `076_close_function_access.sql`), and an entry in `supabase/ci/function-grants-checks.sql` if a browser role is one of them.
- A link between two business rows cannot cross accounts (see `072_same_account_row_links.sql`).
- A column holding a secret is not selectable by `authenticated` (see `074_hide_stored_secrets.sql`).
- Add or extend a check in `supabase/ci/`, and run it in `.github/workflows/migrations.yml`.
- Never reset the local database without asking: it holds the owner's data.
