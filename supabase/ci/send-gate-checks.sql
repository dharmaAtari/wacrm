-- The send gate and opt-out (migration 087, decision 0007). The numbers in the
-- comments are the cases of the phase 5 plan, task 1.
--
-- Every block uses probe rows in a transaction that is rolled back.
BEGIN;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true),
         set_config('role', 'authenticated', true);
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

-- One authorisation for account A. The whole answer comes back.
CREATE FUNCTION pg_temp.gate(
  p_contact uuid, p_phone text, p_kind text, p_category text, p_source text, p_prepaid boolean DEFAULT false
) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.authorize_send(current_setting('ci.a')::uuid, p_contact, p_phone, p_kind, p_category, p_source, p_prepaid);
$$;

CREATE FUNCTION pg_temp.used(p_metric text) RETURNS bigint LANGUAGE sql AS $$
  SELECT coalesce(sum(value), 0)::bigint FROM public.usage_counters
  WHERE account_id = current_setting('ci.a')::uuid AND metric = p_metric;
$$;

CREATE FUNCTION pg_temp.expect(p_got jsonb, p_result text, p_case text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got ->> 'result' IS DISTINCT FROM p_result THEN
    RAISE EXCEPTION '%: expected %, got %', p_case, p_result, p_got;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid), pg_temp.refused(text, text),
  pg_temp.gate(uuid, text, text, text, text, boolean), pg_temp.used(text), pg_temp.expect(jsonb, text, text)
  TO authenticated, service_role;

-- A owns the account under test, B another one.
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000087', 'gate-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000087', 'gate-b@ci.test');

DO $$
DECLARE
  v_a uuid;
  v_b uuid;
BEGIN
  SELECT account_id INTO STRICT v_a FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000087';
  SELECT account_id INTO STRICT v_b FROM public.profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000087';
  PERFORM set_config('ci.a', v_a::text, true);
  PERFORM set_config('ci.b', v_b::text, true);
  UPDATE public.accounts SET status = 'active', plan_id = 'starter',
    limit_overrides = '{"max_broadcast_recipients":3}' WHERE id = v_a;
  UPDATE public.accounts SET status = 'active' WHERE id = v_b;

  -- 87..01 will opt out, 87..02 will not, 87..0b belongs to B.
  INSERT INTO public.contacts (id, user_id, account_id, phone) VALUES
    ('87000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000087', v_a, '15550087001'),
    ('87000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000087', v_a, '15550087002'),
    ('87000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000087', v_b, '15550087099');
END
$$;

SET LOCAL ROLE service_role;

-- 1 and 2. An account that may not send, and another business's contact.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_got jsonb;
  v_status text;
BEGIN
  FOREACH v_status IN ARRAY ARRAY['suspended', 'cancelled', 'pending', 'created'] LOOP
    RESET ROLE;
    UPDATE public.accounts SET status = v_status::public.account_status_enum WHERE id = v_a;
    SET LOCAL ROLE service_role;
    v_got := pg_temp.gate('87000000-0000-4000-8000-000000000002', NULL, 'template', 'Marketing', 'inbox');
    PERFORM pg_temp.expect(v_got, 'account_not_writable', '1 ' || v_status);
    IF v_got ->> 'status' IS DISTINCT FROM v_status OR v_got ->> 'period' IS NOT NULL THEN
      RAISE EXCEPTION '1: wrong status or period: %', v_got;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.usage_counters WHERE account_id = v_a) THEN
    RAISE EXCEPTION '1: a refusal changed a counter';
  END IF;

  FOREACH v_status IN ARRAY ARRAY['trial', 'past_due', 'active'] LOOP
    RESET ROLE;
    UPDATE public.accounts SET status = v_status::public.account_status_enum WHERE id = v_a;
    SET LOCAL ROLE service_role;
    v_got := pg_temp.gate('87000000-0000-4000-8000-000000000002', NULL, 'session', NULL, 'inbox');
    PERFORM pg_temp.expect(v_got, 'ok', '1 ' || v_status);
    IF v_got ->> 'status' IS DISTINCT FROM v_status OR v_got ->> 'period' IS NOT NULL THEN
      RAISE EXCEPTION '1: wrong status or period: %', v_got;
    END IF;
  END LOOP;

  PERFORM pg_temp.expect(
    pg_temp.gate('87000000-0000-4000-8000-00000000000b', NULL, 'session', NULL, 'inbox'),
    'contact_not_found', '2');
END
$$;

-- 3 and 4. An opted-out contact, by id and by number.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_contact CONSTANT uuid := '87000000-0000-4000-8000-000000000001';
  v_counted CONSTANT bigint := pg_temp.used('messages_sent');
  v_source text;
BEGIN
  IF NOT public.set_contact_opt_out(v_a, v_contact, true, 'keyword') THEN
    RAISE EXCEPTION '3: opting out changed nothing';
  END IF;

  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'template', 'Utility', 'inbox'), 'contact_opted_out', '3 inbox template');
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'template', 'Utility', 'api'), 'contact_opted_out', '3 api template');
  FOREACH v_source IN ARRAY ARRAY['automation', 'flow', 'ai', 'broadcast'] LOOP
    PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'session', NULL, v_source), 'contact_opted_out', '3 session ' || v_source);
    PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'reaction', NULL, v_source), 'contact_opted_out', '3 reaction ' || v_source);
  END LOOP;
  IF pg_temp.used('messages_sent') <> v_counted OR pg_temp.used('broadcast_recipients') <> 0 THEN
    RAISE EXCEPTION '3: a refusal was charged or counted';
  END IF;
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'session', NULL, 'inbox'), 'ok', '3 session inbox');
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'session', NULL, 'api'), 'ok', '3 session api');
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'reaction', NULL, 'inbox'), 'ok', '3 reaction inbox');
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'session', NULL, 'system'), 'ok', '3 session system');

  -- 4. The number alone, written another way.
  PERFORM pg_temp.expect(pg_temp.gate(NULL, '+1 (555) 008-7001', 'template', 'Utility', 'api'), 'contact_opted_out', '4 phone');
  PERFORM pg_temp.expect(pg_temp.gate(NULL, '+1 555-008-7001', 'session', NULL, 'flow'), 'contact_opted_out', '4 phone, flow');
  -- The number of an opted-out person, sent with another contact's id.
  PERFORM pg_temp.expect(
    pg_temp.gate('87000000-0000-4000-8000-000000000002', '15550087001', 'template', 'Utility', 'inbox'),
    'contact_opted_out', '4 another contact id');
  -- Always inside one account.
  PERFORM pg_temp.expect(
    public.authorize_send(current_setting('ci.b')::uuid, NULL, '15550087001', 'template', 'Utility', 'broadcast'),
    'ok', '4 another business');
END
$$;

-- 5 and 6. The quota.
DO $$
DECLARE
  v_contact CONSTANT uuid := '87000000-0000-4000-8000-000000000002';
  v_counted CONSTANT bigint := pg_temp.used('messages_sent');
  v_got jsonb;
BEGIN
  v_got := pg_temp.gate(v_contact, NULL, 'template', 'Marketing', 'inbox');
  PERFORM pg_temp.expect(v_got, 'ok', '5 Marketing');
  IF pg_temp.used('broadcast_recipients') <> 1
     OR NOT EXISTS (SELECT 1 FROM public.usage_counters
                    WHERE account_id = current_setting('ci.a')::uuid AND metric = 'broadcast_recipients'
                      AND period_start = (v_got ->> 'period')::date) THEN
    RAISE EXCEPTION '5: Marketing did not take one unit of the period it names: %', v_got;
  END IF;

  v_got := pg_temp.gate(v_contact, NULL, 'template', 'Utility', 'inbox');
  PERFORM pg_temp.expect(v_got, 'ok', '5 Utility');
  IF v_got ->> 'period' IS NOT NULL THEN RAISE EXCEPTION '5: Utility names a period'; END IF;
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'template', 'Authentication', 'api'), 'ok', '5 Authentication');
  IF pg_temp.used('broadcast_recipients') <> 1 THEN RAISE EXCEPTION '5: Utility or Authentication was charged'; END IF;

  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'template', NULL, 'automation'), 'ok', '5 no category');
  IF pg_temp.used('broadcast_recipients') <> 2 THEN RAISE EXCEPTION '5: an unknown category was not charged'; END IF;

  v_got := pg_temp.gate(v_contact, NULL, 'template', 'Marketing', 'broadcast', true);
  PERFORM pg_temp.expect(v_got, 'ok', '5 prepaid');
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'session', 'Marketing', 'inbox'), 'ok', '5 session');
  IF pg_temp.used('broadcast_recipients') <> 2 OR v_got ->> 'period' IS NOT NULL THEN
    RAISE EXCEPTION '5: prepaid or a session message was charged';
  END IF;
  IF pg_temp.used('messages_sent') <> v_counted + 6 THEN
    RAISE EXCEPTION '5: messages_sent counted % of 6', pg_temp.used('messages_sent') - v_counted;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.usage_counters
                 WHERE account_id = current_setting('ci.a')::uuid AND metric = 'messages_sent'
                   AND period_start = date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date) THEN
    RAISE EXCEPTION '5: messages_sent is not on the current month in India';
  END IF;

  -- 6. The last unit, then none.
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'template', 'Marketing', 'inbox'), 'ok', '6 last unit');
  v_got := pg_temp.gate(v_contact, NULL, 'template', 'Marketing', 'inbox');
  PERFORM pg_temp.expect(v_got, 'plan_limit_broadcast_recipients', '6 full');
  IF v_got ->> 'period' IS NOT NULL
     OR pg_temp.used('broadcast_recipients') <> 3
     OR pg_temp.used('messages_sent') <> v_counted + 7 THEN
    RAISE EXCEPTION '6: a refusal was charged or counted: %', v_got;
  END IF;
END
$$;

-- 7. A request that cannot be decided raises.
DO $$
DECLARE
  v_call CONSTANT text := 'SELECT pg_temp.gate(%L, %L, %L, %L, %L)';
  v_contact CONSTANT uuid := '87000000-0000-4000-8000-000000000002';
  v_counted CONSTANT bigint := pg_temp.used('messages_sent');
  v_source text;
  v_kind text;
BEGIN
  PERFORM pg_temp.refused(format(v_call, v_contact, NULL, 'image', NULL, 'inbox'), 'invalid_send_request');
  PERFORM pg_temp.refused(format(v_call, v_contact, NULL, NULL, NULL, 'inbox'), 'invalid_send_request');
  PERFORM pg_temp.refused(format(v_call, v_contact, NULL, 'session', NULL, 'cron'), 'invalid_send_request');
  PERFORM pg_temp.refused(format(v_call, v_contact, NULL, 'session', NULL, NULL), 'invalid_send_request');
  PERFORM pg_temp.refused(format(v_call, NULL, NULL, 'template', 'Utility', 'api'), 'invalid_send_request');
  PERFORM pg_temp.refused(format(v_call, NULL, 'none', 'template', 'Utility', 'api'), 'invalid_send_request');
  PERFORM pg_temp.refused(format(v_call, v_contact, NULL, 'template', 'Utility', 'system'), 'invalid_send_request');
  PERFORM pg_temp.refused(format(v_call, v_contact, NULL, 'reaction', NULL, 'system'), 'invalid_send_request');
  -- An automated sender with nobody named: the opt-out cannot be checked.
  FOREACH v_source IN ARRAY ARRAY['automation', 'flow', 'ai', 'broadcast'] LOOP
    FOREACH v_kind IN ARRAY ARRAY['session', 'template', 'reaction'] LOOP
      PERFORM pg_temp.refused(format(v_call, NULL, NULL, v_kind, 'Utility', v_source), 'invalid_send_request');
      PERFORM pg_temp.refused(format(v_call, NULL, '', v_kind, 'Utility', v_source), 'invalid_send_request');
      PERFORM pg_temp.refused(format(v_call, NULL, 'none', v_kind, 'Utility', v_source), 'invalid_send_request');
    END LOOP;
  END LOOP;
  IF pg_temp.used('messages_sent') <> v_counted THEN
    RAISE EXCEPTION '7: a raised request was counted';
  END IF;
END
$$;

RESET ROLE;

-- 8. A signed-in member.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000087';
  v_out CONSTANT uuid := '87000000-0000-4000-8000-000000000001';
  v_other CONSTANT uuid := '87000000-0000-4000-8000-000000000002';
  r record;
BEGIN
  PERFORM pg_temp.act_as(v_user);
  PERFORM pg_temp.refused(format('UPDATE public.contacts SET opted_out_at = NULL WHERE id = %L', v_out),
    'opt_out_cannot_be_cleared');
  PERFORM pg_temp.refused(
    format('UPDATE public.contacts SET opted_out_at = NULL, opt_out_source = NULL WHERE id = %L', v_out),
    'opt_out_cannot_be_cleared');
  -- An existing opt-out keeps its time and source.
  UPDATE public.contacts SET opted_out_at = '2000-01-01', opt_out_source = 'api' WHERE id = v_out;
  SELECT opted_out_at, opt_out_source INTO r FROM public.contacts WHERE id = v_out;
  IF r.opted_out_at IS DISTINCT FROM now() OR r.opt_out_source IS DISTINCT FROM 'keyword' THEN
    RAISE EXCEPTION '8: a member rewrote an opt-out: %', r;
  END IF;

  -- A source alone is not an opt-out.
  UPDATE public.contacts SET opt_out_source = 'keyword' WHERE id = v_other;
  IF (SELECT opt_out_source FROM public.contacts WHERE id = v_other) IS NOT NULL THEN
    RAISE EXCEPTION '8: a member set a source without an opt-out';
  END IF;

  UPDATE public.contacts SET opted_out_at = '2000-01-01', opt_out_source = 'keyword' WHERE id = v_other;
  SELECT opted_out_at, opt_out_source INTO r FROM public.contacts WHERE id = v_other;
  IF r.opted_out_at IS DISTINCT FROM now() OR r.opt_out_source IS DISTINCT FROM 'manual' THEN
    RAISE EXCEPTION '8: a member''s opt-out was not stamped: %', r;
  END IF;

  INSERT INTO public.contacts (id, user_id, account_id, phone, opted_out_at, opt_out_source)
  VALUES ('87000000-0000-4000-8000-000000000003', v_user, v_a, '15550087003', '2000-01-01', 'api');
  SELECT opted_out_at, opt_out_source INTO r FROM public.contacts WHERE id = '87000000-0000-4000-8000-000000000003';
  IF r.opted_out_at IS DISTINCT FROM now() OR r.opt_out_source IS DISTINCT FROM 'manual' THEN
    RAISE EXCEPTION '8: a member''s new opted-out contact was not stamped: %', r;
  END IF;

  PERFORM pg_temp.refused('SELECT count(*) FROM public.contact_opt_outs', 'permission denied%');
  PERFORM pg_temp.refused(
    format('DELETE FROM public.contact_opt_outs WHERE account_id = %L', v_a), 'permission denied%');
  PERFORM pg_temp.refused(
    format('SELECT public.set_contact_opt_out(%L, %L, false, %L)', v_a, v_out, 'manual'),
    'permission denied for function%');
  PERFORM pg_temp.refused(
    format('SELECT public.authorize_send(%L, %L, NULL, %L, NULL, %L)', v_a, v_out, 'session', 'inbox'),
    'permission denied for function%');
  RESET ROLE;

  -- What the member set is on the server's list too.
  IF (SELECT count(*) FROM public.contact_opt_outs
      WHERE account_id = v_a AND phone_normalized IN ('15550087001', '15550087002', '15550087003')) <> 3 THEN
    RAISE EXCEPTION '8: an opted-out number is missing from the list';
  END IF;
  IF has_table_privilege('anon', 'public.contact_opt_outs', 'SELECT, INSERT, UPDATE, DELETE')
     OR has_function_privilege('anon', 'public.set_contact_opt_out(uuid,uuid,boolean,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.authorize_send(uuid,uuid,text,text,text,text,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION '8: a visitor holds a privilege';
  END IF;
END
$$;

-- 9. The opt-out outlives the contact row.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000087';
  r record;
BEGIN
  UPDATE public.contact_opt_outs SET opted_out_at = '2001-02-03 04:05:06+00'
  WHERE account_id = v_a AND phone_normalized = '15550087001';

  PERFORM pg_temp.act_as(v_user);
  DELETE FROM public.contacts WHERE id = '87000000-0000-4000-8000-000000000001';
  INSERT INTO public.contacts (id, user_id, account_id, phone)
  VALUES ('87000000-0000-4000-8000-000000000004', v_user, v_a, '+1 555 008 7001');
  SELECT opted_out_at, opt_out_source INTO r FROM public.contacts WHERE id = '87000000-0000-4000-8000-000000000004';
  IF r.opted_out_at IS DISTINCT FROM '2001-02-03 04:05:06+00'::timestamptz OR r.opt_out_source IS DISTINCT FROM 'keyword' THEN
    RAISE EXCEPTION '9: a new contact with a listed number is not opted out as listed: %', r;
  END IF;

  -- The same when a contact's number is changed to a listed one.
  DELETE FROM public.contacts WHERE id = '87000000-0000-4000-8000-000000000004';
  INSERT INTO public.contacts (id, user_id, account_id, phone)
  VALUES ('87000000-0000-4000-8000-000000000005', v_user, v_a, '15550087005');
  UPDATE public.contacts SET phone = '+1-555-008-7001' WHERE id = '87000000-0000-4000-8000-000000000005';
  SELECT opted_out_at, opt_out_source INTO r FROM public.contacts WHERE id = '87000000-0000-4000-8000-000000000005';
  IF r.opted_out_at IS DISTINCT FROM '2001-02-03 04:05:06+00'::timestamptz OR r.opt_out_source IS DISTINCT FROM 'keyword' THEN
    RAISE EXCEPTION '9: a changed number did not take the listed opt-out: %', r;
  END IF;

  -- An opted-out contact who gets a new number is still opted out, and so is it.
  UPDATE public.contacts SET phone = '15550087006' WHERE id = '87000000-0000-4000-8000-000000000005';
  RESET ROLE;
  IF (SELECT count(*) FROM public.contact_opt_outs
      WHERE account_id = v_a AND phone_normalized IN ('15550087001', '15550087006')) <> 2 THEN
    RAISE EXCEPTION '9: a number of an opted-out contact is not listed';
  END IF;

  -- Another business with the same number is not affected.
  PERFORM pg_temp.act_as('b0000000-0000-4000-8000-000000000087');
  INSERT INTO public.contacts (user_id, account_id, phone)
  VALUES ('b0000000-0000-4000-8000-000000000087', current_setting('ci.b')::uuid, '15550087001');
  IF EXISTS (SELECT 1 FROM public.contacts
             WHERE account_id = current_setting('ci.b')::uuid AND opted_out_at IS NOT NULL) THEN
    RAISE EXCEPTION '9: an opt-out crossed accounts';
  END IF;
  RESET ROLE;
END
$$;

SET LOCAL ROLE service_role;

-- 10. The server's function.
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_contact CONSTANT uuid := '87000000-0000-4000-8000-000000000002';
  v_call CONSTANT text := 'SELECT public.set_contact_opt_out(%L, %L, %L, %L)';
BEGIN
  IF public.set_contact_opt_out(v_a, v_contact, true, 'api') THEN
    RAISE EXCEPTION '10: opting out twice says it changed';
  END IF;
  IF (SELECT opt_out_source FROM public.contacts WHERE id = v_contact) <> 'manual' THEN
    RAISE EXCEPTION '10: a second opt-out replaced the source';
  END IF;
  IF NOT public.set_contact_opt_out(v_a, v_contact, false, 'keyword')
     OR public.set_contact_opt_out(v_a, v_contact, false, 'keyword') THEN
    RAISE EXCEPTION '10: clearing must say true, then false';
  END IF;
  IF EXISTS (SELECT 1 FROM public.contacts
             WHERE id = v_contact AND (opted_out_at IS NOT NULL OR opt_out_source IS NOT NULL))
     OR EXISTS (SELECT 1 FROM public.contact_opt_outs WHERE account_id = v_a AND phone_normalized = '15550087002') THEN
    RAISE EXCEPTION '10: clearing left the opt-out behind';
  END IF;
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'session', NULL, 'flow'), 'ok', '10 cleared');
  PERFORM pg_temp.expect(pg_temp.gate(v_contact, NULL, 'template', 'Utility', 'broadcast'), 'ok', '10 cleared');
  IF NOT public.set_contact_opt_out(v_a, v_contact, true, 'api')
     OR (SELECT opt_out_source FROM public.contacts WHERE id = v_contact) <> 'api' THEN
    RAISE EXCEPTION '10: opting out again did not work';
  END IF;

  PERFORM pg_temp.refused(format(v_call, v_a, '87000000-0000-4000-8000-00000000000b', true, 'keyword'), 'contact_not_found');
  PERFORM pg_temp.refused(format(v_call, v_a, v_contact, false, 'email'), 'invalid_opt_out_request');
  PERFORM pg_temp.refused(format(v_call, v_a, v_contact, NULL, 'manual'), 'invalid_opt_out_request');
  RAISE NOTICE 'send gate checks passed';
END
$$;

ROLLBACK;
