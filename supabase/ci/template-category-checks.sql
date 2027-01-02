-- A signed-in browser cannot write a template, so it cannot choose or forge the
-- category, status or Meta id that the send gate charges by (migration 089).
-- The server still can. Runs in one transaction and changes nothing.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000089', 'template-owner@ci.test'),
  ('b0000000-0000-4000-8000-000000000089', 'template-other@ci.test');
UPDATE public.accounts SET status = 'active'
WHERE owner_user_id IN ('a0000000-0000-4000-8000-000000000089',
                        'b0000000-0000-4000-8000-000000000089');

SELECT set_config('ci.account', id::text, true) FROM public.accounts
WHERE owner_user_id = 'a0000000-0000-4000-8000-000000000089';

-- The server writes, as the template routes and the webhook do.
SET LOCAL ROLE service_role;
INSERT INTO public.message_templates
  (id, account_id, user_id, name, language, body_text, category, status, meta_template_id, header_media_url)
VALUES ('89000000-0000-4000-8000-000000000001', current_setting('ci.account')::uuid,
        'a0000000-0000-4000-8000-000000000089', 'ci_category', 'en', 'A',
        'Marketing', 'APPROVED', 'ci-meta-1', NULL);
UPDATE public.message_templates
SET category = 'Marketing', status = 'APPROVED', meta_template_id = 'ci-meta-1', header_media_url = NULL
WHERE id = '89000000-0000-4000-8000-000000000001';
RESET ROLE;

DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_user CONSTANT text := 'a0000000-0000-4000-8000-000000000089';
  v_row CONSTANT text := 'WHERE id = ''89000000-0000-4000-8000-000000000001''';
  -- A new template of the caller's own account, without the three fields.
  v_insert CONSTANT text := format(
    'INSERT INTO public.message_templates (account_id, user_id, name, language, body_text) VALUES (%L, %L, ''ci_new'', ''en'', ''A'')',
    v_account, v_user);
  v_who text;
  v_role text;
  v_sql text;
  v_before jsonb;
  v_after jsonb;
  v_count integer;
BEGIN
  SELECT to_jsonb(t) INTO v_before FROM public.message_templates t
  WHERE id = '89000000-0000-4000-8000-000000000001';

  -- The account's own owner (an admin), another business's owner, and nobody.
  FOREACH v_who IN ARRAY ARRAY[v_user, 'b0000000-0000-4000-8000-000000000089', ''] LOOP
    v_role := CASE v_who WHEN '' THEN 'anon' ELSE 'authenticated' END;
    PERFORM set_config('request.jwt.claims',
      json_build_object('sub', nullif(v_who, ''), 'role', v_role)::text, true);

    FOREACH v_sql IN ARRAY ARRAY[
      'UPDATE public.message_templates SET category = ''Utility'' ' || v_row,
      'UPDATE public.message_templates SET status = ''APPROVED'' ' || v_row,
      'UPDATE public.message_templates SET meta_template_id = ''forged'' ' || v_row,
      -- These two would move a Utility row onto a Marketing template.
      'UPDATE public.message_templates SET name = ''renamed'' ' || v_row,
      'UPDATE public.message_templates SET language = ''en_GB'' ' || v_row,
      format('INSERT INTO public.message_templates (account_id, user_id, name, body_text, category) VALUES (%L, %L, ''ci_forged'', ''A'', ''Utility'')', v_account, v_user),
      format('INSERT INTO public.message_templates (account_id, user_id, name, body_text, status) VALUES (%L, %L, ''ci_forged'', ''A'', ''APPROVED'')', v_account, v_user),
      format('INSERT INTO public.message_templates (account_id, user_id, name, body_text, meta_template_id) VALUES (%L, %L, ''ci_forged'', ''A'', ''forged'')', v_account, v_user),
      v_insert,
      v_insert || ' ON CONFLICT (account_id, name, language) DO UPDATE SET category = ''Utility'''
    ] LOOP
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', v_role);
        EXECUTE v_sql;
        RAISE EXCEPTION '% could write a template: %', v_role, v_sql;
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
      RESET ROLE;
    END LOOP;
  END LOOP;

  SELECT to_jsonb(t) INTO v_after FROM public.message_templates t
  WHERE id = '89000000-0000-4000-8000-000000000001';
  IF v_after IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'a refused write changed the template';
  END IF;

  IF has_any_column_privilege('authenticated', 'public.message_templates', 'INSERT, UPDATE')
     OR has_any_column_privilege('anon', 'public.message_templates', 'INSERT, UPDATE') THEN
    RAISE EXCEPTION 'a browser role holds a write grant on message_templates';
  END IF;

  -- Deleting stays: a deleted row counts as unknown, which is charged. What
  -- comes back without the three fields counts as Marketing.
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  DELETE FROM public.message_templates WHERE id = '89000000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RESET ROLE;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'an admin can no longer delete a template';
  END IF;
  EXECUTE v_insert;
  IF (SELECT (category, status, meta_template_id) IS DISTINCT FROM ('Marketing', 'DRAFT', NULL::text)
      FROM public.message_templates WHERE account_id = v_account AND name = 'ci_new') THEN
    RAISE EXCEPTION 'a template made without the three fields is not a Marketing draft';
  END IF;

  RAISE NOTICE 'template category checks passed';
END
$$;

ROLLBACK;
