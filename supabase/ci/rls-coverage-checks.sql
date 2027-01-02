-- Row-level security coverage (docs/SAAS_ARCHITECTURE.md section 17.1).
-- Read-only. Raises an error naming the tables, and is silent otherwise.
DO $$
DECLARE
  -- Tables anon may hold a privilege on: {"table_name": "reason"}.
  approved CONSTANT jsonb := '{}';
  -- MAINTAIN exists from Postgres 17; asking about it earlier is an error.
  maintain CONSTANT text :=
    CASE WHEN current_setting('server_version_num')::int >= 170000 THEN ', MAINTAIN' ELSE '' END;
  offenders text;
BEGIN
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO offenders
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r', 'p')
    AND NOT c.relrowsecurity;

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'row-level security is off on: %', offenders;
  END IF;

  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO offenders
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r', 'p')
    AND NOT approved ? c.relname::text
    AND (
      has_table_privilege('anon', c.oid,
        'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER' || maintain)
      OR has_any_column_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
    );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'anon holds a privilege on: %', offenders;
  END IF;

  -- Server-only tables: members hold nothing at all.
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO offenders
  FROM pg_class c
  WHERE c.oid = ANY (ARRAY['public.platform_audit_log', 'public.platform_admins',
                       'public.platform_settings', 'public.contact_opt_outs',
                       'public.contact_opt_out_user_ids', 'public.jobs',
                       'public.worker_heartbeats']::regclass[])
    AND (
      has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE')
      OR has_any_column_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE')
    );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'authenticated holds a privilege on a server-only table: %', offenders;
  END IF;

  -- Usage: members and the server read; only the database's own functions
  -- write.
  SELECT string_agg(c.relname || ' ' || r.role, ', ' ORDER BY c.relname, r.role) INTO offenders
  FROM pg_class c
  CROSS JOIN (VALUES ('authenticated'), ('service_role')) AS r(role)
  WHERE c.oid = ANY (ARRAY['public.account_usage', 'public.usage_counters']::regclass[])
    AND (
      NOT has_table_privilege(r.role, c.oid, 'SELECT')
      OR has_table_privilege(r.role, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER' || maintain)
      OR has_any_column_privilege(r.role, c.oid, 'INSERT, UPDATE, REFERENCES')
    );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'the usage tables have the wrong grants: %', offenders;
  END IF;

  -- Server tables the server only reads: the database's own functions write.
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO offenders
  FROM pg_class c
  WHERE c.oid = ANY (ARRAY['public.jobs', 'public.worker_heartbeats']::regclass[])
    AND (
      NOT has_table_privilege('service_role', c.oid, 'SELECT')
      OR has_table_privilege('service_role', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER' || maintain)
      OR has_any_column_privilege('service_role', c.oid, 'INSERT, UPDATE, REFERENCES')
    );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'service_role does not hold exactly SELECT on: %', offenders;
  END IF;

  -- TRUNCATE ignores row-level security, and members need none of these.
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO offenders
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r', 'p')
    AND (
      has_table_privilege('authenticated', c.oid, 'TRUNCATE, REFERENCES, TRIGGER' || maintain)
      OR has_any_column_privilege('authenticated', c.oid, 'REFERENCES')
    );

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'authenticated holds TRUNCATE, REFERENCES, TRIGGER or MAINTAIN on: %', offenders;
  END IF;
END
$$;
