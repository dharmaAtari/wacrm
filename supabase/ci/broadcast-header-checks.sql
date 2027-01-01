-- The saved header media of a broadcast (migration 085): a nullable text
-- column that its own account can write and another account cannot reach.
--
-- Probe rows in a transaction that is rolled back.
BEGIN;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true),
         set_config('role', 'authenticated', true);
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid) TO authenticated;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000085', 'header-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000085', 'header-b@ci.test');

UPDATE public.accounts SET status = 'active'
WHERE owner_user_id IN ('a0000000-0000-4000-8000-000000000085', 'b0000000-0000-4000-8000-000000000085');

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'broadcasts'
                   AND column_name = 'header_media_url'
                   AND data_type = 'text' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'broadcasts.header_media_url is not a nullable text column';
  END IF;
END
$$;

SELECT pg_temp.act_as('a0000000-0000-4000-8000-000000000085');
INSERT INTO public.broadcasts (user_id, account_id, name, template_name, header_media_url)
SELECT user_id, account_id, 'header probe', 'offer', 'https://ci.test/a.jpg'
FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000085';

SELECT pg_temp.act_as('b0000000-0000-4000-8000-000000000085');
DO $$
DECLARE
  v_rows bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM public.broadcasts WHERE name = 'header probe') THEN
    RAISE EXCEPTION 'another account can read a saved header media URL';
  END IF;
  UPDATE public.broadcasts SET header_media_url = 'https://ci.test/b.jpg' WHERE name = 'header probe';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'another account changed a saved header media URL';
  END IF;
END
$$;

RESET ROLE;
DO $$
BEGIN
  IF (SELECT header_media_url FROM public.broadcasts WHERE name = 'header probe')
     IS DISTINCT FROM 'https://ci.test/a.jpg' THEN
    RAISE EXCEPTION 'the saved header media URL did not stay as its owner wrote it';
  END IF;
  RAISE NOTICE 'broadcast header checks passed';
END
$$;

ROLLBACK;
