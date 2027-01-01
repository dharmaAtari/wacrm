-- Who may call which functions, and which write grants browser roles hold.
--
-- 1. The functions in `public` that a browser role can execute are exactly
--    the approved (function, role) pairs below, trigger functions included.
--    Extension-owned functions are left out.
-- 2. No SECURITY DEFINER function in `public` runs without a search_path.
-- 3. The server role can execute every function.
-- 4. Server-written tables hold no browser write grant that no policy allows.
-- 5. A new function starts closed to browser roles and open to the server.
-- 6. Members, outsiders and visitors can do what they need, and no more.
--
-- 1 to 4 only read. 5 and 6 use probe rows in a transaction that is rolled back.
-- A new entry in the list needs a migration that grants it on purpose.
DO $$
DECLARE
  approved CONSTANT text[] := ARRAY[
    -- Needed before sign-in: the invite page.
    'peek_invitation(text) anon',
    'peek_invitation(text) authenticated',

    -- Called by row-level security policies.
    'is_account_member(uuid,account_role_enum) authenticated',
    'is_account_member_any_state(uuid,account_role_enum) authenticated',
    'can_write_account(uuid,account_role_enum) authenticated',
    'my_account_is_writable() authenticated',
    'my_account_is_readable() authenticated',
    'my_account_has_storage_room() authenticated',
    'my_avatar_folder_has_room() authenticated',
    -- Called by CHECK constraints on accounts, which run as the writer.
    'valid_limit_overrides(jsonb) authenticated',
    'valid_account_features(jsonb) authenticated',
    -- Called by the trigger normalize_storage_media_urls, which runs as the user.
    'storage_media_proxy_url(text) authenticated',

    -- Called by the app with the user's session.
    'acquire_broadcast_delivery_lease(uuid) authenticated',
    'broadcast_delivery_in_flight(uuid) authenticated',
    'dashboard_overview(integer,text) authenticated',
    'filter_contacts_by_tags(uuid[],text,integer,integer,text) authenticated',
    'is_platform_admin() authenticated',
    'leave_account() authenticated',
    'match_ai_knowledge_fts(uuid,text,integer) authenticated',
    'match_ai_knowledge_semantic(uuid,text,integer) authenticated',
    'redeem_invitation(text) authenticated',
    'remove_account_member(uuid) authenticated',
    'renew_broadcast_delivery_lease(uuid,timestamp with time zone) authenticated',
    'replace_flow_graph(uuid,jsonb,jsonb) authenticated',
    'set_member_role(uuid,account_role_enum) authenticated',
    'start_trial_if_created() authenticated',
    'touch_presence(text) authenticated',
    'transfer_account_ownership(uuid) authenticated'
  ];
  server_written CONSTANT text[] := ARRAY[
    'ai_usage_log', 'automation_logs', 'automation_pending_executions',
    'flow_runs', 'flow_run_events', 'member_presence'
  ];
  found text[];
  problem text;
BEGIN
  -- Fixes how regprocedure prints names, whatever the session's path is.
  PERFORM set_config('search_path', 'public', true);

  SELECT coalesce(array_agg(p.oid::regprocedure::text || ' ' || r.role), '{}')
  INTO found
  FROM pg_proc p
  CROSS JOIN (VALUES ('anon'), ('authenticated')) AS r(role)
  WHERE p.pronamespace = 'public'::regnamespace
    AND NOT EXISTS (
      SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
    )
    AND has_function_privilege(r.role, p.oid, 'EXECUTE');

  SELECT string_agg(entry, ', ' ORDER BY entry) INTO problem
  FROM unnest(found) AS entry WHERE entry <> ALL (approved);
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'a browser role can execute a function that is not approved: %', problem;
  END IF;

  SELECT string_agg(entry, ', ' ORDER BY entry) INTO problem
  FROM unnest(approved) AS entry WHERE entry <> ALL (found);
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'an approved function is missing or no longer executable: %', problem;
  END IF;

  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO problem
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.prosecdef
    AND NOT EXISTS (
      SELECT 1 FROM unnest(p.proconfig) AS setting WHERE setting LIKE 'search_path=%'
    );
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'SECURITY DEFINER function without a search_path: %', problem;
  END IF;

  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO problem
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE');
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'service_role cannot execute: %', problem;
  END IF;

  -- The cast to regclass fails if a table was renamed, so this cannot match nothing.
  SELECT string_agg(t.name || ' ' || w.cmd, ', ' ORDER BY t.name, w.cmd) INTO problem
  FROM unnest(server_written) AS t(name)
  CROSS JOIN (VALUES ('INSERT', 'a'), ('UPDATE', 'w'), ('DELETE', 'd')) AS w(cmd, polcmd)
  WHERE CASE
      WHEN w.cmd = 'DELETE' THEN has_table_privilege('authenticated', ('public.' || t.name)::regclass, w.cmd)
      -- Also true for a grant on the whole table.
      ELSE has_any_column_privilege('authenticated', ('public.' || t.name)::regclass, w.cmd)
    END
    AND NOT EXISTS (
      SELECT 1 FROM pg_policy pol
      WHERE pol.polrelid = ('public.' || t.name)::regclass
        AND pol.polpermissive
        AND pol.polcmd::text IN (w.polcmd, '*')
        AND pol.polroles && ARRAY[0::oid, 'authenticated'::regrole::oid]
    );
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'authenticated holds a write grant that no policy allows: %', problem;
  END IF;
END
$$;

BEGIN;

-- 5. A new function.
CREATE FUNCTION public.ci_function_grants_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.ci_function_grants_probe()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.ci_function_grants_probe()', 'EXECUTE') THEN
    RAISE EXCEPTION 'a new function is executable by a browser role';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.ci_function_grants_probe()', 'EXECUTE') THEN
    RAISE EXCEPTION 'a new function is not executable by service_role';
  END IF;
END
$$;

-- 6. Real roles. A owns an account, B is an outsider, C joins A's account.
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000071', 'grants-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000072', 'grants-b@ci.test'),
  ('c0000000-0000-4000-8000-000000000073', 'grants-c@ci.test');

SELECT set_config('ci.account_a',
  (SELECT account_id::text FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000071'), true);

UPDATE public.accounts SET status = 'active' WHERE id = current_setting('ci.account_a')::uuid;

SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000071","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_a CONSTANT uuid := 'a0000000-0000-4000-8000-000000000071';
  v_account CONSTANT uuid := current_setting('ci.account_a')::uuid;
  v_public CONSTANT text := 'https://ci.example.supabase.co/storage/v1/object/public/chat-media/account-11111111-2222-3333-4444-555555555555/a.png';
  v_proxied CONSTANT text := '/api/media/chat-media/account-11111111-2222-3333-4444-555555555555/a.png';
  v_lease timestamptz;
  v_url text;
  v_count integer;
BEGIN
  IF NOT public.is_account_member(v_account, 'owner') THEN
    RAISE EXCEPTION 'the owner is not a member of their own account';
  END IF;

  INSERT INTO public.contacts (id, user_id, account_id, name, phone)
  VALUES ('c7000000-0000-4000-8000-0000000000a1', v_a, v_account, 'Probe', '15550000071');
  UPDATE public.contacts SET name = 'Probe 2' WHERE id = 'c7000000-0000-4000-8000-0000000000a1';
  INSERT INTO public.tags (id, user_id, account_id, name)
  VALUES ('a7000000-0000-4000-8000-0000000000a1', v_a, v_account, 'Probe');
  INSERT INTO public.contact_tags (contact_id, tag_id)
  VALUES ('c7000000-0000-4000-8000-0000000000a1', 'a7000000-0000-4000-8000-0000000000a1');
  SELECT count(*) INTO v_count FROM public.filter_contacts_by_tags(
    ARRAY['a7000000-0000-4000-8000-0000000000a1']::uuid[], NULL, 10, 0, NULL);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'filter_contacts_by_tags did not find the member''s own contact';
  END IF;

  INSERT INTO public.conversations (id, user_id, account_id, contact_id)
  VALUES ('d7000000-0000-4000-8000-0000000000a1', v_a, v_account, 'c7000000-0000-4000-8000-0000000000a1');
  INSERT INTO public.messages (id, conversation_id, sender_type, sender_id, content_type, media_url)
  VALUES ('e7000000-0000-4000-8000-0000000000a1', 'd7000000-0000-4000-8000-0000000000a1', 'agent', v_a, 'image', v_public);
  SELECT media_url INTO v_url FROM public.messages WHERE id = 'e7000000-0000-4000-8000-0000000000a1';
  IF v_url IS DISTINCT FROM v_proxied THEN
    RAISE EXCEPTION 'a member''s message did not get its media address rewritten: %', v_url;
  END IF;
  UPDATE public.conversations SET status = 'closed', assigned_agent_id = v_a
  WHERE id = 'd7000000-0000-4000-8000-0000000000a1';
  UPDATE public.profiles SET avatar_url = replace(v_public, 'chat-media', 'avatars') WHERE user_id = v_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'a member could not update their own profile';
  END IF;

  INSERT INTO public.pipelines (id, user_id, account_id, name)
  VALUES ('f7000000-0000-4000-8000-0000000000a1', v_a, v_account, 'Probe');
  INSERT INTO public.pipeline_stages (id, pipeline_id, name)
  VALUES ('f7100000-0000-4000-8000-0000000000a1', 'f7000000-0000-4000-8000-0000000000a1', 'Probe');
  INSERT INTO public.deals (id, user_id, account_id, pipeline_id, stage_id, contact_id, title, value)
  VALUES ('f7200000-0000-4000-8000-0000000000a1', v_a, v_account, 'f7000000-0000-4000-8000-0000000000a1',
          'f7100000-0000-4000-8000-0000000000a1', 'c7000000-0000-4000-8000-0000000000a1', 'Probe', 1);
  UPDATE public.deals SET status = 'won' WHERE id = 'f7200000-0000-4000-8000-0000000000a1';
  IF (SELECT closed_at FROM public.deals WHERE id = 'f7200000-0000-4000-8000-0000000000a1') IS NULL THEN
    RAISE EXCEPTION 'a won deal did not get its closing time';
  END IF;

  INSERT INTO public.broadcasts (id, user_id, account_id, name, template_name, status, total_recipients)
  VALUES ('b7000000-0000-4000-8000-0000000000a1', v_a, v_account, 'Probe', 'probe', 'sending', 1);
  INSERT INTO public.broadcast_recipients (id, broadcast_id, contact_id)
  VALUES ('b7100000-0000-4000-8000-0000000000a1', 'b7000000-0000-4000-8000-0000000000a1',
          'c7000000-0000-4000-8000-0000000000a1');
  UPDATE public.broadcast_recipients SET status = 'sent' WHERE id = 'b7100000-0000-4000-8000-0000000000a1';
  IF (SELECT sent_count FROM public.broadcasts WHERE id = 'b7000000-0000-4000-8000-0000000000a1') <> 1 THEN
    RAISE EXCEPTION 'a sent recipient was not counted on the broadcast';
  END IF;
  v_lease := public.acquire_broadcast_delivery_lease('b7000000-0000-4000-8000-0000000000a1');
  IF v_lease IS NULL OR NOT public.broadcast_delivery_in_flight('b7000000-0000-4000-8000-0000000000a1') THEN
    RAISE EXCEPTION 'a member could not take the delivery lease of their own broadcast';
  END IF;
  PERFORM public.renew_broadcast_delivery_lease('b7000000-0000-4000-8000-0000000000a1', v_lease);

  INSERT INTO public.flows (id, user_id, account_id, name, trigger_type)
  VALUES ('f7300000-0000-4000-8000-0000000000a1', v_a, v_account, 'Probe', 'keyword');
  PERFORM public.replace_flow_graph('f7300000-0000-4000-8000-0000000000a1',
    '[{"node_key":"start","node_type":"start","config":{}}]'::jsonb, '{"name":"Probe 2"}'::jsonb);
  SELECT count(*) INTO v_count FROM public.flow_nodes WHERE flow_id = 'f7300000-0000-4000-8000-0000000000a1';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'replace_flow_graph did not save the member''s flow';
  END IF;

  PERFORM public.touch_presence('online');
  SELECT count(*) INTO v_count FROM public.member_presence WHERE user_id = v_a AND account_id = v_account;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'touch_presence did not record the member';
  END IF;
  PERFORM public.dashboard_overview(30, 'UTC');
  PERFORM * FROM public.match_ai_knowledge_fts(v_account, 'probe', 5);
  PERFORM * FROM public.match_ai_knowledge_semantic(v_account,
    '[' || array_to_string(array_fill(0.1::real, ARRAY[1536]), ',') || ']', 5);

  BEGIN
    UPDATE public.member_presence SET status = 'away' WHERE user_id = v_a;
    RAISE EXCEPTION 'a member wrote member_presence directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  INSERT INTO public.account_invitations (account_id, token_hash, role, created_by_user_id, expires_at)
  VALUES (v_account, 'ci-grants-invite', 'agent', v_a, now() + interval '1 day');
END
$$;

-- A visitor who is not signed in.
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;

DO $$
BEGIN
  IF (public.peek_invitation('ci-grants-invite') ->> 'ok')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'a visitor could not look at an invitation';
  END IF;

  -- touch_presence raises the same error code by itself, so the message matters.
  BEGIN
    PERFORM public.touch_presence('online');
    RAISE EXCEPTION 'a visitor called touch_presence';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM NOT LIKE 'permission denied for function%' THEN
      RAISE EXCEPTION 'a visitor reached the body of touch_presence';
    END IF;
  END;

  BEGIN
    PERFORM public.is_account_member(current_setting('ci.account_a')::uuid, 'viewer');
    RAISE EXCEPTION 'a visitor called is_account_member';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

-- An outsider.
SELECT set_config('request.jwt.claims', '{"sub":"b0000000-0000-4000-8000-000000000072","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account_a')::uuid;
  v_table text;
  v_count integer;
BEGIN
  IF public.is_account_member(v_account, 'viewer') THEN
    RAISE EXCEPTION 'an outsider counts as a member';
  END IF;

  FOREACH v_table IN ARRAY ARRAY['contacts', 'conversations', 'deals', 'broadcasts', 'flows', 'member_presence', 'profiles'] LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE account_id = $1', v_table) INTO v_count USING v_account;
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'an outsider can read % of another account', v_table;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.messages WHERE conversation_id = 'd7000000-0000-4000-8000-0000000000a1')
     OR EXISTS (SELECT 1 FROM public.broadcast_recipients WHERE broadcast_id = 'b7000000-0000-4000-8000-0000000000a1')
     OR EXISTS (SELECT 1 FROM public.filter_contacts_by_tags(
          ARRAY['a7000000-0000-4000-8000-0000000000a1']::uuid[], NULL, 10, 0, NULL)) THEN
    RAISE EXCEPTION 'an outsider can read rows of another account';
  END IF;

  BEGIN
    INSERT INTO public.contacts (user_id, account_id, phone)
    VALUES ('b0000000-0000-4000-8000-000000000072', v_account, '15550000072');
    RAISE EXCEPTION 'an outsider created a contact in another account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.replace_flow_graph('f7300000-0000-4000-8000-0000000000a1', '[]'::jsonb, '{}'::jsonb);
    RAISE EXCEPTION 'an outsider replaced another account''s flow';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

-- Joining, changing a role and leaving still work.
SELECT set_config('request.jwt.claims', '{"sub":"c0000000-0000-4000-8000-000000000073","role":"authenticated"}', true);
SELECT public.redeem_invitation('ci-grants-invite') IS NOT NULL AS joined;
SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000071","role":"authenticated"}', true);
SELECT public.set_member_role('c0000000-0000-4000-8000-000000000073', 'viewer');
SELECT set_config('request.jwt.claims', '{"sub":"c0000000-0000-4000-8000-000000000073","role":"authenticated"}', true);

DO $$
BEGIN
  IF NOT public.is_account_member(current_setting('ci.account_a')::uuid, 'viewer')
     OR public.is_account_member(current_setting('ci.account_a')::uuid, 'agent') THEN
    RAISE EXCEPTION 'joining by invitation or changing a role did not work';
  END IF;
  PERFORM public.leave_account();
  IF public.is_account_member(current_setting('ci.account_a')::uuid, 'viewer') THEN
    RAISE EXCEPTION 'leaving the account did not work';
  END IF;
  RAISE NOTICE 'function grant checks passed';
END
$$;

ROLLBACK;
