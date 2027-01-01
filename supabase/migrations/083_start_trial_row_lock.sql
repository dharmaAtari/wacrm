-- A first visit must not undo a suspension made at the same moment.
--
-- 077's start_trial_if_created() read the status without a lock and then
-- called account_transition, which allows 'suspended' to 'trial'. The status
-- is now read under the account's row lock, so the call waits for a change in
-- progress and decides on its result. Nothing else differs.
--
-- Safe to run twice. Running 077 again restores the old function; run this
-- file after it.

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
  WHERE p.user_id = (SELECT auth.uid()) AND p.account_role = 'owner'
  FOR NO KEY UPDATE OF a;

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
