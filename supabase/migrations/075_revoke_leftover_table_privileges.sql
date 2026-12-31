-- Remove table privileges that browser roles never needed. Older default
-- privileges gave anon and authenticated TRUNCATE, REFERENCES, TRIGGER and
-- MAINTAIN on tables, and TRUNCATE ignores row-level security.
--
-- anon needs no table privilege at all, so all of them go (hosted projects
-- created with older Supabase defaults may hold more than the four).
-- authenticated keeps SELECT, INSERT, UPDATE, DELETE and its column grants
-- exactly as they are.
--
-- Tables only: sequences and functions are not touched. Safe to run twice.

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM authenticated;

-- MAINTAIN exists from Postgres 17. EXECUTE keeps older servers from
-- parsing the word.
DO $$
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON ALL TABLES IN SCHEMA public FROM authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
      REVOKE MAINTAIN ON TABLES FROM authenticated';
  END IF;
END
$$;
