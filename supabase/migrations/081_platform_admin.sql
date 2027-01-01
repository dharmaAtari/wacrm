-- Platform admin (docs/SAAS_ARCHITECTURE.md section 6.2, decision 0004): who
-- may administer the service, the one row of service settings, and every
-- database function /admin needs. Each admin function checks the admin, makes
-- the change and writes the audit row in one transaction.
--
-- The first admin is added by hand in SQL. No role the app uses can write
-- platform_admins.
--
-- Safe to run twice.

-- ---------- tables ----------
CREATE TABLE IF NOT EXISTS public.platform_admins (
  user_id     uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
  email       text NOT NULL,
  role        text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'support')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
-- The database grants new tables to several roles by itself, so start from none.
REVOKE ALL ON TABLE public.platform_admins FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.platform_admins TO service_role;

-- One row of settings for the whole service.
CREATE TABLE IF NOT EXISTS public.platform_settings (
  id                boolean PRIMARY KEY DEFAULT true CHECK (id),
  seller_name       text NOT NULL DEFAULT '',
  seller_address    text NOT NULL DEFAULT '',
  seller_state_code text CHECK (seller_state_code IS NULL OR seller_state_code ~ '^[0-9]{2}$'),
  gst_registered    boolean NOT NULL DEFAULT false,
  seller_gstin      text,
  gst_rate_bp       integer NOT NULL DEFAULT 1800 CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  sac_code          text,
  invoice_prefix    text NOT NULL DEFAULT 'FG',
  support_email     text,
  new_orgs_paused   boolean NOT NULL DEFAULT false,   -- the customer ceiling switch, section 19
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT gst_registered OR seller_gstin IS NOT NULL)
);
INSERT INTO public.platform_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.platform_settings TO service_role;

-- ---------- who is an admin ----------
CREATE OR REPLACE FUNCTION public.assert_platform_admin(p_admin_user_id uuid, p_need_owner boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_admins pa
    WHERE pa.user_id = p_admin_user_id
      AND pa.disabled_at IS NULL
      AND (NOT p_need_owner OR pa.role = 'owner')
  ) THEN
    RAISE EXCEPTION 'not_platform_admin' USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_platform_admin(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_platform_admin(uuid, boolean) TO service_role;

-- For the proxy: tells a signed-in caller about themselves only.
CREATE OR REPLACE FUNCTION public.is_platform_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.platform_admins pa
    WHERE pa.user_id = (SELECT auth.uid()) AND pa.disabled_at IS NULL
  );
$$;
REVOKE ALL ON FUNCTION public.is_platform_admin() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_platform_admin() TO authenticated, service_role;

-- ---------- organizations ----------
-- The one copy of the slugs no business may take.
CREATE OR REPLACE FUNCTION public.is_reserved_slug(p_slug text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_slug IN ('app', 'admin', 'api', 'www', 'mail', 'status', 'help', 'support',
                    'billing', 'login', 'signup', 'static', 'cdn', 'staging');
$$;
REVOKE ALL ON FUNCTION public.is_reserved_slug(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_reserved_slug(text) TO service_role;

-- Turn a freshly created login into a customer organization. The route creates
-- the login first; if this raises, the route deletes the login again.
CREATE OR REPLACE FUNCTION public.admin_provision_account(
  p_admin_user_id uuid,
  p_owner_user_id uuid,
  p_owner_name    text,
  p_owner_email   text,
  p_name          text,
  p_slug          text,
  p_plan_id       text,
  p_trial_days    integer,
  p_ip            inet,
  p_user_agent    text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
  v_status public.account_status_enum;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  -- A missing settings row counts as paused.
  IF (SELECT new_orgs_paused FROM public.platform_settings) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'new_orgs_paused' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF public.is_reserved_slug(p_slug) THEN
    RAISE EXCEPTION 'slug_reserved' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_owner_user_id) THEN
    RAISE EXCEPTION 'owner_is_platform_admin' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The sign-up trigger should have made the organization. It hides its own
  -- errors, so look, and repair if it did not.
  SELECT a.id, a.status INTO v_account_id, v_status
  FROM public.accounts a WHERE a.owner_user_id = p_owner_user_id
  FOR NO KEY UPDATE;

  IF v_account_id IS NULL THEN
    INSERT INTO public.accounts (name, owner_user_id)
    VALUES (p_name, p_owner_user_id)
    RETURNING id, status INTO v_account_id, v_status;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE user_id = p_owner_user_id) THEN
    INSERT INTO public.profiles (user_id, full_name, email, account_id, account_role)
    VALUES (p_owner_user_id, coalesce(p_owner_name, ''), p_owner_email, v_account_id, 'owner');
  END IF;

  IF v_status <> 'pending' THEN
    RAISE EXCEPTION 'account_already_provisioned' USING ERRCODE = 'unique_violation';
  END IF;

  UPDATE public.accounts
  SET name = p_name, slug = p_slug, plan_id = p_plan_id,
      trial_days = p_trial_days, status = 'created',
      created_by_admin = p_admin_user_id, billing_email = p_owner_email
  WHERE id = v_account_id;                 -- slug uniqueness and format are checked by constraints

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, account_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, v_account_id, 'org.create',
          jsonb_build_object('name', p_name, 'slug', p_slug, 'plan_id', p_plan_id,
                             'trial_days', p_trial_days, 'owner_email', p_owner_email),
          p_ip, p_user_agent);

  RETURN v_account_id;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_provision_account(uuid, uuid, text, text, text, text, text, integer, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_provision_account(uuid, uuid, text, text, text, text, text, integer, inet, text)
  TO service_role;

-- Undo for a creation that failed half-way, and for sign-ups that were never
-- confirmed. A login cannot be deleted while its organization row exists, so
-- this removes the organization first, and only if it is provably unused.
-- Returns true when the login may now be deleted.
CREATE OR REPLACE FUNCTION public.discard_empty_pending_account(p_owner_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_owner_user_id) THEN
    RETURN false;
  END IF;

  SELECT a.id INTO v_account_id
  FROM public.accounts a
  WHERE a.owner_user_id = p_owner_user_id
  FOR UPDATE;

  IF v_account_id IS NULL THEN
    RETURN true;                              -- nothing in the way
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = v_account_id AND status = 'pending')
     OR EXISTS (SELECT 1 FROM public.profiles
                WHERE account_id = v_account_id AND user_id <> p_owner_user_id)
     OR EXISTS (SELECT 1 FROM public.contacts WHERE account_id = v_account_id)
     OR EXISTS (SELECT 1 FROM public.whatsapp_config WHERE account_id = v_account_id)
  THEN
    RETURN false;                             -- in use: leave everything alone
  END IF;

  DELETE FROM public.accounts WHERE id = v_account_id;   -- cascades to the profile
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.discard_empty_pending_account(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.discard_empty_pending_account(uuid) TO service_role;

-- Status change by an admin: account_transition writes the audit row itself.
CREATE OR REPLACE FUNCTION public.admin_set_account_status(
  p_admin_user_id uuid,
  p_account_id    uuid,
  p_to            public.account_status_enum,
  p_reason        text,
  p_ip            inet,
  p_user_agent    text
) RETURNS public.account_status_enum
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);
  IF EXISTS (
    SELECT 1 FROM public.accounts a
    JOIN public.platform_admins pa ON pa.user_id = a.owner_user_id
    WHERE a.id = p_account_id
  ) THEN
    RAISE EXCEPTION 'account_belongs_to_platform_admin' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN public.account_transition(
    p_account_id, p_to, 'admin', p_reason, p_admin_user_id,
    jsonb_build_object('ip', p_ip, 'user_agent', p_user_agent));
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_account_status(uuid, uuid, public.account_status_enum, text, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_account_status(uuid, uuid, public.account_status_enum, text, inet, text)
  TO service_role;

-- Change plan, trial end, overrides, features, name or slug. p_patch may hold
-- only these keys; anything else is rejected.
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

-- ---------- settings and plans ----------
-- A key in p_patch sets that column, and a null clears it where the column
-- allows one.
CREATE OR REPLACE FUNCTION public.admin_update_settings(
  p_admin_user_id uuid,
  p_patch         jsonb,
  p_ip            inet,
  p_user_agent    text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_old public.platform_settings%ROWTYPE;
  v_new public.platform_settings%ROWTYPE;
  v_bad text;
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  IF jsonb_typeof(p_patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'field_not_allowed: the patch is not an object' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k INTO v_bad FROM jsonb_object_keys(p_patch) AS k
  WHERE k NOT IN ('seller_name', 'seller_address', 'seller_state_code', 'gst_registered',
                  'seller_gstin', 'gst_rate_bp', 'sac_code', 'invoice_prefix',
                  'support_email', 'new_orgs_paused')
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'field_not_allowed: %', v_bad USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO STRICT v_old FROM public.platform_settings FOR NO KEY UPDATE;
  v_new := jsonb_populate_record(v_old, p_patch);

  UPDATE public.platform_settings SET
    seller_name       = v_new.seller_name,
    seller_address    = v_new.seller_address,
    seller_state_code = v_new.seller_state_code,
    gst_registered    = v_new.gst_registered,
    seller_gstin      = v_new.seller_gstin,
    gst_rate_bp       = v_new.gst_rate_bp,
    sac_code          = v_new.sac_code,
    invoice_prefix    = v_new.invoice_prefix,
    support_email     = v_new.support_email,
    new_orgs_paused   = v_new.new_orgs_paused,
    updated_at        = now()
  WHERE id = v_old.id;

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, 'settings.update',
          jsonb_build_object('before', to_jsonb(v_old) - 'id' - 'updated_at', 'patch', p_patch),
          p_ip, p_user_agent);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_update_settings(uuid, jsonb, inet, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_settings(uuid, jsonb, inet, text) TO service_role;

-- Limits and visibility of a plan. Never prices: those change here and at the
-- payment provider together, by hand.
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

-- ---------- actions done outside the database ----------
-- The server does these itself and records them here. Only the listed actions,
-- so that this cannot be used to write any audit row it likes.
CREATE OR REPLACE FUNCTION public.admin_record_action(
  p_admin_user_id uuid,
  p_account_id    uuid,
  p_action        text,
  p_details       jsonb,
  p_ip            inet,
  p_user_agent    text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.assert_platform_admin(p_admin_user_id, true);

  IF p_action IS DISTINCT FROM 'org.resend_setup' THEN
    RAISE EXCEPTION 'field_not_allowed: %', p_action USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_account_id) THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  INSERT INTO public.platform_audit_log
    (actor, admin_user_id, account_id, action, details, ip, user_agent)
  VALUES ('admin', p_admin_user_id, p_account_id, p_action,
          coalesce(p_details, '{}'::jsonb), p_ip, p_user_agent);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_record_action(uuid, uuid, text, jsonb, inet, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_record_action(uuid, uuid, text, jsonb, inet, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
