BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'owner-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000002', 'owner-b@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_b FROM profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000002';
  IF v_a IS NULL OR v_b IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create the two accounts';
  END IF;
  PERFORM set_config('ci.account_a', v_a::text, true);
  PERFORM set_config('ci.account_b', v_b::text, true);
  UPDATE accounts SET status = 'active' WHERE id IN (v_a, v_b);

  INSERT INTO contacts (id, user_id, account_id, phone)
  VALUES ('c0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', v_a, '15550000001'),
         ('c0000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000002', v_b, '15550000002');
  INSERT INTO conversations (id, user_id, account_id, contact_id)
  VALUES ('d0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', v_a, 'c0000000-0000-4000-8000-00000000000a');
  INSERT INTO messages (id, conversation_id, sender_type, content_text)
  VALUES ('e0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a', 'customer', 'original');
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token)
  VALUES ('a0000000-0000-4000-8000-000000000001', v_a, '100000000000001', 'enc');
  INSERT INTO pipelines (id, user_id, account_id, name)
  VALUES ('f0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', v_a, 'A pipeline'),
         ('f0000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000002', v_b, 'B pipeline');
  INSERT INTO pipeline_stages (id, pipeline_id, name)
  VALUES ('f1000000-0000-4000-8000-00000000000a', 'f0000000-0000-4000-8000-00000000000a', 'A stage'),
         ('f1000000-0000-4000-8000-00000000000b', 'f0000000-0000-4000-8000-00000000000b', 'B stage');

  ALTER TABLE deals DISABLE TRIGGER deals_enforce_pipeline_account;
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, status)
  VALUES ('b0000000-0000-4000-8000-000000000002', v_b, 'f0000000-0000-4000-8000-00000000000a',
          'f1000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000b', 'planted', 999999, 'open');
  ALTER TABLE deals ENABLE TRIGGER deals_enforce_pipeline_account;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_count INTEGER;
  v_pipeline JSONB;
BEGIN
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_text)
  VALUES ('d0000000-0000-4000-8000-00000000000a', 'agent', 'a0000000-0000-4000-8000-000000000001', 'own reply');

  BEGIN
    INSERT INTO messages (conversation_id, sender_type, content_text)
    VALUES ('d0000000-0000-4000-8000-00000000000a', 'customer', 'forged');
    RAISE EXCEPTION 'an agent inserted a customer message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO messages (conversation_id, sender_type, sender_id, content_text)
    VALUES ('d0000000-0000-4000-8000-00000000000a', 'agent', 'b0000000-0000-4000-8000-000000000002', 'impersonated');
    RAISE EXCEPTION 'an agent inserted a message as another user';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE messages SET content_text = 'rewritten' WHERE id = 'e0000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'an agent rewrote a customer message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM messages WHERE id = 'e0000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'an agent deleted a customer message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  UPDATE whatsapp_config SET mirror_inbound_media = true WHERE account_id = current_setting('ci.account_a')::uuid;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'an admin could not change the media retention setting';
  END IF;

  BEGIN
    UPDATE whatsapp_config SET phone_number_id = '100000000000002' WHERE account_id = current_setting('ci.account_a')::uuid;
    RAISE EXCEPTION 'an admin changed phone_number_id without Meta verification';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token)
    VALUES ('a0000000-0000-4000-8000-000000000001', current_setting('ci.account_a')::uuid, '100000000000003', 'x');
    RAISE EXCEPTION 'an admin inserted a whatsapp_config row directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  v_pipeline := public.dashboard_overview(30, 'UTC') -> 'pipeline';
  IF (SELECT (s ->> 'dealCount')::int FROM jsonb_array_elements(v_pipeline -> 'stages') s
      WHERE s ->> 'id' = 'f1000000-0000-4000-8000-00000000000a') <> 0 THEN
    RAISE EXCEPTION 'another account''s deal was counted on this account''s dashboard';
  END IF;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

DO $$
BEGIN
  BEGIN
    INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, status)
    VALUES ('b0000000-0000-4000-8000-000000000002', current_setting('ci.account_b')::uuid,
            'f0000000-0000-4000-8000-00000000000a', 'f1000000-0000-4000-8000-00000000000a',
            'c0000000-0000-4000-8000-00000000000b', 'cross-tenant', 1, 'open');
    RAISE EXCEPTION 'a deal was created on another account''s pipeline';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, status)
  VALUES ('b0000000-0000-4000-8000-000000000002', current_setting('ci.account_b')::uuid,
          'f0000000-0000-4000-8000-00000000000b', 'f1000000-0000-4000-8000-00000000000b',
          'c0000000-0000-4000-8000-00000000000b', 'own deal', 1, 'open');

  BEGIN
    UPDATE deals SET stage_id = 'f1000000-0000-4000-8000-00000000000a', pipeline_id = 'f0000000-0000-4000-8000-00000000000a'
    WHERE title = 'own deal';
    RAISE EXCEPTION 'a deal was moved onto another account''s stage';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE NOTICE 'tenant write checks passed';
END;
$$;

ROLLBACK;

-- Every table with business data: business B's owner cannot read, change,
-- delete or add rows of business A. A new table must be added to the list
-- below, or to the skip list with a reason.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000066', 'tables-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000066', 'tables-b@ci.test');

-- One row of business A in each table. The signup trigger made the account and profile.
DO $$
DECLARE
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000066';
  v_a uuid;
BEGIN
  SELECT account_id INTO STRICT v_a FROM profiles WHERE user_id = v_user;
  PERFORM set_config('ci.account_a', v_a::text, true);
  -- Both writable, so only the business boundary can refuse B.
  UPDATE accounts SET status = 'active'
  WHERE owner_user_id IN (v_user, 'b0000000-0000-4000-8000-000000000066');

  INSERT INTO account_invitations (id, account_id, token_hash, role, created_by_user_id, expires_at)
  VALUES ('66000000-0000-4000-8000-000000000001', v_a, 'ci-tables-invite', 'agent', v_user, now() + interval '1 day');
  INSERT INTO ai_configs (id, account_id, created_by, provider, model, api_key)
  VALUES ('66000000-0000-4000-8000-000000000002', v_a, v_user, 'openai', 'probe', 'enc');
  INSERT INTO ai_knowledge_documents (id, account_id, created_by, title, content)
  VALUES ('66000000-0000-4000-8000-000000000003', v_a, v_user, 'A', 'A');
  INSERT INTO ai_knowledge_chunks (id, document_id, account_id, content)
  VALUES ('66000000-0000-4000-8000-000000000004', '66000000-0000-4000-8000-000000000003', v_a, 'A');
  INSERT INTO api_keys (id, account_id, created_by, name, key_prefix, key_hash)
  VALUES ('66000000-0000-4000-8000-000000000005', v_a, v_user, 'A', 'ci', 'ci-tables-key');
  INSERT INTO webhook_endpoints (id, account_id, created_by, url, secret)
  VALUES ('66000000-0000-4000-8000-000000000006', v_a, v_user, 'https://ci.example.test', 'enc');
  INSERT INTO whatsapp_config (id, user_id, account_id, phone_number_id, access_token)
  VALUES ('66000000-0000-4000-8000-000000000007', v_user, v_a, '100000000000066', 'enc');
  INSERT INTO contacts (id, user_id, account_id, phone)
  VALUES ('66000000-0000-4000-8000-000000000008', v_user, v_a, '15550000066');
  INSERT INTO tags (id, user_id, account_id, name)
  VALUES ('66000000-0000-4000-8000-000000000009', v_user, v_a, 'A');
  INSERT INTO contact_tags (id, contact_id, tag_id)
  VALUES ('66000000-0000-4000-8000-00000000000a', '66000000-0000-4000-8000-000000000008', '66000000-0000-4000-8000-000000000009');
  INSERT INTO custom_fields (id, user_id, account_id, field_name)
  VALUES ('66000000-0000-4000-8000-00000000000b', v_user, v_a, 'A');
  INSERT INTO contact_custom_values (id, contact_id, custom_field_id, value)
  VALUES ('66000000-0000-4000-8000-00000000000c', '66000000-0000-4000-8000-000000000008', '66000000-0000-4000-8000-00000000000b', 'A');
  INSERT INTO contact_notes (id, contact_id, user_id, account_id, note_text)
  VALUES ('66000000-0000-4000-8000-00000000000d', '66000000-0000-4000-8000-000000000008', v_user, v_a, 'A');
  INSERT INTO conversations (id, user_id, account_id, contact_id)
  VALUES ('66000000-0000-4000-8000-00000000000e', v_user, v_a, '66000000-0000-4000-8000-000000000008');
  INSERT INTO messages (id, conversation_id, sender_type, sender_id, content_text)
  VALUES ('66000000-0000-4000-8000-00000000000f', '66000000-0000-4000-8000-00000000000e', 'agent', v_user, 'A');
  INSERT INTO message_reactions (id, message_id, conversation_id, actor_type, actor_id, emoji)
  VALUES ('66000000-0000-4000-8000-000000000010', '66000000-0000-4000-8000-00000000000f', '66000000-0000-4000-8000-00000000000e', 'agent', v_user, 'A');
  INSERT INTO pending_message_statuses (id, account_id, wamid, status)
  VALUES ('66000000-0000-4000-8000-000000000011', v_a, 'ci-tables-wamid', 'sent');
  INSERT INTO notifications (id, account_id, user_id, type, title)
  VALUES ('66000000-0000-4000-8000-000000000012', v_a, v_user, 'conversation_assigned', 'A');
  INSERT INTO quick_replies (id, account_id, user_id, title, content_text)
  VALUES ('66000000-0000-4000-8000-000000000013', v_a, v_user, 'A', 'A');
  INSERT INTO message_templates (id, user_id, account_id, name, body_text)
  VALUES ('66000000-0000-4000-8000-000000000014', v_user, v_a, 'ci_tables', 'A');
  INSERT INTO pipelines (id, user_id, account_id, name)
  VALUES ('66000000-0000-4000-8000-000000000015', v_user, v_a, 'A');
  INSERT INTO pipeline_stages (id, pipeline_id, name)
  VALUES ('66000000-0000-4000-8000-000000000016', '66000000-0000-4000-8000-000000000015', 'A');
  INSERT INTO deals (id, user_id, account_id, pipeline_id, stage_id, contact_id, title)
  VALUES ('66000000-0000-4000-8000-000000000017', v_user, v_a, '66000000-0000-4000-8000-000000000015',
          '66000000-0000-4000-8000-000000000016', '66000000-0000-4000-8000-000000000008', 'A');
  INSERT INTO broadcasts (id, user_id, account_id, name, template_name)
  VALUES ('66000000-0000-4000-8000-000000000018', v_user, v_a, 'A', 'ci_tables');
  INSERT INTO broadcast_recipients (id, broadcast_id, contact_id)
  VALUES ('66000000-0000-4000-8000-000000000019', '66000000-0000-4000-8000-000000000018', '66000000-0000-4000-8000-000000000008');
  INSERT INTO automations (id, user_id, account_id, name, trigger_type)
  VALUES ('66000000-0000-4000-8000-00000000001a', v_user, v_a, 'A', 'keyword_match');
  INSERT INTO automation_steps (id, automation_id, step_type, position)
  VALUES ('66000000-0000-4000-8000-00000000001b', '66000000-0000-4000-8000-00000000001a', 'send_message', 0);
  INSERT INTO automation_logs (id, automation_id, user_id, account_id, trigger_event, status)
  VALUES ('66000000-0000-4000-8000-00000000001c', '66000000-0000-4000-8000-00000000001a', v_user, v_a, 'A', 'success');
  INSERT INTO automation_pending_executions (id, automation_id, user_id, account_id, next_step_position, run_at)
  VALUES ('66000000-0000-4000-8000-00000000001d', '66000000-0000-4000-8000-00000000001a', v_user, v_a, 0, now());
  INSERT INTO flows (id, user_id, account_id, name, trigger_type)
  VALUES ('66000000-0000-4000-8000-00000000001e', v_user, v_a, 'A', 'keyword');
  INSERT INTO flow_nodes (id, flow_id, node_key, node_type)
  VALUES ('66000000-0000-4000-8000-00000000001f', '66000000-0000-4000-8000-00000000001e', 'start', 'start');
  INSERT INTO flow_runs (id, flow_id, user_id, account_id, contact_id)
  VALUES ('66000000-0000-4000-8000-000000000020', '66000000-0000-4000-8000-00000000001e', v_user, v_a, '66000000-0000-4000-8000-000000000008');
  INSERT INTO flow_run_events (id, flow_run_id, event_type)
  VALUES ('66000000-0000-4000-8000-000000000021', '66000000-0000-4000-8000-000000000020', 'started');
  INSERT INTO ai_usage_log (id, account_id, mode, provider, model)
  VALUES ('66000000-0000-4000-8000-000000000022', v_a, 'draft', 'openai', 'probe');
  INSERT INTO member_presence (user_id, account_id)
  VALUES (v_user, v_a);
  -- The usage row came with the account.
  INSERT INTO usage_counters (account_id, metric, period_start, value)
  VALUES (v_a, 'broadcast_recipients', DATE '2000-01-01', 1);
  INSERT INTO contact_opt_outs (account_id, phone_normalized, source)
  VALUES (v_a, '15550066999', 'manual');
  INSERT INTO contact_opt_out_user_ids (account_id, wa_user_id, source)
  VALUES (v_a, 'US.66000000000000000001', 'manual');
  INSERT INTO jobs (account_id, kind, dedupe_key)
  VALUES (v_a, 'ci.probe', 'ci-probe-66');
END
$$;

-- The list: each table, how to find A's row, a column to try to change, and
-- the message that refuses B's insert.
CREATE TEMP TABLE ci_tenant_tables (
  name text PRIMARY KEY,
  find text NOT NULL,
  changes text NOT NULL,
  refusal text NOT NULL DEFAULT 'new row violates row-level security%'
) ON COMMIT DROP;
INSERT INTO ci_tenant_tables (name, find, changes)
SELECT t.name, format('id = %L', '66000000-0000-4000-8000-0000000000' || t.suffix), t.changes
FROM (VALUES
  ('account_invitations', '01', 'label'),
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
INSERT INTO ci_tenant_tables (name, find, changes) VALUES
  ('accounts', format('id = %L', current_setting('ci.account_a')), 'name'),
  ('profiles', 'user_id = ''a0000000-0000-4000-8000-000000000066''', 'full_name'),
  ('member_presence', 'user_id = ''a0000000-0000-4000-8000-000000000066''', 'status'),
  ('account_usage', format('account_id = %L', current_setting('ci.account_a')), 'contacts_count'),
  ('usage_counters', format('account_id = %L', current_setting('ci.account_a')), 'value'),
  ('contact_opt_outs', format('account_id = %L', current_setting('ci.account_a')), 'source'),
  ('contact_opt_out_user_ids', format('account_id = %L', current_setting('ci.account_a')), 'source'),
  ('jobs', 'dedupe_key = ''ci-probe-66''', 'status');

-- These two have a trigger that refuses the insert before row-level security
-- is asked, so their insert policy is not reached here.
UPDATE ci_tenant_tables SET refusal = 'an invitation must be created by an owner or admin%'
WHERE name = 'account_invitations';
UPDATE ci_tenant_tables SET refusal = 'profiles are created by the signup trigger%'
WHERE name = 'profiles';

DO $$
DECLARE
  -- Tables with no business data: {"table_name": "reason"}.
  skipped CONSTANT jsonb := '{
    "plans": "the price list, the same for every business",
    "platform_audit_log": "server only; account-columns-checks.sql proves browsers hold nothing on it",
    "platform_admins": "server only, no business data; platform-admin-checks.sql proves browsers hold nothing",
    "platform_settings": "server only, one row for the whole service; platform-admin-checks.sql proves browsers hold nothing",
    "worker_heartbeats": "server only, no business data; jobs-checks.sql proves browsers hold nothing"
  }';
  v_a_user CONSTANT text := 'a0000000-0000-4000-8000-000000000066';
  v_b_user CONSTANT text := 'b0000000-0000-4000-8000-000000000066';
  v_as_a CONSTANT text := '{"sub":"a0000000-0000-4000-8000-000000000066","role":"authenticated"}';
  v_as_b CONSTANT text := '{"sub":"b0000000-0000-4000-8000-000000000066","role":"authenticated"}';
  t record;
  v_rel regclass;
  v_look text;
  v_before jsonb;
  v_after jsonb;
  v_row jsonb;
  v_columns text;
  v_sql text;
  v_op text;
  v_count integer;
  v_allowed boolean;
  v_state text;
  v_message text;
  v_missing text;
BEGIN
  -- Without this every case below would pass for a user who can do nothing.
  PERFORM set_config('request.jwt.claims', v_as_b, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_count FROM public.accounts
  WHERE owner_user_id = v_b_user::uuid AND public.is_account_member(id, 'owner');
  RESET ROLE;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'business B''s owner is not signed in as an owner';
  END IF;

  FOR t IN SELECT * FROM ci_tenant_tables ORDER BY name LOOP
    v_rel := ('public.' || quote_ident(t.name))::regclass;
    -- ctid changes whenever a row is written, even with the same values.
    v_look := format('SELECT to_jsonb(r) || jsonb_build_object(''ci_ctid'', r.ctid::text) FROM %s r WHERE %s', v_rel, t.find);

    EXECUTE format('SELECT count(*) FROM %s WHERE %s', v_rel, t.find) INTO v_count;
    IF v_count <> 1 THEN
      RAISE EXCEPTION '%: business A''s row exists % times, not once', t.name, v_count;
    END IF;
    EXECUTE v_look INTO v_before;

    -- 1. Read. The owner of the row must see it, or B seeing nothing proves nothing.
    IF has_any_column_privilege('authenticated', v_rel, 'SELECT') THEN
      PERFORM set_config('request.jwt.claims', v_as_a, true);
      SET LOCAL ROLE authenticated;
      EXECUTE format('SELECT count(*) FROM %s WHERE %s', v_rel, t.find) INTO v_count;
      RESET ROLE;
      -- With no policy for reading, row-level security hides the row from everyone.
      IF v_count <> 1 AND EXISTS (
        SELECT 1 FROM pg_policy p WHERE p.polrelid = v_rel AND p.polcmd IN ('r', '*')
      ) THEN
        RAISE EXCEPTION '%: business A cannot read its own row', t.name;
      END IF;
      PERFORM set_config('request.jwt.claims', v_as_b, true);
      SET LOCAL ROLE authenticated;
      EXECUTE format('SELECT count(*) FROM %s WHERE %s', v_rel, t.find) INTO v_count;
      RESET ROLE;
      IF v_count <> 0 THEN
        RAISE EXCEPTION '%: another business can READ this row', t.name;
      END IF;
    ELSE
      PERFORM set_config('request.jwt.claims', v_as_b, true);
      BEGIN
        SET LOCAL ROLE authenticated;
        EXECUTE format('SELECT count(*) FROM %s', v_rel) INTO v_count;
        RAISE EXCEPTION '%: a table with no read grant was read', t.name;
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
    END IF;

    PERFORM set_config('request.jwt.claims', v_as_b, true);

    -- 2 to 4. Change, delete, add. Each attempt is undone.
    FOREACH v_op IN ARRAY ARRAY['UPDATE', 'DELETE', 'INSERT'] LOOP
      IF v_op = 'UPDATE' THEN
        v_allowed := has_any_column_privilege('authenticated', v_rel, 'UPDATE');
        IF v_allowed AND NOT has_column_privilege('authenticated', v_rel, t.changes, 'UPDATE') THEN
          RAISE EXCEPTION '%: list a column that members may update, not %', t.name, t.changes;
        END IF;
        -- No WHERE and no column read, so only the UPDATE policy limits the rows.
        v_sql := format('UPDATE %s SET %I = (jsonb_populate_record(NULL::%s, $1)).%I',
                        v_rel, t.changes, v_rel, t.changes);
        v_row := v_before;
      ELSIF v_op = 'DELETE' THEN
        v_allowed := has_table_privilege('authenticated', v_rel, 'DELETE');
        v_sql := format('DELETE FROM %s', v_rel);
      ELSE
        v_allowed := has_any_column_privilege('authenticated', v_rel, 'INSERT');
        -- A copy of A's row, made by B, so only the business boundary can refuse it.
        v_row := replace((v_before - 'ci_ctid')::text, v_a_user, v_b_user)::jsonb;
        IF v_row ? 'id' THEN
          v_row := v_row || jsonb_build_object('id', gen_random_uuid());
        END IF;
        SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_columns
        FROM pg_attribute a
        -- An always-identity column cannot be named, and that error would hide the refusal.
        WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
          AND a.attidentity <> 'a'
          AND (NOT v_allowed OR has_column_privilege('authenticated', v_rel, a.attnum, 'INSERT'));
        v_sql := format('INSERT INTO %s (%s) SELECT %s FROM jsonb_populate_record(NULL::%s, $1)',
                        v_rel, v_columns, v_columns, v_rel);
      END IF;

      v_state := NULL;
      v_message := NULL;
      BEGIN
        SET LOCAL ROLE authenticated;
        EXECUTE v_sql USING v_row;
        RESET ROLE;
        EXECUTE v_look INTO v_after;
        RAISE SQLSTATE 'CI000';
      EXCEPTION
        WHEN SQLSTATE 'CI000' THEN NULL;
        WHEN OTHERS THEN
          v_state := SQLSTATE;
          v_message := SQLERRM;
      END;

      IF NOT v_allowed THEN
        IF v_state IS DISTINCT FROM '42501' OR v_message NOT LIKE 'permission denied%' THEN
          RAISE EXCEPTION '%: % has no grant but was not refused: %', t.name, v_op, coalesce(v_message, 'it ran');
        END IF;
      ELSIF v_op = 'INSERT' THEN
        IF v_state IS DISTINCT FROM '42501' OR v_message NOT LIKE t.refusal THEN
          RAISE EXCEPTION '%: another business can INSERT into this account: %',
            t.name, coalesce(v_message, 'the row was added');
        END IF;
      ELSIF v_state IS NOT NULL THEN
        RAISE EXCEPTION '%: % by another business did not leave the row alone: %', t.name, v_op, v_message;
      ELSIF v_after IS DISTINCT FROM v_before THEN
        RAISE EXCEPTION '%: another business can % this row', t.name, v_op;
      END IF;
    END LOOP;

    EXECUTE v_look INTO v_after;
    IF v_after IS DISTINCT FROM v_before THEN
      RAISE EXCEPTION '%: business A''s row changed', t.name;
    END IF;
  END LOOP;

  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO v_missing
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND NOT skipped ? c.relname::text
    AND NOT EXISTS (SELECT 1 FROM ci_tenant_tables l WHERE l.name = c.relname);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'no cross-business check for: %', v_missing;
  END IF;

  RAISE NOTICE 'tenant table checks passed on % tables', (SELECT count(*) FROM ci_tenant_tables);
END
$$;

ROLLBACK;
