-- Plan limits (migration 084, docs/SAAS_ARCHITECTURE.md 6.3, decision 0006):
-- every limit is refused by the database, and a limit that cannot be read
-- refuses. The numbers in the messages are the cases of the phase 4 plan.
--
-- Two sessions taking the last place at once are in plan-limits-race.sh.
--
-- Every block uses probe rows in a transaction that is rolled back.
BEGIN;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true),
         set_config('role', 'authenticated', true);
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid) TO authenticated;

-- The statement must fail with exactly this refusal, by message and hint.
CREATE FUNCTION pg_temp.over_limit(p_sql text, p_code text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_message text;
  v_hint text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT, v_hint = PG_EXCEPTION_HINT;
    IF v_message IS DISTINCT FROM p_code OR v_hint IS DISTINCT FROM p_code THEN
      RAISE EXCEPTION 'expected %, got % (hint %) from: %', p_code, v_message, v_hint, p_sql;
    END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'not refused with %: %', p_code, p_sql;
END
$$;

CREATE FUNCTION pg_temp.refused(p_sql text, p_message text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_message text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    v_message := SQLERRM;
  END;
  IF v_message IS NULL OR v_message NOT LIKE p_message THEN
    RAISE EXCEPTION 'expected a refusal like %, got % from: %', p_message, coalesce(v_message, 'success'), p_sql;
  END IF;
END
$$;
GRANT EXECUTE ON FUNCTION pg_temp.over_limit(text, text), pg_temp.refused(text, text)
  TO authenticated, service_role;

-- A owns the account under test, B another one; C, D and E join or try to.
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000084', 'limits-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000084', 'limits-b@ci.test'),
  ('c0000000-0000-4000-8000-000000000084', 'limits-c@ci.test'),
  ('d0000000-0000-4000-8000-000000000084', 'limits-d@ci.test'),
  ('e0000000-0000-4000-8000-000000000084', 'limits-e@ci.test');

DO $$
DECLARE
  v_a uuid;
  v_b uuid;
BEGIN
  SELECT account_id INTO STRICT v_a FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000084';
  SELECT account_id INTO STRICT v_b FROM public.profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000084';
  PERFORM set_config('ci.a', v_a::text, true);
  PERFORM set_config('ci.b', v_b::text, true);
  UPDATE public.accounts SET status = 'active', plan_id = 'starter',
    limit_overrides = '{"max_contacts":2,"max_users":2,"max_active_automations":2,
                        "max_broadcast_recipients":10,"storage_mb":1}'
  WHERE id = v_a;
  UPDATE public.accounts SET status = 'active' WHERE id = v_b;

  IF (SELECT count(*) FROM public.account_usage WHERE account_id IN (v_a, v_b)) <> 2 THEN
    RAISE EXCEPTION 'a new account has no usage row';
  END IF;
  -- The backfill and the triggers agree with the rows that exist.
  IF EXISTS (SELECT 1 FROM public.accounts a
             LEFT JOIN public.account_usage u ON u.account_id = a.id
             WHERE u.contacts_count IS DISTINCT FROM
                   (SELECT count(*)::int FROM public.contacts c WHERE c.account_id = a.id)) THEN
    RAISE EXCEPTION 'an account''s contact count does not match its contacts';
  END IF;
END
$$;

-- 1 to 4. Contacts.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000084';
  v_insert CONSTANT text := 'INSERT INTO public.contacts (user_id, account_id, phone, created_via) VALUES '
    || format('(%L, %L, ', 'a0000000-0000-4000-8000-000000000084', current_setting('ci.a'));
  v_via text;
BEGIN
  PERFORM pg_temp.act_as(v_user);
  -- 3. A batch that would pass the limit adds none of its rows.
  PERFORM pg_temp.over_limit(format(
    'INSERT INTO public.contacts (user_id, account_id, phone) VALUES (%1$L, %2$L, ''15550084001''),
       (%1$L, %2$L, ''15550084002''), (%1$L, %2$L, ''15550084003'')', v_user, v_a), 'plan_limit_contacts');
  IF (SELECT count(*) FROM public.contacts WHERE account_id = v_a) <> 0
     OR (SELECT contacts_count FROM public.account_usage WHERE account_id = v_a) <> 0 THEN
    RAISE EXCEPTION 'a refused batch left rows or a count behind';
  END IF;

  INSERT INTO public.contacts (user_id, account_id, phone)
  VALUES (v_user, v_a, '15550084001'), (v_user, v_a, '15550084002');
  -- 1. At the limit.
  PERFORM pg_temp.over_limit(v_insert || '''15550084003'', ''app'')', 'plan_limit_contacts');
  PERFORM pg_temp.over_limit(v_insert || '''15550084003'', ''import'')', 'plan_limit_contacts');
  PERFORM pg_temp.over_limit(v_insert || '''15550084003'', ''api'')', 'plan_limit_contacts');
  -- 2. A browser cannot claim the exemption, on insert or afterwards.
  PERFORM pg_temp.over_limit(v_insert || '''15550084003'', ''inbound'')', 'plan_limit_contacts');
  UPDATE public.contacts SET created_via = 'inbound' WHERE account_id = v_a AND phone = '15550084001';
  IF EXISTS (SELECT 1 FROM public.contacts WHERE account_id = v_a AND created_via = 'inbound') THEN
    RAISE EXCEPTION 'a browser marked a contact as inbound';
  END IF;
  RESET ROLE;

  -- 1. The server's inbound contact is counted and never refused.
  SET LOCAL ROLE service_role;
  INSERT INTO public.contacts (user_id, account_id, phone, created_via)
  VALUES (v_user, v_a, '15550084003', 'inbound');
  RESET ROLE;
  IF (SELECT contacts_count FROM public.account_usage WHERE account_id = v_a) <> 3
     OR (SELECT created_via FROM public.contacts WHERE account_id = v_a AND phone = '15550084003') <> 'inbound' THEN
    RAISE EXCEPTION 'an inbound contact was not kept and counted';
  END IF;

  -- A browser saving the whole row again does not lose the mark.
  PERFORM pg_temp.act_as(v_user);
  UPDATE public.contacts SET created_via = 'inbound', name = 'x' WHERE account_id = v_a AND phone = '15550084003';
  SELECT created_via INTO v_via FROM public.contacts WHERE account_id = v_a AND phone = '15550084003';
  IF v_via <> 'inbound' THEN
    RAISE EXCEPTION 'saving an inbound contact turned it into %', v_via;
  END IF;

  -- 4. Deleting lowers the count, and room appears again.
  DELETE FROM public.contacts WHERE account_id = v_a AND phone IN ('15550084002', '15550084003');
  IF (SELECT contacts_count FROM public.account_usage WHERE account_id = v_a) <> 1 THEN
    RAISE EXCEPTION 'deleting contacts did not lower the count';
  END IF;
  INSERT INTO public.contacts (user_id, account_id, phone) VALUES (v_user, v_a, '15550084004');
  PERFORM pg_temp.over_limit(v_insert || '''15550084005'', ''app'')', 'plan_limit_contacts');
  RESET ROLE;
END
$$;

-- 5. Seats.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_owner CONSTANT uuid := 'a0000000-0000-4000-8000-000000000084';
  v_c CONSTANT uuid := 'c0000000-0000-4000-8000-000000000084';
  v_d CONSTANT uuid := 'd0000000-0000-4000-8000-000000000084';
  v_e CONSTANT uuid := 'e0000000-0000-4000-8000-000000000084';
  v_join CONSTANT text := 'UPDATE public.profiles SET account_role = ''agent'', account_id = '
    || quote_literal(current_setting('ci.a')) || ' WHERE user_id ';
BEGIN
  -- Two at once over the limit: neither joins.
  PERFORM pg_temp.over_limit(v_join || format('IN (%L, %L)', v_c, v_d), 'plan_limit_users');
  EXECUTE v_join || format('= %L', v_c);
  DELETE FROM public.accounts WHERE owner_user_id = v_c;   -- as a redeemed invitation does
  PERFORM pg_temp.over_limit(v_join || format('= %L', v_d), 'plan_limit_users');

  -- The same through an invitation.
  INSERT INTO public.account_invitations (account_id, token_hash, role, created_by_user_id, expires_at)
  VALUES (v_a, 'ci-limits-invite', 'agent', v_owner, now() + interval '1 day');
  PERFORM pg_temp.act_as(v_d);
  PERFORM pg_temp.over_limit('SELECT public.redeem_invitation(''ci-limits-invite'')', 'plan_limit_users');
  RESET ROLE;

  -- Over the limit after a downgrade: nobody is removed, and removing and
  -- leaving still work.
  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"max_users":3}' WHERE id = v_a;
  EXECUTE v_join || format('= %L', v_e);
  DELETE FROM public.accounts WHERE owner_user_id = v_e;   -- as a redeemed invitation does
  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"max_users":1}' WHERE id = v_a;
  PERFORM pg_temp.act_as(v_owner);
  PERFORM public.remove_account_member(v_c);
  PERFORM pg_temp.act_as(v_e);
  PERFORM public.leave_account();
  RESET ROLE;
  IF (SELECT count(*) FROM public.profiles WHERE account_id = v_a) <> 1
     OR EXISTS (SELECT 1 FROM public.profiles WHERE user_id IN (v_c, v_e) AND account_role <> 'owner') THEN
    RAISE EXCEPTION 'removal or leaving did not work at the seat limit';
  END IF;
  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"max_users":2}' WHERE id = v_a;
END
$$;

-- 6. Active automations and flows share one limit.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000084';
  v_auto1 CONSTANT uuid := '84000000-0000-4000-8000-000000000001';
  v_auto2 CONSTANT uuid := '84000000-0000-4000-8000-000000000002';
  v_auto3 CONSTANT uuid := '84000000-0000-4000-8000-000000000003';
  v_flow1 CONSTANT uuid := '84000000-0000-4000-8000-000000000011';
  v_flow2 CONSTANT uuid := '84000000-0000-4000-8000-000000000012';
BEGIN
  PERFORM pg_temp.act_as(v_user);
  INSERT INTO public.automations (id, user_id, account_id, name, trigger_type)
  SELECT id, v_user, v_a, 'A', 'keyword_match' FROM unnest(ARRAY[v_auto1, v_auto2, v_auto3]) AS id;
  INSERT INTO public.flows (id, user_id, account_id, name, trigger_type)
  SELECT id, v_user, v_a, 'F', 'keyword' FROM unnest(ARRAY[v_flow1, v_flow2]) AS id;

  -- Several in one statement are all counted.
  PERFORM pg_temp.over_limit(format('UPDATE public.automations SET is_active = true WHERE account_id = %L', v_a),
    'plan_limit_automations');

  UPDATE public.automations SET is_active = true WHERE id = v_auto1;
  UPDATE public.flows SET status = 'active' WHERE id = v_flow1;
  PERFORM pg_temp.over_limit(format('UPDATE public.automations SET is_active = true WHERE id = %L', v_auto2),
    'plan_limit_automations');
  PERFORM pg_temp.over_limit(format('UPDATE public.flows SET status = ''active'' WHERE id = %L', v_flow2),
    'plan_limit_automations');
  PERFORM pg_temp.over_limit(format(
    'INSERT INTO public.automations (user_id, account_id, name, trigger_type, is_active)
     VALUES (%L, %L, ''N'', ''keyword_match'', true)', v_user, v_a), 'plan_limit_automations');
  PERFORM pg_temp.over_limit(format(
    'INSERT INTO public.flows (user_id, account_id, name, trigger_type, status)
     VALUES (%L, %L, ''N'', ''keyword'', ''active'')', v_user, v_a), 'plan_limit_automations');

  -- Saving one that already runs is not a new activation, even over the limit.
  RESET ROLE;
  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"max_active_automations":1}' WHERE id = v_a;
  PERFORM pg_temp.act_as(v_user);
  UPDATE public.automations SET is_active = true, name = 'A2' WHERE id = v_auto1;
  UPDATE public.flows SET status = 'active', name = 'F2' WHERE id = v_flow1;
  -- Switching one off makes room only once under the limit.
  UPDATE public.automations SET is_active = false WHERE id = v_auto1;
  PERFORM pg_temp.over_limit(format('UPDATE public.automations SET is_active = true WHERE id = %L', v_auto1),
    'plan_limit_automations');
  UPDATE public.flows SET status = 'draft' WHERE id = v_flow1;
  UPDATE public.automations SET is_active = true WHERE id = v_auto1;
  RESET ROLE;
END
$$;

-- 8. Overrides: a number is honoured, anything else is rejected.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000084';
  v_owner CONSTANT uuid := 'a0000000-0000-4000-8000-000000000084';
  v_value text;
BEGIN
  IF public.account_limit(v_a, 'max_contacts') IS DISTINCT FROM 2
     OR public.account_limit(current_setting('ci.b')::uuid, 'max_contacts') IS DISTINCT FROM 10000 THEN
    RAISE EXCEPTION 'account_limit does not take the override first and then the plan';
  END IF;

  INSERT INTO auth.users (id, email) VALUES (v_admin, 'limits-admin@ci.test');
  INSERT INTO public.platform_admins (user_id, email) VALUES (v_admin, 'limits-admin@ci.test');

  FOREACH v_value IN ARRAY ARRAY['{"max_users":"5"}', '{"max_users":null}', '{"max_users":-1}',
    '{"max_users":2.5}', '{"max_users":2147483648}', '{"max_users":true}', '{"max_usrs":5}',
    '{"api_access":1}', '{"api_access":"true"}', '[]', '5', 'null'] LOOP
    PERFORM pg_temp.refused(format('UPDATE public.accounts SET limit_overrides = %L WHERE id = %L', v_value, v_a),
      '%check constraint%');
    PERFORM pg_temp.refused(format('SELECT public.admin_update_account(%L, %L, %L, NULL, NULL)', v_admin, v_a,
      format('{"limit_overrides":%s}', v_value)), 'field_not_allowed: limit_overrides%');
  END LOOP;
  FOREACH v_value IN ARRAY ARRAY['{"ai":"true"}', '{"ai":1}', '{"ai":null}', '[]', '"x"'] LOOP
    PERFORM pg_temp.refused(format('UPDATE public.accounts SET features = %L WHERE id = %L', v_value, v_a),
      '%check constraint%');
    PERFORM pg_temp.refused(format('SELECT public.admin_update_account(%L, %L, %L, NULL, NULL)', v_admin, v_a,
      format('{"features":%s}', v_value)), 'field_not_allowed: features%');
  END LOOP;

  PERFORM public.admin_update_account(v_admin, current_setting('ci.b')::uuid,
    '{"limit_overrides":{"max_users":5,"max_contacts":0,"max_broadcast_recipients":1,
      "max_active_automations":2,"storage_mb":2147483647,"api_access":false},"features":{"ai":true}}', NULL, NULL);

  -- The checks on the columns do not stop a member saving their own account.
  PERFORM pg_temp.act_as(v_owner);
  UPDATE public.accounts SET name = 'Renamed' WHERE id = v_a;
  RESET ROLE;

  -- 13. The internal plan is not editable.
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_update_plan(%L, ''internal'', ''{"max_users":1}'', NULL, NULL)', v_admin),
    'internal_plan_locked');
  IF (SELECT max_users FROM public.plans WHERE id = 'internal') <> 2147483647 THEN
    RAISE EXCEPTION 'the internal plan was changed';
  END IF;
  PERFORM public.admin_update_plan(v_admin, 'starter', '{"sort_order":2}', NULL, NULL);
END
$$;

-- 9 and 10. API keys.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000084';
  v_insert CONSTANT text := format(
    'INSERT INTO public.api_keys (account_id, created_by, name, key_prefix, key_hash) VALUES (%L, %L, ''K'', ''ci'', ',
    current_setting('ci.a'), 'a0000000-0000-4000-8000-000000000084');
  v_status text;
BEGIN
  -- 10. Starter has no API access.
  IF public.account_has_api_access(v_a) IS DISTINCT FROM false
     OR public.account_has_api_access(gen_random_uuid()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'account_has_api_access says yes where it should say no';
  END IF;
  SET LOCAL ROLE service_role;
  PERFORM pg_temp.over_limit(v_insert || '''ci-limits-1'')', 'plan_feature_api');
  RESET ROLE;

  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"api_access":true}' WHERE id = v_a;
  IF public.account_has_api_access(v_a) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'an override did not give API access';
  END IF;
  SET LOCAL ROLE service_role;
  EXECUTE v_insert || '''ci-limits-2'')';
  RESET ROLE;

  UPDATE public.accounts SET plan_id = 'growth', limit_overrides = limit_overrides || '{"api_access":false}'
  WHERE id = v_a;
  IF public.account_has_api_access(v_a) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'an override did not take API access away';
  END IF;

  -- An account that may not write gets no key, even with access.
  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"api_access":true}' WHERE id = v_a;
  FOREACH v_status IN ARRAY ARRAY['suspended', 'pending', 'created', 'cancelled'] LOOP
    UPDATE public.accounts SET status = v_status::public.account_status_enum WHERE id = v_a;
    SET LOCAL ROLE service_role;
    PERFORM pg_temp.refused(v_insert || '''ci-limits-4'')', 'account_not_writable');
    RESET ROLE;
  END LOOP;
  UPDATE public.accounts SET status = 'active' WHERE id = v_a;

  -- 9. A browser cannot create a key, with or without access.
  UPDATE public.accounts SET limit_overrides = limit_overrides - 'api_access' WHERE id = v_a;
  PERFORM pg_temp.act_as(v_user);
  PERFORM pg_temp.refused(v_insert || '''ci-limits-3'')', 'permission denied%');
  -- Revoking still works without access.
  RESET ROLE;
  UPDATE public.accounts SET plan_id = 'starter' WHERE id = v_a;
  PERFORM pg_temp.act_as(v_user);
  UPDATE public.api_keys SET revoked_at = now() WHERE account_id = v_a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a key could not be revoked on a plan without API access';
  END IF;
  RESET ROLE;
END
$$;

-- 11. Storage: 1 MB for this account. The storage service first tries the row
-- as the member, with no size yet, and rolls that back; the row it keeps is
-- written by itself, with the size.
CREATE FUNCTION pg_temp.try_upload(p_bucket text, p_name text, p_upsert boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    IF p_upsert THEN
      INSERT INTO storage.objects (bucket_id, name, metadata)
      VALUES (p_bucket, p_name, '{"mimetype":"image/png","contentLength":10}')
      ON CONFLICT (bucket_id, name) DO UPDATE SET metadata = EXCLUDED.metadata;
    ELSE
      INSERT INTO storage.objects (bucket_id, name, metadata)
      VALUES (p_bucket, p_name, '{"mimetype":"image/png","contentLength":10}');
    END IF;
    RAISE SQLSTATE 'CI000';
  EXCEPTION WHEN SQLSTATE 'CI000' THEN NULL;
  END;
END
$$;
GRANT EXECUTE ON FUNCTION pg_temp.try_upload(text, text, boolean) TO authenticated;

DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000084';
  v_folder CONSTANT text := 'account-' || current_setting('ci.a');
  v_bucket text;
  v_try text;
BEGIN
  PERFORM set_config('storage.allow_delete_query', 'true', true);
  -- Avatars, other accounts' files and names that only start alike are not counted.
  INSERT INTO storage.objects (bucket_id, name, metadata) VALUES
    ('avatars', v_folder || '/big.png', '{"size":9000000}'),
    ('chat-media', 'account-' || current_setting('ci.b') || '/big.png', '{"size":9000000}'),
    ('chat-media', v_folder || '0/big.png', '{"size":9000000}'),
    ('chat-media', v_folder || '-x/big.png', '{"size":9000000}'),
    ('chat-media', v_folder || '/one.png', '{"size":524288}'),
    ('flow-media', v_folder || '/sub/two.png', '{"size":524287}');
  IF public.account_storage_bytes(v_a) IS DISTINCT FROM 1048575 THEN
    RAISE EXCEPTION 'storage used is %, not 1048575', public.account_storage_bytes(v_a);
  END IF;

  FOREACH v_bucket IN ARRAY ARRAY['chat-media', 'flow-media'] LOOP
    v_try := format('SELECT pg_temp.try_upload(%L, %L)', v_bucket, v_folder || '/new.png');
    -- One byte of room: a new file and a replacement are allowed.
    PERFORM pg_temp.act_as(v_user);
    IF NOT public.my_account_has_storage_room() THEN
      RAISE EXCEPTION 'an account under its limit has no room';
    END IF;
    EXECUTE v_try;
    PERFORM pg_temp.try_upload(v_bucket, v_folder || CASE v_bucket WHEN 'chat-media' THEN '/one.png' ELSE '/sub/two.png' END, true);

    -- A link to upload later is never given out, room or not.
    PERFORM set_config('storage.operation', 'storage.object.sign_upload_url', true);
    PERFORM pg_temp.refused(v_try, '%row-level security%');
    PERFORM pg_temp.refused(format('SELECT pg_temp.try_upload(%L, %L, true)', v_bucket,
      v_folder || CASE v_bucket WHEN 'chat-media' THEN '/one.png' ELSE '/sub/two.png' END), '%row-level security%');
    PERFORM set_config('storage.operation', 'storage.object.upload', true);
    EXECUTE v_try;

    -- Full.
    RESET ROLE;
    INSERT INTO storage.objects (bucket_id, name, metadata) VALUES (v_bucket, v_folder || '/new.png', '{"size":1}');
    PERFORM pg_temp.act_as(v_user);
    IF public.my_account_has_storage_room() THEN
      RAISE EXCEPTION 'a full account has room';
    END IF;
    PERFORM pg_temp.refused(format('SELECT pg_temp.try_upload(%L, %L)', v_bucket, v_folder || '/more.png'),
      '%row-level security%');
    PERFORM pg_temp.refused(format('SELECT pg_temp.try_upload(%L, %L, true)', v_bucket, v_folder || '/new.png'),
      '%row-level security%');
    PERFORM pg_temp.refused(format('UPDATE storage.objects SET metadata = ''{"size":2}'' WHERE bucket_id = %L AND name = %L',
      v_bucket, v_folder || '/new.png'), '%row-level security%');
    -- A full account can still delete.
    DELETE FROM storage.objects WHERE bucket_id = v_bucket AND name = v_folder || '/new.png';
    IF NOT FOUND THEN
      RAISE EXCEPTION '%: a file could not be deleted from a full account', v_bucket;
    END IF;
    PERFORM set_config('storage.operation', '', true);
    RESET ROLE;
  END LOOP;

  -- A file whose size cannot be told leaves the total unknown: no room.
  FOREACH v_try IN ARRAY ARRAY[NULL, '{}', '{"size":null}', '{"size":"5"}', '{"mimetype":"image/png","contentLength":5}'] LOOP
    INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('flow-media', v_folder || '/odd.png', v_try::jsonb);
    IF public.account_storage_bytes(v_a) IS NOT NULL THEN
      RAISE EXCEPTION 'storage used was told with a file of unknown size: %', v_try;
    END IF;
    PERFORM pg_temp.act_as(v_user);
    IF public.my_account_has_storage_room() THEN
      RAISE EXCEPTION 'there is room with a file of unknown size';
    END IF;
    RESET ROLE;
    DELETE FROM storage.objects WHERE bucket_id = 'flow-media' AND name = v_folder || '/odd.png';
  END LOOP;
  IF public.account_storage_bytes(gen_random_uuid()) IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'an account with no files does not use 0 bytes';
  END IF;

  -- Somebody with no profile has no room.
  PERFORM pg_temp.act_as(gen_random_uuid());
  IF public.my_account_has_storage_room() THEN
    RAISE EXCEPTION 'a user with no account has room';
  END IF;
  RESET ROLE;
END
$$;

-- Avatars are not counted, so a person may keep ten files at most.
DO $$
DECLARE
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000084';
  v_folder CONSTANT text := 'a0000000-0000-4000-8000-000000000084';
  v_account CONSTANT text := 'account-' || current_setting('ci.a');
  v_try CONSTANT text := format('SELECT pg_temp.try_upload(''avatars'', %L)',
                                'a0000000-0000-4000-8000-000000000084/next.png');
BEGIN
  INSERT INTO storage.objects (bucket_id, name, metadata)
  SELECT 'avatars', v_folder || '/' || n || '.png', '{"size":1}' FROM generate_series(1, 9) AS n;
  -- Somebody else's files do not use up this person's places.
  INSERT INTO storage.objects (bucket_id, name, metadata)
  SELECT 'avatars', 'b0000000-0000-4000-8000-000000000084/' || n || '.png', '{"size":1}'
  FROM generate_series(1, 20) AS n;

  PERFORM pg_temp.act_as(v_user);
  EXECUTE v_try;
  PERFORM set_config('storage.operation', 'storage.object.sign_upload_url', true);
  PERFORM pg_temp.refused(v_try, '%row-level security%');
  PERFORM pg_temp.refused(format('SELECT pg_temp.try_upload(''avatars'', %L, true)', v_folder || '/1.png'),
    '%row-level security%');
  PERFORM set_config('storage.operation', '', true);
  RESET ROLE;

  INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('avatars', v_folder || '/10.png', '{"size":1}');
  PERFORM pg_temp.act_as(v_user);
  PERFORM pg_temp.refused(v_try, '%row-level security%');
  RESET ROLE;
  -- Nor by moving a file in from another bucket.
  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"storage_mb":100}' WHERE id = current_setting('ci.a')::uuid;
  PERFORM pg_temp.act_as(v_user);
  PERFORM pg_temp.refused(format(
    'UPDATE storage.objects SET bucket_id = ''avatars'', name = %L WHERE bucket_id = ''chat-media'' AND name = %L',
    v_folder || '/moved.png', v_account || '/one.png'), '%row-level security%');
  -- Removing one makes a place.
  DELETE FROM storage.objects WHERE bucket_id = 'avatars' AND name = v_folder || '/1.png';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a person could not remove their own avatar';
  END IF;
  EXECUTE v_try;
  RESET ROLE;
  UPDATE public.accounts SET limit_overrides = limit_overrides || '{"storage_mb":1}' WHERE id = current_setting('ci.a')::uuid;
END
$$;

-- 12. Broadcast quota: 10 recipients.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_month CONSTANT date := date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_life CONSTANT date := DATE '2000-01-01';
  v_period date;
  v_n integer;
BEGIN
  SET LOCAL ROLE service_role;
  IF public.reserve_quota(v_a, 11) IS NOT NULL THEN
    RAISE EXCEPTION 'more than the whole quota was reserved';
  END IF;
  v_period := public.reserve_quota(v_a, 7);
  IF v_period IS DISTINCT FROM v_month THEN
    RAISE EXCEPTION 'a monthly plan charged period %', v_period;
  END IF;
  IF public.reserve_quota(v_a, 4) IS NOT NULL THEN
    RAISE EXCEPTION 'the quota was passed';
  END IF;
  IF (SELECT value FROM public.usage_counters WHERE account_id = v_a AND period_start = v_month) <> 7 THEN
    RAISE EXCEPTION 'a refused reservation changed the count';
  END IF;
  IF public.reserve_quota(v_a, 3) IS DISTINCT FROM v_month THEN
    RAISE EXCEPTION 'the last of the quota was refused';
  END IF;
  PERFORM public.release_quota(v_a, v_month, 4);
  PERFORM public.release_quota(v_a, v_month, -5);
  IF (SELECT value FROM public.usage_counters WHERE account_id = v_a AND period_start = v_month) <> 6 THEN
    RAISE EXCEPTION 'release did not give back exactly what it should';
  END IF;
  PERFORM public.release_quota(v_a, v_month, 100);
  IF (SELECT value FROM public.usage_counters WHERE account_id = v_a AND period_start = v_month) <> 0 THEN
    RAISE EXCEPTION 'release went below zero';
  END IF;
  FOREACH v_n IN ARRAY ARRAY[0, -1, NULL]::integer[] LOOP
    PERFORM pg_temp.refused(format('SELECT public.reserve_quota(%L, %L)', v_a, v_n), 'p_n must be positive');
  END LOOP;
  IF public.reserve_quota(gen_random_uuid(), 1) IS NOT NULL THEN
    RAISE EXCEPTION 'quota was reserved for an account that does not exist';
  END IF;
  RESET ROLE;

  -- A lifetime quota has one counter that no month resets.
  UPDATE public.accounts SET plan_id = 'trial' WHERE id = v_a;
  IF public.reserve_quota(v_a, 10) IS DISTINCT FROM v_life
     OR public.reserve_quota(v_a, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'a lifetime quota was not kept in one counter';
  END IF;
  PERFORM public.release_quota(v_a, v_life, 2);
  IF public.reserve_quota(v_a, 2) IS DISTINCT FROM v_life THEN
    RAISE EXCEPTION 'released lifetime quota could not be used again';
  END IF;
  UPDATE public.accounts SET plan_id = 'starter' WHERE id = v_a;
END
$$;

-- 14. Another account's usage cannot be read or changed, and the functions
-- that take an account are closed to browsers.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_call text;
BEGIN
  PERFORM pg_temp.act_as('a0000000-0000-4000-8000-000000000084');
  IF (SELECT count(*) FROM public.account_usage) <> 1
     OR (SELECT count(*) FROM public.usage_counters WHERE account_id = v_a) = 0 THEN
    RAISE EXCEPTION 'a member cannot read their own account''s usage';
  END IF;

  PERFORM pg_temp.act_as('b0000000-0000-4000-8000-000000000084');
  IF EXISTS (SELECT 1 FROM public.account_usage WHERE account_id = v_a)
     OR EXISTS (SELECT 1 FROM public.usage_counters WHERE account_id = v_a) THEN
    RAISE EXCEPTION 'another account can read this account''s usage';
  END IF;

  FOREACH v_call IN ARRAY ARRAY[
    format('SELECT public.account_limit(%L, ''max_users'')', v_a),
    format('SELECT public.account_has_api_access(%L)', v_a),
    format('SELECT public.account_storage_bytes(%L)', v_a),
    format('SELECT public.reserve_quota(%L, 1)', v_a),
    format('SELECT public.release_quota(%L, DATE ''2000-01-01'', 1)', v_a)
  ] LOOP
    PERFORM pg_temp.refused(v_call, 'permission denied for function%');
  END LOOP;
  RESET ROLE;
END
$$;

ROLLBACK;

-- 7. A limit that cannot be read refuses. account_limit is made to answer
-- nothing, inside a transaction that is rolled back.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000085', 'nolimit-a@ci.test'),
  ('c0000000-0000-4000-8000-000000000085', 'nolimit-c@ci.test');

CREATE OR REPLACE FUNCTION public.account_limit(p_account_id uuid, p_key text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS 'SELECT NULL::bigint';

DO $$
DECLARE
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000085';
  v_a uuid;
  v_code text;
  v_sql text;
BEGIN
  SELECT account_id INTO STRICT v_a FROM public.profiles WHERE user_id = v_user;
  UPDATE public.accounts SET status = 'active' WHERE id = v_a;

  FOR v_code, v_sql IN VALUES
    ('plan_limit_contacts', format(
      'INSERT INTO public.contacts (user_id, account_id, phone) VALUES (%L, %L, ''15550085001'')', v_user, v_a)),
    ('plan_limit_users', format(
      'UPDATE public.profiles SET account_id = %L, account_role = ''agent''
       WHERE user_id = ''c0000000-0000-4000-8000-000000000085''', v_a)),
    ('plan_limit_automations', format(
      'INSERT INTO public.automations (user_id, account_id, name, trigger_type, is_active)
       VALUES (%L, %L, ''N'', ''keyword_match'', true)', v_user, v_a))
  LOOP
    BEGIN
      EXECUTE v_sql;
      RAISE EXCEPTION 'allowed with no limit to read: %', v_sql;
    EXCEPTION WHEN check_violation THEN
      IF SQLERRM <> v_code THEN RAISE; END IF;
    END;
  END LOOP;

  IF public.reserve_quota(v_a, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'quota was reserved with no limit to read';
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  IF public.my_account_has_storage_room() THEN
    RAISE EXCEPTION 'there is storage room with no limit to read';
  END IF;
  RAISE NOTICE 'plan limit checks passed';
END
$$;

ROLLBACK;
