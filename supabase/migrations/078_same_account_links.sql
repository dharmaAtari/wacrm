-- Same-account links the first pass missed, and two gaps in the account gate
-- of 077. Safe to run twice.

-- ---------- links ----------
-- A note belongs to its contact's account, and a deal's conversation to the
-- deal's account, for every writer (the method of 072). Existing rows are never
-- changed here: if one crosses accounts, nothing is applied.
DO $do$
DECLARE
  v_notes integer;
  v_deals integer;
BEGIN
  SELECT count(*) INTO v_notes
  FROM public.contact_notes n
  JOIN public.contacts c ON c.id = n.contact_id
  WHERE c.account_id <> n.account_id;

  SELECT count(*) INTO v_deals
  FROM public.deals d
  JOIN public.conversations c ON c.id = d.conversation_id
  WHERE c.account_id <> d.account_id;

  IF v_notes > 0 OR v_deals > 0 THEN
    RAISE EXCEPTION '% contact note(s) and % deal(s) point to a row of another account, so nothing was changed', v_notes, v_deals
      USING ERRCODE = 'check_violation',
        HINT = 'List them by joining contact_notes to contacts on contact_id, and deals to conversations on conversation_id, where the account_id columns differ; correct each one and run this migration again.';
  END IF;
END
$do$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_id_account
  ON public.conversations (id, account_id);

-- One constraint each, replacing the old one: a second link to the same table
-- would make the API's joins ambiguous. The delete rules stay as they were.
ALTER TABLE public.contact_notes
  DROP CONSTRAINT IF EXISTS contact_notes_contact_id_fkey;
ALTER TABLE public.contact_notes
  ADD CONSTRAINT contact_notes_contact_id_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts (id, account_id) ON DELETE CASCADE;

ALTER TABLE public.deals
  DROP CONSTRAINT IF EXISTS deals_conversation_id_fkey;
ALTER TABLE public.deals
  ADD CONSTRAINT deals_conversation_id_fkey
  FOREIGN KEY (conversation_id, account_id)
  REFERENCES public.conversations (id, account_id);

-- ---------- notifications ----------
-- Notification text can name a customer, so a cancelled account reads none.
DROP POLICY IF EXISTS notifications_select ON public.notifications;
CREATE POLICY notifications_select ON public.notifications FOR SELECT
  USING (auth.uid() = user_id AND public.is_account_member(account_id));

-- ---------- status changes ----------
-- The definition of 077, with the 'policy' reason kept until an admin lifts it.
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
    -- Repeated events change nothing, except that an admin may record that an
    -- account already suspended also broke the rules.
    IF p_to = 'suspended' AND p_reason = 'policy' AND p_admin_user_id IS NOT NULL
       AND v.suspended_reason IS DISTINCT FROM 'policy' THEN
      UPDATE public.accounts SET suspended_reason = 'policy' WHERE id = p_account_id;
      INSERT INTO public.platform_audit_log (actor, admin_user_id, account_id, action, details)
      VALUES (p_actor, p_admin_user_id, p_account_id, 'org.status',
              coalesce(p_details, '{}'::jsonb)
                || jsonb_build_object('from', v.status, 'to', p_to, 'reason', p_reason));
    END IF;
    RETURN v.status;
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

  -- A payment must not lift a suspension imposed for breaking the rules. The
  -- reason outlives a cancellation, so this asks in every status.
  IF v.suspended_reason = 'policy' AND p_admin_user_id IS NULL THEN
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
      WHEN p_to = 'suspended' AND suspended_reason = 'policy' THEN suspended_reason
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

NOTIFY pgrst, 'reload schema';
