-- A template row names the WhatsApp Business Account it came from (migration
-- 090). Nothing is filled in by default, and only the server can write it.
-- Runs in one transaction and changes nothing.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000090', 'waba-owner@ci.test'),
  ('b0000000-0000-4000-8000-000000000090', 'waba-other@ci.test');
UPDATE public.accounts SET status = 'active'
WHERE owner_user_id IN ('a0000000-0000-4000-8000-000000000090',
                        'b0000000-0000-4000-8000-000000000090');

SELECT set_config('ci.account', id::text, true) FROM public.accounts
WHERE owner_user_id = 'a0000000-0000-4000-8000-000000000090';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'message_templates'
                   AND column_name = 'waba_id' AND data_type = 'text'
                   AND is_nullable = 'YES' AND column_default IS NULL) THEN
    RAISE EXCEPTION 'message_templates.waba_id must be a nullable text column with no default';
  END IF;
END
$$;

-- A row that does not name it, as every row made before 090.
SET LOCAL ROLE service_role;
INSERT INTO public.message_templates (id, account_id, user_id, name, language, body_text)
VALUES ('90000000-0000-4000-8000-000000000001', current_setting('ci.account')::uuid,
        'a0000000-0000-4000-8000-000000000090', 'ci_waba', 'en', 'A');
DO $$
BEGIN
  IF (SELECT waba_id FROM public.message_templates
      WHERE id = '90000000-0000-4000-8000-000000000001') IS NOT NULL THEN
    RAISE EXCEPTION 'a template made without a WABA id was given one';
  END IF;
END
$$;
-- The server can write it.
UPDATE public.message_templates SET waba_id = 'ci-waba'
WHERE id = '90000000-0000-4000-8000-000000000001';
RESET ROLE;

DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_user CONSTANT text := 'a0000000-0000-4000-8000-000000000090';
  v_who text;
  v_role text;
  v_sql text;
BEGIN
  IF (SELECT waba_id FROM public.message_templates
      WHERE id = '90000000-0000-4000-8000-000000000001') IS DISTINCT FROM 'ci-waba' THEN
    RAISE EXCEPTION 'the server could not write waba_id';
  END IF;

  -- The account's own owner, another business's owner, and nobody.
  FOREACH v_who IN ARRAY ARRAY[v_user, 'b0000000-0000-4000-8000-000000000090', ''] LOOP
    v_role := CASE v_who WHEN '' THEN 'anon' ELSE 'authenticated' END;
    PERFORM set_config('request.jwt.claims',
      json_build_object('sub', nullif(v_who, ''), 'role', v_role)::text, true);

    FOREACH v_sql IN ARRAY ARRAY[
      'UPDATE public.message_templates SET waba_id = ''forged'' WHERE id = ''90000000-0000-4000-8000-000000000001''',
      format('INSERT INTO public.message_templates (account_id, user_id, name, body_text, waba_id) VALUES (%L, %L, ''ci_forged'', ''A'', ''forged'')', v_account, v_user)
    ] LOOP
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', v_role);
        EXECUTE v_sql;
        RAISE EXCEPTION '% could write waba_id: %', v_role, v_sql;
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
      RESET ROLE;
    END LOOP;
  END LOOP;

  IF has_column_privilege('authenticated', 'public.message_templates', 'waba_id', 'INSERT, UPDATE')
     OR has_column_privilege('anon', 'public.message_templates', 'waba_id', 'INSERT, UPDATE') THEN
    RAISE EXCEPTION 'a browser role holds a write grant on waba_id';
  END IF;

  RAISE NOTICE 'template WABA checks passed';
END
$$;

ROLLBACK;
