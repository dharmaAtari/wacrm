-- Account states and the write gate (docs/SAAS_ARCHITECTURE.md sections 5.3
-- and 6.1). A business has a lifecycle status; one that is not writable cannot
-- write anywhere, and a cancelled one cannot read either. Switching the status
-- back restores everything.
--
-- Safe to run twice: accounts that exist are set to active only on the first
-- run, so a later run never lifts a suspension.

-- ---------- status ----------
DO $do$
BEGIN
  IF to_regtype('public.account_status_enum') IS NULL THEN
    CREATE TYPE public.account_status_enum AS ENUM
      ('created', 'pending', 'trial', 'active', 'past_due', 'suspended', 'cancelled');
  END IF;
END
$do$;

-- ---------- plans ----------
-- 2147483647 means "no limit".
CREATE TABLE IF NOT EXISTS public.plans (
  id                        text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_]{1,30}$'),
  name                      text NOT NULL,
  price_monthly_paise       integer NOT NULL DEFAULT 0 CHECK (price_monthly_paise >= 0),
  price_yearly_paise        integer NOT NULL DEFAULT 0 CHECK (price_yearly_paise >= 0),
  max_users                 integer NOT NULL CHECK (max_users >= 1),
  max_contacts              integer NOT NULL CHECK (max_contacts >= 0),
  max_broadcast_recipients  integer NOT NULL CHECK (max_broadcast_recipients >= 0),
  broadcast_quota_period    text NOT NULL DEFAULT 'month'
                              CHECK (broadcast_quota_period IN ('month', 'lifetime')),
  max_active_automations    integer NOT NULL CHECK (max_active_automations >= 0),
  storage_mb                integer NOT NULL CHECK (storage_mb >= 0),
  api_access                boolean NOT NULL DEFAULT false,
  is_public                 boolean NOT NULL DEFAULT false,
  sort_order                integer NOT NULL DEFAULT 0,
  razorpay_plan_id_monthly  text,
  razorpay_plan_id_yearly   text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.plans FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, name, price_monthly_paise, price_yearly_paise, max_users, max_contacts,
              max_broadcast_recipients, broadcast_quota_period, max_active_automations,
              storage_mb, api_access, is_public, sort_order)
  ON TABLE public.plans TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.plans TO service_role;
DROP POLICY IF EXISTS plans_select ON public.plans;
CREATE POLICY plans_select ON public.plans FOR SELECT TO authenticated USING (true);

INSERT INTO public.plans
  (id, name, price_monthly_paise, price_yearly_paise, max_users, max_contacts,
   max_broadcast_recipients, broadcast_quota_period, max_active_automations,
   storage_mb, api_access, is_public, sort_order)
VALUES
  ('internal', 'Internal',      0,       0, 2147483647, 2147483647, 2147483647, 'month',    2147483647, 2147483647, true,  false, 0),
  ('trial',    'Trial',         0,       0,          8,      10000,        100, 'lifetime',         25,       1024, true,  false, 1),
  ('starter',  'Starter',   99900,  999000,          3,       2000,       5000, 'month',             5,       1024, false, true,  2),
  ('growth',   'Growth',   199900, 1999000,          8,      10000,      30000, 'month',            25,       5120, true,  true,  3),
  ('business', 'Business', 449900, 4499000,         20,      50000,     100000, 'month',           100,      25600, true,  true,  4)
ON CONFLICT (id) DO NOTHING;

-- ---------- accounts: new columns ----------
-- One statement: the columns and the backfill happen together or not at all.
DO $do$
DECLARE
  v_first_run CONSTANT boolean := NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.accounts'::regclass AND attname = 'status' AND NOT attisdropped
  );
BEGIN
  ALTER TABLE public.accounts
    ADD COLUMN IF NOT EXISTS slug               text,
    ADD COLUMN IF NOT EXISTS status             public.account_status_enum NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS plan_id            text NOT NULL DEFAULT 'trial' REFERENCES public.plans(id),
    ADD COLUMN IF NOT EXISTS trial_days         integer NOT NULL DEFAULT 14 CHECK (trial_days BETWEEN 0 AND 90),
    ADD COLUMN IF NOT EXISTS trial_ends_at      timestamptz,
    ADD COLUMN IF NOT EXISTS current_period_end timestamptz,
    ADD COLUMN IF NOT EXISTS grace_ends_at      timestamptz,
    ADD COLUMN IF NOT EXISTS suspended_at       timestamptz,
    ADD COLUMN IF NOT EXISTS suspended_reason   text CHECK (suspended_reason IN
                                    ('trial_ended', 'non_payment', 'policy', 'requested')),
    ADD COLUMN IF NOT EXISTS cancelled_at       timestamptz,
    ADD COLUMN IF NOT EXISTS delete_after       timestamptz,
    ADD COLUMN IF NOT EXISTS limit_overrides    jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS features           jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS billing_name       text,
    ADD COLUMN IF NOT EXISTS billing_gstin      text CHECK (billing_gstin IS NULL OR
                                    billing_gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
    ADD COLUMN IF NOT EXISTS billing_address    text,
    ADD COLUMN IF NOT EXISTS billing_state_code text CHECK (billing_state_code IS NULL OR
                                    billing_state_code ~ '^[0-9]{2}$'),
    ADD COLUMN IF NOT EXISTS billing_email      text,
    ADD COLUMN IF NOT EXISTS created_by_admin   uuid;  -- no foreign key on purpose

  -- Every account that existed before this migration keeps working, unlimited.
  IF v_first_run THEN
    UPDATE public.accounts SET status = 'active', plan_id = 'internal';
  END IF;
END
$do$;

-- The slug is filled by a trigger, so the existing INSERT INTO accounts
-- statements keep working unchanged.
CREATE OR REPLACE FUNCTION public.accounts_fill_slug()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.slug IS NULL OR NEW.slug = '' THEN
    NEW.slug := 'org-' || replace(NEW.id::text, '-', '');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.accounts_fill_slug() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS accounts_fill_slug ON public.accounts;
CREATE TRIGGER accounts_fill_slug
  BEFORE INSERT ON public.accounts
  FOR EACH ROW EXECUTE FUNCTION public.accounts_fill_slug();

UPDATE public.accounts
SET slug = 'org-' || replace(id::text, '-', '')
WHERE slug IS NULL;

ALTER TABLE public.accounts ALTER COLUMN slug SET NOT NULL;

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.accounts'::regclass AND conname = 'accounts_slug_format') THEN
    ALTER TABLE public.accounts
      ADD CONSTRAINT accounts_slug_format CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.accounts'::regclass AND conname = 'accounts_slug_key') THEN
    ALTER TABLE public.accounts ADD CONSTRAINT accounts_slug_key UNIQUE (slug);
  END IF;
END
$do$;

CREATE INDEX IF NOT EXISTS idx_accounts_status ON public.accounts (status);

-- Browsers read every column but one, and change only an allow-list.
REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.accounts FROM anon, authenticated;
GRANT SELECT (id, name, owner_user_id, created_at, updated_at, default_currency,
              reply_target_minutes, slug, status, plan_id, trial_days, trial_ends_at,
              current_period_end, grace_ends_at, suspended_at, suspended_reason,
              cancelled_at, delete_after, limit_overrides, features, billing_name,
              billing_gstin, billing_address, billing_state_code, billing_email)
  ON TABLE public.accounts TO authenticated;
GRANT UPDATE (name, default_currency, reply_target_minutes,
              billing_name, billing_gstin, billing_address,
              billing_state_code, billing_email)
  ON TABLE public.accounts TO authenticated;

-- ---------- audit log (state changes write to it) ----------
CREATE TABLE IF NOT EXISTS public.platform_audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor         text NOT NULL,            -- 'system', 'razorpay', 'owner', 'admin'
  admin_user_id uuid,                     -- no foreign key: the row outlives the admin
  account_id    uuid,                     -- no foreign key: the row outlives the account
  action        text NOT NULL,            -- 'org.create', 'org.status', 'payment.record', ...
  details       jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_platform_audit_account ON public.platform_audit_log (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_platform_audit_action  ON public.platform_audit_log (action, created_at DESC);

ALTER TABLE public.platform_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_audit_log FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.platform_audit_log_id_seq FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.platform_audit_log TO service_role;

CREATE OR REPLACE FUNCTION public.reject_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION '% rows cannot be changed or deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
REVOKE ALL ON FUNCTION public.reject_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS platform_audit_log_no_change ON public.platform_audit_log;
CREATE TRIGGER platform_audit_log_no_change
  BEFORE UPDATE OR DELETE ON public.platform_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.reject_change();
DROP TRIGGER IF EXISTS platform_audit_log_no_truncate ON public.platform_audit_log;
CREATE TRIGGER platform_audit_log_no_truncate
  BEFORE TRUNCATE ON public.platform_audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_change();

-- ---------- membership ----------
-- Member with at least that role, whatever the account's status.
CREATE OR REPLACE FUNCTION public.is_account_member_any_state(
  target_account_id uuid,
  min_role public.account_role_enum DEFAULT 'viewer'
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = (SELECT auth.uid())
      AND p.account_id = target_account_id
      AND CASE p.account_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
          >=
          CASE min_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
  );
$$;

-- Same signature as before, so no read policy changes. A cancelled account is
-- no longer readable.
CREATE OR REPLACE FUNCTION public.is_account_member(
  target_account_id uuid,
  min_role public.account_role_enum DEFAULT 'viewer'
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN public.accounts a ON a.id = p.account_id
    WHERE p.user_id = (SELECT auth.uid())
      AND p.account_id = target_account_id
      AND a.status <> 'cancelled'
      AND CASE p.account_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
          >=
          CASE min_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
  );
$$;

-- For write policies. The default role is 'viewer' so that the rewrite below
-- never changes which role a policy asks for.
CREATE OR REPLACE FUNCTION public.can_write_account(
  target_account_id uuid,
  min_role public.account_role_enum DEFAULT 'viewer'
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN public.accounts a ON a.id = p.account_id
    WHERE p.user_id = (SELECT auth.uid())
      AND p.account_id = target_account_id
      AND a.status IN ('trial', 'active', 'past_due')
      AND CASE p.account_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
          >=
          CASE min_role
            WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'agent' THEN 2 WHEN 'viewer' THEN 1
          END
  );
$$;

-- One user belongs to one account, so storage policies can ask about "mine".
CREATE OR REPLACE FUNCTION public.my_account_is_writable()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    JOIN public.accounts a ON a.id = p.account_id
    WHERE p.user_id = (SELECT auth.uid())
      AND a.status IN ('trial', 'active', 'past_due')
  );
$$;

CREATE OR REPLACE FUNCTION public.my_account_is_readable()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    JOIN public.accounts a ON a.id = p.account_id
    WHERE p.user_id = (SELECT auth.uid())
      AND a.status <> 'cancelled'
  );
$$;

-- For use inside browser-callable functions.
CREATE OR REPLACE FUNCTION public.assert_account_writable(p_account_id uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = p_account_id AND a.status IN ('trial', 'active', 'past_due')
  ) THEN
    RAISE EXCEPTION 'account_not_writable' USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.is_account_member_any_state(uuid, public.account_role_enum) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.is_account_member(uuid, public.account_role_enum)           FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.can_write_account(uuid, public.account_role_enum)           FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.my_account_is_writable()                                    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.my_account_is_readable()                                    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_account_writable(uuid)                               FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_account_member_any_state(uuid, public.account_role_enum) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_account_member(uuid, public.account_role_enum)           TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_write_account(uuid, public.account_role_enum)           TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_is_writable()                                    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_is_readable()                                    TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_account_writable(uuid)                               TO service_role;

-- ---------- policies that must work in every status ----------
DROP POLICY IF EXISTS accounts_select ON public.accounts;
CREATE POLICY accounts_select ON public.accounts FOR SELECT
  USING (public.is_account_member_any_state(id));
DROP POLICY IF EXISTS accounts_update ON public.accounts;
CREATE POLICY accounts_update ON public.accounts FOR UPDATE
  USING (public.is_account_member_any_state(id, 'admin'))
  WITH CHECK (public.is_account_member_any_state(id, 'admin'));

-- Invitations: creating needs a writable account; deleting does not.
DROP POLICY IF EXISTS account_invitations_modify ON public.account_invitations;
DROP POLICY IF EXISTS account_invitations_insert ON public.account_invitations;
CREATE POLICY account_invitations_insert ON public.account_invitations FOR INSERT
  WITH CHECK (public.can_write_account(account_id, 'admin'));
DROP POLICY IF EXISTS account_invitations_delete ON public.account_invitations;
CREATE POLICY account_invitations_delete ON public.account_invitations FOR DELETE
  USING (public.is_account_member(account_id, 'admin'));

-- ---------- every other write policy: is_account_member -> can_write_account ----------
DO $do$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'public'
      AND cmd <> 'SELECT'
      AND (coalesce(qual, '') LIKE '%is\_account\_member(%'
           OR coalesce(with_check, '') LIKE '%is\_account\_member(%')
      -- Safety actions that stay allowed while suspended:
      AND (tablename, policyname) NOT IN (
        ('api_keys', 'api_keys_update'),
        ('api_keys', 'api_keys_delete'),
        ('webhook_endpoints', 'webhook_endpoints_update'),
        ('webhook_endpoints', 'webhook_endpoints_delete'),
        ('account_invitations', 'account_invitations_delete')
      )
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON %I.%I %s %s',
      r.policyname, r.schemaname, r.tablename,
      CASE WHEN r.qual IS NOT NULL
           THEN 'USING (' || replace(r.qual, 'is_account_member(', 'can_write_account(') || ')'
           ELSE '' END,
      CASE WHEN r.with_check IS NOT NULL
           THEN 'WITH CHECK (' || replace(r.with_check, 'is_account_member(', 'can_write_account(') || ')'
           ELSE '' END
    );
  END LOOP;
END
$do$;

-- ---------- storage ----------
-- The policies of 008, 043 and 055 with one line added to each. Reading and
-- deleting your own avatar stays as it was.
DROP POLICY IF EXISTS "Members can upload chat media" ON storage.objects;
CREATE POLICY "Members can upload chat media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'chat-media'
    AND public.my_account_is_writable()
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
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can delete chat media" ON storage.objects;
CREATE POLICY "Members can delete chat media"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'chat-media'
    AND public.my_account_is_writable()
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
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || p.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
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
        AND (
          ('account-' || p.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
    )
  )
  WITH CHECK (
    bucket_id = 'flow-media'
    AND public.my_account_is_writable()
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || p.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
    )
  );

DROP POLICY IF EXISTS "Members can delete flow media" ON storage.objects;
CREATE POLICY "Members can delete flow media"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'flow-media'
    AND public.my_account_is_writable()
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role IN ('owner', 'admin', 'agent')
        AND (
          ('account-' || p.account_id::text) = (storage.foldername(name))[1]
          OR auth.uid()::text = (storage.foldername(name))[1]
        )
    )
  );

DROP POLICY IF EXISTS "Members can read chat media" ON storage.objects;
CREATE POLICY "Members can read chat media"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'chat-media'
    AND public.my_account_is_readable()
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can read flow media" ON storage.objects;
CREATE POLICY "Members can read flow media"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'flow-media'
    AND public.my_account_is_readable()
    AND (
      EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.user_id = auth.uid()
          AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
      )
      OR auth.uid()::text = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Users can upload their own avatar" ON storage.objects;
CREATE POLICY "Users can upload their own avatar"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'avatars'
    AND public.my_account_is_writable()
    AND auth.uid()::text = (storage.foldername(name))[1]
  );

DROP POLICY IF EXISTS "Users can update their own avatar" ON storage.objects;
CREATE POLICY "Users can update their own avatar"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'avatars'
    AND public.my_account_is_writable()
    AND auth.uid()::text = (storage.foldername(name))[1]
  );

-- ---------- the only way a status changes ----------
CREATE OR REPLACE FUNCTION public.account_transition(
  p_account_id    uuid,
  p_to            public.account_status_enum,
  p_actor         text,                      -- 'system', 'razorpay', 'owner', 'admin'
  p_reason        text  DEFAULT NULL,
  p_admin_user_id uuid  DEFAULT NULL,
  p_details       jsonb DEFAULT '{}'::jsonb
) RETURNS public.account_status_enum
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v public.accounts%ROWTYPE;
BEGIN
  SELECT * INTO v FROM public.accounts WHERE id = p_account_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v.status = p_to THEN
    RETURN v.status;                         -- repeated events change nothing
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('created',   'trial'),     ('created',   'active'),    ('created',  'suspended'),
      ('pending',   'trial'),     ('pending',   'active'),    ('pending',  'suspended'),
      ('trial',     'active'),    ('trial',     'suspended'), ('trial',    'cancelled'),
      ('active',    'past_due'),  ('active',    'suspended'), ('active',   'cancelled'),
      ('past_due',  'active'),    ('past_due',  'suspended'), ('past_due', 'cancelled'),
      ('suspended', 'active'),    ('suspended', 'trial'),     ('suspended', 'cancelled'),
      ('cancelled', 'active'),    ('cancelled', 'suspended')
    ) AS allowed(from_status, to_status)
    WHERE allowed.from_status = v.status::text AND allowed.to_status = p_to::text
  ) THEN
    RAISE EXCEPTION 'invalid_transition: % to %', v.status, p_to
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- A payment must not lift a suspension imposed for breaking the rules.
  IF v.status = 'suspended' AND v.suspended_reason = 'policy' AND p_admin_user_id IS NULL THEN
    RAISE EXCEPTION 'policy_suspension_needs_admin' USING ERRCODE = 'insufficient_privilege';
  END IF;

  UPDATE public.accounts SET
    status = p_to,
    trial_ends_at = CASE
      WHEN p_to = 'trial' AND (trial_ends_at IS NULL OR trial_ends_at < now())
        THEN now() + make_interval(days => trial_days)
      ELSE trial_ends_at END,
    grace_ends_at = CASE
      WHEN p_to = 'past_due' THEN now() + interval '7 days'
      WHEN p_to IN ('active', 'trial') THEN NULL
      ELSE grace_ends_at END,
    suspended_at = CASE
      WHEN p_to = 'suspended' THEN now()
      WHEN p_to IN ('active', 'trial') THEN NULL
      ELSE suspended_at END,
    suspended_reason = CASE
      WHEN p_to = 'suspended' THEN coalesce(p_reason, 'non_payment')
      WHEN p_to IN ('active', 'trial') THEN NULL
      ELSE suspended_reason END,
    cancelled_at = CASE
      WHEN p_to = 'cancelled' THEN now()
      WHEN p_to = 'active' THEN NULL
      ELSE cancelled_at END,
    delete_after = CASE
      WHEN p_to = 'cancelled' THEN now() + interval '30 days'
      WHEN p_to = 'active' THEN NULL
      ELSE delete_after END
  WHERE id = p_account_id;

  -- Nothing that was waiting may fire late, after the customer pays again.
  IF p_to IN ('suspended', 'cancelled') THEN
    UPDATE public.automation_pending_executions
    SET status = 'expired'
    WHERE account_id = p_account_id AND status IN ('pending', 'awaiting_reply', 'running');

    WITH ended AS (
      UPDATE public.flow_runs
      SET status = 'timed_out', ended_at = now(), end_reason = 'account_' || p_to::text
      WHERE account_id = p_account_id AND status = 'active'
      RETURNING id, current_node_key
    )
    INSERT INTO public.flow_run_events (flow_run_id, event_type, node_key, payload)
    SELECT id, 'timeout', current_node_key, jsonb_build_object('reason', 'account_' || p_to::text)
    FROM ended;

    -- A broadcast in progress stops. Its unsent recipients stay 'pending', so
    -- it can be resumed after payment; it never restarts by itself.
    UPDATE public.broadcasts
    SET status = 'failed'
    WHERE account_id = p_account_id AND status IN ('scheduled', 'sending');
  END IF;

  INSERT INTO public.platform_audit_log (actor, admin_user_id, account_id, action, details)
  VALUES (p_actor, p_admin_user_id, p_account_id, 'org.status',
          coalesce(p_details, '{}'::jsonb)
            || jsonb_build_object('from', v.status, 'to', p_to, 'reason', p_reason));

  RETURN p_to;
END;
$$;
REVOKE ALL ON FUNCTION public.account_transition(uuid, public.account_status_enum, text, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_transition(uuid, public.account_status_enum, text, text, uuid, jsonb)
  TO service_role;

-- The owner's first visit starts the trial. Acts only on the caller's own
-- account, only for its owner, only from 'created'.
CREATE OR REPLACE FUNCTION public.start_trial_if_created()
RETURNS public.account_status_enum
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
  v_status public.account_status_enum;
BEGIN
  SELECT a.id, a.status INTO v_account_id, v_status
  FROM public.profiles p
  JOIN public.accounts a ON a.id = p.account_id
  WHERE p.user_id = (SELECT auth.uid()) AND p.account_role = 'owner';

  IF v_account_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_status <> 'created' THEN
    RETURN v_status;
  END IF;
  RETURN public.account_transition(v_account_id, 'trial', 'owner', 'first_login');
END;
$$;
REVOKE ALL ON FUNCTION public.start_trial_if_created() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_trial_if_created() TO authenticated, service_role;

-- ---------- timers skip accounts that may not send ----------
CREATE OR REPLACE FUNCTION public.claimable_automation_executions(
  p_now timestamptz,
  p_total_limit integer,
  p_per_account_limit integer
)
RETURNS SETOF public.automation_pending_executions
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH ranked AS (
    SELECT pe.id,
      row_number() OVER (PARTITION BY pe.account_id ORDER BY pe.run_at, pe.id) AS rn
    FROM public.automation_pending_executions pe
    JOIN public.accounts a ON a.id = pe.account_id
    WHERE pe.status = 'pending'
      AND pe.run_at <= p_now
      AND a.status IN ('trial', 'active', 'past_due')
  )
  SELECT pe.*
  FROM public.automation_pending_executions pe
  JOIN ranked r ON r.id = pe.id
  WHERE r.rn <= greatest(p_per_account_limit, 1)
  ORDER BY r.rn, pe.run_at, pe.id
  LIMIT greatest(p_total_limit, 0);
$$;
REVOKE ALL ON FUNCTION public.claimable_automation_executions(timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claimable_automation_executions(timestamptz, integer, integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.list_timed_out_flow_runs(
  p_now TIMESTAMPTZ,
  p_limit INTEGER
) RETURNS TABLE (
  id UUID,
  last_advanced_at TIMESTAMPTZ,
  fallback_policy JSONB
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT r.id, r.last_advanced_at, f.fallback_policy
  FROM flow_runs r
  LEFT JOIN flows f ON f.id = r.flow_id
  JOIN accounts a ON a.id = r.account_id
  WHERE r.status = 'active'
    AND a.status IN ('trial', 'active', 'past_due')
    AND r.last_advanced_at <= p_now - make_interval(secs => 3600 * (
      CASE
        WHEN jsonb_typeof(f.fallback_policy->'on_timeout_hours') = 'number'
          AND (f.fallback_policy->>'on_timeout_hours')::NUMERIC > 0
        THEN LEAST((f.fallback_policy->>'on_timeout_hours')::NUMERIC, 87600)
        ELSE 24
      END
    )::DOUBLE PRECISION)
  ORDER BY r.last_advanced_at, r.id
  LIMIT GREATEST(p_limit, 0);
$$;

-- ---------- browser-callable functions that write ----------
-- Each is its latest definition plus the gate. remove_account_member,
-- leave_account and transfer_account_ownership stay open.
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  PERFORM public.assert_account_writable(v_inv.account_id);

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_member_role(
  p_user_id UUID,
  p_new_role account_role_enum
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_account_id UUID;
  v_caller_role account_role_enum;
  v_target_account_id UUID;
  v_target_role account_role_enum;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM profiles
  WHERE user_id IN (auth.uid(), p_user_id)
  ORDER BY user_id
  FOR UPDATE;

  SELECT account_id, account_role
  INTO v_caller_account_id, v_caller_role
  FROM profiles
  WHERE user_id = auth.uid();

  IF v_caller_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;

  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_account_writable(v_caller_account_id);

  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Cannot change your own role'
      USING ERRCODE = '22023';
  END IF;

  SELECT account_id, account_role
  INTO v_target_account_id, v_target_role
  FROM profiles
  WHERE user_id = p_user_id;

  IF v_target_account_id IS NULL THEN
    RAISE EXCEPTION 'Target user not found' USING ERRCODE = '22023';
  END IF;

  IF v_target_account_id <> v_caller_account_id THEN
    RAISE EXCEPTION 'Target user is not a member of your account'
      USING ERRCODE = '42501';
  END IF;

  IF v_target_role = 'owner' THEN
    RAISE EXCEPTION 'Use transfer_account_ownership to demote an owner'
      USING ERRCODE = '22023';
  END IF;
  IF p_new_role = 'owner' THEN
    RAISE EXCEPTION 'Use transfer_account_ownership to promote to owner'
      USING ERRCODE = '22023';
  END IF;

  UPDATE profiles
  SET account_role = p_new_role
  WHERE user_id = p_user_id;
END;
$$;

-- replace_flow_graph writes only after calling this one.
CREATE OR REPLACE FUNCTION public.replace_flow_nodes(
  p_flow_id UUID,
  p_nodes JSONB
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account_id UUID;
  v_cancelled INTEGER;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  IF p_nodes IS NULL OR jsonb_typeof(p_nodes) <> 'array' THEN
    RAISE EXCEPTION 'p_nodes must be a JSON array' USING ERRCODE = '22023';
  END IF;

  SELECT account_id INTO v_account_id
  FROM flows
  WHERE id = p_flow_id
  FOR UPDATE;

  IF v_account_id IS NULL OR NOT is_account_member(v_account_id, 'agent') THEN
    RAISE EXCEPTION 'Flow not found' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_account_writable(v_account_id);

  DELETE FROM flow_nodes WHERE flow_id = p_flow_id;

  INSERT INTO flow_nodes (flow_id, node_key, node_type, config, position_x, position_y)
  SELECT
    p_flow_id,
    n->>'node_key',
    n->>'node_type',
    COALESCE(n->'config', '{}'::jsonb),
    COALESCE((n->>'position_x')::INTEGER, 0),
    COALESCE((n->>'position_y')::INTEGER, 0)
  FROM jsonb_array_elements(p_nodes) AS n;

  UPDATE flow_runs r
  SET status = 'cancelled',
      ended_at = NOW(),
      end_reason = 'current_node_removed'
  WHERE r.flow_id = p_flow_id
    AND r.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM flow_nodes fn
      WHERE fn.flow_id = p_flow_id
        AND fn.node_key = r.current_node_key
    );
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;

  RETURN v_cancelled;
END;
$$;

CREATE OR REPLACE FUNCTION public.acquire_broadcast_delivery_lease(
  p_broadcast_id UUID
) RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lease TIMESTAMPTZ;
BEGIN
  UPDATE broadcasts b
  SET delivery_lease_until = now() + INTERVAL '5 minutes'
  WHERE b.id = p_broadcast_id
    AND public.can_write_account(b.account_id, 'agent')
    AND (b.delivery_lease_until IS NULL OR b.delivery_lease_until < now())
    AND (b.delivery_locked_at IS NULL OR b.delivery_locked_at < now() - INTERVAL '30 minutes')
  RETURNING b.delivery_lease_until INTO v_lease;
  RETURN v_lease;
END;
$$;

CREATE OR REPLACE FUNCTION public.renew_broadcast_delivery_lease(
  p_broadcast_id UUID,
  p_held TIMESTAMPTZ
) RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lease TIMESTAMPTZ;
BEGIN
  UPDATE broadcasts b
  SET delivery_lease_until = now() + INTERVAL '5 minutes'
  WHERE b.id = p_broadcast_id
    AND public.can_write_account(b.account_id, 'agent')
    AND b.delivery_lease_until = p_held
  RETURNING b.delivery_lease_until INTO v_lease;
  RETURN v_lease;
END;
$$;

-- ---------- dashboard numbers ----------
CREATE OR REPLACE FUNCTION public.dashboard_overview(
  p_days INTEGER,
  p_tz TEXT DEFAULT 'UTC'
) RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_tz TEXT := 'UTC';
  v_now TIMESTAMPTZ := now();
  v_start TIMESTAMPTZ;
  v_prev_start TIMESTAMPTZ;
  v_prev_end TIMESTAMPTZ;
  v_unit TEXT;
  v_step INTERVAL;
  v_target INTEGER;
  v_attention JSONB;
  v_replies JSONB;
  v_volume JSONB;
  v_kpis JSONB;
  v_pipeline JSONB;
  v_campaigns JSONB;
  v_setup JSONB;
BEGIN
  SELECT p.account_id INTO v_account
  FROM profiles p
  WHERE p.user_id = auth.uid();

  IF v_account IS NULL THEN
    RAISE EXCEPTION 'caller is not a member of an account' USING ERRCODE = '42501';
  END IF;

  -- This function skips row-level security, so it asks for itself.
  IF NOT public.is_account_member(v_account) THEN
    RAISE EXCEPTION 'account_cancelled' USING ERRCODE = '42501';
  END IF;

  IF p_days IS NULL OR p_days NOT IN (1, 7, 30, 90) THEN
    RAISE EXCEPTION 'p_days must be one of 1, 7, 30, 90' USING ERRCODE = '22023';
  END IF;

  IF p_tz IS NOT NULL THEN
    BEGIN
      PERFORM v_now AT TIME ZONE p_tz;
      v_tz := p_tz;
    EXCEPTION WHEN invalid_parameter_value THEN
      v_tz := 'UTC';
    END;
  END IF;

  v_start := (date_trunc('day', v_now AT TIME ZONE v_tz) - make_interval(days => p_days - 1)) AT TIME ZONE v_tz;
  v_prev_start := v_start - make_interval(days => p_days);
  v_prev_end := v_now - make_interval(days => p_days);
  v_unit := CASE WHEN p_days = 1 THEN 'hour' ELSE 'day' END;
  v_step := CASE WHEN p_days = 1 THEN interval '1 hour' ELSE interval '1 day' END;

  SELECT a.reply_target_minutes INTO v_target FROM accounts a WHERE a.id = v_account;
  v_target := COALESCE(v_target, 5);

  WITH awaiting AS (
    SELECT
      c.id,
      c.contact_id,
      c.assigned_agent_id,
      c.last_message_text,
      c.last_inbound_at,
      (c.ai_autoreply_disabled AND c.ai_handoff_summary IS NOT NULL) AS handed_off,
      COALESCE((
        SELECT min(m.created_at)
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.sender_type = 'customer'
          AND m.created_at > COALESCE(c.last_reply_at, '-infinity'::timestamptz)
      ), c.last_inbound_at) AS waiting_since
    FROM conversations c
    WHERE c.account_id = v_account
      AND c.status <> 'closed'
      AND c.last_inbound_at IS NOT NULL
      AND (c.last_reply_at IS NULL OR c.last_reply_at < c.last_inbound_at)
  ),
  failed AS (
    SELECT m.id, m.conversation_id, m.content_text, m.error_code, m.error_title, m.created_at,
           ct.name AS contact_name, ct.phone AS contact_phone
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN contacts ct ON ct.id = c.contact_id
    WHERE c.account_id = v_account
      AND m.sender_type <> 'customer'
      AND m.status = 'failed'
      AND m.created_at >= v_now - interval '24 hours'
  )
  SELECT jsonb_build_object(
    'waiting', (SELECT count(*) FROM awaiting),
    'oldestWaitingSince', (SELECT min(waiting_since) FROM awaiting),
    'waitingOverTarget', (SELECT count(*) FROM awaiting WHERE waiting_since < v_now - make_interval(mins => v_target)),
    'unassigned', (
      SELECT count(*) FROM conversations c
      WHERE c.account_id = v_account AND c.status = 'open' AND c.assigned_agent_id IS NULL
    ),
    'windowsClosing', (
      SELECT count(*) FROM awaiting
      WHERE last_inbound_at > v_now - interval '24 hours'
        AND last_inbound_at <= v_now - interval '22 hours'
    ),
    'failed', (SELECT count(*) FROM failed),
    'failedMessages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', f.id,
        'conversationId', f.conversation_id,
        'contactName', f.contact_name,
        'contactPhone', f.contact_phone,
        'preview', left(f.content_text, 120),
        'errorCode', f.error_code,
        'errorTitle', f.error_title,
        'at', f.created_at
      ) ORDER BY f.created_at DESC)
      FROM (SELECT * FROM failed ORDER BY created_at DESC LIMIT 10) f
    ), '[]'::jsonb),
    'queue', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'conversationId', q.id,
        'contactName', ct.name,
        'contactPhone', ct.phone,
        'avatarUrl', ct.avatar_url,
        'preview', left(q.last_message_text, 120),
        'waitingSince', q.waiting_since,
        'windowClosesAt', q.last_inbound_at + interval '24 hours',
        'assignedAgentId', q.assigned_agent_id,
        'handedOff', COALESCE(q.handed_off, false)
      ) ORDER BY q.waiting_since)
      FROM (SELECT * FROM awaiting ORDER BY waiting_since LIMIT 6) q
      LEFT JOIN contacts ct ON ct.id = q.contact_id
    ), '[]'::jsonb)
  ) INTO v_attention;

  WITH msgs AS (
    SELECT m.id, m.conversation_id, m.sender_type, m.ai_generated, m.status, m.created_at
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.account_id = v_account
      AND m.created_at >= v_prev_start - interval '1 day'
  ),
  streams AS (
    SELECT
      'human'::text AS kind,
      conversation_id,
      created_at,
      sender_type = 'customer' AS is_customer,
      lag(sender_type = 'customer') OVER (PARTITION BY conversation_id ORDER BY created_at, id) AS prev_customer
    FROM msgs
    WHERE sender_type = 'customer' OR (sender_type = 'agent' AND status <> 'failed')
    UNION ALL
    SELECT
      'ai'::text,
      conversation_id,
      created_at,
      sender_type = 'customer',
      lag(sender_type = 'customer') OVER (PARTITION BY conversation_id ORDER BY created_at, id)
    FROM msgs
    WHERE sender_type = 'customer' OR (ai_generated AND status <> 'failed')
  ),
  turns AS (
    SELECT
      s.kind,
      s.created_at AS asked_at,
      r.sender_id AS reply_agent,
      extract(epoch FROM r.created_at - s.created_at) / 60.0 AS minutes
    FROM streams s
    CROSS JOIN LATERAL (
      SELECT m2.sender_id, m2.created_at
      FROM messages m2
      WHERE m2.conversation_id = s.conversation_id
        AND m2.created_at > s.created_at
        AND m2.status <> 'failed'
        AND CASE WHEN s.kind = 'human' THEN m2.sender_type = 'agent' ELSE m2.ai_generated END
      ORDER BY m2.created_at, m2.id
      LIMIT 1
    ) r
    WHERE s.is_customer
      AND s.prev_customer IS NOT TRUE
      AND s.created_at >= v_prev_start
  ),
  members AS (
    SELECT p.user_id, p.full_name, p.avatar_url, p.account_role
    FROM profiles p
    WHERE p.account_id = v_account
  )
  SELECT jsonb_build_object(
    'medianHuman', (
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
      FROM turns WHERE kind = 'human' AND asked_at >= v_start
    ),
    'medianHumanPrevious', (
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
      FROM turns WHERE kind = 'human' AND asked_at >= v_prev_start AND asked_at < v_prev_end
    ),
    'team', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', mb.user_id,
        'name', mb.full_name,
        'avatarUrl', mb.avatar_url,
        'role', mb.account_role,
        'presence', mp.status,
        'lastSeenAt', mp.last_seen_at,
        'open', (
          SELECT count(*) FROM conversations c
          WHERE c.account_id = v_account AND c.status <> 'closed' AND c.assigned_agent_id = mb.user_id
        ),
        'replies', (
          SELECT count(*) FROM turns
          WHERE kind = 'human' AND reply_agent = mb.user_id AND asked_at >= v_start
        ),
        'medianMinutes', (
          SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
          FROM turns
          WHERE kind = 'human' AND reply_agent = mb.user_id AND asked_at >= v_start
        )
      ) ORDER BY mb.full_name NULLS LAST)
      FROM members mb
      LEFT JOIN member_presence mp ON mp.user_id = mb.user_id AND mp.account_id = v_account
    ), '[]'::jsonb),
    'ai', jsonb_build_object(
      'replies', (
        SELECT count(*)
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        WHERE c.account_id = v_account AND m.ai_generated AND m.created_at >= v_start
      ),
      'medianMinutes', (
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
        FROM turns WHERE kind = 'ai' AND asked_at >= v_start
      )
    )
  ) INTO v_replies;

  WITH buckets AS (
    SELECT b
    FROM generate_series(
      date_trunc(v_unit, v_start AT TIME ZONE v_tz),
      date_trunc(v_unit, v_now AT TIME ZONE v_tz),
      v_step
    ) AS b
  ),
  period_msgs AS (
    SELECT m.sender_type, m.created_at AT TIME ZONE v_tz AS local_at
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.account_id = v_account
      AND m.created_at >= v_start
  ),
  msg_counts AS (
    SELECT date_trunc(v_unit, local_at) AS b,
           count(*) FILTER (WHERE sender_type = 'customer') AS incoming,
           count(*) FILTER (WHERE sender_type <> 'customer') AS outgoing
    FROM period_msgs
    GROUP BY 1
  ),
  conv_counts AS (
    SELECT date_trunc(v_unit, created_at AT TIME ZONE v_tz) AS b, count(*) AS n
    FROM conversations
    WHERE account_id = v_account AND created_at >= v_start
    GROUP BY 1
  ),
  resolved_counts AS (
    SELECT date_trunc(v_unit, closed_at AT TIME ZONE v_tz) AS b, count(*) AS n
    FROM conversations
    WHERE account_id = v_account AND status = 'closed' AND closed_at >= v_start
    GROUP BY 1
  ),
  won_counts AS (
    SELECT date_trunc(v_unit, closed_at AT TIME ZONE v_tz) AS b, count(*) AS n
    FROM deals
    WHERE account_id = v_account AND status = 'won' AND closed_at >= v_start
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'series', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        't', to_char(bk.b, 'YYYY-MM-DD"T"HH24:MI'),
        'incoming', COALESCE(mc.incoming, 0),
        'outgoing', COALESCE(mc.outgoing, 0),
        'newConversations', COALESCE(cc.n, 0),
        'resolved', COALESCE(rc.n, 0),
        'dealsWon', COALESCE(wc.n, 0)
      ) ORDER BY bk.b)
      FROM buckets bk
      LEFT JOIN msg_counts mc ON mc.b = bk.b
      LEFT JOIN conv_counts cc ON cc.b = bk.b
      LEFT JOIN resolved_counts rc ON rc.b = bk.b
      LEFT JOIN won_counts wc ON wc.b = bk.b
    ), '[]'::jsonb),
    'hourly', (
      SELECT jsonb_agg(COALESCE(h.n, 0) ORDER BY hr.hour)
      FROM generate_series(0, 23) AS hr(hour)
      LEFT JOIN (
        SELECT extract(hour FROM local_at)::int AS hour, count(*) AS n
        FROM period_msgs
        WHERE sender_type = 'customer'
        GROUP BY 1
      ) h ON h.hour = hr.hour
    )
  ) INTO v_volume;

  SELECT jsonb_build_object(
    'newConversations', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND created_at >= v_start
    ),
    'newConversationsPrevious', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND created_at >= v_prev_start AND created_at < v_prev_end
    ),
    'resolved', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND status = 'closed' AND closed_at >= v_start
    ),
    'resolvedPrevious', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND status = 'closed' AND closed_at >= v_prev_start AND closed_at < v_prev_end
    ),
    'dealsWon', (
      SELECT count(*) FROM deals
      WHERE account_id = v_account AND status = 'won' AND closed_at >= v_start
    ),
    'dealsWonPrevious', (
      SELECT count(*) FROM deals
      WHERE account_id = v_account AND status = 'won' AND closed_at >= v_prev_start AND closed_at < v_prev_end
    ),
    'dealsWonValue', (
      SELECT COALESCE(sum(value), 0) FROM deals
      WHERE account_id = v_account AND status = 'won' AND closed_at >= v_start
    ),
    'broadcastDelivered', (
      SELECT COALESCE(sum(delivered_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_start
    ),
    'broadcastRead', (
      SELECT COALESCE(sum(read_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_start
    ),
    'broadcastDeliveredPrevious', (
      SELECT COALESCE(sum(delivered_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_prev_start
        AND COALESCE(scheduled_at, created_at) < v_prev_end
    ),
    'broadcastReadPrevious', (
      SELECT COALESCE(sum(read_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_prev_start
        AND COALESCE(scheduled_at, created_at) < v_prev_end
    )
  ) INTO v_kpis;

  SELECT jsonb_build_object(
    'pipelines', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', pl.id, 'name', pl.name) ORDER BY pl.created_at, pl.id)
      FROM pipelines pl
      WHERE pl.account_id = v_account
    ), '[]'::jsonb),
    'stages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', s.id,
        'pipelineId', s.pipeline_id,
        'name', s.name,
        'color', s.color,
        'dealCount', (SELECT count(*) FROM deals d WHERE d.account_id = v_account AND d.stage_id = s.id AND d.status = 'open'),
        'totalValue', (SELECT COALESCE(sum(d.value), 0) FROM deals d WHERE d.account_id = v_account AND d.stage_id = s.id AND d.status = 'open')
      ) ORDER BY s.position, s.created_at)
      FROM pipeline_stages s
      JOIN pipelines pl ON pl.id = s.pipeline_id
      WHERE pl.account_id = v_account
    ), '[]'::jsonb),
    'stats', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'pipelineId', pl.id,
        'won', (
          SELECT count(*) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'won' AND d.closed_at >= v_start
        ),
        'lost', (
          SELECT count(*) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'lost' AND d.closed_at >= v_start
        ),
        'avgDaysToWin', (
          SELECT avg(extract(epoch FROM d.closed_at - d.created_at) / 86400.0) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'won' AND d.closed_at >= v_start
        ),
        'idleDeals', (
          SELECT count(*) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'open' AND d.updated_at < v_now - interval '7 days'
        )
      ))
      FROM pipelines pl
      WHERE pl.account_id = v_account
    ), '[]'::jsonb)
  ) INTO v_pipeline;

  SELECT jsonb_build_object(
    'latestBroadcast', (
      SELECT jsonb_build_object(
        'id', b.id,
        'name', b.name,
        'status', b.status,
        'at', COALESCE(b.scheduled_at, b.created_at),
        'recipients', b.total_recipients,
        'delivered', b.delivered_count,
        'read', b.read_count,
        'replied', b.replied_count,
        'failed', b.failed_count
      )
      FROM broadcasts b
      WHERE b.account_id = v_account AND b.status IN ('sending', 'sent', 'failed')
      ORDER BY COALESCE(b.scheduled_at, b.created_at) DESC
      LIMIT 1
    ),
    'automationRuns', (
      SELECT count(*) FROM automation_logs
      WHERE account_id = v_account AND created_at >= v_start
    ),
    'automationFailed', (
      SELECT count(*) FROM automation_logs
      WHERE account_id = v_account AND created_at >= v_start AND status = 'failed'
    ),
    'flowFailed', (
      SELECT count(*) FROM flow_runs
      WHERE account_id = v_account AND status = 'failed' AND ended_at >= v_start
    ),
    'topFailingFlow', (
      SELECT jsonb_build_object('id', f.id, 'name', f.name, 'failed', count(*))
      FROM flow_runs r
      JOIN flows f ON f.id = r.flow_id
      WHERE r.account_id = v_account AND r.status = 'failed' AND r.ended_at >= v_start
      GROUP BY f.id, f.name
      ORDER BY count(*) DESC, f.name
      LIMIT 1
    ),
    'templatesApproved', (
      SELECT count(*) FROM message_templates
      WHERE account_id = v_account AND status = 'APPROVED'
    ),
    'templatesRejected', (
      SELECT count(*) FROM message_templates
      WHERE account_id = v_account AND status = 'REJECTED'
    )
  ) INTO v_campaigns;

  SELECT jsonb_build_object(
    'whatsappConnected', EXISTS (
      SELECT 1 FROM whatsapp_config WHERE account_id = v_account AND status = 'connected'
    ),
    'hasContacts', EXISTS (SELECT 1 FROM contacts WHERE account_id = v_account),
    'hasApprovedTemplate', EXISTS (
      SELECT 1 FROM message_templates WHERE account_id = v_account AND status = 'APPROVED'
    ),
    'memberCount', (SELECT count(*) FROM profiles WHERE account_id = v_account),
    'hasConversations', EXISTS (SELECT 1 FROM conversations WHERE account_id = v_account)
  ) INTO v_setup;

  RETURN jsonb_build_object(
    'generatedAt', v_now,
    'timeZone', v_tz,
    'days', p_days,
    'unit', v_unit,
    'periodStart', v_start,
    'previousStart', v_prev_start,
    'previousEnd', v_prev_end,
    'replyTargetMinutes', v_target,
    'attention', v_attention,
    'replies', v_replies,
    'volume', v_volume,
    'kpis', v_kpis,
    'pipeline', v_pipeline,
    'campaigns', v_campaigns,
    'setup', v_setup
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
