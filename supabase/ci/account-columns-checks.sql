-- What a browser may read and change of its own account row, the plan list and
-- the audit log (docs/SAAS_ARCHITECTURE.md section 17.1).
--
-- The first block only reads. The rest uses probe rows that are rolled back.
DO $$
DECLARE
  updatable CONSTANT text[] := ARRAY['name', 'default_currency', 'reply_target_minutes',
    'billing_name', 'billing_gstin', 'billing_address', 'billing_state_code', 'billing_email'];
  hidden CONSTANT text[] := ARRAY['created_by_admin'];
  problem text;
BEGIN
  SELECT string_agg(attname, ', ' ORDER BY attname) INTO problem
  FROM pg_attribute
  WHERE attrelid = 'public.accounts'::regclass AND attnum > 0 AND NOT attisdropped
    AND has_column_privilege('authenticated', attrelid, attnum, 'UPDATE') <> (attname::text = ANY (updatable));
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'authenticated has the wrong UPDATE grant on accounts columns: %', problem;
  END IF;

  SELECT string_agg(attname, ', ' ORDER BY attname) INTO problem
  FROM pg_attribute
  WHERE attrelid = 'public.accounts'::regclass AND attnum > 0 AND NOT attisdropped
    AND has_column_privilege('authenticated', attrelid, attnum, 'SELECT') = (attname::text = ANY (hidden));
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'authenticated has the wrong SELECT grant on accounts columns: %', problem;
  END IF;

  IF has_any_column_privilege('authenticated', 'public.accounts', 'INSERT')
     OR has_table_privilege('authenticated', 'public.accounts', 'DELETE')
     OR has_any_column_privilege('anon', 'public.accounts', 'SELECT, INSERT, UPDATE') THEN
    RAISE EXCEPTION 'a browser role can add or delete accounts, or a visitor can reach them';
  END IF;

  IF has_any_column_privilege('authenticated', 'public.plans', 'INSERT, UPDATE')
     OR has_table_privilege('authenticated', 'public.plans', 'DELETE')
     OR has_column_privilege('authenticated', 'public.plans', 'razorpay_plan_id_monthly', 'SELECT')
     OR has_column_privilege('authenticated', 'public.plans', 'razorpay_plan_id_yearly', 'SELECT')
     OR NOT has_column_privilege('authenticated', 'public.plans', 'max_users', 'SELECT') THEN
    RAISE EXCEPTION 'the plan list has the wrong grants';
  END IF;

  IF has_any_column_privilege('authenticated', 'public.platform_audit_log', 'SELECT, INSERT, UPDATE')
     OR has_table_privilege('authenticated', 'public.platform_audit_log', 'DELETE') THEN
    RAISE EXCEPTION 'a browser role can reach the audit log';
  END IF;

  IF (SELECT count(*) FROM public.plans WHERE id IN ('internal', 'trial', 'starter', 'growth', 'business')) <> 5 THEN
    RAISE EXCEPTION 'the five plans are not all there';
  END IF;
END
$$;

BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000078', 'columns-owner@ci.test');
SELECT set_config('ci.account',
  (SELECT account_id::text FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000078'), true);
UPDATE public.accounts SET status = 'active' WHERE id = current_setting('ci.account')::uuid;

SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000078","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_change text;
  v_count integer;
BEGIN
  FOREACH v_change IN ARRAY ARRAY[
    'status = ''active''', 'plan_id = ''internal''', 'trial_ends_at = now()', 'trial_days = 90',
    'current_period_end = now()', 'grace_ends_at = now()', 'suspended_at = NULL',
    'suspended_reason = NULL', 'cancelled_at = NULL', 'delete_after = NULL',
    'limit_overrides = ''{}''', 'features = ''{}''', 'slug = ''taken-name''', 'created_by_admin = NULL'
  ] LOOP
    BEGIN
      EXECUTE format('UPDATE public.accounts SET %s WHERE id = %L', v_change, v_account);
      RAISE EXCEPTION 'an owner changed their account: %', v_change;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  UPDATE public.accounts
  SET name = 'Renamed', default_currency = 'INR', reply_target_minutes = 10, billing_name = 'B',
      billing_gstin = '29ABCDE1234F1Z5', billing_address = 'Street', billing_state_code = '29',
      billing_email = 'billing@ci.test'
  WHERE id = v_account;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'an owner could not change their own settings and billing details';
  END IF;

  BEGIN
    PERFORM created_by_admin FROM public.accounts WHERE id = v_account;
    RAISE EXCEPTION 'an owner read created_by_admin';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM id, name, slug, status, plan_id, default_currency, trial_ends_at
  FROM public.accounts WHERE id = v_account;

  BEGIN
    DELETE FROM public.accounts WHERE id = v_account;
    RAISE EXCEPTION 'an owner deleted their account row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

RESET ROLE;

-- The audit log cannot be changed, not even by the server.
INSERT INTO public.platform_audit_log (actor, action) VALUES ('system', 'ci.probe');
DO $$
BEGIN
  BEGIN
    UPDATE public.platform_audit_log SET actor = 'x' WHERE action = 'ci.probe';
    RAISE EXCEPTION 'an audit row was changed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.platform_audit_log WHERE action = 'ci.probe';
    RAISE EXCEPTION 'an audit row was deleted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    TRUNCATE public.platform_audit_log;
    RAISE EXCEPTION 'the audit log was emptied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'account column checks passed';
END
$$;

ROLLBACK;
