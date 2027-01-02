-- The send gate and opt-out (docs/decisions/0007): who has opted out, and the
-- one function that says whether a message may be sent.
--
-- Running 077 again by hand brings back the redeem_invitation that does not
-- look at the opt-out list: run this file after it.
--
-- Safe to run twice.

-- ---------- who opted out ----------
-- The list outlives the contact row. Only the database's own functions and the
-- server reach it.
CREATE TABLE IF NOT EXISTS public.contact_opt_outs (
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  phone_normalized text NOT NULL CHECK (phone_normalized <> ''),
  opted_out_at     timestamptz NOT NULL DEFAULT now(),
  source           text NOT NULL CHECK (source IN ('keyword', 'manual', 'api')),
  PRIMARY KEY (account_id, phone_normalized)
);
ALTER TABLE public.contact_opt_outs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.contact_opt_outs FROM PUBLIC, anon, authenticated;

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS opted_out_at timestamptz,
  ADD COLUMN IF NOT EXISTS opt_out_source text
    CHECK (opt_out_source IN ('keyword', 'manual', 'api'));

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

-- A row that gets a listed number is opted out. phone_normalized is not yet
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
  FROM public.contact_opt_outs o
  WHERE o.account_id = NEW.account_id
    AND o.phone_normalized = regexp_replace(NEW.phone, '\D', '', 'g');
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
  BEFORE INSERT OR UPDATE OF phone ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_opt_out_inherit();

-- Every opted-out number goes on the list.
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
-- Returns whether anything changed.
CREATE OR REPLACE FUNCTION public.set_contact_opt_out(
  p_account_id uuid,
  p_contact_id uuid,
  p_opted_out  boolean,
  p_source     text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_phone text;
  v_changed boolean;
BEGIN
  IF p_opted_out IS NULL OR p_source IS NULL OR p_source NOT IN ('keyword', 'manual', 'api') THEN
    RAISE EXCEPTION 'invalid_opt_out_request' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT c.phone_normalized INTO v_phone
  FROM public.contacts c
  WHERE c.id = p_contact_id AND c.account_id = p_account_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contact_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  IF p_opted_out THEN
    UPDATE public.contacts
    SET opted_out_at = now(), opt_out_source = p_source
    WHERE id = p_contact_id AND account_id = p_account_id AND opted_out_at IS NULL;
    v_changed := FOUND;             -- the trigger above lists the number
  ELSE
    DELETE FROM public.contact_opt_outs
    WHERE account_id = p_account_id AND phone_normalized = v_phone;
    v_changed := FOUND;
    UPDATE public.contacts
    SET opted_out_at = NULL, opt_out_source = NULL
    WHERE id = p_contact_id AND account_id = p_account_id AND opted_out_at IS NOT NULL;
    v_changed := v_changed OR FOUND;
  END IF;
  RETURN v_changed;
END;
$$;
REVOKE ALL ON FUNCTION public.set_contact_opt_out(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_contact_opt_out(uuid, uuid, boolean, text) TO service_role;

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

  v_numbers := ARRAY[v_digits];
  IF v_result = 'ok' AND p_contact_id IS NOT NULL THEN
    SELECT c.phone_normalized, c.opted_out_at INTO v_contact
    FROM public.contacts c
    WHERE c.id = p_contact_id AND c.account_id = p_account_id;
    IF NOT FOUND THEN
      v_result := 'contact_not_found';
    ELSE
      v_opted := v_contact.opted_out_at IS NOT NULL;
      v_numbers := v_numbers || v_contact.phone_normalized;
    END IF;
  END IF;

  IF v_result = 'ok' THEN
    v_numbers := array_remove(array_remove(v_numbers, ''), NULL);
    v_opted := v_opted
      OR EXISTS (SELECT 1 FROM public.contacts c
                 WHERE c.account_id = p_account_id AND c.phone_normalized = ANY (v_numbers)
                   AND c.opted_out_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM public.contact_opt_outs o
                 WHERE o.account_id = p_account_id AND o.phone_normalized = ANY (v_numbers));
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
