-- The send gate and opt-out (docs/decisions/0007): who has opted out, and the
-- one function that says whether a message may be sent.
--
-- Running 064 or 077 again by hand undoes part of this: 064 hands back rights on
-- the opt-out tables, 077 brings back the redeem_invitation that does not look at
-- them. Run this file after either.
--
-- Safe to run twice.

-- ---------- who opted out ----------
-- A person is known by phone number, by WhatsApp user id, or both, so there is a
-- list for each. The lists outlive the contact row. Only the database's own
-- functions reach them.
CREATE TABLE IF NOT EXISTS public.contact_opt_outs (
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  phone_normalized text NOT NULL CHECK (phone_normalized <> ''),
  opted_out_at     timestamptz NOT NULL DEFAULT now(),
  source           text NOT NULL CHECK (source IN ('keyword', 'manual', 'api')),
  PRIMARY KEY (account_id, phone_normalized)
);
CREATE TABLE IF NOT EXISTS public.contact_opt_out_user_ids (
  account_id   uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  wa_user_id   text NOT NULL CHECK (wa_user_id <> ''),
  opted_out_at timestamptz NOT NULL DEFAULT now(),
  source       text NOT NULL CHECK (source IN ('keyword', 'manual', 'api')),
  PRIMARY KEY (account_id, wa_user_id)
);
ALTER TABLE public.contact_opt_outs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_opt_out_user_ids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.contact_opt_outs FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.contact_opt_out_user_ids FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS opted_out_at timestamptz,
  ADD COLUMN IF NOT EXISTS opt_out_source text
    CHECK (opt_out_source IN ('keyword', 'manual', 'api'));

-- ---------- which identities are the same person ----------
-- A number, and the forms of it with a trunk 0 put in or taken out after a
-- country code of one to three digits: phoneVariants in
-- src/lib/whatsapp/phone-utils.ts. Empty for no digits.
CREATE OR REPLACE FUNCTION public.opt_out_phone_forms(p_digits text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(DISTINCT f.form), '{}')
  FROM (
    SELECT p_digits AS form
    UNION ALL
    SELECT left(p_digits, cc) || '0' || substr(p_digits, cc + 1)
    FROM generate_series(1, 3) AS cc
    WHERE length(p_digits) > cc AND substr(p_digits, cc + 1, 1) <> '0'
    UNION ALL
    SELECT left(p_digits, cc) || substr(p_digits, cc + 2)
    FROM generate_series(1, 3) AS cc
    WHERE length(p_digits) > cc + 1 AND substr(p_digits, cc + 1, 1) = '0'
  ) f
  WHERE f.form <> '';
$$;
REVOKE ALL ON FUNCTION public.opt_out_phone_forms(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.opt_out_phone_forms(text) TO service_role;

-- A WhatsApp user id in one spelling: no padding, which the send path trims
-- away, and upper case. NULL for none.
CREATE OR REPLACE FUNCTION public.opt_out_user_key(p_wa_user_id text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT nullif(upper(regexp_replace(p_wa_user_id, '[^A-Za-z0-9.]', '', 'g')), '');
$$;
REVOKE ALL ON FUNCTION public.opt_out_user_key(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.opt_out_user_key(text) TO service_role;

-- ---------- what a browser may do ----------
-- It may opt a contact out, never back in. Triggers run in name order: this one
-- before contacts_opt_out_inherit, whose time and source then stand.
CREATE OR REPLACE FUNCTION public.contacts_opt_out_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('service_role', 'postgres') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.opted_out_at IS NOT NULL THEN
      IF NEW.opted_out_at IS NULL THEN
        RAISE EXCEPTION 'opt_out_cannot_be_cleared' USING ERRCODE = 'insufficient_privilege';
      END IF;
      NEW.opted_out_at := OLD.opted_out_at;
      NEW.opt_out_source := OLD.opt_out_source;
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.opted_out_at IS NULL THEN
    NEW.opt_out_source := NULL;
  ELSE
    NEW.opted_out_at := now();
    NEW.opt_out_source := 'manual';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_opt_out_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS contacts_opt_out_guard ON public.contacts;
CREATE TRIGGER contacts_opt_out_guard
  BEFORE INSERT OR UPDATE ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_opt_out_guard();

-- A row that gets a listed number or user id is opted out. phone_normalized is not yet
-- filled in here, so the digits are built as migration 022 builds them.
CREATE OR REPLACE FUNCTION public.contacts_opt_out_inherit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_listed record;
BEGIN
  SELECT o.opted_out_at, o.source INTO v_listed
  FROM (
    SELECT p.opted_out_at, p.source
    FROM public.contact_opt_outs p
    WHERE p.account_id = NEW.account_id
      AND p.phone_normalized = ANY (public.opt_out_phone_forms(regexp_replace(NEW.phone, '\D', '', 'g')))
    UNION ALL
    SELECT u.opted_out_at, u.source
    FROM public.contact_opt_out_user_ids u
    WHERE u.account_id = NEW.account_id
      AND u.wa_user_id = public.opt_out_user_key(NEW.wa_user_id)
  ) o
  ORDER BY o.opted_out_at
  LIMIT 1;
  IF FOUND THEN
    NEW.opted_out_at := v_listed.opted_out_at;
    NEW.opt_out_source := v_listed.source;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_opt_out_inherit() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS contacts_opt_out_inherit ON public.contacts;
CREATE TRIGGER contacts_opt_out_inherit
  BEFORE INSERT OR UPDATE OF phone, wa_user_id ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_opt_out_inherit();

-- Every identity of an opted-out contact goes on the lists.
CREATE OR REPLACE FUNCTION public.contacts_opt_out_remember()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.phone_normalized <> '' THEN
    INSERT INTO public.contact_opt_outs (account_id, phone_normalized, opted_out_at, source)
    VALUES (NEW.account_id, NEW.phone_normalized, NEW.opted_out_at, coalesce(NEW.opt_out_source, 'manual'))
    ON CONFLICT (account_id, phone_normalized) DO NOTHING;
  END IF;
  IF public.opt_out_user_key(NEW.wa_user_id) IS NOT NULL THEN
    INSERT INTO public.contact_opt_out_user_ids (account_id, wa_user_id, opted_out_at, source)
    VALUES (NEW.account_id, public.opt_out_user_key(NEW.wa_user_id), NEW.opted_out_at,
            coalesce(NEW.opt_out_source, 'manual'))
    ON CONFLICT (account_id, wa_user_id) DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.contacts_opt_out_remember() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS contacts_opt_out_remember ON public.contacts;
CREATE TRIGGER contacts_opt_out_remember
  AFTER INSERT OR UPDATE ON public.contacts
  FOR EACH ROW WHEN (NEW.opted_out_at IS NOT NULL)
  EXECUTE FUNCTION public.contacts_opt_out_remember();

-- ---------- the server changes an opt-out ----------
-- p_phone and p_user_id are the identities the signature-verified webhook
-- proves the sender has. A STOP lists them as well as the row's own. A START
-- takes only them off the lists: what a row holds proves nothing, as agents can
-- edit it. Returns whether anything changed (opting out: whether the contact's
-- own state did).
CREATE OR REPLACE FUNCTION public.set_contact_opt_out(
  p_account_id uuid,
  p_contact_id uuid,
  p_opted_out  boolean,
  p_source     text,
  p_phone      text DEFAULT NULL,
  p_user_id    text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_digits text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_user   text := public.opt_out_user_key(p_user_id);
  v_phones text[];
  v_changed boolean;
BEGIN
  IF p_opted_out IS NULL OR p_source IS NULL OR p_source NOT IN ('keyword', 'manual', 'api')
     OR (NOT p_opted_out AND v_digits = '' AND v_user IS NULL) THEN
    RAISE EXCEPTION 'invalid_opt_out_request' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM 1 FROM public.contacts c
  WHERE c.id = p_contact_id AND c.account_id = p_account_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contact_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  IF p_opted_out THEN
    IF v_digits <> '' THEN
      INSERT INTO public.contact_opt_outs (account_id, phone_normalized, source)
      VALUES (p_account_id, v_digits, p_source)
      ON CONFLICT (account_id, phone_normalized) DO NOTHING;
    END IF;
    IF v_user IS NOT NULL THEN
      INSERT INTO public.contact_opt_out_user_ids (account_id, wa_user_id, source)
      VALUES (p_account_id, v_user, p_source)
      ON CONFLICT (account_id, wa_user_id) DO NOTHING;
    END IF;
    UPDATE public.contacts
    SET opted_out_at = now(), opt_out_source = p_source
    WHERE id = p_contact_id AND account_id = p_account_id AND opted_out_at IS NULL;
    v_changed := FOUND;             -- the trigger above lists the row's identities
  ELSE
    v_phones := public.opt_out_phone_forms(v_digits);
    DELETE FROM public.contact_opt_outs
    WHERE account_id = p_account_id AND phone_normalized = ANY (v_phones);
    v_changed := FOUND;
    DELETE FROM public.contact_opt_out_user_ids
    WHERE account_id = p_account_id AND wa_user_id = v_user;
    v_changed := v_changed OR FOUND;
    -- The contact, and other rows with a proven identity, once nothing they
    -- hold is still listed.
    UPDATE public.contacts c
    SET opted_out_at = NULL, opt_out_source = NULL
    WHERE c.account_id = p_account_id AND c.opted_out_at IS NOT NULL
      AND (c.id = p_contact_id OR c.phone_normalized = ANY (v_phones)
           OR public.opt_out_user_key(c.wa_user_id) = v_user)
      AND NOT EXISTS (
        SELECT 1 FROM public.contact_opt_outs o
        WHERE o.account_id = p_account_id
          AND o.phone_normalized = ANY (public.opt_out_phone_forms(c.phone_normalized)))
      AND NOT EXISTS (
        SELECT 1 FROM public.contact_opt_out_user_ids u
        WHERE u.account_id = p_account_id
          AND u.wa_user_id = public.opt_out_user_key(c.wa_user_id));
    v_changed := v_changed OR FOUND;
  END IF;
  RETURN v_changed;
END;
$$;
REVOKE ALL ON FUNCTION public.set_contact_opt_out(uuid, uuid, boolean, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_contact_opt_out(uuid, uuid, boolean, text, text, text) TO service_role;

-- ---------- the send gate ----------
-- One call for each message, before Meta is called. Returns
-- {result, status, period}: 'ok' or the reason for refusing, the account's
-- status, and the quota period charged. A refusal charges and counts nothing.
CREATE OR REPLACE FUNCTION public.authorize_send(
  p_account_id uuid,
  p_contact_id uuid,
  p_phone      text,
  p_kind       text,
  p_category   text,
  p_source     text,
  p_prepaid    boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_digits  text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_numbers text[];
  v_users   text[];
  v_status  public.account_status_enum;
  v_contact record;
  v_opted   boolean := false;
  v_period  date;
  v_result  text := 'ok';
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('session', 'template', 'reaction')
     OR p_source IS NULL
     OR p_source NOT IN ('inbox', 'api', 'automation', 'flow', 'ai', 'broadcast', 'system')
     OR (p_source = 'system' AND p_kind <> 'session')
     -- With nobody named, the opt-out cannot be checked.
     OR (p_contact_id IS NULL AND v_digits = ''
         AND (p_kind = 'template' OR p_source IN ('automation', 'flow', 'ai', 'broadcast'))) THEN
    RAISE EXCEPTION 'invalid_send_request' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT a.status INTO v_status FROM public.accounts a WHERE a.id = p_account_id;
  IF v_status IS NULL OR v_status NOT IN ('trial', 'active', 'past_due') THEN
    v_result := 'account_not_writable';
  END IF;

  v_numbers := public.opt_out_phone_forms(v_digits);
  -- p_phone may itself be a user id: it is what a contact without a number is
  -- addressed by.
  v_users := ARRAY[public.opt_out_user_key(p_phone)];
  IF v_result = 'ok' AND p_contact_id IS NOT NULL THEN
    SELECT c.phone_normalized, c.wa_user_id, c.opted_out_at INTO v_contact
    FROM public.contacts c
    WHERE c.id = p_contact_id AND c.account_id = p_account_id;
    IF NOT FOUND THEN
      v_result := 'contact_not_found';
    ELSE
      v_opted := v_contact.opted_out_at IS NOT NULL;
      v_numbers := v_numbers || public.opt_out_phone_forms(v_contact.phone_normalized);
      v_users := v_users || public.opt_out_user_key(v_contact.wa_user_id);
    END IF;
  END IF;

  IF v_result = 'ok' THEN
    v_opted := v_opted
      OR EXISTS (SELECT 1 FROM public.contacts c
                 WHERE c.account_id = p_account_id AND c.phone_normalized = ANY (v_numbers)
                   AND c.opted_out_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM public.contact_opt_outs o
                 WHERE o.account_id = p_account_id AND o.phone_normalized = ANY (v_numbers))
      OR EXISTS (SELECT 1 FROM public.contact_opt_out_user_ids u
                 WHERE u.account_id = p_account_id AND u.wa_user_id = ANY (v_users));
    IF v_opted AND (p_kind = 'template' OR p_source IN ('automation', 'flow', 'ai', 'broadcast')) THEN
      v_result := 'contact_opted_out';
    END IF;
  END IF;

  -- A category that is not known to be free is charged. Broadcasts have
  -- reserved their quota already (p_prepaid).
  IF v_result = 'ok' AND p_kind = 'template' AND p_prepaid IS NOT TRUE
     AND (p_category IS NULL OR p_category NOT IN ('Utility', 'Authentication')) THEN
    v_period := public.reserve_quota(p_account_id, 1);
    IF v_period IS NULL THEN
      v_result := 'plan_limit_broadcast_recipients';
    END IF;
  END IF;

  IF v_result = 'ok' THEN
    INSERT INTO public.usage_counters AS u (account_id, metric, period_start, value)
    VALUES (p_account_id, 'messages_sent',
            date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date, 1)
    ON CONFLICT (account_id, metric, period_start) DO UPDATE SET value = u.value + 1;
  END IF;

  RETURN jsonb_build_object('result', v_result, 'status', v_status, 'period', v_period);
END;
$$;
REVOKE ALL ON FUNCTION public.authorize_send(uuid, uuid, text, text, text, text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authorize_send(uuid, uuid, text, text, text, text, boolean)
  TO service_role;

-- ---------- joining another account ----------
-- The definition of 077, also refusing when the old account holds opt-outs:
-- deleting it would forget who asked not to be messaged.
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
    UNION ALL SELECT 1 FROM contact_opt_outs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_opt_out_user_ids WHERE account_id = v_old_account_id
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

NOTIFY pgrst, 'reload schema';
