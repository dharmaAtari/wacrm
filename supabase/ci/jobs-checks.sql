-- The job queue and the worker heartbeats (migration 091, part 1, decision
-- 0008). The numbers in the comments are the cases of the phase 6a plan, task 1.
--
-- Every block uses probe rows in a transaction that is rolled back. now() does
-- not move inside it, so a lease is ended by moving locked_until back.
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

-- Refused for a missing right, not for anything the statement itself found.
CREATE FUNCTION pg_temp.denied(p_sql text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM LIKE 'permission denied for %' THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'refused for another reason (%): %', SQLERRM, p_sql;
  END;
  RAISE EXCEPTION 'expected permission denied from: %', p_sql;
END
$$;

CREATE FUNCTION pg_temp.expect(p_ok boolean, p_case text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'case % failed', p_case;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid), pg_temp.refused(text, text), pg_temp.denied(text),
  pg_temp.expect(boolean, text)
  TO anon, authenticated, service_role;

-- A and B own the accounts under test. C is a platform owner, D is support.
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000091', 'jobs-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000091', 'jobs-b@ci.test'),
  ('c0000000-0000-4000-8000-000000000091', 'jobs-owner@ci.test'),
  ('d0000000-0000-4000-8000-000000000091', 'jobs-support@ci.test');

INSERT INTO public.platform_admins (user_id, email, role) VALUES
  ('c0000000-0000-4000-8000-000000000091', 'jobs-owner@ci.test', 'owner'),
  ('d0000000-0000-4000-8000-000000000091', 'jobs-support@ci.test', 'support');

DO $$
DECLARE
  v_a uuid;
  v_b uuid;
BEGIN
  SELECT account_id INTO STRICT v_a FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000091';
  SELECT account_id INTO STRICT v_b FROM public.profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000091';
  PERFORM set_config('ci.a', v_a::text, true);
  PERFORM set_config('ci.b', v_b::text, true);
  UPDATE public.accounts SET status = 'active' WHERE id IN (v_a, v_b);
  DELETE FROM public.jobs;
END
$$;

-- 1. A member, and a visitor, reach none of it.
DO $$
DECLARE
  v_role text;
  v_sql text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['authenticated', 'anon'] LOOP
    IF v_role = 'authenticated' THEN
      PERFORM pg_temp.act_as('a0000000-0000-4000-8000-000000000091');
    ELSE
      PERFORM set_config('role', 'anon', true);
    END IF;
    FOREACH v_sql IN ARRAY ARRAY[
      'SELECT count(*) FROM public.jobs',
      'SELECT count(*) FROM public.worker_heartbeats',
      'SELECT nextval(''public.jobs_id_seq'')',
      'SELECT public.valid_job_payload(''{}'')',
      'SELECT public.enqueue_job(''maintenance.prune'')',
      'SELECT public.enqueue_periodic_job(''maintenance.prune'', 60)',
      'SELECT * FROM public.claim_jobs(''w'', 1)',
      'SELECT public.heartbeat_job(1, ''w'')',
      'SELECT public.complete_job(1, ''w'')',
      'SELECT public.fail_job(1, ''w'', ''e'', 60)',
      'SELECT public.requeue_job(1, ''w'')',
      'SELECT public.record_worker_heartbeat(''w'', ''1'')',
      'SELECT public.admin_retry_job(''c0000000-0000-4000-8000-000000000091'', 1, NULL, NULL)'
    ] LOOP
      PERFORM pg_temp.denied(v_sql);
    END LOOP;
    PERFORM set_config('role', 'none', true);
  END LOOP;
END
$$;

-- 2. The server reads the tables and writes them only through the functions.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_sql text;
BEGIN
  FOREACH v_sql IN ARRAY ARRAY[
    'INSERT INTO public.jobs (kind) VALUES (''maintenance.prune'')',
    'UPDATE public.jobs SET status = ''done''',
    'DELETE FROM public.jobs',
    'INSERT INTO public.worker_heartbeats (worker_id) VALUES (''w'')',
    'UPDATE public.worker_heartbeats SET app_version = ''x''',
    'DELETE FROM public.worker_heartbeats',
    'SELECT nextval(''public.jobs_id_seq'')'
  ] LOOP
    PERFORM pg_temp.denied(v_sql);
  END LOOP;
  PERFORM count(*) FROM public.jobs;
  PERFORM count(*) FROM public.worker_heartbeats;
END
$$;

-- 3. A payload holds ids and small numbers, and nothing else.
DO $$
DECLARE
  v_payload text;
  v_id bigint;
BEGIN
  FOREACH v_payload IN ARRAY ARRAY[
    '{"a":"hello"}',
    '{"a":919876543210}',
    '{"a":{"b":1}}',
    '{"a":[1]}',
    '{"a":-1}',
    '{"a":1.5}',
    '{"a":2147483648}',
    '{"a":true}',
    '{"a":null}',
    '{"a":"87000000-0000-4000-8000-000000000001 hello"}',
    '{"hello there":1}',
    '{"919876543210":1}',
    '[1]',
    '"hello"',
    '1',
    '{"a":1,"b":1,"c":1,"d":1,"e":1,"f":1,"g":1,"h":1,"i":1,"j":1,"k":1}'
  ] LOOP
    PERFORM pg_temp.refused(
      format('SELECT public.enqueue_job(%L, NULL, %L::jsonb)', 'maintenance.prune', v_payload),
      '%violates check constraint "jobs_payload_check"%');
  END LOOP;

  v_id := public.enqueue_job('maintenance.prune', NULL,
    '{"broadcast_id":"87000000-0000-4000-8000-00000000000A","a":0,"b":2147483647,"c":1,"d":1,"e":1,"f":1,"g":1,"h":1,"i":1}');
  PERFORM pg_temp.expect(v_id IS NOT NULL, '3 accepted');
  PERFORM pg_temp.expect(public.enqueue_job('maintenance.prune') IS NOT NULL, '3 empty payload');

  FOREACH v_payload IN ARRAY ARRAY['prune', 'Maintenance.prune', 'maintenance.prune.now', 'maintenance prune'] LOOP
    PERFORM pg_temp.refused(format('SELECT public.enqueue_job(%L)', v_payload),
      '%violates check constraint "jobs_kind_check"%');
  END LOOP;
  PERFORM pg_temp.refused('SELECT public.enqueue_job(''a.b'', p_priority => 10::smallint)', '%jobs_priority_check%');
  PERFORM pg_temp.refused('SELECT public.enqueue_job(''a.b'', p_max_attempts => 0)', '%jobs_max_attempts_check%');
  PERFORM pg_temp.refused(
    'SELECT public.enqueue_job(''a.b'', ''99999999-9999-4999-8999-999999999991'')', 'account_not_found');
END
$$;

-- 4. One live job for each key.
RESET ROLE;
DELETE FROM public.jobs;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_first bigint;
BEGIN
  v_first := public.enqueue_job('broadcast.pump', v_a, p_dedupe_key => 'k4');
  PERFORM pg_temp.expect(v_first IS NOT NULL, '4 first');
  PERFORM pg_temp.expect(public.enqueue_job('broadcast.pump', v_a, p_dedupe_key => 'k4') IS NULL, '4 second');
  PERFORM pg_temp.expect((SELECT count(*) = 1 FROM public.jobs WHERE dedupe_key = 'k4'), '4 one row');

  PERFORM pg_temp.expect((SELECT count(*) = 1 FROM public.claim_jobs('w4', 5)), '4 claimed');
  PERFORM pg_temp.expect(public.enqueue_job('broadcast.pump', v_a, p_dedupe_key => 'k4') IS NULL, '4 running');
  PERFORM pg_temp.expect(public.complete_job(v_first, 'w4'), '4 done');
  PERFORM pg_temp.expect(
    (SELECT status = 'done' AND finished_at IS NOT NULL AND locked_by IS NULL AND locked_until IS NULL
     FROM public.jobs WHERE id = v_first), '4 done row');
  PERFORM pg_temp.expect(public.enqueue_job('broadcast.pump', v_a, p_dedupe_key => 'k4') IS NOT NULL, '4 reused');
END
$$;

-- 5. One job for each time slot, whatever became of it.
RESET ROLE;
DELETE FROM public.jobs;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_id bigint;
  v_key CONSTANT text :=
    'periodic:maintenance.prune:' || floor(extract(epoch FROM now()) / 86400)::bigint;
BEGIN
  v_id := public.enqueue_periodic_job('maintenance.prune', 86400);
  PERFORM pg_temp.expect(
    (SELECT dedupe_key = v_key AND priority = 9 AND account_id IS NULL AND status = 'ready'
     FROM public.jobs WHERE id = v_id), '5 the job');
  PERFORM pg_temp.expect(public.enqueue_periodic_job('maintenance.prune', 86400) IS NULL, '5 same slot');

  PERFORM pg_temp.expect((SELECT count(*) = 1 FROM public.claim_jobs('w5', 5)), '5 claimed');
  PERFORM pg_temp.expect(public.complete_job(v_id, 'w5'), '5 done');
  PERFORM pg_temp.expect(public.enqueue_periodic_job('maintenance.prune', 86400) IS NULL, '5 after done');
  PERFORM pg_temp.expect((SELECT count(*) = 1 FROM public.jobs), '5 one row');

  PERFORM pg_temp.refused('SELECT public.enqueue_periodic_job(''maintenance.prune'', 59)', 'invalid_period');
  PERFORM pg_temp.refused('SELECT public.enqueue_periodic_job(''maintenance.prune'', 86401)', 'invalid_period');
  PERFORM pg_temp.refused('SELECT public.enqueue_periodic_job(''maintenance.prune'', NULL)', 'invalid_period');
END
$$;

-- 6. An account that may not write gets no new job, unless the job ignores that.
RESET ROLE;
DELETE FROM public.jobs;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_status text;
BEGIN
  FOREACH v_status IN ARRAY ARRAY['suspended', 'cancelled', 'pending', 'created'] LOOP
    UPDATE public.accounts SET status = v_status::public.account_status_enum WHERE id = v_a;
    SET LOCAL ROLE service_role;
    PERFORM pg_temp.refused(format('SELECT public.enqueue_job(%L, %L)', 'broadcast.pump', v_a),
      'account_not_writable');
    PERFORM pg_temp.expect(
      public.enqueue_job('account.export', v_a, p_ignores_account_state => true) IS NOT NULL,
      '6 ignores ' || v_status);
    RESET ROLE;
  END LOOP;
  FOREACH v_status IN ARRAY ARRAY['trial', 'past_due', 'active'] LOOP
    UPDATE public.accounts SET status = v_status::public.account_status_enum WHERE id = v_a;
    SET LOCAL ROLE service_role;
    PERFORM pg_temp.expect(public.enqueue_job('broadcast.pump', v_a) IS NOT NULL, '6 ' || v_status);
    RESET ROLE;
  END LOOP;
END
$$;

-- 7. Every account's first job before anyone's second.
DELETE FROM public.jobs;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_b CONSTANT uuid := current_setting('ci.b')::uuid;
  v_a_first bigint;
  v_b_first bigint;
  v_got bigint[];
BEGIN
  v_a_first := public.enqueue_job('a.b', v_a);
  PERFORM public.enqueue_job('a.b', v_a);
  PERFORM public.enqueue_job('a.b', v_a);
  v_b_first := public.enqueue_job('a.b', v_b);

  SELECT array_agg(c.id ORDER BY c.id) INTO v_got FROM public.claim_jobs('w7', 2) AS c;
  PERFORM pg_temp.expect(v_got = ARRAY[v_a_first, v_b_first], '7 one of each');
  PERFORM pg_temp.expect(
    (SELECT bool_and(status = 'running' AND attempts = 1 AND locked_by = 'w7'
                     AND locked_until = now() + interval '120 seconds')
     FROM public.jobs WHERE id = ANY (v_got)), '7 claimed rows');
  PERFORM pg_temp.expect((SELECT count(*) = 2 FROM public.claim_jobs('w7', 50, 900)), '7 the rest');
  PERFORM pg_temp.expect((SELECT count(*) = 0 FROM public.claim_jobs('w7', 1, 30)), '7 nothing left');

  -- A job that is not due waits.
  PERFORM public.enqueue_job('a.b', v_a, p_run_at => now() + interval '1 hour');
  PERFORM pg_temp.expect((SELECT count(*) = 0 FROM public.claim_jobs('w7', 5)), '7 not due');

  PERFORM pg_temp.refused('SELECT * FROM public.claim_jobs('''', 1)', 'invalid_worker');
  PERFORM pg_temp.refused('SELECT * FROM public.claim_jobs(NULL, 1)', 'invalid_worker');
  PERFORM pg_temp.refused('SELECT * FROM public.claim_jobs(''w'', 0)', 'invalid_max');
  PERFORM pg_temp.refused('SELECT * FROM public.claim_jobs(''w'', 51)', 'invalid_max');
  PERFORM pg_temp.refused('SELECT * FROM public.claim_jobs(''w'', NULL)', 'invalid_max');
  PERFORM pg_temp.refused('SELECT * FROM public.claim_jobs(''w'', 1, 29)', 'invalid_lease');
  PERFORM pg_temp.refused('SELECT * FROM public.claim_jobs(''w'', 1, 901)', 'invalid_lease');
  PERFORM pg_temp.refused('SELECT public.heartbeat_job(1, ''w'', 901)', 'invalid_lease');
END
$$;

-- 8. A waiting job of an account that was suspended is deleted, not run.
RESET ROLE;
DELETE FROM public.jobs;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_plain bigint;
  v_later bigint;
  v_ignores bigint;
BEGIN
  v_plain := public.enqueue_job('a.b', v_a);
  v_later := public.enqueue_job('a.b', v_a, p_run_at => now() + interval '1 day');
  v_ignores := public.enqueue_job('a.b', v_a, p_ignores_account_state => true);
  UPDATE public.accounts SET status = 'suspended' WHERE id = v_a;

  SET LOCAL ROLE service_role;
  PERFORM pg_temp.expect(
    (SELECT array_agg(c.id) = ARRAY[v_ignores] FROM public.claim_jobs('w8', 5) AS c), '8 claimed');
  PERFORM pg_temp.expect(
    (SELECT count(*) = 0 FROM public.jobs WHERE id IN (v_plain, v_later)), '8 deleted');
  RESET ROLE;
  UPDATE public.accounts SET status = 'active' WHERE id = v_a;
END
$$;

-- 9. An ended lease.
DELETE FROM public.jobs;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_b CONSTANT uuid := current_setting('ci.b')::uuid;
  v_retry bigint;
  v_spent bigint;
  v_dropped bigint;
  v_kept bigint;
BEGIN
  v_retry := public.enqueue_job('a.b', v_a);
  v_spent := public.enqueue_job('a.b', v_a, p_max_attempts => 1);
  v_dropped := public.enqueue_job('a.b', v_b);
  v_kept := public.enqueue_job('a.b', v_b, p_ignores_account_state => true);
  PERFORM pg_temp.expect((SELECT count(*) = 4 FROM public.claim_jobs('w9', 5)), '9 claimed');
  UPDATE public.jobs SET locked_until = now() - interval '1 second';
  UPDATE public.accounts SET status = 'suspended' WHERE id = v_b;

  SET LOCAL ROLE service_role;
  PERFORM pg_temp.expect((SELECT count(*) = 0 FROM public.claim_jobs('w9b', 5)), '9 nothing due');
  PERFORM pg_temp.expect(
    (SELECT status = 'ready' AND run_at = now() + interval '60 seconds' AND last_error = 'lease_expired'
            AND locked_by IS NULL AND locked_until IS NULL AND finished_at IS NULL AND attempts = 1
     FROM public.jobs WHERE id = v_retry), '9 ready again');
  PERFORM pg_temp.expect(
    (SELECT status = 'dead' AND finished_at IS NOT NULL AND last_error = 'lease_expired' AND locked_by IS NULL
     FROM public.jobs WHERE id = v_spent), '9 dead');
  PERFORM pg_temp.expect((SELECT count(*) = 0 FROM public.jobs WHERE id = v_dropped), '9 dropped');
  PERFORM pg_temp.expect((SELECT status = 'ready' FROM public.jobs WHERE id = v_kept), '9 kept');
  RESET ROLE;
  UPDATE public.accounts SET status = 'active' WHERE id = v_b;
END
$$;

-- 10. Only the holder of a live lease may act.
DELETE FROM public.jobs;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_id bigint;
  v_before jsonb;
  v_worker text;
BEGIN
  v_id := public.enqueue_job('a.b', v_a);
  PERFORM public.claim_jobs('w10', 1);

  SET LOCAL ROLE service_role;
  PERFORM pg_temp.expect(public.heartbeat_job(v_id, 'w10', 900), '10 holder beats');
  PERFORM pg_temp.expect(
    (SELECT locked_until = now() + interval '900 seconds' FROM public.jobs WHERE id = v_id), '10 lease moved');

  FOREACH v_worker IN ARRAY ARRAY['other', 'w10'] LOOP
    IF v_worker = 'w10' THEN
      RESET ROLE;
      UPDATE public.jobs SET locked_until = now() - interval '1 second' WHERE id = v_id;
      SET LOCAL ROLE service_role;
    END IF;
    SELECT to_jsonb(j) INTO v_before FROM public.jobs j WHERE id = v_id;
    PERFORM pg_temp.expect(NOT public.heartbeat_job(v_id, v_worker), '10 heartbeat ' || v_worker);
    PERFORM pg_temp.expect(NOT public.complete_job(v_id, v_worker), '10 complete ' || v_worker);
    PERFORM pg_temp.expect(public.fail_job(v_id, v_worker, 'x', 60) IS NULL, '10 fail ' || v_worker);
    PERFORM pg_temp.expect(public.requeue_job(v_id, v_worker) IS NULL, '10 requeue ' || v_worker);
    PERFORM pg_temp.expect(
      (SELECT to_jsonb(j) = v_before FROM public.jobs j WHERE id = v_id), '10 unchanged ' || v_worker);
  END LOOP;
END
$$;

-- 11. A failed job.
RESET ROLE;
DELETE FROM public.jobs;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_b CONSTANT uuid := current_setting('ci.b')::uuid;
  v_retry bigint;
  v_spent bigint;
  v_dropped bigint;
  v_kept bigint;
BEGIN
  v_retry := public.enqueue_job('a.b', v_a);
  v_spent := public.enqueue_job('a.b', v_a, p_max_attempts => 1);
  v_dropped := public.enqueue_job('a.b', v_b);
  v_kept := public.enqueue_job('a.b', v_b, p_ignores_account_state => true);
  PERFORM public.claim_jobs('w11', 5);
  UPDATE public.accounts SET status = 'suspended' WHERE id = v_b;

  SET LOCAL ROLE service_role;
  PERFORM pg_temp.expect(public.fail_job(v_retry, 'w11', repeat('e', 300), 300) = 'ready', '11 ready');
  PERFORM pg_temp.expect(
    (SELECT status = 'ready' AND run_at = now() + interval '300 seconds' AND last_error = repeat('e', 200)
            AND locked_by IS NULL AND locked_until IS NULL AND finished_at IS NULL
     FROM public.jobs WHERE id = v_retry), '11 ready row');
  PERFORM pg_temp.expect(public.fail_job(v_spent, 'w11', 'Error', 60) = 'dead', '11 dead');
  PERFORM pg_temp.expect(
    (SELECT status = 'dead' AND finished_at IS NOT NULL AND locked_by IS NULL
     FROM public.jobs WHERE id = v_spent), '11 dead row');
  PERFORM pg_temp.expect(public.fail_job(v_dropped, 'w11', 'Error', 60) = 'dropped', '11 dropped');
  PERFORM pg_temp.expect((SELECT count(*) = 0 FROM public.jobs WHERE id = v_dropped), '11 row gone');
  PERFORM pg_temp.expect(public.fail_job(v_kept, 'w11', 'Error', 60) = 'ready', '11 kept');
  RESET ROLE;
  UPDATE public.accounts SET status = 'active' WHERE id = v_b;
END
$$;

-- 12. A job with more to do keeps its row and its key.
DELETE FROM public.jobs;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_id bigint;
BEGIN
  v_id := public.enqueue_job('broadcast.pump', v_a, p_dedupe_key => 'k12');
  UPDATE public.jobs SET attempts = 4, last_error = 'Error' WHERE id = v_id;
  PERFORM public.claim_jobs('w12', 1);
  PERFORM pg_temp.expect((SELECT attempts = 5 AND max_attempts = 5 FROM public.jobs WHERE id = v_id), '12 at 5 of 5');

  SET LOCAL ROLE service_role;
  PERFORM pg_temp.expect(public.enqueue_job('broadcast.pump', v_a, p_dedupe_key => 'k12') IS NULL, '12 held');
  PERFORM pg_temp.expect(public.requeue_job(v_id, 'w12', 5) = 'ready', '12 ready');
  PERFORM pg_temp.expect(
    (SELECT status = 'ready' AND attempts = 0 AND last_error IS NULL AND locked_by IS NULL
            AND locked_until IS NULL AND run_at = now() + interval '5 seconds'
     FROM public.jobs WHERE id = v_id), '12 row');
  PERFORM pg_temp.expect(public.enqueue_job('broadcast.pump', v_a, p_dedupe_key => 'k12') IS NULL, '12 still held');

  RESET ROLE;
  UPDATE public.jobs SET run_at = now() WHERE id = v_id;
  PERFORM public.claim_jobs('w12', 1);
  UPDATE public.accounts SET status = 'suspended' WHERE id = v_a;
  SET LOCAL ROLE service_role;
  PERFORM pg_temp.expect(public.requeue_job(v_id, 'w12') = 'dropped', '12 dropped');
  PERFORM pg_temp.expect((SELECT count(*) = 0 FROM public.jobs WHERE id = v_id), '12 row gone');
  RESET ROLE;
  UPDATE public.accounts SET status = 'active' WHERE id = v_a;
END
$$;

-- 13. Retry by a platform owner, and by nobody else.
DELETE FROM public.jobs;
DO $$
DECLARE
  v_a CONSTANT uuid := current_setting('ci.a')::uuid;
  v_dead bigint;
  v_done bigint;
  v_keyed bigint;
  v_user uuid;
  v_call text;
BEGIN
  v_dead := public.enqueue_job('a.b', v_a, '{"n":7}', p_dedupe_key => 'k13');
  v_done := public.enqueue_job('a.b', v_a);
  UPDATE public.jobs SET status = 'dead', attempts = 5, finished_at = now(), run_at = now() - interval '1 day'
  WHERE id = v_dead;
  UPDATE public.jobs SET status = 'done', finished_at = now() WHERE id = v_done;

  SET LOCAL ROLE service_role;
  -- A member's own id, support, and nobody.
  FOREACH v_user IN ARRAY ARRAY['a0000000-0000-4000-8000-000000000091',
                                'd0000000-0000-4000-8000-000000000091', NULL]::uuid[] LOOP
    PERFORM pg_temp.refused(
      format('SELECT public.admin_retry_job(%L, %s, NULL, NULL)', v_user, v_dead), 'not_platform_admin');
  END LOOP;

  v_call := 'SELECT public.admin_retry_job(''c0000000-0000-4000-8000-000000000091'', %s, ''192.0.2.1'', ''ci'')';
  PERFORM pg_temp.refused(format(v_call, -1), 'job_not_found');
  PERFORM pg_temp.refused(format(v_call, v_done), 'job_not_dead');

  RESET ROLE;
  UPDATE public.accounts SET status = 'suspended' WHERE id = v_a;
  SET LOCAL ROLE service_role;
  PERFORM pg_temp.refused(format(v_call, v_dead), 'account_not_writable');

  RESET ROLE;
  UPDATE public.accounts SET status = 'active' WHERE id = v_a;
  v_keyed := public.enqueue_job('a.b', v_a, p_dedupe_key => 'k13');
  SET LOCAL ROLE service_role;
  PERFORM pg_temp.refused(format(v_call, v_dead), 'job_already_live');
  RESET ROLE;
  DELETE FROM public.jobs WHERE id = v_keyed;
  PERFORM pg_temp.expect(
    (SELECT count(*) = 0 FROM public.platform_audit_log WHERE action = 'job.retry' AND account_id = v_a),
    '13 a refusal writes no audit row');

  SET LOCAL ROLE service_role;
  EXECUTE format(v_call, v_dead);
  PERFORM pg_temp.expect(
    (SELECT status = 'ready' AND attempts = 0 AND run_at = now() AND finished_at IS NULL
     FROM public.jobs WHERE id = v_dead), '13 ready');
  PERFORM pg_temp.expect(
    (SELECT count(*) = 1
            AND bool_and(actor = 'admin'
                         AND admin_user_id = 'c0000000-0000-4000-8000-000000000091'
                         AND details = jsonb_build_object('job_id', v_dead, 'kind', 'a.b')
                         AND host(ip) = '192.0.2.1' AND user_agent = 'ci')
     FROM public.platform_audit_log WHERE action = 'job.retry' AND account_id = v_a),
    '13 audit row');
  RESET ROLE;
END
$$;

-- The worker's sign of life.
SET LOCAL ROLE service_role;
DO $$
BEGIN
  PERFORM public.record_worker_heartbeat('ci-worker-91', '1.0.0');
  RESET ROLE;
  UPDATE public.worker_heartbeats SET last_seen_at = now() - interval '1 day' WHERE worker_id = 'ci-worker-91';
  SET LOCAL ROLE service_role;
  PERFORM public.record_worker_heartbeat('ci-worker-91', '1.0.1');
  PERFORM pg_temp.expect(
    (SELECT count(*) = 1 AND bool_and(app_version = '1.0.1' AND last_seen_at = now())
     FROM public.worker_heartbeats WHERE worker_id = 'ci-worker-91'), 'heartbeat upsert');
  PERFORM public.record_worker_heartbeat(repeat('w', 100), NULL);
  PERFORM pg_temp.refused('SELECT public.record_worker_heartbeat('''', ''1'')', 'invalid_worker');
  PERFORM pg_temp.refused('SELECT public.record_worker_heartbeat(NULL, ''1'')', 'invalid_worker');
  PERFORM pg_temp.refused(format('SELECT public.record_worker_heartbeat(%L, %L)', repeat('w', 101), '1'), 'invalid_worker');
END
$$;

ROLLBACK;
