-- Plan limits (docs/SAAS_ARCHITECTURE.md section 6.3, decision 0006): usage
-- rows and counters, the triggers that refuse at a limit, the storage check on
-- uploads, API access and the broadcast quota.
--
-- A refusal is a check_violation whose message and hint are the same code:
-- plan_limit_contacts, plan_limit_users, plan_limit_automations or
-- plan_feature_api. A limit that cannot be read refuses.
--
-- Running 064, 077, 081 or 082 again by hand brings back what this replaces:
-- run this file after them.
--
-- Safe to run twice.

-- ---------- usage ----------
-- One row per account, however the account arises.
CREATE TABLE IF NOT EXISTS public.account_usage (
  account_id      uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  contacts_count  integer NOT NULL DEFAULT 0 CHECK (contacts_count >= 0),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- What is counted per period.
CREATE TABLE IF NOT EXISTS public.usage_counters (
  account_id   uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  metric       text NOT NULL CHECK (metric IN ('broadcast_recipients', 'messages_sent')),
  period_start date NOT NULL,          -- first day of the month in India time,
                                       -- or 2000-01-01 for a 'lifetime' quota
  value        bigint NOT NULL DEFAULT 0 CHECK (value >= 0),
  PRIMARY KEY (account_id, metric, period_start)
);

ALTER TABLE public.account_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_counters ENABLE ROW LEVEL SECURITY;
-- Members and the server read; only the functions below write.
REVOKE ALL ON TABLE public.account_usage FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.usage_counters FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.account_usage TO authenticated, service_role;
GRANT SELECT ON TABLE public.usage_counters TO authenticated, service_role;

DROP POLICY IF EXISTS account_usage_select ON public.account_usage;
CREATE POLICY account_usage_select ON public.account_usage FOR SELECT
  USING (public.is_account_member_any_state(account_id));
DROP POLICY IF EXISTS usage_counters_select ON public.usage_counters;
CREATE POLICY usage_counters_select ON public.usage_counters FOR SELECT
  USING (public.is_account_member_any_state(account_id));

CREATE OR REPLACE FUNCTION public.accounts_create_usage_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.account_usage (account_id) VALUES (NEW.id)
  ON CONFLICT (account_id) DO NOTHING;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.accounts_create_usage_row() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS accounts_create_usage_row ON public.accounts;
CREATE TRIGGER accounts_create_usage_row
  AFTER INSERT ON public.accounts
  FOR EACH ROW EXECUTE FUNCTION public.accounts_create_usage_row();

-- ---------- overrides and features ----------
-- The five limits as whole numbers, and api_access as true or false.
CREATE OR REPLACE FUNCTION public.valid_limit_overrides(p_value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN jsonb_typeof(p_value) = 'object' THEN NOT EXISTS (
    SELECT 1 FROM jsonb_each(p_value) AS e
    WHERE NOT CASE
      WHEN e.key = 'api_access' THEN jsonb_typeof(e.value) = 'boolean'
      WHEN e.key IN ('max_users', 'max_contacts', 'max_broadcast_recipients',
                     'max_active_automations', 'storage_mb')
           AND jsonb_typeof(e.value) = 'number'
        THEN e.value::numeric BETWEEN 0 AND 2147483647 AND e.value::numeric % 1 = 0
      ELSE false
    END
  ) ELSE false END;
$$;

CREATE OR REPLACE FUNCTION public.valid_account_features(p_value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN jsonb_typeof(p_value) = 'object' THEN NOT EXISTS (
    SELECT 1 FROM jsonb_each(p_value) AS e WHERE jsonb_typeof(e.value) <> 'boolean'
  ) ELSE false END;
$$;

-- A CHECK constraint runs as whoever writes the row, and a member may save
-- their account's name, so they need to be able to run these. Both only look
-- at the value given to them.
REVOKE ALL ON FUNCTION public.valid_limit_overrides(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.valid_account_features(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.valid_limit_overrides(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.valid_account_features(jsonb) TO authenticated, service_role;

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.accounts'::regclass AND conname = 'accounts_limit_overrides_valid') THEN
    ALTER TABLE public.accounts ADD CONSTRAINT accounts_limit_overrides_valid
      CHECK (public.valid_limit_overrides(limit_overrides));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.accounts'::regclass AND conname = 'accounts_features_valid') THEN
    ALTER TABLE public.accounts ADD CONSTRAINT accounts_features_valid
      CHECK (public.valid_account_features(features));
  END IF;
END
$do$;

-- ---------- the effective limit: override first, then the plan ----------
-- NULL means it cannot be told, and every caller refuses on that.
CREATE OR REPLACE FUNCTION public.account_limit(p_account_id uuid, p_key text)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    CASE WHEN jsonb_typeof(a.limit_overrides -> p_key) = 'number'
         THEN (a.limit_overrides ->> p_key)::numeric::bigint END,
    CASE p_key
      WHEN 'max_users'                THEN p.max_users
      WHEN 'max_contacts'             THEN p.max_contacts
      WHEN 'max_broadcast_recipients' THEN p.max_broadcast_recipients
      WHEN 'max_active_automations'   THEN p.max_active_automations
      WHEN 'storage_mb'               THEN p.storage_mb
    END::bigint)
  FROM public.accounts a
  JOIN public.plans p ON p.id = a.plan_id
  WHERE a.id = p_account_id;
$$;
REVOKE ALL ON FUNCTION public.account_limit(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_limit(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.account_has_api_access(p_account_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT coalesce(
      CASE WHEN jsonb_typeof(a.limit_overrides -> 'api_access') = 'boolean'
           THEN (a.limit_overrides ->> 'api_access')::boolean END,
      p.api_access)
    FROM public.accounts a
    JOIN public.plans p ON p.id = a.plan_id
    WHERE a.id = p_account_id
  ), false);
$$;
REVOKE ALL ON FUNCTION public.account_has_api_access(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_has_api_access(uuid) TO service_role;

-- ---------- contacts ----------
-- 'inbound' = created because a person messaged the business. Never refused.
ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS created_via text NOT NULL DEFAULT 'app'
    CHECK (created_via IN ('app', 'import', 'api', 'inbound'));

-- Only the server can claim the exemption. A row that already has it keeps it.
CREATE OR REPLACE FUNCTION public.contacts_stamp_created_via()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.created_via = 'inbound' AND current_user NOT IN ('service_role', 'postgres') THEN
    IF TG_OP = 'UPDATE' THEN
      NEW.created_via := OLD.created_via;
    ELSE
      NEW.created_via := 'app';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_stamp_created_via() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS contacts_stamp_created_via ON public.contacts;
CREATE TRIGGER contacts_stamp_created_via
  BEFORE INSERT OR UPDATE OF created_via ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_stamp_created_via();

-- One check per statement: a 5,000-row import is one counter update, not 5,000.
CREATE OR REPLACE FUNCTION public.contacts_count_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT n.account_id,
           count(*) AS total,
           count(*) FILTER (WHERE n.created_via <> 'inbound') AS limited
    FROM new_rows n
    GROUP BY n.account_id
    ORDER BY n.account_id                      -- fixed lock order
  LOOP
    INSERT INTO public.account_usage (account_id) VALUES (r.account_id)
    ON CONFLICT (account_id) DO NOTHING;

    -- The row lock taken by this UPDATE makes simultaneous inserts wait in line.
    UPDATE public.account_usage u
    SET contacts_count = u.contacts_count + r.total, updated_at = now()
    WHERE u.account_id = r.account_id
      AND (r.limited = 0
           OR u.contacts_count + r.total <= public.account_limit(r.account_id, 'max_contacts'));

    IF NOT FOUND THEN
      RAISE EXCEPTION 'plan_limit_contacts'
        USING ERRCODE = 'check_violation', HINT = 'plan_limit_contacts';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_count_insert() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.contacts_count_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.account_usage u
  SET contacts_count = greatest(u.contacts_count - d.total, 0), updated_at = now()
  FROM (SELECT o.account_id, count(*) AS total FROM old_rows o GROUP BY o.account_id) d
  WHERE u.account_id = d.account_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_count_delete() FROM PUBLIC, anon, authenticated;

-- One statement, so that the lock holds until the triggers exist: no contact
-- changes between the count and the counting.
DO $do$
BEGIN
  LOCK TABLE public.contacts IN SHARE ROW EXCLUSIVE MODE;

  INSERT INTO public.account_usage (account_id, contacts_count)
  SELECT a.id, (SELECT count(*) FROM public.contacts c WHERE c.account_id = a.id)
  FROM public.accounts a
  ON CONFLICT (account_id) DO UPDATE SET contacts_count = EXCLUDED.contacts_count;

  DROP TRIGGER IF EXISTS contacts_count_insert ON public.contacts;
  CREATE TRIGGER contacts_count_insert
    AFTER INSERT ON public.contacts
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.contacts_count_insert();
  DROP TRIGGER IF EXISTS contacts_count_delete ON public.contacts;
  CREATE TRIGGER contacts_count_delete
    AFTER DELETE ON public.contacts
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.contacts_count_delete();
END
$do$;

-- ---------- seats: lock, then count. No counter to keep in step. ----------
-- AFTER, so that the count holds every row of the statement, this one too.
CREATE OR REPLACE FUNCTION public.enforce_member_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_members bigint;
  v_limit bigint;
BEGIN
  IF NEW.account_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.account_id IS NOT DISTINCT FROM OLD.account_id THEN
      RETURN NULL;
    END IF;
  END IF;

  -- Two people joining the same account at once queue up here.
  PERFORM 1 FROM public.accounts WHERE id = NEW.account_id FOR NO KEY UPDATE;

  SELECT count(*) INTO v_members FROM public.profiles WHERE account_id = NEW.account_id;

  -- The first member (the owner of a new or personal account) always fits.
  -- This is what keeps sign-up, removal and leaving working: each of those
  -- puts one person into an empty account.
  IF v_members <= 1 THEN
    RETURN NULL;
  END IF;

  v_limit := public.account_limit(NEW.account_id, 'max_users');
  IF v_limit IS NULL OR v_members > v_limit THEN
    RAISE EXCEPTION 'plan_limit_users'
      USING ERRCODE = 'check_violation', HINT = 'plan_limit_users';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_member_limit() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS enforce_member_limit ON public.profiles;
CREATE TRIGGER enforce_member_limit
  AFTER INSERT OR UPDATE OF account_id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_member_limit();

-- ---------- active automations plus active flows: lock, then count ----------
CREATE OR REPLACE FUNCTION public.enforce_active_automation_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_active bigint;
  v_limit bigint;
BEGIN
  PERFORM 1 FROM public.accounts WHERE id = NEW.account_id FOR NO KEY UPDATE;

  SELECT (SELECT count(*) FROM public.automations
          WHERE account_id = NEW.account_id AND is_active)
       + (SELECT count(*) FROM public.flows
          WHERE account_id = NEW.account_id AND status = 'active')
    INTO v_active;

  v_limit := public.account_limit(NEW.account_id, 'max_active_automations');
  IF v_limit IS NULL OR v_active > v_limit THEN
    RAISE EXCEPTION 'plan_limit_automations'
      USING ERRCODE = 'check_violation', HINT = 'plan_limit_automations';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_active_automation_limit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS automations_limit_insert ON public.automations;
CREATE TRIGGER automations_limit_insert
  AFTER INSERT ON public.automations
  FOR EACH ROW WHEN (NEW.is_active)
  EXECUTE FUNCTION public.enforce_active_automation_limit();
DROP TRIGGER IF EXISTS automations_limit_update ON public.automations;
CREATE TRIGGER automations_limit_update
  AFTER UPDATE OF is_active ON public.automations
  FOR EACH ROW WHEN (NEW.is_active AND OLD.is_active IS NOT TRUE)
  EXECUTE FUNCTION public.enforce_active_automation_limit();
DROP TRIGGER IF EXISTS flows_limit_insert ON public.flows;
CREATE TRIGGER flows_limit_insert
  AFTER INSERT ON public.flows
  FOR EACH ROW WHEN (NEW.status = 'active')
  EXECUTE FUNCTION public.enforce_active_automation_limit();
DROP TRIGGER IF EXISTS flows_limit_update ON public.flows;
CREATE TRIGGER flows_limit_update
  AFTER UPDATE OF status ON public.flows
  FOR EACH ROW WHEN (NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active')
  EXECUTE FUNCTION public.enforce_active_automation_limit();

-- ---------- storage ----------
-- Summed from the files themselves each time. Avatars are not counted.
-- NULL when a counted file has no recorded size: the total is then unknown and
-- nothing more may be written. The storage service records the size on every
-- file it keeps; only the row it tries and rolls back has none.
-- '0' is the character after '/', so the two names bound the account's folder
-- and the index on (bucket_id, name COLLATE "C") is used.
CREATE OR REPLACE FUNCTION public.account_storage_bytes(p_account_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN coalesce(bool_and(coalesce(jsonb_typeof(o.metadata -> 'size') = 'number', false)), true)
    THEN coalesce(sum(CASE WHEN jsonb_typeof(o.metadata -> 'size') = 'number'
                           THEN (o.metadata ->> 'size')::numeric END), 0)::bigint
  END
  FROM storage.objects o
  WHERE o.bucket_id IN ('chat-media', 'flow-media')
    AND o.name COLLATE "C" >= 'account-' || p_account_id::text || '/'
    AND o.name COLLATE "C" <  'account-' || p_account_id::text || '0';
$$;
REVOKE ALL ON FUNCTION public.account_storage_bytes(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_storage_bytes(uuid) TO service_role;

-- For the upload policies. The size of the file being added is not known yet,
-- so one file may overshoot.
CREATE OR REPLACE FUNCTION public.my_account_has_storage_room()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = (SELECT auth.uid())
      AND public.account_storage_bytes(p.account_id)
          < public.account_limit(p.account_id, 'storage_mb') * 1048576
  );
$$;
REVOKE ALL ON FUNCTION public.my_account_has_storage_room() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.my_account_has_storage_room() TO authenticated, service_role;

-- The policies of 077 with, on what is written:
--   * room in the account's storage;
--   * no upload link: a file sent to a link given out earlier is not checked
--     again, so links are refused (the app makes none);
--   * only the account's own folder. 055 also allowed <user id>/ in
--     flow-media, which counts towards no account. Old files there can still
--     be read and deleted.
DROP POLICY IF EXISTS "Members can upload chat media" ON storage.objects;
CREATE POLICY "Members can upload chat media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'chat-media'
    AND public.my_account_is_writable()
    AND public.my_account_has_storage_room()
    AND storage.operation() IS DISTINCT FROM 'storage.object.sign_upload_url'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can update chat media" ON storage.objects;
CREATE POLICY "Members can update chat media"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'chat-media'
    AND public.my_account_is_writable()
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  )
  WITH CHECK (
    bucket_id = 'chat-media'
    AND public.my_account_is_writable()
    AND public.my_account_has_storage_room()
    AND storage.operation() IS DISTINCT FROM 'storage.object.sign_upload_url'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can upload flow media" ON storage.objects;
CREATE POLICY "Members can upload flow media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'flow-media'
    AND public.my_account_is_writable()
    AND public.my_account_has_storage_room()
    AND storage.operation() IS DISTINCT FROM 'storage.object.sign_upload_url'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can update flow media" ON storage.objects;
CREATE POLICY "Members can update flow media"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'flow-media'
    AND public.my_account_is_writable()
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  )
  WITH CHECK (
    bucket_id = 'flow-media'
    AND public.my_account_is_writable()
    AND public.my_account_has_storage_room()
    AND storage.operation() IS DISTINCT FROM 'storage.object.sign_upload_url'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

-- Avatars count towards no limit, so a person may keep ten files at most.
-- The UPDATE policy asks too, or a file moved in from another bucket would not
-- be counted.
CREATE OR REPLACE FUNCTION public.my_avatar_folder_has_room()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (SELECT auth.uid()) IS NOT NULL AND (
    SELECT count(*) < 10
    FROM storage.objects o
    WHERE o.bucket_id = 'avatars'
      AND o.name COLLATE "C" >= (SELECT auth.uid())::text || '/'
      AND o.name COLLATE "C" <  (SELECT auth.uid())::text || '0'
  );
$$;
REVOKE ALL ON FUNCTION public.my_avatar_folder_has_room() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.my_avatar_folder_has_room() TO authenticated, service_role;

DROP POLICY IF EXISTS "Users can upload their own avatar" ON storage.objects;
CREATE POLICY "Users can upload their own avatar"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'avatars'
    AND public.my_account_is_writable()
    AND auth.uid()::text = (storage.foldername(name))[1]
    AND public.my_avatar_folder_has_room()
    AND storage.operation() IS DISTINCT FROM 'storage.object.sign_upload_url'
  );

DROP POLICY IF EXISTS "Users can update their own avatar" ON storage.objects;
CREATE POLICY "Users can update their own avatar"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'avatars'
    AND public.my_account_is_writable()
    AND auth.uid()::text = (storage.foldername(name))[1]
  )
  WITH CHECK (
    bucket_id = 'avatars'
    AND public.my_account_is_writable()
    AND auth.uid()::text = (storage.foldername(name))[1]
    AND public.my_avatar_folder_has_room()
    AND storage.operation() IS DISTINCT FROM 'storage.object.sign_upload_url'
  );

-- ---------- API keys ----------
CREATE OR REPLACE FUNCTION public.require_api_plan()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- The server writes with the service role, which no policy stops.
  PERFORM public.assert_account_writable(NEW.account_id);
  IF public.account_has_api_access(NEW.account_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'plan_feature_api'
      USING ERRCODE = 'check_violation', HINT = 'plan_feature_api';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.require_api_plan() FROM PUBLIC, anon, authenticated;
-- Runs after require_api_key_maker (name order), which says who may ask.
DROP TRIGGER IF EXISTS require_api_plan ON public.api_keys;
CREATE TRIGGER require_api_plan
  BEFORE INSERT ON public.api_keys
  FOR EACH ROW EXECUTE FUNCTION public.require_api_plan();

-- Only the server creates keys.
REVOKE INSERT ON TABLE public.api_keys FROM anon, authenticated;

-- ---------- broadcast quota ----------
-- Returns the period that was charged, or NULL when the limit would be passed.
CREATE OR REPLACE FUNCTION public.reserve_quota(p_account_id uuid, p_n integer)
RETURNS date
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit   bigint;
  v_period  date;
  v_charged date;
BEGIN
  IF p_n IS NULL OR p_n <= 0 THEN
    RAISE EXCEPTION 'p_n must be positive' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT public.account_limit(a.id, 'max_broadcast_recipients'),
         CASE WHEN p.broadcast_quota_period = 'lifetime'
              THEN DATE '2000-01-01'
              ELSE date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date
         END
    INTO v_limit, v_period
  FROM public.accounts a
  JOIN public.plans p ON p.id = a.plan_id
  WHERE a.id = p_account_id;

  IF v_limit IS NULL OR p_n > v_limit THEN
    RETURN NULL;
  END IF;

  -- Check and take in one statement. A fresh row is always within the limit
  -- because of the test just above; an existing row is updated only if it stays
  -- within the limit.
  INSERT INTO public.usage_counters AS u (account_id, metric, period_start, value)
  VALUES (p_account_id, 'broadcast_recipients', v_period, p_n)
  ON CONFLICT (account_id, metric, period_start)
  DO UPDATE SET value = u.value + EXCLUDED.value
  WHERE u.value + EXCLUDED.value <= v_limit
  RETURNING u.period_start INTO v_charged;

  RETURN v_charged;          -- NULL when the DO UPDATE was skipped
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_quota(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_quota(uuid, integer) TO service_role;

-- Give back recipients that never reached Meta.
CREATE OR REPLACE FUNCTION public.release_quota(p_account_id uuid, p_period_start date, p_n integer)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.usage_counters
  SET value = greatest(value - greatest(p_n, 0), 0)
  WHERE account_id = p_account_id
    AND metric = 'broadcast_recipients'
    AND period_start = p_period_start;
$$;
REVOKE ALL ON FUNCTION public.release_quota(uuid, date, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_quota(uuid, date, integer) TO service_role;

-- ---------- the admin functions ----------
-- The definition of 082, refusing overrides and features of the wrong shape
-- with a message the admin screens understand.
CREATE OR REPLACE FUNCTION public.admin_update_account(
  p_admin_user_id uuid,
  p_account_id    uuid,
  p_patch         jsonb,
  p_ip            inet,
  p_user_agent    text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_before jsonb;
  v_bad text;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  IF jsonb_typeof(p_patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'field_not_allowed: the patch is not an object' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k INTO v_bad FROM jsonb_object_keys(p_patch) AS k
  WHERE k NOT IN ('name', 'slug', 'plan_id', 'trial_ends_at', 'limit_overrides', 'features')
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'field_not_allowed: %', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- A key that is present must hold an object: a list, a text or null would be
  -- stored as it is.
  SELECT k INTO v_bad FROM unnest(ARRAY['limit_overrides', 'features']) AS k
  WHERE p_patch ? k AND jsonb_typeof(p_patch->k) IS DISTINCT FROM 'object'
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'field_not_allowed: % is not an object', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_patch ? 'limit_overrides' AND NOT public.valid_limit_overrides(p_patch->'limit_overrides') THEN
    RAISE EXCEPTION 'field_not_allowed: limit_overrides holds a value that is not allowed'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_patch ? 'features' AND NOT public.valid_account_features(p_patch->'features') THEN
    RAISE EXCEPTION 'field_not_allowed: features holds a value that is not true or false'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF public.is_reserved_slug(p_patch->>'slug') THEN
    RAISE EXCEPTION 'slug_reserved' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT jsonb_build_object('name', name, 'slug', slug, 'plan_id', plan_id,
           'trial_ends_at', trial_ends_at, 'limit_overrides', limit_overrides, 'features', features)
    INTO v_before
  FROM public.accounts WHERE id = p_account_id FOR NO KEY UPDATE;
  IF v_before IS NULL THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  UPDATE public.accounts SET
    name            = coalesce(p_patch->>'name', name),
    slug            = coalesce(p_patch->>'slug', slug),
    plan_id         = coalesce(p_patch->>'plan_id', plan_id),
    trial_ends_at   = CASE WHEN p_patch ? 'trial_ends_at'
                           THEN (p_patch->>'trial_ends_at')::timestamptz ELSE trial_ends_at END,
    limit_overrides = coalesce(p_patch->'limit_overrides', limit_overrides),
    features        = coalesce(p_patch->'features', features)
  WHERE id = p_account_id;

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, account_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, p_account_id, 'org.update',
          jsonb_build_object('before', v_before, 'patch', p_patch), p_ip, p_user_agent);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_update_account(uuid, uuid, jsonb, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_account(uuid, uuid, jsonb, inet, text)
  TO service_role;

-- The definition of 081, refusing the internal plan.
CREATE OR REPLACE FUNCTION public.admin_update_plan(
  p_admin_user_id uuid,
  p_plan_id       text,
  p_patch         jsonb,
  p_ip            inet,
  p_user_agent    text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_old public.plans%ROWTYPE;
  v_new public.plans%ROWTYPE;
  v_bad text;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  -- The owner's own organizations sit on this plan, without limits.
  IF p_plan_id = 'internal' THEN
    RAISE EXCEPTION 'internal_plan_locked' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF jsonb_typeof(p_patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'field_not_allowed: the patch is not an object' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k INTO v_bad FROM jsonb_object_keys(p_patch) AS k
  WHERE k NOT IN ('max_users', 'max_contacts', 'max_broadcast_recipients', 'broadcast_quota_period',
                  'max_active_automations', 'storage_mb', 'api_access', 'is_public', 'sort_order')
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'field_not_allowed: %', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO v_old FROM public.plans WHERE id = p_plan_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  v_new := jsonb_populate_record(v_old, p_patch);

  UPDATE public.plans SET
    max_users                = v_new.max_users,
    max_contacts             = v_new.max_contacts,
    max_broadcast_recipients = v_new.max_broadcast_recipients,
    broadcast_quota_period   = v_new.broadcast_quota_period,
    max_active_automations   = v_new.max_active_automations,
    storage_mb               = v_new.storage_mb,
    api_access               = v_new.api_access,
    is_public                = v_new.is_public,
    sort_order               = v_new.sort_order,
    updated_at               = now()
  WHERE id = p_plan_id;

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, 'plan.update',
          jsonb_build_object(
            'plan_id', p_plan_id,
            'before', jsonb_build_object(
              'max_users', v_old.max_users,
              'max_contacts', v_old.max_contacts,
              'max_broadcast_recipients', v_old.max_broadcast_recipients,
              'broadcast_quota_period', v_old.broadcast_quota_period,
              'max_active_automations', v_old.max_active_automations,
              'storage_mb', v_old.storage_mb,
              'api_access', v_old.api_access,
              'is_public', v_old.is_public,
              'sort_order', v_old.sort_order),
            'patch', p_patch),
          p_ip, p_user_agent);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_update_plan(uuid, text, jsonb, inet, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_plan(uuid, text, jsonb, inet, text) TO service_role;

NOTIFY pgrst, 'reload schema';
