---
name: db-migration
description: Steps to add a database migration safely in this project - numbering, row-level security, grants, CI checks and applying it locally. Use for any schema, policy, grant, function or storage bucket change.
---

# Add a migration

1. Take the next number after the last file in `supabase/migrations/`: `NNN_short_name.sql`.
2. Write it so it can run twice. Follow `.claude/rules/database.md`.
3. Write the check first: a new or extended file in `supabase/ci/` that fails without the migration,
   including an attempt by another account that must be refused.
4. Add the check to `.github/workflows/migrations.yml`, and add new core objects to `supabase/ci/verify-schema.sql`.
5. Apply it locally with `migration up` (see the `local-stack` skill).
6. Run the check against the local database, the way the workflow does (`psql` inside the
   `supabase_db_*` container). Only run checks that roll back or change nothing on the owner's data;
   read the file before running it.
7. CI replays every migration on an empty database. Do not do that locally: it wipes the data.
