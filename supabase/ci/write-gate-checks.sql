-- The write gate (docs/SAAS_ARCHITECTURE.md sections 5.3 and 17.1).
-- A business that is not writable cannot write anywhere; a cancelled one
-- cannot read either.
--
-- 1 only reads. 2 to 5 use probe rows in transactions that are rolled back.

-- 1. No write path is left without the gate.
DO $$
DECLARE
  -- Write policies that stay open on purpose: 'schema.table.policy' -> reason.
  open_policies CONSTANT jsonb := '{
    "public.accounts.accounts_update": "safety action: billing details and settings, limited to an allow-list of columns",
    "public.account_invitations.account_invitations_delete": "safety action: withdraw a pending invitation",
    "public.api_keys.api_keys_update": "safety action: revoke an API key",
    "public.api_keys.api_keys_delete": "safety action: delete an API key",
    "public.webhook_endpoints.webhook_endpoints_update": "safety action: switch off a webhook address",
    "public.webhook_endpoints.webhook_endpoints_delete": "safety action: delete a webhook address",
    "public.profiles.profiles_update": "decision 3: own profile edits in every status",
    "public.notifications.notifications_update": "decision 3: marking notifications read while suspended or pending; a cancelled account reads none, so cannot mark them",
    "storage.objects.Users can delete their own avatar": "decision 3: only upload and replace need a writable account"
  }';
  -- Browser-callable functions that write and stay open: name -> reason.
  open_functions CONSTANT jsonb := '{
    "touch_presence": "decision 4: presence is not gated",
    "leave_account": "safety action",
    "remove_account_member": "safety action",
    "transfer_account_ownership": "safety action",
    "start_trial_if_created": "the only move it makes is created to trial",
    "replace_flow_graph": "writes only after replace_flow_nodes, which is gated"
  }';
  problem text;
BEGIN
  SELECT string_agg(format('%s.%s.%s', schemaname, tablename, policyname), ', ') INTO problem
  FROM pg_policies
  WHERE schemaname IN ('public', 'storage')
    AND cmd <> 'SELECT'
    AND (coalesce(qual, '') || ' ' || coalesce(with_check, '')) ~ '\mis_account_member\('
    AND NOT open_policies ? format('%s.%s.%s', schemaname, tablename, policyname);
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'a write policy still asks is_account_member, not can_write_account: %', problem;
  END IF;

  SELECT string_agg(format('%s.%s.%s', schemaname, tablename, policyname), ', ') INTO problem
  FROM pg_policies
  WHERE schemaname IN ('public', 'storage')
    AND cmd <> 'SELECT'
    AND (coalesce(qual, '') || ' ' || coalesce(with_check, ''))
        !~ '\m(can_write_account|my_account_is_writable)\('
    AND NOT open_policies ? format('%s.%s.%s', schemaname, tablename, policyname);
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'a write policy does not ask whether the account is writable: %', problem;
  END IF;

  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO problem
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.provolatile = 'v'
    AND p.prorettype <> 'trigger'::regtype
    AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AND p.prosrc !~ '\m(assert_account_writable|can_write_account)\('
    AND NOT open_functions ? p.proname::text
    AND NOT EXISTS (
      SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
    );
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'a browser-callable function writes without the gate: %', problem;
  END IF;
END
$$;

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000077', 'gate-owner@ci.test'),
  ('b0000000-0000-4000-8000-000000000077', 'gate-joiner@ci.test'),
  ('c0000000-0000-4000-8000-000000000077', 'gate-viewer@ci.test');

-- One row of the account in each table.
DO $$
DECLARE
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000077';
  v_a uuid;
BEGIN
  SELECT account_id INTO STRICT v_a FROM profiles WHERE user_id = v_user;
  PERFORM set_config('ci.account', v_a::text, true);
  UPDATE accounts SET status = 'active' WHERE id = v_a;

  INSERT INTO account_invitations (id, account_id, token_hash, role, created_by_user_id, expires_at)
  VALUES ('77000000-0000-4000-8000-000000000001', v_a, 'ci-gate-invite', 'agent', v_user, now() + interval '1 day');
  INSERT INTO ai_configs (id, account_id, created_by, provider, model, api_key)
  VALUES ('77000000-0000-4000-8000-000000000002', v_a, v_user, 'openai', 'probe', 'enc');
  INSERT INTO ai_knowledge_documents (id, account_id, created_by, title, content)
  VALUES ('77000000-0000-4000-8000-000000000003', v_a, v_user, 'A', 'A');
  INSERT INTO ai_knowledge_chunks (id, document_id, account_id, content)
  VALUES ('77000000-0000-4000-8000-000000000004', '77000000-0000-4000-8000-000000000003', v_a, 'A');
  INSERT INTO api_keys (id, account_id, created_by, name, key_prefix, key_hash)
  VALUES ('77000000-0000-4000-8000-000000000005', v_a, v_user, 'A', 'ci', 'ci-gate-key');
  INSERT INTO webhook_endpoints (id, account_id, created_by, url, secret)
  VALUES ('77000000-0000-4000-8000-000000000006', v_a, v_user, 'https://ci.example.test', 'enc');
  INSERT INTO whatsapp_config (id, user_id, account_id, phone_number_id, access_token)
  VALUES ('77000000-0000-4000-8000-000000000007', v_user, v_a, '100000000000077', 'enc');
  INSERT INTO contacts (id, user_id, account_id, phone)
  VALUES ('77000000-0000-4000-8000-000000000008', v_user, v_a, '15550000077');
  INSERT INTO tags (id, user_id, account_id, name)
  VALUES ('77000000-0000-4000-8000-000000000009', v_user, v_a, 'A');
  INSERT INTO contact_tags (id, contact_id, tag_id)
  VALUES ('77000000-0000-4000-8000-00000000000a', '77000000-0000-4000-8000-000000000008', '77000000-0000-4000-8000-000000000009');
  INSERT INTO custom_fields (id, user_id, account_id, field_name)
  VALUES ('77000000-0000-4000-8000-00000000000b', v_user, v_a, 'A');
  INSERT INTO contact_custom_values (id, contact_id, custom_field_id, value)
  VALUES ('77000000-0000-4000-8000-00000000000c', '77000000-0000-4000-8000-000000000008', '77000000-0000-4000-8000-00000000000b', 'A');
  INSERT INTO contact_notes (id, contact_id, user_id, account_id, note_text)
  VALUES ('77000000-0000-4000-8000-00000000000d', '77000000-0000-4000-8000-000000000008', v_user, v_a, 'A');
  INSERT INTO conversations (id, user_id, account_id, contact_id)
  VALUES ('77000000-0000-4000-8000-00000000000e', v_user, v_a, '77000000-0000-4000-8000-000000000008');
  INSERT INTO messages (id, conversation_id, sender_type, sender_id, content_text)
  VALUES ('77000000-0000-4000-8000-00000000000f', '77000000-0000-4000-8000-00000000000e', 'agent', v_user, 'A');
  INSERT INTO message_reactions (id, message_id, conversation_id, actor_type, actor_id, emoji)
  VALUES ('77000000-0000-4000-8000-000000000010', '77000000-0000-4000-8000-00000000000f', '77000000-0000-4000-8000-00000000000e', 'agent', v_user, 'A');
  INSERT INTO pending_message_statuses (id, account_id, wamid, status)
  VALUES ('77000000-0000-4000-8000-000000000011', v_a, 'ci-gate-wamid', 'sent');
  INSERT INTO notifications (id, account_id, user_id, type, title)
  VALUES ('77000000-0000-4000-8000-000000000012', v_a, v_user, 'conversation_assigned', 'A');
  INSERT INTO quick_replies (id, account_id, user_id, title, content_text)
  VALUES ('77000000-0000-4000-8000-000000000013', v_a, v_user, 'A', 'A');
  INSERT INTO message_templates (id, user_id, account_id, name, body_text)
  VALUES ('77000000-0000-4000-8000-000000000014', v_user, v_a, 'ci_gate', 'A');
  INSERT INTO pipelines (id, user_id, account_id, name)
  VALUES ('77000000-0000-4000-8000-000000000015', v_user, v_a, 'A');
  INSERT INTO pipeline_stages (id, pipeline_id, name)
  VALUES ('77000000-0000-4000-8000-000000000016', '77000000-0000-4000-8000-000000000015', 'A');
  INSERT INTO deals (id, user_id, account_id, pipeline_id, stage_id, contact_id, title)
  VALUES ('77000000-0000-4000-8000-000000000017', v_user, v_a, '77000000-0000-4000-8000-000000000015',
          '77000000-0000-4000-8000-000000000016', '77000000-0000-4000-8000-000000000008', 'A');
  INSERT INTO broadcasts (id, user_id, account_id, name, template_name)
  VALUES ('77000000-0000-4000-8000-000000000018', v_user, v_a, 'A', 'ci_gate');
  INSERT INTO broadcast_recipients (id, broadcast_id, contact_id)
  VALUES ('77000000-0000-4000-8000-000000000019', '77000000-0000-4000-8000-000000000018', '77000000-0000-4000-8000-000000000008');
  INSERT INTO automations (id, user_id, account_id, name, trigger_type)
  VALUES ('77000000-0000-4000-8000-00000000001a', v_user, v_a, 'A', 'keyword_match');
  INSERT INTO automation_steps (id, automation_id, step_type, position)
  VALUES ('77000000-0000-4000-8000-00000000001b', '77000000-0000-4000-8000-00000000001a', 'send_message', 0);
  INSERT INTO automation_logs (id, automation_id, user_id, account_id, trigger_event, status)
  VALUES ('77000000-0000-4000-8000-00000000001c', '77000000-0000-4000-8000-00000000001a', v_user, v_a, 'A', 'success');
  INSERT INTO automation_pending_executions (id, automation_id, user_id, account_id, next_step_position, run_at)
  VALUES ('77000000-0000-4000-8000-00000000001d', '77000000-0000-4000-8000-00000000001a', v_user, v_a, 0, now() - interval '1 hour');
  INSERT INTO flows (id, user_id, account_id, name, trigger_type)
  VALUES ('77000000-0000-4000-8000-00000000001e', v_user, v_a, 'A', 'keyword');
  INSERT INTO flow_nodes (id, flow_id, node_key, node_type)
  VALUES ('77000000-0000-4000-8000-00000000001f', '77000000-0000-4000-8000-00000000001e', 'start', 'start');
  INSERT INTO flow_runs (id, flow_id, user_id, account_id, contact_id, last_advanced_at)
  VALUES ('77000000-0000-4000-8000-000000000020', '77000000-0000-4000-8000-00000000001e', v_user, v_a,
          '77000000-0000-4000-8000-000000000008', now() - interval '100 days');
  INSERT INTO flow_run_events (id, flow_run_id, event_type)
  VALUES ('77000000-0000-4000-8000-000000000021', '77000000-0000-4000-8000-000000000020', 'started');
  INSERT INTO ai_usage_log (id, account_id, mode, provider, model)
  VALUES ('77000000-0000-4000-8000-000000000022', v_a, 'draft', 'openai', 'probe');
  INSERT INTO member_presence (user_id, account_id) VALUES (v_user, v_a);
END
$$;

CREATE TEMP TABLE ci_gate_tables (
  name text PRIMARY KEY,
  find text NOT NULL,
  changes text
) ON COMMIT DROP;
INSERT INTO ci_gate_tables (name, find, changes)
SELECT t.name, format('id = %L', '77000000-0000-4000-8000-0000000000' || t.suffix), t.changes
FROM (VALUES
  ('account_invitations', '01', NULL),
  ('ai_configs', '02', 'model'),
  ('ai_knowledge_documents', '03', 'title'),
  ('ai_knowledge_chunks', '04', 'content'),
  ('api_keys', '05', 'revoked_at'),
  ('webhook_endpoints', '06', 'url'),
  ('whatsapp_config', '07', 'mirror_inbound_media'),
  ('contacts', '08', 'name'),
  ('tags', '09', 'name'),
  ('contact_tags', '0a', 'created_at'),
  ('custom_fields', '0b', 'field_name'),
  ('contact_custom_values', '0c', 'value'),
  ('contact_notes', '0d', 'note_text'),
  ('conversations', '0e', 'status'),
  ('messages', '0f', 'content_text'),
  ('message_reactions', '10', 'emoji'),
  ('pending_message_statuses', '11', 'status'),
  ('notifications', '12', 'read_at'),
  ('quick_replies', '13', 'title'),
  ('message_templates', '14', 'body_text'),
  ('pipelines', '15', 'name'),
  ('pipeline_stages', '16', 'name'),
  ('deals', '17', 'title'),
  ('broadcasts', '18', 'name'),
  ('broadcast_recipients', '19', 'status'),
  ('automations', '1a', 'name'),
  ('automation_steps', '1b', 'step_config'),
  ('automation_logs', '1c', 'status'),
  ('automation_pending_executions', '1d', 'status'),
  ('flows', '1e', 'name'),
  ('flow_nodes', '1f', 'config'),
  ('flow_runs', '20', 'status'),
  ('flow_run_events', '21', 'node_key'),
  ('ai_usage_log', '22', 'model')
) AS t(name, suffix, changes);
INSERT INTO ci_gate_tables (name, find, changes) VALUES
  ('accounts', format('id = %L', current_setting('ci.account')), 'name'),
  ('profiles', 'user_id = ''a0000000-0000-4000-8000-000000000077''', 'full_name'),
  ('member_presence', 'user_id = ''a0000000-0000-4000-8000-000000000077''', 'status');

-- 2. Every table, every status: what the owner can write and read.
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_owner CONSTANT text := '{"sub":"a0000000-0000-4000-8000-000000000077","role":"authenticated"}';
  -- Writes that stay allowed while not writable: 'safety' until cancelled,
  -- 'always' in every status. Section 5 covers what a cancelled account may
  -- still revoke.
  safety CONSTANT text[] := ARRAY['api_keys UPDATE', 'api_keys DELETE',
    'webhook_endpoints DELETE', 'notifications UPDATE'];
  always CONSTANT text[] := ARRAY['accounts UPDATE', 'profiles UPDATE',
    'account_invitations DELETE'];
  -- Rows that stay readable when cancelled: the account, the caller's own
  -- profile, and for an admin the keys and invitations they may need to
  -- revoke (079).
  kept CONSTANT text[] := ARRAY['accounts', 'profiles', 'api_keys', 'account_invitations'];
  v_status text;
  t record;
  v_rel regclass;
  v_op text;
  v_look text;
  v_before jsonb;
  v_after jsonb;
  v_columns text;
  v_sql text;
  v_count integer;
  v_seen integer;
  v_state text;
  v_message text;
  v_expected boolean;
  v_tried integer := 0;
  v_missing text;
BEGIN
  SELECT string_agg(DISTINCT c.relname, ', ') INTO v_missing
  FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
  WHERE c.relnamespace = 'public'::regnamespace
    AND p.polcmd <> 'r'
    AND NOT EXISTS (SELECT 1 FROM ci_gate_tables l WHERE l.name = c.relname);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'no write gate check for: %', v_missing;
  END IF;

  FOREACH v_status IN ARRAY ARRAY['active', 'trial', 'past_due', 'suspended', 'pending', 'created', 'cancelled'] LOOP
    UPDATE public.accounts SET status = v_status::public.account_status_enum WHERE id = v_account;

    FOR t IN SELECT * FROM ci_gate_tables ORDER BY name LOOP
      v_rel := ('public.' || quote_ident(t.name))::regclass;
      v_look := format('SELECT to_jsonb(r) || jsonb_build_object(''ci_ctid'', r.ctid::text) FROM %s r WHERE %s', v_rel, t.find);
      EXECUTE v_look INTO v_before;
      IF v_before IS NULL THEN
        RAISE EXCEPTION '%: the probe row is missing', t.name;
      END IF;

      -- Read.
      IF has_any_column_privilege('authenticated', v_rel, 'SELECT')
         AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = v_rel AND p.polcmd IN ('r', '*')) THEN
        PERFORM set_config('request.jwt.claims', v_owner, true);
        SET LOCAL ROLE authenticated;
        EXECUTE format('SELECT count(*) FROM %s WHERE %s', v_rel, t.find) INTO v_seen;
        RESET ROLE;
        v_expected := v_status <> 'cancelled' OR t.name = ANY (kept);
        IF (v_seen = 1) IS DISTINCT FROM v_expected THEN
          RAISE EXCEPTION '% (%): the owner sees % rows, expected to see it: %', t.name, v_status, v_seen, v_expected;
        END IF;
      END IF;

      FOREACH v_op IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
        -- Only writes a policy and a grant both allow somebody to make.
        CONTINUE WHEN NOT EXISTS (
          SELECT 1 FROM pg_policy p WHERE p.polrelid = v_rel
            AND p.polcmd::text IN (CASE v_op WHEN 'INSERT' THEN 'a' WHEN 'UPDATE' THEN 'w' ELSE 'd' END, '*'));
        CONTINUE WHEN v_op = 'DELETE' AND NOT has_table_privilege('authenticated', v_rel, 'DELETE');
        CONTINUE WHEN v_op <> 'DELETE' AND NOT has_any_column_privilege('authenticated', v_rel, v_op);

        IF v_op = 'UPDATE' THEN
          v_sql := format('UPDATE %s SET %I = %I WHERE %s', v_rel, t.changes, t.changes, t.find);
        ELSIF v_op = 'DELETE' THEN
          v_sql := format('DELETE FROM %s WHERE %s', v_rel, t.find);
        ELSE
          -- The same row again, after the server has taken it away, so no
          -- unique rule gets in the way.
          SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_columns
          FROM pg_attribute a
          WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
            AND has_column_privilege('authenticated', v_rel, a.attnum, 'INSERT');
          v_sql := format('INSERT INTO %s (%s) SELECT %s FROM jsonb_populate_record(NULL::%s, $1)',
                          v_rel, v_columns, v_columns, v_rel);
        END IF;

        v_state := NULL; v_message := NULL; v_count := 0; v_after := NULL;
        BEGIN
          PERFORM set_config('request.jwt.claims', v_owner, true);
          -- A stage in use cannot be taken away.
          IF v_op <> 'UPDATE' AND t.name = 'pipeline_stages' THEN
            DELETE FROM public.deals WHERE account_id = v_account;
          END IF;
          IF v_op = 'INSERT' THEN
            EXECUTE format('DELETE FROM %s WHERE %s', v_rel, t.find);
          END IF;
          SET LOCAL ROLE authenticated;
          EXECUTE v_sql USING v_before;
          GET DIAGNOSTICS v_count = ROW_COUNT;
          RESET ROLE;
          EXECUTE v_look INTO v_after;
          RAISE SQLSTATE 'CI000';
        EXCEPTION
          WHEN SQLSTATE 'CI000' THEN NULL;
          WHEN OTHERS THEN
            v_state := SQLSTATE;
            v_message := SQLERRM;
        END;

        v_expected := v_status IN ('trial', 'active', 'past_due')
          OR (t.name || ' ' || v_op) = ANY (always)
          OR ((t.name || ' ' || v_op) = ANY (safety) AND v_status <> 'cancelled');

        IF v_expected THEN
          IF v_state IS NOT NULL OR v_count <> 1 THEN
            RAISE EXCEPTION '% (%): the owner''s % should work: % rows, %', t.name, v_status, v_op, v_count, coalesce(v_message, 'no error');
          END IF;
        ELSIF v_state IS NULL THEN
          IF v_count <> 0 OR (v_op <> 'INSERT' AND v_after IS DISTINCT FROM v_before) THEN
            RAISE EXCEPTION '% (%): % got through the write gate', t.name, v_status, v_op;
          END IF;
        ELSIF v_state <> '42501' THEN
          RAISE EXCEPTION '% (%): % failed for another reason than the gate: %', t.name, v_status, v_op, v_message;
        END IF;
        v_tried := v_tried + 1;
      END LOOP;
    END LOOP;
  END LOOP;

  IF v_tried < 300 THEN
    RAISE EXCEPTION 'only % writes were tried; the check has lost its reach', v_tried;
  END IF;
  UPDATE public.accounts SET status = 'active' WHERE id = v_account;
END
$$;

-- 3. Files. Uploads, changes and deletes need a writable account; a cancelled
-- one cannot read its files. The caller's own avatar can always be read and
-- removed.
DO $$
DECLARE
  v_user CONSTANT text := 'a0000000-0000-4000-8000-000000000077';
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_status text;
  v_writable boolean;
  f record;
  v_op text;
  v_count integer;
  v_state text;
  v_message text;
  v_expected boolean;
BEGIN
  PERFORM set_config('storage.allow_delete_query', 'true', true);
  FOREACH v_status IN ARRAY ARRAY['active', 'trial', 'past_due', 'suspended', 'pending', 'created', 'cancelled'] LOOP
    UPDATE public.accounts SET status = v_status::public.account_status_enum WHERE id = v_account;
    v_writable := v_status IN ('trial', 'active', 'past_due');

    FOR f IN SELECT * FROM (VALUES
      ('chat-media', 'account-' || v_account::text),
      ('flow-media', 'account-' || v_account::text),
      ('flow-media', v_user),
      ('avatars', v_user)
    ) AS x(bucket, folder) LOOP
      FOREACH v_op IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
        v_state := NULL; v_message := NULL; v_count := 0;
        BEGIN
          IF v_op <> 'INSERT' THEN
            -- With a size, as the storage service writes it: without one the
            -- account's total is unknown and nothing more may be written (084).
            INSERT INTO storage.objects (bucket_id, name, metadata)
            VALUES (f.bucket, f.folder || '/gate.png', '{"size":1}');
          END IF;
          PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
          SET LOCAL ROLE authenticated;
          IF v_op = 'SELECT' THEN
            SELECT count(*) INTO v_count FROM storage.objects WHERE bucket_id = f.bucket AND name = f.folder || '/gate.png';
          ELSIF v_op = 'INSERT' THEN
            INSERT INTO storage.objects (bucket_id, name) VALUES (f.bucket, f.folder || '/gate.png');
            GET DIAGNOSTICS v_count = ROW_COUNT;
          ELSIF v_op = 'UPDATE' THEN
            UPDATE storage.objects SET metadata = '{"probe":true}' WHERE bucket_id = f.bucket AND name = f.folder || '/gate.png';
            GET DIAGNOSTICS v_count = ROW_COUNT;
          ELSE
            DELETE FROM storage.objects WHERE bucket_id = f.bucket AND name = f.folder || '/gate.png';
            GET DIAGNOSTICS v_count = ROW_COUNT;
          END IF;
          RESET ROLE;
          RAISE SQLSTATE 'CI000';
        EXCEPTION
          WHEN SQLSTATE 'CI000' THEN NULL;
          WHEN OTHERS THEN
            v_state := SQLSTATE;
            v_message := SQLERRM;
        END;

        v_expected := CASE
          -- Nothing is written to a person's own folder in flow-media (084):
          -- it counts towards no account. Old files stay readable.
          WHEN f.bucket = 'flow-media' AND f.folder = v_user AND v_op IN ('INSERT', 'UPDATE') THEN false
          WHEN f.bucket = 'avatars' THEN v_op IN ('SELECT', 'DELETE') OR v_writable
          WHEN v_op = 'SELECT' THEN v_status <> 'cancelled'
          ELSE v_writable
        END;
        IF v_state IS NOT NULL AND v_state <> '42501' THEN
          RAISE EXCEPTION 'storage % % (%): failed for another reason than the gate: %', f.bucket, v_op, v_status, v_message;
        END IF;
        IF (v_state IS NULL AND v_count = 1) IS DISTINCT FROM v_expected THEN
          RAISE EXCEPTION 'storage % % in % (%): expected allowed = %', f.bucket, v_op, f.folder, v_status, v_expected;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  UPDATE public.accounts SET status = 'active' WHERE id = v_account;
END
$$;

-- 4. Functions, timers and the caller's role.
CREATE FUNCTION pg_temp.act_as(p_user text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true),
         set_config('role', 'authenticated', true);
$$;
-- New functions start closed, and the next caller may already be a member.
GRANT EXECUTE ON FUNCTION pg_temp.act_as(text) TO authenticated;

-- The viewer joins while the account is writable, and like a redeemed invite
-- leaves no account of their own behind.
UPDATE public.profiles
SET account_id = current_setting('ci.account')::uuid, account_role = 'viewer'
WHERE user_id = 'c0000000-0000-4000-8000-000000000077';
DELETE FROM public.accounts WHERE owner_user_id = 'c0000000-0000-4000-8000-000000000077';

DO $$
DECLARE
  v_owner CONSTANT text := 'a0000000-0000-4000-8000-000000000077';
  v_joiner CONSTANT text := 'b0000000-0000-4000-8000-000000000077';
  v_viewer CONSTANT text := 'c0000000-0000-4000-8000-000000000077';
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_flow CONSTANT uuid := '77000000-0000-4000-8000-00000000001e';
  v_broadcast CONSTANT uuid := '77000000-0000-4000-8000-000000000018';
  v_lease timestamptz;
  v_count integer;
BEGIN
  -- A viewer of a writable account still may not write.
  PERFORM pg_temp.act_as(v_viewer);
  IF public.can_write_account(v_account, 'agent') OR NOT public.can_write_account(v_account) THEN
    RAISE EXCEPTION 'can_write_account lost the role it was asked for';
  END IF;
  BEGIN
    INSERT INTO public.contacts (user_id, account_id, phone) VALUES (v_viewer::uuid, v_account, '15550000078');
    RAISE EXCEPTION 'a viewer created a contact';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- An outsider, and an account that does not exist.
  PERFORM pg_temp.act_as(v_joiner);
  IF public.can_write_account(v_account) OR public.can_write_account(gen_random_uuid())
     OR public.is_account_member_any_state(v_account) OR public.my_account_is_writable() THEN
    RAISE EXCEPTION 'an outsider or a pending user counts as writable';
  END IF;
  IF NOT public.my_account_is_readable() THEN
    RAISE EXCEPTION 'a pending user cannot read their own account';
  END IF;
  RESET ROLE;

  UPDATE public.accounts SET status = 'suspended' WHERE id = v_account;

  PERFORM pg_temp.act_as(v_joiner);
  BEGIN
    PERFORM public.redeem_invitation('ci-gate-invite');
    RAISE EXCEPTION 'an invitation into a suspended account was redeemed';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'account_not_writable' THEN RAISE; END IF;
  END;

  PERFORM pg_temp.act_as(v_owner);
  IF public.my_account_is_writable() OR NOT public.my_account_is_readable() THEN
    RAISE EXCEPTION 'a suspended account must be readable and not writable';
  END IF;
  BEGIN
    PERFORM public.set_member_role(v_viewer::uuid, 'agent');
    RAISE EXCEPTION 'a role was changed in a suspended account';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'account_not_writable' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.replace_flow_graph(v_flow, '[]'::jsonb, '{"name":"changed"}'::jsonb);
    RAISE EXCEPTION 'a flow was replaced in a suspended account';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'account_not_writable' THEN RAISE; END IF;
  END;
  IF public.acquire_broadcast_delivery_lease(v_broadcast) IS NOT NULL THEN
    RAISE EXCEPTION 'a broadcast delivery lease was taken in a suspended account';
  END IF;
  PERFORM public.dashboard_overview(30, 'UTC');
  RESET ROLE;

  IF (SELECT count(*) FROM public.claimable_automation_executions(now(), 500, 500) WHERE account_id = v_account) <> 0 THEN
    RAISE EXCEPTION 'a suspended account''s automation wait can be claimed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.list_timed_out_flow_runs(now(), 100000)
             WHERE id = '77000000-0000-4000-8000-000000000020') THEN
    RAISE EXCEPTION 'a suspended account''s flow run is listed as timed out';
  END IF;

  -- A lease already held cannot be renewed.
  UPDATE public.accounts SET status = 'active' WHERE id = v_account;
  IF (SELECT count(*) FROM public.claimable_automation_executions(now(), 500, 500) WHERE account_id = v_account) <> 1
     OR NOT EXISTS (SELECT 1 FROM public.list_timed_out_flow_runs(now(), 100000)
                    WHERE id = '77000000-0000-4000-8000-000000000020') THEN
    RAISE EXCEPTION 'an active account''s timers are not listed';
  END IF;
  PERFORM pg_temp.act_as(v_owner);
  v_lease := public.acquire_broadcast_delivery_lease(v_broadcast);
  IF v_lease IS NULL THEN
    RAISE EXCEPTION 'an active account could not take a delivery lease';
  END IF;
  RESET ROLE;
  UPDATE public.accounts SET status = 'suspended' WHERE id = v_account;
  PERFORM pg_temp.act_as(v_owner);
  IF public.renew_broadcast_delivery_lease(v_broadcast, v_lease) IS NOT NULL THEN
    RAISE EXCEPTION 'a delivery lease was renewed in a suspended account';
  END IF;

  -- Safety actions stay open.
  PERFORM public.transfer_account_ownership(v_viewer::uuid);
  PERFORM pg_temp.act_as(v_viewer);
  PERFORM public.remove_account_member(v_owner::uuid);
  RESET ROLE;
  UPDATE public.profiles SET account_id = v_account, account_role = 'agent' WHERE user_id = v_joiner::uuid;
  DELETE FROM public.accounts WHERE owner_user_id = v_joiner::uuid;
  PERFORM pg_temp.act_as(v_joiner);
  PERFORM public.leave_account();

  -- Cancelled: the dashboard numbers are refused too.
  RESET ROLE;
  UPDATE public.accounts SET status = 'cancelled' WHERE id = v_account;
  PERFORM pg_temp.act_as(v_viewer);
  BEGIN
    PERFORM public.dashboard_overview(30, 'UTC');
    RAISE EXCEPTION 'a cancelled account got its dashboard';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'account_cancelled' THEN RAISE; END IF;
  END;
  IF public.my_account_is_readable() OR public.is_account_member(v_account)
     OR NOT public.is_account_member_any_state(v_account) THEN
    RAISE EXCEPTION 'a cancelled account has the wrong membership answers';
  END IF;
  RESET ROLE;
  RAISE NOTICE 'write gate checks passed';
END
$$;

ROLLBACK;

-- 5. A cancelled account's admin can still revoke an API key and delete an
-- invitation (079). Nobody else can, and nothing more than that.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000079', 'safety-owner@ci.test'),
  ('b0000000-0000-4000-8000-000000000079', 'safety-agent@ci.test'),
  ('c0000000-0000-4000-8000-000000000079', 'safety-outsider@ci.test');

CREATE FUNCTION pg_temp.act_as(p_user text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true),
         set_config('role', 'authenticated', true);
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(text) TO authenticated;

DO $$
DECLARE
  v_owner CONSTANT text := 'a0000000-0000-4000-8000-000000000079';
  v_agent CONSTANT text := 'b0000000-0000-4000-8000-000000000079';
  v_outsider CONSTANT text := 'c0000000-0000-4000-8000-000000000079';
  v_key CONSTANT uuid := '79000000-0000-4000-8000-000000000001';
  v_stopped CONSTANT uuid := '79000000-0000-4000-8000-000000000002';
  v_invite CONSTANT uuid := '79000000-0000-4000-8000-000000000003';
  v_account uuid;
  v_count integer;
  v_seen integer;
  v_user text;
  v_change text;
BEGIN
  SELECT account_id INTO STRICT v_account FROM profiles WHERE user_id = v_owner::uuid;
  UPDATE accounts SET status = 'active' WHERE owner_user_id IN (v_owner::uuid, v_outsider::uuid);
  INSERT INTO api_keys (id, account_id, created_by, name, key_prefix, key_hash, revoked_at) VALUES
    (v_key, v_account, v_owner::uuid, 'live', 'ci', 'ci-safety-live', NULL),
    (v_stopped, v_account, v_owner::uuid, 'stopped', 'ci', 'ci-safety-stopped', now());
  INSERT INTO account_invitations (id, account_id, token_hash, role, created_by_user_id, expires_at)
  VALUES (v_invite, v_account, 'ci-safety-invite', 'agent', v_owner::uuid, now() + interval '1 day');
  UPDATE profiles SET account_id = v_account, account_role = 'agent' WHERE user_id = v_agent::uuid;
  UPDATE accounts SET status = 'cancelled' WHERE id = v_account;

  -- A member below admin, and an admin of another account.
  FOREACH v_user IN ARRAY ARRAY[v_agent, v_outsider] LOOP
    PERFORM pg_temp.act_as(v_user);
    SELECT (SELECT count(*) FROM public.api_keys WHERE account_id = v_account)
         + (SELECT count(id) FROM public.account_invitations WHERE account_id = v_account)
      INTO v_seen;
    UPDATE public.api_keys SET revoked_at = now() WHERE id = v_key;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_seen <> 0 OR v_count <> 0 THEN
      RAISE EXCEPTION 'cancelled: % saw % rows and revoked % keys', v_user, v_seen, v_count;
    END IF;
    DELETE FROM public.account_invitations WHERE id = v_invite;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'cancelled: % deleted an invitation', v_user;
    END IF;
    RESET ROLE;
  END LOOP;

  -- The admin: nothing but revoking and deleting. Each of these is refused,
  -- or finds no row.
  PERFORM pg_temp.act_as(v_owner);
  FOREACH v_change IN ARRAY ARRAY[
    format('UPDATE public.api_keys SET revoked_at = NULL WHERE id = %L', v_key),
    format('UPDATE public.api_keys SET revoked_at = NULL WHERE id = %L', v_stopped),
    format('UPDATE public.api_keys SET name = ''changed'' WHERE id = %L', v_key)
  ] LOOP
    BEGIN
      EXECUTE v_change;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      IF v_count <> 0 THEN
        RAISE EXCEPTION 'cancelled: this should be refused: %', v_change;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  DELETE FROM public.api_keys WHERE id = v_key;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'cancelled: a key was deleted';
  END IF;
  BEGIN
    INSERT INTO public.api_keys (account_id, created_by, name, key_prefix, key_hash)
    VALUES (v_account, v_owner::uuid, 'new', 'ci', 'ci-safety-new');
    RAISE EXCEPTION 'cancelled: a key was created';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- As the routes do it, asking for the row back.
  WITH done AS (
    UPDATE public.api_keys SET revoked_at = now()
    WHERE id = v_key AND account_id = v_account AND revoked_at IS NULL
    RETURNING id
  )
  SELECT count(*) INTO v_count FROM done;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'cancelled: the admin could not revoke an API key';
  END IF;
  DELETE FROM public.account_invitations WHERE id = v_invite;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'cancelled: the admin could not delete an invitation';
  END IF;
  RESET ROLE;
  RAISE NOTICE 'cancelled safety action checks passed';
END
$$;

ROLLBACK;
