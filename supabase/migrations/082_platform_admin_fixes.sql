-- Fixes from the review of 081.
--   * discard_empty_pending_account keeps a login that has signed in, belongs to
--     another organization, or does not exist.
--   * admin_provision_account refuses a login that does not own the new
--     organization alone.
--   * admin_update_account takes only objects for limit_overrides and features.
--   * service_role may only append to and read the audit log, and read plans.
--     Plans change through admin_update_plan.
--
-- Running 064, 077 or 081 again by hand brings back what this removes: run this
-- file after them.
--
-- Safe to run twice.

-- ---------- grants ----------
-- The database grants new tables and sequences to service_role by itself, so
-- the narrower grants in 077 never removed anything.
REVOKE ALL ON TABLE public.platform_audit_log FROM service_role;
GRANT SELECT, INSERT ON TABLE public.platform_audit_log TO service_role;
-- The identity column needs no grant to fill itself.
REVOKE ALL ON SEQUENCE public.platform_audit_log_id_seq FROM service_role;

REVOKE ALL ON TABLE public.plans FROM service_role;
GRANT SELECT ON TABLE public.plans TO service_role;

-- ---------- organizations ----------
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

  -- The login must own this organization and be its only member. The lock
  -- keeps the login where it is until this commits.
  PERFORM 1 FROM public.profiles
  WHERE user_id = p_owner_user_id AND account_id = v_account_id AND account_role = 'owner'
  FOR NO KEY UPDATE;
  IF NOT FOUND
     OR EXISTS (SELECT 1 FROM public.profiles
                WHERE account_id = v_account_id AND user_id <> p_owner_user_id)
  THEN
    RAISE EXCEPTION 'owner_in_other_account' USING ERRCODE = 'invalid_parameter_value';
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
  v_last_sign_in timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_owner_user_id) THEN
    RETURN false;
  END IF;

  -- Locking the login first makes a sign-in, or a new row that refers to it,
  -- wait until this commits.
  SELECT u.last_sign_in_at INTO v_last_sign_in
  FROM auth.users u
  WHERE u.id = p_owner_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;                             -- no such login: nothing to allow
  END IF;

  SELECT a.id INTO v_account_id
  FROM public.accounts a
  WHERE a.owner_user_id = p_owner_user_id
  FOR UPDATE;

  PERFORM 1 FROM public.profiles WHERE user_id = p_owner_user_id FOR UPDATE;

  -- Someone who has signed in, or who belongs to another organization, may
  -- have made rows there that deleting the login would take with it.
  IF v_last_sign_in IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.profiles
                WHERE user_id = p_owner_user_id AND account_id IS DISTINCT FROM v_account_id)
  THEN
    RETURN false;
  END IF;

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
  -- A key that is present must hold an object: a list, a text or null would be
  -- stored as it is.
  SELECT k INTO v_bad FROM unnest(ARRAY['limit_overrides', 'features']) AS k
  WHERE p_patch ? k AND jsonb_typeof(p_patch->k) IS DISTINCT FROM 'object'
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'field_not_allowed: % is not an object', v_bad USING ERRCODE = 'invalid_parameter_value';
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

NOTIFY pgrst, 'reload schema';
