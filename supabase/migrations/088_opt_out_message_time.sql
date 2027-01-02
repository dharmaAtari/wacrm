-- A START never undoes a STOP that was sent after it (docs/decisions/0007). A
-- message can be delivered late, so the order in which the two arrive says
-- nothing; the time Meta gives each one does.
--
-- Running 087 again by hand brings back its set_contact_opt_out, which knows no
-- times. Run this file again after it.
--
-- Safe to run twice.

-- When the latest STOP that names this identity was sent. Null: listed without
-- one, and opted_out_at then stands in.
ALTER TABLE public.contact_opt_outs ADD COLUMN IF NOT EXISTS last_stop_at timestamptz;
ALTER TABLE public.contact_opt_out_user_ids ADD COLUMN IF NOT EXISTS last_stop_at timestamptz;

-- One function only: with two, a call could not tell which it means.
DROP FUNCTION IF EXISTS public.set_contact_opt_out(uuid, uuid, boolean, text, text, text);

-- As in 087, and p_message_at is when the STOP or START was sent. A STOP without
-- it counts as sent now; a START needs it, and changes nothing when an identity
-- it proves was named by a STOP sent at that time or later.
CREATE OR REPLACE FUNCTION public.set_contact_opt_out(
  p_account_id uuid,
  p_contact_id uuid,
  p_opted_out  boolean,
  p_source     text,
  p_phone      text DEFAULT NULL,
  p_user_id    text DEFAULT NULL,
  p_message_at timestamptz DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_digits text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_user   text := public.opt_out_user_key(p_user_id);
  v_at     timestamptz := coalesce(p_message_at, now());
  v_phones text[];
  v_row    record;
  v_changed boolean;
BEGIN
  IF p_opted_out IS NULL OR p_source IS NULL OR p_source NOT IN ('keyword', 'manual', 'api')
     OR (NOT p_opted_out AND (p_message_at IS NULL OR (v_digits = '' AND v_user IS NULL))) THEN
    RAISE EXCEPTION 'invalid_opt_out_request' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT c.phone_normalized, c.wa_user_id INTO v_row
  FROM public.contacts c
  WHERE c.id = p_contact_id AND c.account_id = p_account_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contact_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  v_phones := public.opt_out_phone_forms(v_digits);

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
    v_changed := FOUND;             -- the trigger of 087 lists the row's identities
    -- Every identity this STOP names, whether or not anything else changed.
    -- greatest() skips a null, and a late delivery never turns the time back.
    UPDATE public.contact_opt_outs
    SET last_stop_at = greatest(last_stop_at, v_at)
    WHERE account_id = p_account_id
      AND phone_normalized = ANY (v_phones || public.opt_out_phone_forms(v_row.phone_normalized));
    UPDATE public.contact_opt_out_user_ids
    SET last_stop_at = greatest(last_stop_at, v_at)
    WHERE account_id = p_account_id
      AND wa_user_id IN (v_user, public.opt_out_user_key(v_row.wa_user_id));
  ELSE
    IF EXISTS (SELECT 1 FROM public.contact_opt_outs o
               WHERE o.account_id = p_account_id AND o.phone_normalized = ANY (v_phones)
                 AND coalesce(o.last_stop_at, o.opted_out_at) >= p_message_at)
       OR EXISTS (SELECT 1 FROM public.contact_opt_out_user_ids u
                  WHERE u.account_id = p_account_id AND u.wa_user_id = v_user
                    AND coalesce(u.last_stop_at, u.opted_out_at) >= p_message_at) THEN
      RETURN false;
    END IF;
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
REVOKE ALL ON FUNCTION public.set_contact_opt_out(uuid, uuid, boolean, text, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_contact_opt_out(uuid, uuid, boolean, text, text, text, timestamptz)
  TO service_role;

NOTIFY pgrst, 'reload schema';
