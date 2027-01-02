-- The job queue and the worker heartbeats (docs/SAAS_ARCHITECTURE.md section
-- 6.5, decision 0008).
--
-- A job holds ids and small numbers only. The server reads the two tables and
-- changes them only through the functions below; a browser reaches neither.
--
-- Where a function needs both an account row and a job row, it takes the
-- account first, so that it waits for a suspension in progress.
--
-- Safe to run twice.

-- ---------- what a payload may hold ----------
-- UUIDs and whole numbers that fit an integer: no text, no phone number, no
-- list, no nested object. The names are identifiers, so that a name cannot
-- carry text either.
CREATE OR REPLACE FUNCTION public.valid_job_payload(p_payload jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_key text;
  v_value jsonb;
  v_number numeric;
  v_keys integer := 0;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RETURN false;
  END IF;
  FOR v_key, v_value IN SELECT e.key, e.value FROM jsonb_each(p_payload) AS e LOOP
    v_keys := v_keys + 1;
    IF v_keys > 10 OR v_key !~ '^[A-Za-z][A-Za-z0-9_]{0,39}$' THEN
      RETURN false;
    END IF;
    IF jsonb_typeof(v_value) = 'string' THEN
      IF (v_value #>> '{}') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RETURN false;
      END IF;
    ELSIF jsonb_typeof(v_value) = 'number' THEN
      v_number := (v_value #>> '{}')::numeric;
      IF v_number <> trunc(v_number) OR v_number < 0 OR v_number > 2147483647 THEN
        RETURN false;
      END IF;
    ELSE
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.valid_job_payload(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.valid_job_payload(jsonb) TO service_role;

-- ---------- tables ----------
CREATE TABLE IF NOT EXISTS public.jobs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id    uuid REFERENCES public.accounts(id) ON DELETE CASCADE,  -- NULL = platform job
  kind          text NOT NULL CONSTRAINT jobs_kind_check CHECK (kind ~ '^[a-z]+\.[a-z]+$'),
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb
                  CONSTRAINT jobs_payload_check CHECK (public.valid_job_payload(payload)),
  status        text NOT NULL DEFAULT 'ready'
                  CONSTRAINT jobs_status_check CHECK (status IN ('ready', 'running', 'done', 'dead')),
  priority      smallint NOT NULL DEFAULT 5
                  CONSTRAINT jobs_priority_check CHECK (priority BETWEEN 1 AND 9),  -- 1 first
  ignores_account_state boolean NOT NULL DEFAULT false,  -- export, delete, billing
  run_at        timestamptz NOT NULL DEFAULT now(),
  attempts      integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL DEFAULT 5 CONSTRAINT jobs_max_attempts_check CHECK (max_attempts >= 1),
  locked_by     text,
  locked_until  timestamptz,
  last_error    text,
  dedupe_key    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

-- At most one live job for each key.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_live_per_dedupe_key
  ON public.jobs (dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status IN ('ready', 'running');
-- A periodic job looks for its key in any status.
CREATE INDEX IF NOT EXISTS jobs_dedupe_key ON public.jobs (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_ready   ON public.jobs (priority, run_at, id) WHERE status = 'ready';
CREATE INDEX IF NOT EXISTS jobs_running ON public.jobs (locked_until) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS jobs_account ON public.jobs (account_id, status);

-- The database grants new tables and sequences to several roles by itself, so
-- start from none.
ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.jobs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.jobs TO service_role;
REVOKE ALL ON SEQUENCE public.jobs_id_seq FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.worker_heartbeats (
  worker_id    text PRIMARY KEY,
  app_version  text,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.worker_heartbeats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.worker_heartbeats FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.worker_heartbeats TO service_role;

-- ---------- adding work ----------
-- Returns the job id, or NULL when a live job with the same key exists.
CREATE OR REPLACE FUNCTION public.enqueue_job(
  p_kind        text,
  p_account_id  uuid        DEFAULT NULL,
  p_payload     jsonb       DEFAULT '{}'::jsonb,
  p_run_at      timestamptz DEFAULT now(),
  p_priority    smallint    DEFAULT 5,
  p_dedupe_key  text        DEFAULT NULL,
  p_ignores_account_state boolean DEFAULT false,
  p_max_attempts integer    DEFAULT 5
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status public.account_status_enum;
  v_id bigint;
BEGIN
  IF p_account_id IS NOT NULL THEN
    SELECT a.status INTO v_status FROM public.accounts a WHERE a.id = p_account_id FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    IF p_ignores_account_state IS NOT TRUE
       AND (v_status IN ('trial', 'active', 'past_due')) IS NOT TRUE THEN
      RAISE EXCEPTION 'account_not_writable' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  INSERT INTO public.jobs
    (kind, account_id, payload, run_at, priority, dedupe_key, ignores_account_state, max_attempts)
  VALUES
    (p_kind, p_account_id, p_payload, p_run_at, p_priority, p_dedupe_key,
     p_ignores_account_state, p_max_attempts)
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('ready', 'running')
  DO NOTHING
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_job(text, uuid, jsonb, timestamptz, smallint, text, boolean, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_job(text, uuid, jsonb, timestamptz, smallint, text, boolean, integer)
  TO service_role;

-- One platform job for each time slot. The key is looked for in every status:
-- the live-only index would let a finished job be queued again at once.
CREATE OR REPLACE FUNCTION public.enqueue_periodic_job(p_kind text, p_every_seconds integer)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key text;
  v_id bigint;
BEGIN
  IF p_every_seconds IS NULL OR p_every_seconds NOT BETWEEN 60 AND 86400 THEN
    RAISE EXCEPTION 'invalid_period' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_key := 'periodic:' || p_kind || ':' || floor(extract(epoch FROM now()) / p_every_seconds)::bigint;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_key, 0));
  IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.dedupe_key = v_key) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.jobs (kind, priority, dedupe_key)
  VALUES (p_kind, 9, v_key)
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('ready', 'running')
  DO NOTHING
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_periodic_job(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_periodic_job(text, integer) TO service_role;

-- ---------- doing work ----------
-- Hand out work: every account's first job before anyone's second.
CREATE OR REPLACE FUNCTION public.claim_jobs(
  p_worker        text,
  p_max           integer,
  p_lease_seconds integer DEFAULT 120
) RETURNS SETOF public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_accounts uuid[];
BEGIN
  IF p_worker IS NULL OR btrim(p_worker) = '' THEN
    RAISE EXCEPTION 'invalid_worker' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_max IS NULL OR p_max NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'invalid_max' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 900 THEN
    RAISE EXCEPTION 'invalid_lease' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 1. Leases that ended. An account whose row is held, by a suspension for
  -- one, is left for the next call: its job must not go back in the queue on
  -- the state from before.
  SELECT coalesce(array_agg(locked.id), '{}') INTO v_accounts
  FROM (
    SELECT a.id FROM public.accounts a
    WHERE a.id IN (SELECT j.account_id FROM public.jobs j
                   WHERE j.status = 'running' AND j.locked_until <= now())
    FOR SHARE SKIP LOCKED
  ) AS locked;

  WITH expired AS MATERIALIZED (
    SELECT j.id FROM public.jobs j
    WHERE j.status = 'running' AND j.locked_until <= now()
      AND (j.account_id IS NULL OR j.account_id = ANY (v_accounts))
    FOR UPDATE SKIP LOCKED
  ),
  dropped AS (
    DELETE FROM public.jobs j
    USING expired e, public.accounts a
    WHERE j.id = e.id AND a.id = j.account_id
      AND NOT j.ignores_account_state
      AND a.status NOT IN ('trial', 'active', 'past_due')
    RETURNING j.id
  )
  UPDATE public.jobs j
  SET status       = CASE WHEN j.attempts >= j.max_attempts THEN 'dead' ELSE 'ready' END,
      finished_at  = CASE WHEN j.attempts >= j.max_attempts THEN now() END,
      run_at       = now() + interval '60 seconds',
      last_error   = 'lease_expired',
      locked_by    = NULL,
      locked_until = NULL
  FROM expired e
  WHERE j.id = e.id AND j.id NOT IN (SELECT d.id FROM dropped d);

  -- 2. Waiting jobs of accounts that may not write.
  DELETE FROM public.jobs
  WHERE id IN (
    SELECT j.id FROM public.jobs j
    JOIN public.accounts a ON a.id = j.account_id
    WHERE j.status = 'ready'
      AND NOT j.ignores_account_state
      AND a.status NOT IN ('trial', 'active', 'past_due')
    FOR UPDATE OF j SKIP LOCKED
  );

  -- 3. Claim.
  RETURN QUERY
  WITH eligible AS (
    SELECT j.id, j.priority, j.run_at,
           row_number() OVER (PARTITION BY j.account_id ORDER BY j.priority, j.run_at, j.id) AS turn
    FROM public.jobs j
    LEFT JOIN public.accounts a ON a.id = j.account_id
    WHERE j.status = 'ready'
      AND j.run_at <= now()
      AND (j.account_id IS NULL
           OR j.ignores_account_state
           OR a.status IN ('trial', 'active', 'past_due'))
  ),
  picked AS MATERIALIZED (
    SELECT j.id
    FROM public.jobs j
    JOIN eligible e ON e.id = j.id
    -- Looked at again on the locked row: it may have changed since.
    WHERE j.status = 'ready' AND j.run_at <= now()
    ORDER BY e.turn, e.priority, e.run_at, j.id
    LIMIT p_max
    FOR UPDATE OF j SKIP LOCKED          -- two workers never take the same row
  )
  UPDATE public.jobs j
  SET status       = 'running',
      attempts     = j.attempts + 1,
      locked_by    = p_worker,
      locked_until = now() + make_interval(secs => p_lease_seconds)
  FROM picked
  WHERE j.id = picked.id
  RETURNING j.*;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_jobs(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_jobs(text, integer, integer) TO service_role;

-- Keep a long job's lease alive. False means the lease was lost: stop working.
CREATE OR REPLACE FUNCTION public.heartbeat_job(p_job_id bigint, p_worker text, p_lease_seconds integer DEFAULT 120)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 900 THEN
    RAISE EXCEPTION 'invalid_lease' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.jobs
  SET locked_until = now() + make_interval(secs => p_lease_seconds)
  WHERE id = p_job_id AND status = 'running' AND locked_by = p_worker AND locked_until > now();
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.heartbeat_job(bigint, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.heartbeat_job(bigint, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.complete_job(p_job_id bigint, p_worker text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.jobs
  SET status = 'done', finished_at = now(), locked_by = NULL, locked_until = NULL
  WHERE id = p_job_id AND status = 'running' AND locked_by = p_worker AND locked_until > now();
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.complete_job(bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_job(bigint, text) TO service_role;

-- Failed: try again later, or bury after the last attempt. NULL means the
-- caller does not hold the job.
CREATE OR REPLACE FUNCTION public.fail_job(p_job_id bigint, p_worker text, p_error text, p_retry_in_seconds integer)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
  v_account_status public.account_status_enum;
  v_job public.jobs;
  v_status text;
BEGIN
  SELECT j.account_id INTO v_account_id FROM public.jobs j WHERE j.id = p_job_id;
  SELECT a.status INTO v_account_status FROM public.accounts a WHERE a.id = v_account_id FOR SHARE;

  SELECT * INTO v_job FROM public.jobs j
  WHERE j.id = p_job_id AND j.status = 'running' AND j.locked_by = p_worker AND j.locked_until > now()
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_job.account_id IS NOT NULL AND NOT v_job.ignores_account_state
     AND (v_account_status IN ('trial', 'active', 'past_due')) IS NOT TRUE THEN
    DELETE FROM public.jobs WHERE id = p_job_id;
    RETURN 'dropped';
  END IF;

  v_status := CASE WHEN v_job.attempts >= v_job.max_attempts THEN 'dead' ELSE 'ready' END;
  UPDATE public.jobs
  SET status       = v_status,
      finished_at  = CASE WHEN v_status = 'dead' THEN now() END,
      run_at       = now() + make_interval(secs => greatest(p_retry_in_seconds, 0)),
      last_error   = left(p_error, 200),
      locked_by    = NULL,
      locked_until = NULL
  WHERE id = p_job_id;
  RETURN v_status;
END;
$$;
REVOKE ALL ON FUNCTION public.fail_job(bigint, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_job(bigint, text, text, integer) TO service_role;

-- For a job that did its share of the work and has more. The same row goes back
-- in the queue, so its key stays held. NULL means the caller does not hold it.
CREATE OR REPLACE FUNCTION public.requeue_job(p_job_id bigint, p_worker text, p_run_in_seconds integer DEFAULT 0)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
  v_account_status public.account_status_enum;
  v_job public.jobs;
BEGIN
  SELECT j.account_id INTO v_account_id FROM public.jobs j WHERE j.id = p_job_id;
  SELECT a.status INTO v_account_status FROM public.accounts a WHERE a.id = v_account_id FOR SHARE;

  SELECT * INTO v_job FROM public.jobs j
  WHERE j.id = p_job_id AND j.status = 'running' AND j.locked_by = p_worker AND j.locked_until > now()
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_job.account_id IS NOT NULL AND NOT v_job.ignores_account_state
     AND (v_account_status IN ('trial', 'active', 'past_due')) IS NOT TRUE THEN
    DELETE FROM public.jobs WHERE id = p_job_id;
    RETURN 'dropped';
  END IF;

  UPDATE public.jobs
  SET status       = 'ready',
      attempts     = 0,
      last_error   = NULL,
      run_at       = now() + make_interval(secs => greatest(p_run_in_seconds, 0)),
      locked_by    = NULL,
      locked_until = NULL
  WHERE id = p_job_id;
  RETURN 'ready';
END;
$$;
REVOKE ALL ON FUNCTION public.requeue_job(bigint, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.requeue_job(bigint, text, integer) TO service_role;

-- ---------- the worker's sign of life ----------
CREATE OR REPLACE FUNCTION public.record_worker_heartbeat(p_worker_id text, p_app_version text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_worker_id IS NULL OR p_worker_id = '' OR length(p_worker_id) > 100 THEN
    RAISE EXCEPTION 'invalid_worker' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.worker_heartbeats (worker_id, app_version, last_seen_at)
  VALUES (p_worker_id, p_app_version, now())
  ON CONFLICT (worker_id) DO UPDATE
    SET app_version = EXCLUDED.app_version, last_seen_at = EXCLUDED.last_seen_at;
END;
$$;
REVOKE ALL ON FUNCTION public.record_worker_heartbeat(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_worker_heartbeat(text, text) TO service_role;

-- ---------- platform admin ----------
-- Put a dead job back in the queue and record who did it.
CREATE OR REPLACE FUNCTION public.admin_retry_job(
  p_admin_user_id uuid,
  p_job_id        bigint,
  p_ip            inet,
  p_user_agent    text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
  v_account_status public.account_status_enum;
  v_job public.jobs;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  SELECT j.account_id INTO v_account_id FROM public.jobs j WHERE j.id = p_job_id;
  SELECT a.status INTO v_account_status FROM public.accounts a WHERE a.id = v_account_id FOR SHARE;

  SELECT * INTO v_job FROM public.jobs j WHERE j.id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_job.status <> 'dead' THEN
    RAISE EXCEPTION 'job_not_dead' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_job.account_id IS NOT NULL AND NOT v_job.ignores_account_state
     AND (v_account_status IN ('trial', 'active', 'past_due')) IS NOT TRUE THEN
    RAISE EXCEPTION 'account_not_writable' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The unique index decides, so a job enqueued at this moment counts too.
  BEGIN
    UPDATE public.jobs
    SET status = 'ready', attempts = 0, run_at = now(), finished_at = NULL
    WHERE id = p_job_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'job_already_live' USING ERRCODE = 'unique_violation';
  END;

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, account_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, v_job.account_id, 'job.retry',
          jsonb_build_object('job_id', v_job.id, 'kind', v_job.kind),
          p_ip, p_user_agent);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_retry_job(uuid, bigint, inet, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_retry_job(uuid, bigint, inet, text) TO service_role;
