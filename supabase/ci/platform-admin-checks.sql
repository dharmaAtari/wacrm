-- Platform admin tables and functions (docs/SAAS_ARCHITECTURE.md section 6.2).
--
-- The blocks before BEGIN only read. The rest runs in a transaction that is
-- rolled back.

-- Browser roles get nothing, and the server role can only read the two tables.
DO $$
DECLARE
  -- Server only: closed to anon and authenticated.
  server_only CONSTANT text[] := ARRAY[
    'public.assert_platform_admin(uuid,boolean)',
    'public.is_reserved_slug(text)',
    'public.admin_provision_account(uuid,uuid,text,text,text,text,text,integer,inet,text)',
    'public.discard_empty_pending_account(uuid)',
    'public.admin_set_account_status(uuid,uuid,public.account_status_enum,text,inet,text)',
    'public.admin_update_account(uuid,uuid,jsonb,inet,text)',
    'public.admin_update_settings(uuid,jsonb,inet,text)',
    'public.admin_update_plan(uuid,text,jsonb,inet,text)',
    'public.admin_record_action(uuid,uuid,text,jsonb,inet,text)',
    'public.admin_retry_job(uuid,bigint,inet,text)'
  ];
  maintain CONSTANT text :=
    CASE WHEN current_setting('server_version_num')::int >= 170000 THEN ', MAINTAIN' ELSE '' END;
  v_table text;
  v_role text;
  v_function text;
  v_unlisted text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.platform_admins', 'public.platform_settings'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_table::regclass)
       OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = v_table::regclass) THEN
      RAISE EXCEPTION '% must have row-level security and no policy', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(v_role, v_table,
           'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER' || maintain)
         OR has_any_column_privilege(v_role, v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION '% holds a privilege on %', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT has_table_privilege('service_role', v_table, 'SELECT')
       OR has_table_privilege('service_role', v_table,
            'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER' || maintain)
       OR has_any_column_privilege('service_role', v_table, 'INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'service_role must hold SELECT and nothing else on %', v_table;
    END IF;
  END LOOP;

  FOREACH v_function IN ARRAY server_only LOOP
    IF has_function_privilege('anon', v_function, 'EXECUTE')
       OR has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'a browser role can execute %', v_function;
    END IF;
    IF NOT has_function_privilege('service_role', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'service_role cannot execute %', v_function;
    END IF;
  END LOOP;

  -- A new admin_ function must be added to the list above.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_unlisted
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'admin\_%'
    AND p.oid <> ALL (server_only::regprocedure[]);
  IF v_unlisted IS NOT NULL THEN
    RAISE EXCEPTION 'an admin function is not checked here: %', v_unlisted;
  END IF;

  IF has_function_privilege('anon', 'public.is_platform_admin()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.is_platform_admin()', 'EXECUTE') THEN
    RAISE EXCEPTION 'is_platform_admin() must be for signed-in users, not visitors';
  END IF;
END
$$;

-- The server appends to the audit log and reads it, and only reads the price
-- list (migration 082). REVOKE first matters: the database grants both itself.
DO $$
DECLARE
  maintain CONSTANT text :=
    CASE WHEN current_setting('server_version_num')::int >= 170000 THEN ', MAINTAIN' ELSE '' END;
BEGIN
  IF NOT has_table_privilege('service_role', 'public.platform_audit_log', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.platform_audit_log', 'INSERT')
     OR has_table_privilege('service_role', 'public.platform_audit_log',
          'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER' || maintain)
     OR has_any_column_privilege('service_role', 'public.platform_audit_log', 'UPDATE, REFERENCES') THEN
    RAISE EXCEPTION 'service_role must hold SELECT and INSERT and nothing else on platform_audit_log';
  END IF;
END
$$;

DO $$
BEGIN
  IF has_sequence_privilege('service_role', 'public.platform_audit_log_id_seq', 'USAGE, SELECT, UPDATE') THEN
    RAISE EXCEPTION 'service_role holds a privilege on the audit log sequence';
  END IF;
END
$$;

DO $$
DECLARE
  maintain CONSTANT text :=
    CASE WHEN current_setting('server_version_num')::int >= 170000 THEN ', MAINTAIN' ELSE '' END;
BEGIN
  IF NOT has_table_privilege('service_role', 'public.plans', 'SELECT')
     OR has_table_privilege('service_role', 'public.plans',
          'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER' || maintain)
     OR has_any_column_privilege('service_role', 'public.plans', 'INSERT, UPDATE, REFERENCES') THEN
    RAISE EXCEPTION 'service_role must hold SELECT and nothing else on plans';
  END IF;
END
$$;

-- Every function here that skips row-level security has an empty search_path.
DO $$
DECLARE
  problem text;
BEGIN
  SELECT string_agg(p.proname, ', ') INTO problem
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND (p.proname LIKE 'admin\_%' OR p.proname IN
          ('assert_platform_admin', 'discard_empty_pending_account', 'is_platform_admin'))
    AND (NOT p.prosecdef OR NOT coalesce('search_path=""' = ANY (p.proconfig), false));
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'not SECURITY DEFINER with an empty search_path: %', problem;
  END IF;
END
$$;

BEGIN;

-- ad01 owner admin, ad02 support admin, ad03 disabled admin. c1 to c5 sign up
-- like any business.
INSERT INTO auth.users (id, email) VALUES
  ('ad000000-0000-4000-8000-000000000081', 'admin-owner@ci.test'),
  ('ad000000-0000-4000-8000-000000000082', 'admin-support@ci.test'),
  ('ad000000-0000-4000-8000-000000000083', 'admin-disabled@ci.test'),
  ('c1000000-0000-4000-8000-000000000081', 'customer-1@ci.test'),
  ('c2000000-0000-4000-8000-000000000081', 'customer-2@ci.test'),
  ('c3000000-0000-4000-8000-000000000081', 'customer-3@ci.test'),
  ('c4000000-0000-4000-8000-000000000081', 'customer-4@ci.test'),
  ('c5000000-0000-4000-8000-000000000081', 'customer-5@ci.test');

INSERT INTO public.platform_admins (user_id, email, role, disabled_at) VALUES
  ('ad000000-0000-4000-8000-000000000081', 'admin-owner@ci.test', 'owner', NULL),
  ('ad000000-0000-4000-8000-000000000082', 'admin-support@ci.test', 'support', NULL),
  ('ad000000-0000-4000-8000-000000000083', 'admin-disabled@ci.test', 'owner', now());

UPDATE public.platform_settings SET new_orgs_paused = false;

-- The statement must fail with this message.
CREATE FUNCTION pg_temp.refused(p_sql text, p_message text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    RAISE SQLSTATE 'CI000';
  EXCEPTION
    WHEN SQLSTATE 'CI000' THEN RAISE EXCEPTION 'was not refused: %', p_sql;
    WHEN OTHERS THEN
      IF SQLERRM NOT LIKE p_message THEN
        RAISE EXCEPTION 'refused with "%" instead of "%": %', SQLERRM, p_message, p_sql;
      END IF;
  END;
END
$$;

CREATE FUNCTION pg_temp.account_of(p_user uuid) RETURNS uuid LANGUAGE sql AS
  'SELECT id FROM public.accounts WHERE owner_user_id = p_user';

CREATE FUNCTION pg_temp.provision(p_admin uuid, p_user uuid, p_slug text) RETURNS text LANGUAGE sql AS $$
  SELECT format(
    'SELECT public.admin_provision_account(%L, %L, %L, %L, %L, %L, %L, 21, %L, %L)',
    p_admin, p_user, 'Asha', 'asha@ci.test', 'CI Foods', p_slug, 'starter', '203.0.113.7', 'ci-agent')
$$;

-- The browser cannot read the tables or call the functions.
DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    PERFORM set_config('request.jwt.claims',
      '{"sub":"ad000000-0000-4000-8000-000000000081","role":"authenticated"}', true);
    EXECUTE format('SET LOCAL ROLE %I', v_role);
    BEGIN
      PERFORM 1 FROM public.platform_admins;
      RAISE EXCEPTION '% read platform_admins', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM 1 FROM public.platform_settings;
      RAISE EXCEPTION '% read platform_settings', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM public.assert_platform_admin('ad000000-0000-4000-8000-000000000081');
      RAISE EXCEPTION '% called assert_platform_admin', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE 'permission denied for function%' THEN RAISE; END IF;
    END;
    BEGIN
      PERFORM public.discard_empty_pending_account('c1000000-0000-4000-8000-000000000081');
      RAISE EXCEPTION '% called discard_empty_pending_account', v_role;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE 'permission denied for function%' THEN RAISE; END IF;
    END;
    RESET ROLE;
  END LOOP;
END
$$;

-- The server cannot make or change an admin, or write the settings directly.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_sql text;
BEGIN
  FOREACH v_sql IN ARRAY ARRAY[
    'INSERT INTO public.platform_admins (user_id, email) VALUES (''c1000000-0000-4000-8000-000000000081'', ''x@ci.test'')',
    'UPDATE public.platform_admins SET disabled_at = NULL',
    'UPDATE public.platform_admins SET role = ''owner''',
    'DELETE FROM public.platform_admins',
    'UPDATE public.platform_settings SET new_orgs_paused = false',
    'DELETE FROM public.platform_settings'
  ] LOOP
    BEGIN
      EXECUTE v_sql;
      RAISE EXCEPTION 'service_role ran: %', v_sql;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE 'permission denied for table%' THEN RAISE; END IF;
    END;
  END LOOP;
END
$$;
RESET ROLE;

-- Appending needs no privilege on the sequence behind the id.
SET LOCAL ROLE service_role;
INSERT INTO public.platform_audit_log (actor, action) VALUES ('system', 'ci.server-append');
RESET ROLE;

-- Nobody but an enabled owner admin gets through any admin function.
DO $$
DECLARE
  v_customer CONSTANT uuid := 'c1000000-0000-4000-8000-000000000081';
  v_account CONSTANT uuid := pg_temp.account_of('c1000000-0000-4000-8000-000000000081');
  v_before jsonb;
  v_audit bigint;
  v_admin text;
  v_sql text;
BEGIN
  SELECT to_jsonb(a) INTO STRICT v_before FROM public.accounts a WHERE a.id = v_account;
  SELECT count(*) INTO v_audit FROM public.platform_audit_log;

  -- A business owner, a support admin, a disabled admin, and no one at all.
  FOREACH v_admin IN ARRAY ARRAY[
    'c2000000-0000-4000-8000-000000000081',
    'ad000000-0000-4000-8000-000000000082',
    'ad000000-0000-4000-8000-000000000083',
    NULL
  ] LOOP
    PERFORM pg_temp.refused(pg_temp.provision(v_admin::uuid, v_customer, 'ci-refused'), 'not_platform_admin');
    FOREACH v_sql IN ARRAY ARRAY[
      format('SELECT public.admin_set_account_status(%L, %L, ''active'', NULL, NULL, NULL)', v_admin, v_account),
      format('SELECT public.admin_update_account(%L, %L, ''{"name":"x"}'', NULL, NULL)', v_admin, v_account),
      format('SELECT public.admin_update_settings(%L, ''{"new_orgs_paused":true}'', NULL, NULL)', v_admin),
      format('SELECT public.admin_update_plan(%L, ''starter'', ''{"max_users":9}'', NULL, NULL)', v_admin),
      format('SELECT public.admin_record_action(%L, %L, ''org.resend_setup'', ''{}'', NULL, NULL)', v_admin, v_account)
    ] LOOP
      PERFORM pg_temp.refused(v_sql, 'not_platform_admin');
    END LOOP;
  END LOOP;

  IF (SELECT to_jsonb(a) FROM public.accounts a WHERE a.id = v_account) IS DISTINCT FROM v_before
     OR (SELECT count(*) FROM public.platform_audit_log) <> v_audit
     OR (SELECT new_orgs_paused FROM public.platform_settings) THEN
    RAISE EXCEPTION 'a refused admin call changed something';
  END IF;
END
$$;

-- Creating an organization, as the server does it.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000081';
  v_customer CONSTANT uuid := 'c1000000-0000-4000-8000-000000000081';
  v_account uuid;
  v public.accounts%ROWTYPE;
BEGIN
  v_account := public.admin_provision_account(v_admin, v_customer, 'Asha', 'asha@ci.test',
    'CI Foods', 'ci-platform-foods', 'starter', 21, '203.0.113.7', 'ci-agent');

  SELECT * INTO STRICT v FROM public.accounts WHERE id = v_account;
  IF v.owner_user_id <> v_customer OR v.status <> 'created' OR v.name <> 'CI Foods'
     OR v.slug <> 'ci-platform-foods' OR v.plan_id <> 'starter' OR v.trial_days <> 21
     OR v.created_by_admin <> v_admin OR v.billing_email <> 'asha@ci.test' THEN
    RAISE EXCEPTION 'the new organization is wrong: %', to_jsonb(v);
  END IF;
  IF (SELECT count(*) FROM public.platform_audit_log WHERE account_id = v_account) <> 1
     OR NOT EXISTS (
       SELECT 1 FROM public.platform_audit_log
       WHERE account_id = v_account AND action = 'org.create' AND actor = 'admin'
         AND admin_user_id = v_admin AND ip = '203.0.113.7' AND user_agent = 'ci-agent'
         AND details = '{"name":"CI Foods","slug":"ci-platform-foods","plan_id":"starter",
                         "trial_days":21,"owner_email":"asha@ci.test"}'::jsonb) THEN
    RAISE EXCEPTION 'creating an organization did not write its one audit row';
  END IF;
  PERFORM set_config('ci.account', v_account::text, true);
END
$$;
RESET ROLE;

DO $$
DECLARE
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000081';
  v_c2 CONSTANT uuid := 'c2000000-0000-4000-8000-000000000081';
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_other CONSTANT uuid := pg_temp.account_of('c2000000-0000-4000-8000-000000000081');
  v_audit bigint;
  v_slug text;
BEGIN
  SELECT count(*) INTO v_audit FROM public.platform_audit_log;

  FOREACH v_slug IN ARRAY ARRAY['app', 'admin', 'api', 'www', 'mail', 'status', 'help',
    'support', 'billing', 'login', 'signup', 'static', 'cdn', 'staging'] LOOP
    IF NOT public.is_reserved_slug(v_slug) THEN
      RAISE EXCEPTION '% is not reserved', v_slug;
    END IF;
  END LOOP;
  IF public.is_reserved_slug('ci-platform-foods') THEN
    RAISE EXCEPTION 'an ordinary slug is reserved';
  END IF;

  PERFORM pg_temp.refused(pg_temp.provision(v_admin, v_c2, 'admin'), 'slug_reserved');
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_update_account(%L, %L, ''{"slug":"admin"}'', NULL, NULL)', v_admin, v_account),
    'slug_reserved');
  PERFORM pg_temp.refused(pg_temp.provision(v_admin, v_c2, 'ci-platform-foods'), '%accounts_slug_key%');
  PERFORM pg_temp.refused(pg_temp.provision(v_admin, v_c2, 'Not A Slug'), '%accounts_slug_format%');
  PERFORM pg_temp.refused(
    pg_temp.provision(v_admin, 'ad000000-0000-4000-8000-000000000082', 'ci-admin-org'),
    'owner_is_platform_admin');
  PERFORM pg_temp.refused(
    pg_temp.provision(v_admin, 'c1000000-0000-4000-8000-000000000081', 'ci-again'),
    'account_already_provisioned');

  UPDATE public.platform_settings SET new_orgs_paused = true;
  PERFORM pg_temp.refused(pg_temp.provision(v_admin, v_c2, 'ci-paused'), 'new_orgs_paused');
  UPDATE public.platform_settings SET new_orgs_paused = false;

  IF (SELECT status FROM public.accounts WHERE id = v_other) <> 'pending'
     OR (SELECT count(*) FROM public.platform_audit_log) <> v_audit THEN
    RAISE EXCEPTION 'a refused creation changed something';
  END IF;

  -- The sign-up trigger hides its errors: an account that is missing is made.
  DELETE FROM public.accounts WHERE owner_user_id = v_c2;
  EXECUTE pg_temp.provision(v_admin, v_c2, 'ci-repaired');
  IF NOT EXISTS (
    SELECT 1 FROM public.accounts a JOIN public.profiles p ON p.account_id = a.id
    WHERE a.owner_user_id = v_c2 AND p.user_id = v_c2 AND p.account_role = 'owner'
      AND p.full_name = 'Asha' AND a.status = 'created') THEN
    RAISE EXCEPTION 'a missing account and profile were not repaired';
  END IF;
END
$$;

-- Status and details changes by an admin.
DO $$
DECLARE
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000081';
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_audit bigint;
BEGIN
  IF public.admin_set_account_status(v_admin, v_account, 'suspended', 'policy', '203.0.113.7', 'ci-agent')
       <> 'suspended' THEN
    RAISE EXCEPTION 'an admin could not suspend';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_audit_log
    WHERE account_id = v_account AND action = 'org.status' AND admin_user_id = v_admin
      AND details ->> 'reason' = 'policy' AND details ->> 'ip' = '203.0.113.7'
      AND details ->> 'user_agent' = 'ci-agent') THEN
    RAISE EXCEPTION 'a status change wrote no audit row';
  END IF;

  -- The admin's own organization cannot be suspended from /admin.
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_set_account_status(%L, %L, ''suspended'', NULL, NULL, NULL)',
    v_admin, pg_temp.account_of(v_admin)), 'account_belongs_to_platform_admin');

  SELECT count(*) INTO v_audit FROM public.platform_audit_log;
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_update_account(%L, %L, %L, NULL, NULL)', v_admin, v_account,
    '{"name":"x","status":"active"}'), 'field_not_allowed: status');
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_update_account(%L, %L, ''{"name":"x"}'', NULL, NULL)', v_admin, gen_random_uuid()),
    'account_not_found');
  IF (SELECT count(*) FROM public.platform_audit_log) <> v_audit THEN
    RAISE EXCEPTION 'a refused update wrote an audit row';
  END IF;

  PERFORM public.admin_update_account(v_admin, v_account,
    '{"name":"CI Foods Ltd","slug":"ci-platform-ltd","limit_overrides":{"max_users":5}}', NULL, NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.accounts
    WHERE id = v_account AND name = 'CI Foods Ltd' AND slug = 'ci-platform-ltd'
      AND plan_id = 'starter' AND limit_overrides = '{"max_users":5}'::jsonb AND status = 'suspended') THEN
    RAISE EXCEPTION 'an admin update did not apply exactly the patch';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_audit_log
    WHERE account_id = v_account AND action = 'org.update'
      AND details -> 'before' ->> 'name' = 'CI Foods' AND details -> 'patch' ->> 'name' = 'CI Foods Ltd') THEN
    RAISE EXCEPTION 'an admin update wrote no audit row';
  END IF;
END
$$;

-- Settings, plans and the recorded actions.
DO $$
DECLARE
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000081';
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_settings jsonb;
  v_plan jsonb;
  v_audit bigint;
  v_patch text;
BEGIN
  UPDATE public.platform_settings SET seller_name = 'Before', support_email = 'help@ci.test';
  SELECT to_jsonb(s) INTO STRICT v_settings FROM public.platform_settings s;
  SELECT to_jsonb(p) INTO STRICT v_plan FROM public.plans p WHERE id = 'starter';
  SELECT count(*) INTO v_audit FROM public.platform_audit_log;

  FOREACH v_patch IN ARRAY ARRAY['{"id":false}', '{"updated_at":"2000-01-01"}', '{"nope":1}', '[]'] LOOP
    PERFORM pg_temp.refused(format(
      'SELECT public.admin_update_settings(%L, %L, NULL, NULL)', v_admin, v_patch), 'field_not_allowed%');
  END LOOP;
  -- The table's own rules still apply.
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_update_settings(%L, ''{"gst_registered":true}'', NULL, NULL)', v_admin),
    '%check constraint%');
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_update_settings(%L, ''{"seller_name":null}'', NULL, NULL)', v_admin),
    '%not-null constraint%');

  FOREACH v_patch IN ARRAY ARRAY['{"id":"free"}', '{"price_monthly_paise":0}', '{"price_yearly_paise":0}',
    '{"name":"Free"}', '{"razorpay_plan_id_monthly":"x"}', '{"max_users":9,"price_monthly_paise":0}', '[]'] LOOP
    PERFORM pg_temp.refused(format(
      'SELECT public.admin_update_plan(%L, ''starter'', %L, NULL, NULL)', v_admin, v_patch),
      'field_not_allowed%');
  END LOOP;
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_update_plan(%L, ''nope'', ''{"max_users":9}'', NULL, NULL)', v_admin),
    'plan_not_found');

  PERFORM pg_temp.refused(format(
    'SELECT public.admin_record_action(%L, %L, ''org.create'', ''{}'', NULL, NULL)', v_admin, v_account),
    'field_not_allowed: org.create');
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_record_action(%L, %L, NULL, ''{}'', NULL, NULL)', v_admin, v_account),
    'field_not_allowed%');
  PERFORM pg_temp.refused(format(
    'SELECT public.admin_record_action(%L, %L, ''org.resend_setup'', ''{}'', NULL, NULL)',
    v_admin, gen_random_uuid()), 'account_not_found');

  IF (SELECT to_jsonb(s) FROM public.platform_settings s) IS DISTINCT FROM v_settings
     OR (SELECT to_jsonb(p) FROM public.plans p WHERE id = 'starter') IS DISTINCT FROM v_plan
     OR (SELECT count(*) FROM public.platform_audit_log) <> v_audit THEN
    RAISE EXCEPTION 'a refused settings, plan or action call changed something';
  END IF;

  PERFORM public.admin_update_settings(v_admin,
    '{"seller_name":"After","support_email":null,"gst_rate_bp":500,"new_orgs_paused":true}', '203.0.113.7', 'ci-agent');
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_settings
    WHERE seller_name = 'After' AND support_email IS NULL AND gst_rate_bp = 500 AND new_orgs_paused
      AND invoice_prefix = v_settings ->> 'invoice_prefix') THEN
    RAISE EXCEPTION 'a settings update did not apply exactly the patch';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_audit_log
    WHERE action = 'settings.update' AND admin_user_id = v_admin AND account_id IS NULL
      AND details -> 'before' ->> 'seller_name' = 'Before'
      AND details -> 'patch' ->> 'seller_name' = 'After' AND ip = '203.0.113.7') THEN
    RAISE EXCEPTION 'a settings update wrote no audit row';
  END IF;

  PERFORM public.admin_update_plan(v_admin, 'starter',
    '{"max_users":9,"broadcast_quota_period":"lifetime","api_access":true,"is_public":false,"sort_order":7}',
    NULL, NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.plans
    WHERE id = 'starter' AND max_users = 9 AND broadcast_quota_period = 'lifetime' AND api_access
      AND NOT is_public AND sort_order = 7
      AND max_contacts = (v_plan ->> 'max_contacts')::int
      AND price_monthly_paise = (v_plan ->> 'price_monthly_paise')::int) THEN
    RAISE EXCEPTION 'a plan update did not apply exactly the patch';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_audit_log
    WHERE action = 'plan.update' AND details ->> 'plan_id' = 'starter'
      AND details -> 'before' ->> 'max_users' = v_plan ->> 'max_users'
      AND details -> 'patch' ->> 'max_users' = '9') THEN
    RAISE EXCEPTION 'a plan update wrote no audit row';
  END IF;

  PERFORM public.admin_record_action(v_admin, v_account, 'org.resend_setup', '{"sent":true}', NULL, NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_audit_log
    WHERE account_id = v_account AND action = 'org.resend_setup' AND admin_user_id = v_admin
      AND details = '{"sent":true}'::jsonb) THEN
    RAISE EXCEPTION 'the resend was not recorded';
  END IF;
END
$$;

-- Discarding a sign-up removes only an organization that was never used.
DO $$
DECLARE
  v_c3 CONSTANT uuid := 'c3000000-0000-4000-8000-000000000081';
  v_c4 CONSTANT uuid := 'c4000000-0000-4000-8000-000000000081';
  v_c5 CONSTANT uuid := 'c5000000-0000-4000-8000-000000000081';
  v_account CONSTANT uuid := pg_temp.account_of('c3000000-0000-4000-8000-000000000081');
  v_discarded boolean;
BEGIN
  INSERT INTO public.contacts (user_id, account_id, phone) VALUES (v_c3, v_account, '15550000081');
  IF public.discard_empty_pending_account(v_c3) IS NOT FALSE
     OR NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = v_account)
     OR NOT EXISTS (SELECT 1 FROM public.contacts WHERE account_id = v_account) THEN
    RAISE EXCEPTION 'an account with a contact was not kept';
  END IF;

  DELETE FROM public.contacts WHERE account_id = v_account;
  INSERT INTO public.whatsapp_config (user_id, account_id, phone_number_id, access_token)
  VALUES (v_c3, v_account, '100000000000081', 'enc');
  IF public.discard_empty_pending_account(v_c3) IS NOT FALSE THEN
    RAISE EXCEPTION 'an account with a WhatsApp connection was not kept';
  END IF;
  DELETE FROM public.whatsapp_config WHERE account_id = v_account;

  UPDATE public.profiles SET account_id = v_account, account_role = 'agent' WHERE user_id = v_c4;
  IF public.discard_empty_pending_account(v_c3) IS NOT FALSE THEN
    RAISE EXCEPTION 'an account with another member was not kept';
  END IF;

  UPDATE public.accounts SET status = 'created' WHERE owner_user_id = v_c5;
  IF public.discard_empty_pending_account(v_c5) IS NOT FALSE
     OR pg_temp.account_of(v_c5) IS NULL THEN
    RAISE EXCEPTION 'a provisioned account was not kept';
  END IF;

  IF public.discard_empty_pending_account('ad000000-0000-4000-8000-000000000081') IS NOT FALSE
     OR pg_temp.account_of('ad000000-0000-4000-8000-000000000081') IS NULL THEN
    RAISE EXCEPTION 'a platform admin''s account was not kept';
  END IF;

  UPDATE public.accounts SET status = 'pending' WHERE owner_user_id = v_c5;
  -- On its own line: a query beside the call would not see what it deleted.
  v_discarded := public.discard_empty_pending_account(v_c5);
  IF v_discarded IS NOT TRUE
     OR pg_temp.account_of(v_c5) IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.profiles WHERE user_id = v_c5) THEN
    RAISE EXCEPTION 'an unused account was not removed';
  END IF;
  DELETE FROM auth.users WHERE id = v_c5;

  -- An admin's login cannot be deleted while the admin row exists.
  BEGIN
    DELETE FROM auth.users WHERE id = 'ad000000-0000-4000-8000-000000000083';
    RAISE EXCEPTION 'an admin login was deleted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END
$$;

-- Migration 082. d0 hosts a business; d1 to d7 are in the positions below.
INSERT INTO auth.users (id, email)
SELECT format('d%s000000-0000-4000-8000-000000000082', n)::uuid, format('member-%s@ci.test', n)
FROM generate_series(0, 7) AS n;
UPDATE public.platform_settings SET new_orgs_paused = false;

-- A login that belongs to someone else's business is never discarded: deleting
-- it would take the rows it made there with it.
DO $$
DECLARE
  v_d1 CONSTANT uuid := 'd1000000-0000-4000-8000-000000000082';
  v_host CONSTANT uuid := pg_temp.account_of('d0000000-0000-4000-8000-000000000082');
BEGIN
  UPDATE public.profiles SET account_id = v_host, account_role = 'agent' WHERE user_id = v_d1;
  DELETE FROM public.accounts WHERE owner_user_id = v_d1;
  INSERT INTO public.contacts (user_id, account_id, phone) VALUES (v_d1, v_host, '15550000821');
  IF public.discard_empty_pending_account(v_d1) IS NOT FALSE THEN
    RAISE EXCEPTION 'a current member who owns no account may be deleted';
  END IF;
END
$$;

DO $$
DECLARE
  v_d2 CONSTANT uuid := 'd2000000-0000-4000-8000-000000000082';
  v_host CONSTANT uuid := pg_temp.account_of('d0000000-0000-4000-8000-000000000082');
  v_discarded boolean;
BEGIN
  UPDATE public.profiles SET account_id = v_host, account_role = 'agent' WHERE user_id = v_d2;
  v_discarded := public.discard_empty_pending_account(v_d2);
  IF v_discarded IS NOT FALSE OR pg_temp.account_of(v_d2) IS NULL THEN
    RAISE EXCEPTION 'a current member who still owns an empty account may be deleted';
  END IF;
END
$$;

-- A former member: back in an empty account of their own, but they have signed
-- in, and the other business still holds what they made.
DO $$
DECLARE
  v_d3 CONSTANT uuid := 'd3000000-0000-4000-8000-000000000082';
  v_host CONSTANT uuid := pg_temp.account_of('d0000000-0000-4000-8000-000000000082');
  v_discarded boolean;
BEGIN
  INSERT INTO public.contacts (user_id, account_id, phone) VALUES (v_d3, v_host, '15550000823');
  UPDATE auth.users SET last_sign_in_at = now() WHERE id = v_d3;
  v_discarded := public.discard_empty_pending_account(v_d3);
  IF v_discarded IS NOT FALSE OR pg_temp.account_of(v_d3) IS NULL THEN
    RAISE EXCEPTION 'a former member who has signed in may be deleted';
  END IF;
END
$$;

DO $$
DECLARE
  v_d4 CONSTANT uuid := 'd4000000-0000-4000-8000-000000000082';
BEGIN
  DELETE FROM public.accounts WHERE owner_user_id = v_d4;
  UPDATE auth.users SET last_sign_in_at = now() WHERE id = v_d4;
  IF public.discard_empty_pending_account(v_d4) IS NOT FALSE THEN
    RAISE EXCEPTION 'a login that has signed in may be deleted';
  END IF;

  -- Never signed in, and nothing anywhere: nothing is in the way.
  UPDATE auth.users SET last_sign_in_at = NULL WHERE id = v_d4;
  IF public.discard_empty_pending_account(v_d4) IS NOT TRUE THEN
    RAISE EXCEPTION 'a login with nothing was kept';
  END IF;
END
$$;

DO $$
BEGIN
  IF public.discard_empty_pending_account(gen_random_uuid()) IS NOT FALSE
     OR public.discard_empty_pending_account(NULL) IS NOT FALSE THEN
    RAISE EXCEPTION 'a login that does not exist may be deleted';
  END IF;
END
$$;

-- An organization is only made for a login that owns it alone.
DO $$
DECLARE
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000081';
  v_d1 CONSTANT uuid := 'd1000000-0000-4000-8000-000000000082';  -- member, owns nothing
  v_d2 CONSTANT uuid := 'd2000000-0000-4000-8000-000000000082';  -- owns one, sits in another
  v_d5 CONSTANT uuid := 'd5000000-0000-4000-8000-000000000082';  -- owns one with a second member
  v_d7 CONSTANT uuid := 'd7000000-0000-4000-8000-000000000082';  -- owns one, is not its owner role
  v_before jsonb;
  v_user uuid;
BEGIN
  UPDATE public.profiles SET account_id = pg_temp.account_of(v_d5), account_role = 'agent'
  WHERE user_id = 'd6000000-0000-4000-8000-000000000082';
  UPDATE public.profiles SET account_role = 'admin' WHERE user_id = v_d7;

  SELECT jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM public.accounts a),
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.user_id) FROM public.profiles p),
      (SELECT count(*) FROM public.platform_audit_log))
    INTO v_before;

  FOREACH v_user IN ARRAY ARRAY[v_d1, v_d2, v_d5, v_d7] LOOP
    PERFORM pg_temp.refused(
      pg_temp.provision(v_admin, v_user, 'ci-other-' || left(v_user::text, 2)),
      'owner_in_other_account');
  END LOOP;

  IF v_before IS DISTINCT FROM jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM public.accounts a),
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.user_id) FROM public.profiles p),
      (SELECT count(*) FROM public.platform_audit_log)) THEN
    RAISE EXCEPTION 'a refused creation changed something';
  END IF;
END
$$;

-- Overrides and features are always objects.
DO $$
DECLARE
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000081';
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_before jsonb;
  v_field text;
  v_value text;
BEGIN
  SELECT to_jsonb(a) INTO STRICT v_before FROM public.accounts a WHERE a.id = v_account;
  FOREACH v_field IN ARRAY ARRAY['limit_overrides', 'features'] LOOP
    FOREACH v_value IN ARRAY ARRAY['[]', '"x"', '5', 'true', 'null'] LOOP
      PERFORM pg_temp.refused(format(
        'SELECT public.admin_update_account(%L, %L, %L, NULL, NULL)', v_admin, v_account,
        format('{"name":"x","%s":%s}', v_field, v_value)),
        format('field_not_allowed: %s%%', v_field));
    END LOOP;
  END LOOP;
  IF (SELECT to_jsonb(a) FROM public.accounts a WHERE a.id = v_account) IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'a refused update changed the account';
  END IF;

  PERFORM public.admin_update_account(v_admin, v_account, '{"features":{"ai":true}}', NULL, NULL);
  IF (SELECT features FROM public.accounts WHERE id = v_account) IS DISTINCT FROM '{"ai":true}'::jsonb THEN
    RAISE EXCEPTION 'features given as an object were not saved';
  END IF;
END
$$;

-- is_platform_admin() answers about the caller only, and only if enabled.
DO $$
DECLARE
  v_case record;
  v_answer boolean;
BEGIN
  FOR v_case IN SELECT * FROM (VALUES
    ('ad000000-0000-4000-8000-000000000081', true),
    ('ad000000-0000-4000-8000-000000000082', true),
    ('ad000000-0000-4000-8000-000000000083', false),
    ('c1000000-0000-4000-8000-000000000081', false),
    (NULL, false)
  ) AS c(sub, expected) LOOP
    PERFORM set_config('request.jwt.claims',
      json_strip_nulls(json_build_object('sub', v_case.sub, 'role', 'authenticated'))::text, true);
    SET LOCAL ROLE authenticated;
    v_answer := public.is_platform_admin();
    RESET ROLE;
    IF v_answer IS DISTINCT FROM v_case.expected THEN
      RAISE EXCEPTION 'is_platform_admin() said % for %', v_answer, coalesce(v_case.sub, 'no user');
    END IF;
  END LOOP;
  RAISE NOTICE 'platform admin checks passed';
END
$$;

ROLLBACK;
