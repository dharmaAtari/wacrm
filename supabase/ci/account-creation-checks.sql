-- New accounts, status changes and the start of a trial
-- (docs/SAAS_ARCHITECTURE.md sections 6.1, 7.1 and 17.1).
-- Everything here is in a transaction that is rolled back.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000079', 'new-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000079', 'new-b@ci.test'),
  ('c0000000-0000-4000-8000-000000000079', 'new-c@ci.test');

CREATE FUNCTION pg_temp.assert_new_account(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v public.accounts%ROWTYPE;
BEGIN
  SELECT a.* INTO v FROM public.profiles p JOIN public.accounts a ON a.id = p.account_id
  WHERE p.user_id = p_user AND p.account_role = 'owner' AND a.owner_user_id = p_user;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a new login has no profile as owner of its own account';
  END IF;
  IF v.status <> 'pending' OR v.plan_id <> 'trial'
     OR v.slug <> 'org-' || replace(v.id::text, '-', '') THEN
    RAISE EXCEPTION 'a new account is wrong: status %, plan %, slug %', v.status, v.plan_id, v.slug;
  END IF;
  -- However it arose, it has somewhere to count its usage (084).
  IF NOT EXISTS (SELECT 1 FROM public.account_usage WHERE account_id = v.id AND contacts_count = 0) THEN
    RAISE EXCEPTION 'a new account has no usage row';
  END IF;
END
$$;

DO $$
DECLARE
  v_a CONSTANT uuid := 'a0000000-0000-4000-8000-000000000079';
  v_b CONSTANT uuid := 'b0000000-0000-4000-8000-000000000079';
  v_c CONSTANT uuid := 'c0000000-0000-4000-8000-000000000079';
  v_account uuid;
BEGIN
  PERFORM pg_temp.assert_new_account(v_a);
  PERFORM pg_temp.assert_new_account(v_b);
  PERFORM pg_temp.assert_new_account(v_c);
  SELECT account_id INTO v_account FROM public.profiles WHERE user_id = v_a;
  UPDATE public.accounts SET status = 'active' WHERE id = v_account;

  -- Removed and leaving members get a new pending account.
  UPDATE public.profiles SET account_id = v_account, account_role = 'agent' WHERE user_id IN (v_b, v_c);
  DELETE FROM public.accounts WHERE owner_user_id IN (v_b, v_c);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_a, 'role', 'authenticated')::text, true);
  PERFORM public.remove_account_member(v_b);
  PERFORM pg_temp.assert_new_account(v_b);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_c, 'role', 'authenticated')::text, true);
  PERFORM public.leave_account();
  PERFORM pg_temp.assert_new_account(v_c);
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('ci.account', v_account::text, true);
END
$$;

-- A sign-up that was never used can be undone, so that its login can be deleted
-- (081). Only the server may ask.
DO $$
DECLARE
  v_d CONSTANT uuid := 'd0000000-0000-4000-8000-000000000079';
  v_discarded boolean;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_d, 'new-d@ci.test');
  PERFORM pg_temp.assert_new_account(v_d);
  -- On its own line: a query beside the call would not see what it deleted.
  v_discarded := public.discard_empty_pending_account(v_d);
  IF v_discarded IS NOT TRUE
     OR EXISTS (SELECT 1 FROM public.accounts WHERE owner_user_id = v_d)
     OR EXISTS (SELECT 1 FROM public.profiles WHERE user_id = v_d) THEN
    RAISE EXCEPTION 'an unused sign-up could not be discarded';
  END IF;
  DELETE FROM auth.users WHERE id = v_d;
END
$$;

-- Every pair of statuses: allowed ones move and write one audit row, the same
-- status changes nothing, everything else is refused.
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000079';
  allowed CONSTANT text[] := ARRAY[
    'created trial', 'created active', 'created suspended',
    'pending trial', 'pending active', 'pending suspended',
    'trial active', 'trial suspended', 'trial cancelled',
    'active past_due', 'active suspended', 'active cancelled',
    'past_due active', 'past_due suspended', 'past_due cancelled',
    'suspended active', 'suspended trial', 'suspended cancelled',
    'cancelled active', 'cancelled suspended'];
  v_from public.account_status_enum;
  v_to public.account_status_enum;
  v_before integer;
  v_after integer;
  v_now_status public.account_status_enum;
BEGIN
  FOR v_from IN SELECT unnest(enum_range(NULL::public.account_status_enum)) LOOP
    FOR v_to IN SELECT unnest(enum_range(NULL::public.account_status_enum)) LOOP
      UPDATE public.accounts SET status = v_from, suspended_reason = NULL WHERE id = v_account;
      SELECT count(*) INTO v_before FROM public.platform_audit_log WHERE account_id = v_account;
      IF v_from = v_to OR (v_from::text || ' ' || v_to::text) = ANY (allowed) THEN
        PERFORM public.account_transition(v_account, v_to, 'admin', NULL, v_admin);
      ELSE
        BEGIN
          PERFORM public.account_transition(v_account, v_to, 'admin', NULL, v_admin);
          RAISE EXCEPTION 'the move % to % was allowed', v_from, v_to;
        EXCEPTION WHEN invalid_parameter_value THEN NULL;
        END;
      END IF;
      SELECT count(*) INTO v_after FROM public.platform_audit_log WHERE account_id = v_account;
      SELECT status INTO v_now_status FROM public.accounts WHERE id = v_account;
      IF (v_from::text || ' ' || v_to::text) = ANY (allowed) THEN
        IF v_now_status <> v_to OR v_after <> v_before + 1 THEN
          RAISE EXCEPTION 'the move % to % did not happen with one audit row', v_from, v_to;
        END IF;
      ELSIF v_now_status <> v_from OR v_after <> v_before THEN
        RAISE EXCEPTION 'the move % to % should have changed nothing', v_from, v_to;
      END IF;
    END LOOP;
  END LOOP;

  BEGIN
    PERFORM public.account_transition(gen_random_uuid(), 'active', 'admin');
    RAISE EXCEPTION 'a missing account was moved';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;

  -- A payment cannot lift a suspension for breaking the rules.
  UPDATE public.accounts SET status = 'suspended', suspended_reason = 'policy' WHERE id = v_account;
  BEGIN
    PERFORM public.account_transition(v_account, 'active', 'razorpay');
    RAISE EXCEPTION 'a policy suspension was lifted without an admin';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.accounts SET status = 'pending', suspended_reason = NULL, trial_ends_at = NULL WHERE id = v_account;

  PERFORM public.account_transition(v_account, 'trial', 'admin', NULL, v_admin);
  IF (SELECT trial_ends_at FROM public.accounts WHERE id = v_account) IS DISTINCT FROM now() + interval '14 days' THEN
    RAISE EXCEPTION 'starting a trial did not set its end';
  END IF;
  PERFORM public.account_transition(v_account, 'active', 'admin', NULL, v_admin);
END
$$;

-- A suspension for breaking the rules is recorded, and only an admin lifts it.
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000079';
  v_before integer;
BEGIN
  -- Suspended for not paying, then found breaking the rules.
  UPDATE public.accounts SET status = 'active', suspended_reason = NULL WHERE id = v_account;
  PERFORM public.account_transition(v_account, 'suspended', 'system', 'non_payment');
  SELECT count(*) INTO v_before FROM public.platform_audit_log WHERE account_id = v_account;

  PERFORM public.account_transition(v_account, 'suspended', 'razorpay', 'policy');
  IF (SELECT suspended_reason FROM public.accounts WHERE id = v_account) <> 'non_payment'
     OR (SELECT count(*) FROM public.platform_audit_log WHERE account_id = v_account) <> v_before THEN
    RAISE EXCEPTION 'a second suspension without an admin changed the reason';
  END IF;

  PERFORM public.account_transition(v_account, 'suspended', 'admin', 'policy', v_admin);
  IF (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS DISTINCT FROM 'policy' THEN
    RAISE EXCEPTION 'a second suspension with reason policy was dropped';
  END IF;
  IF (SELECT count(*) FROM public.platform_audit_log WHERE account_id = v_account) <> v_before + 1
     OR NOT EXISTS (SELECT 1 FROM public.platform_audit_log
                    WHERE account_id = v_account AND actor = 'admin' AND admin_user_id = v_admin
                      AND action = 'org.status' AND details ->> 'reason' = 'policy'
                      AND details ->> 'from' = 'suspended' AND details ->> 'to' = 'suspended') THEN
    RAISE EXCEPTION 'changing the reason to policy wrote no audit row';
  END IF;

  -- Repeating it, or suspending again for not paying, changes nothing.
  PERFORM public.account_transition(v_account, 'suspended', 'admin', 'policy', v_admin);
  PERFORM public.account_transition(v_account, 'suspended', 'system', 'non_payment');
  PERFORM public.account_transition(v_account, 'suspended', 'admin', 'non_payment', v_admin);
  IF (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS DISTINCT FROM 'policy'
     OR (SELECT count(*) FROM public.platform_audit_log WHERE account_id = v_account) <> v_before + 1 THEN
    RAISE EXCEPTION 'a repeated suspension changed the policy reason';
  END IF;
END
$$;

-- Cancelling does not clear the reason, so a payment cannot lift it either way.
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000079';
  v_to public.account_status_enum;
BEGIN
  UPDATE public.accounts SET status = 'suspended', suspended_reason = 'policy' WHERE id = v_account;
  BEGIN
    PERFORM public.account_transition(v_account, 'cancelled', 'owner');
    RAISE EXCEPTION 'a policy suspension was cancelled without an admin';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM public.account_transition(v_account, 'cancelled', 'admin', 'requested', v_admin);

  FOREACH v_to IN ARRAY ARRAY['active', 'suspended']::public.account_status_enum[] LOOP
    BEGIN
      PERFORM public.account_transition(v_account, v_to, 'razorpay');
      RAISE EXCEPTION 'a policy lock was lost through cancel: razorpay moved it to %', v_to;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  PERFORM public.account_transition(v_account, 'suspended', 'admin', NULL, v_admin);
  IF (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS DISTINCT FROM 'policy' THEN
    RAISE EXCEPTION 'suspending a cancelled account again lost the policy reason';
  END IF;
  BEGIN
    PERFORM public.account_transition(v_account, 'active', 'razorpay');
    RAISE EXCEPTION 'a policy suspension was lifted without an admin after cancel';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

-- An admin can still lift it, from cancelled as well.
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000079';
BEGIN
  UPDATE public.accounts SET status = 'cancelled', suspended_reason = 'policy' WHERE id = v_account;
  PERFORM public.account_transition(v_account, 'active', 'admin', NULL, v_admin);
  IF (SELECT status FROM public.accounts WHERE id = v_account) <> 'active'
     OR (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS NOT NULL THEN
    RAISE EXCEPTION 'an admin could not reactivate a policy suspension';
  END IF;
END
$$;

-- Cancelling straight away for breaking the rules records the same lock (080).
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_admin CONSTANT uuid := 'ad000000-0000-4000-8000-000000000079';
  v_from public.account_status_enum;
  v_to public.account_status_enum;
  v_actor text;
  v_before integer;
BEGIN
  FOREACH v_from IN ARRAY ARRAY['trial', 'active', 'past_due', 'suspended']::public.account_status_enum[] LOOP
    FOREACH v_actor IN ARRAY ARRAY['admin', 'system'] LOOP
      UPDATE public.accounts SET status = v_from,
        suspended_reason = CASE WHEN v_from = 'suspended' THEN 'non_payment' END
      WHERE id = v_account;
      PERFORM public.account_transition(v_account, 'cancelled', v_actor, 'policy',
                                        CASE WHEN v_actor = 'admin' THEN v_admin END);
      IF (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS DISTINCT FROM 'policy' THEN
        RAISE EXCEPTION 'cancelling a % account for policy (%) recorded no lock', v_from, v_actor;
      END IF;
      FOREACH v_to IN ARRAY ARRAY['active', 'suspended']::public.account_status_enum[] LOOP
        BEGIN
          PERFORM public.account_transition(v_account, v_to, 'razorpay');
          RAISE EXCEPTION 'a payment moved an account cancelled for policy to %', v_to;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
      END LOOP;
    END LOOP;
  END LOOP;

  -- Cancelled for another reason, then found breaking the rules.
  UPDATE public.accounts SET status = 'cancelled', suspended_reason = NULL WHERE id = v_account;
  SELECT count(*) INTO v_before FROM public.platform_audit_log WHERE account_id = v_account;
  PERFORM public.account_transition(v_account, 'cancelled', 'razorpay', 'policy');
  IF (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS NOT NULL
     OR (SELECT count(*) FROM public.platform_audit_log WHERE account_id = v_account) <> v_before THEN
    RAISE EXCEPTION 'a repeated cancellation without an admin changed the reason';
  END IF;
  PERFORM public.account_transition(v_account, 'cancelled', 'admin', 'policy', v_admin);
  IF (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS DISTINCT FROM 'policy'
     OR (SELECT count(*) FROM public.platform_audit_log WHERE account_id = v_account) <> v_before + 1 THEN
    RAISE EXCEPTION 'an admin could not record policy on a cancelled account with one audit row';
  END IF;

  -- An admin lifts it, and an ordinary cancellation locks nothing.
  PERFORM public.account_transition(v_account, 'active', 'admin', NULL, v_admin);
  PERFORM public.account_transition(v_account, 'cancelled', 'owner', 'requested');
  PERFORM public.account_transition(v_account, 'active', 'razorpay');
  IF (SELECT status FROM public.accounts WHERE id = v_account) <> 'active'
     OR (SELECT suspended_reason FROM public.accounts WHERE id = v_account) IS NOT NULL THEN
    RAISE EXCEPTION 'an ordinary cancellation could not be reactivated by a payment';
  END IF;
END
$$;

-- Suspending and cancelling stop everything that was waiting.
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_user CONSTANT uuid := 'a0000000-0000-4000-8000-000000000079';
  v_to public.account_status_enum;
BEGIN
  INSERT INTO public.automations (id, account_id, user_id, name, trigger_type)
  VALUES ('79000000-0000-4000-8000-000000000001', v_account, v_user, 'A', 'keyword_match');
  INSERT INTO public.flows (id, user_id, account_id, name, trigger_type)
  VALUES ('79000000-0000-4000-8000-000000000002', v_user, v_account, 'A', 'keyword');

  FOREACH v_to IN ARRAY ARRAY['suspended', 'cancelled']::public.account_status_enum[] LOOP
    UPDATE public.accounts SET status = 'active' WHERE id = v_account;
    DELETE FROM public.automation_pending_executions WHERE account_id = v_account;
    DELETE FROM public.flow_runs WHERE account_id = v_account;
    DELETE FROM public.broadcasts WHERE account_id = v_account;
    INSERT INTO public.automation_pending_executions
      (automation_id, account_id, user_id, next_step_position, run_at, status)
    SELECT '79000000-0000-4000-8000-000000000001', v_account, v_user, 0, now(), s
    FROM unnest(ARRAY['pending', 'awaiting_reply', 'running', 'done']) s;
    INSERT INTO public.flow_runs (flow_id, user_id, account_id, status, current_node_key)
    VALUES ('79000000-0000-4000-8000-000000000002', v_user, v_account, 'active', 'start');
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status)
    SELECT v_user, v_account, s, 'probe', s FROM unnest(ARRAY['draft', 'scheduled', 'sending', 'sent']) s;

    PERFORM public.account_transition(v_account, v_to, 'admin', 'policy', 'ad000000-0000-4000-8000-000000000079');

    IF EXISTS (SELECT 1 FROM public.automation_pending_executions
               WHERE account_id = v_account AND status IN ('pending', 'awaiting_reply', 'running'))
       OR (SELECT count(*) FROM public.automation_pending_executions
           WHERE account_id = v_account AND status = 'expired') <> 3 THEN
      RAISE EXCEPTION '%: a waiting automation step was not expired', v_to;
    END IF;
    IF (SELECT count(*) FROM public.flow_runs
        WHERE account_id = v_account AND status = 'timed_out' AND ended_at IS NOT NULL
          AND end_reason = 'account_' || v_to::text) <> 1 THEN
      RAISE EXCEPTION '%: an active flow run was not ended', v_to;
    END IF;
    IF (SELECT count(*) FROM public.flow_run_events e JOIN public.flow_runs r ON r.id = e.flow_run_id
        WHERE r.account_id = v_account AND e.event_type = 'timeout'
          AND e.payload ->> 'reason' = 'account_' || v_to::text) <> 1 THEN
      RAISE EXCEPTION '%: ending a flow run wrote no event', v_to;
    END IF;
    IF (SELECT string_agg(status, ',' ORDER BY name) FROM public.broadcasts WHERE account_id = v_account)
       <> 'draft,failed,failed,sent' THEN
      RAISE EXCEPTION '%: scheduled and sending broadcasts were not stopped', v_to;
    END IF;
  END LOOP;
END
$$;

-- The status is read under the row lock (083), so a suspension made at the same
-- moment stands. start-trial-race.sh proves it with two sessions.
DO $$
BEGIN
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.start_trial_if_created()'::regprocedure)
       NOT LIKE '%FOR NO KEY UPDATE OF a%' THEN
    RAISE EXCEPTION 'start_trial_if_created reads the status without a lock';
  END IF;
END
$$;

-- The owner's first visit starts the trial, and nothing else does.
DO $$
DECLARE
  v_account CONSTANT uuid := current_setting('ci.account')::uuid;
  v_owner CONSTANT uuid := 'a0000000-0000-4000-8000-000000000079';
  v_member CONSTANT uuid := 'b0000000-0000-4000-8000-000000000079';
  v_status public.account_status_enum;
BEGIN
  UPDATE public.profiles SET account_id = v_account, account_role = 'admin' WHERE user_id = v_member;
  FOR v_status IN SELECT unnest(enum_range(NULL::public.account_status_enum)) LOOP
    UPDATE public.accounts SET status = v_status, trial_ends_at = NULL, suspended_reason = NULL WHERE id = v_account;

    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_member, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    IF public.start_trial_if_created() IS NOT NULL THEN
      RAISE EXCEPTION 'a member who is not the owner reached start_trial_if_created';
    END IF;
    RESET ROLE;
    IF (SELECT status FROM public.accounts WHERE id = v_account) <> v_status THEN
      RAISE EXCEPTION 'a member who is not the owner changed the status';
    END IF;

    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.start_trial_if_created();
    RESET ROLE;
    IF (SELECT status FROM public.accounts WHERE id = v_account)
       <> (CASE WHEN v_status = 'created' THEN 'trial'::public.account_status_enum ELSE v_status END) THEN
      RAISE EXCEPTION 'start_trial_if_created did the wrong thing from %', v_status;
    END IF;
  END LOOP;

  -- The server-only functions are closed to browsers.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.account_transition(v_account, 'active', 'owner');
    RAISE EXCEPTION 'a browser called account_transition';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM NOT LIKE 'permission denied for function%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.assert_account_writable(v_account);
    RAISE EXCEPTION 'a browser called assert_account_writable';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM NOT LIKE 'permission denied for function%' THEN RAISE; END IF;
  END;
  RESET ROLE;
  RAISE NOTICE 'account creation checks passed';
END
$$;

ROLLBACK;
