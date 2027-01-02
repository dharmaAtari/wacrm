-- The dashboard gives one total per currency, and only for the caller's
-- own account. Runs in one transaction and changes nothing.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000086', 'currency-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000086', 'currency-b@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_b UUID;
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000086';
  SELECT account_id INTO v_b FROM profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000086';
  IF v_a IS NULL OR v_b IS NULL THEN
    RAISE EXCEPTION 'signup trigger did not create the two accounts';
  END IF;
  UPDATE accounts SET status = 'active' WHERE id IN (v_a, v_b);
  UPDATE accounts SET default_currency = 'INR' WHERE id = v_a;

  INSERT INTO contacts (id, user_id, account_id, phone)
  VALUES ('c0000000-0000-4000-8000-00000000086a', 'a0000000-0000-4000-8000-000000000086', v_a, '15550000861'),
         ('c0000000-0000-4000-8000-00000000086b', 'b0000000-0000-4000-8000-000000000086', v_b, '15550000862');
  INSERT INTO pipelines (id, user_id, account_id, name)
  VALUES ('f0000000-0000-4000-8000-00000000086a', 'a0000000-0000-4000-8000-000000000086', v_a, 'A pipeline'),
         ('f0000000-0000-4000-8000-00000000086b', 'b0000000-0000-4000-8000-000000000086', v_b, 'B pipeline');
  INSERT INTO pipeline_stages (id, pipeline_id, name)
  VALUES ('f1000000-0000-4000-8000-00000000086a', 'f0000000-0000-4000-8000-00000000086a', 'A stage'),
         ('f1000000-0000-4000-8000-00000000086b', 'f0000000-0000-4000-8000-00000000086b', 'B stage');

  -- A's deals, once open and once won: INR, USD, no currency, empty currency.
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, currency, status)
  SELECT 'a0000000-0000-4000-8000-000000000086', v_a, 'f0000000-0000-4000-8000-00000000086a',
         'f1000000-0000-4000-8000-00000000086a', 'c0000000-0000-4000-8000-00000000086a',
         'own', d.value, d.currency, s.status
  FROM (VALUES (100, 'INR'), (40, 'USD'), (20, NULL), (5, '')) AS d(value, currency),
       (VALUES ('open'), ('won')) AS s(status);

  -- B's own deals, and deals of B planted on A's stage: none may reach A.
  ALTER TABLE deals DISABLE TRIGGER deals_enforce_pipeline_account;
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, currency, status)
  SELECT 'b0000000-0000-4000-8000-000000000086', v_b, t.pipeline_id::uuid, t.stage_id::uuid,
         'c0000000-0000-4000-8000-00000000086b', 'other', 999999, c.currency, s.status
  FROM (VALUES ('f0000000-0000-4000-8000-00000000086a', 'f1000000-0000-4000-8000-00000000086a'),
               ('f0000000-0000-4000-8000-00000000086b', 'f1000000-0000-4000-8000-00000000086b'))
         AS t(pipeline_id, stage_id),
       (VALUES ('INR'), ('EUR')) AS c(currency),
       (VALUES ('open'), ('won')) AS s(status);
  ALTER TABLE deals ENABLE TRIGGER deals_enforce_pipeline_account;
END;
$$;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.dashboard_overview(integer,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute dashboard_overview';
  END IF;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000086","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_expected CONSTANT JSONB := '[{"currency":"INR","value":125},{"currency":"USD","value":40}]';
  v_overview JSONB := public.dashboard_overview(30, 'UTC');
  v_stage JSONB;
BEGIN
  IF v_overview -> 'kpis' -> 'dealsWonValue' IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'wrong won totals: %', v_overview -> 'kpis' -> 'dealsWonValue';
  END IF;

  SELECT s INTO v_stage
  FROM jsonb_array_elements(v_overview -> 'pipeline' -> 'stages') s
  WHERE s ->> 'id' = 'f1000000-0000-4000-8000-00000000086a';
  IF v_stage -> 'totalValue' IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'wrong stage totals: %', v_stage -> 'totalValue';
  END IF;
  IF (v_stage ->> 'dealCount')::int <> 4 THEN
    RAISE EXCEPTION 'wrong stage deal count: %', v_stage ->> 'dealCount';
  END IF;

  RAISE NOTICE 'dashboard currency checks passed';
END;
$$;

-- A signed-in user with no account is refused.
SELECT set_config('request.jwt.claims', '{"sub":"e0000000-0000-4000-8000-000000000086","role":"authenticated"}', true);

DO $$
BEGIN
  BEGIN
    PERFORM public.dashboard_overview(30, 'UTC');
    RAISE EXCEPTION 'a user without an account read the dashboard';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

ROLLBACK;
