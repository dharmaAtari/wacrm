-- A cancelled account's admin can still revoke an API key and delete an
-- invitation. Both are safety actions, and 077 refused them: is_account_member
-- is false for a cancelled account, and an UPDATE or DELETE also has to pass
-- the table's SELECT policy. So an admin keeps sight of these two tables, and
-- of no other, whatever the status.
--
-- Safe to run twice. Running 077 again by hand restores its own delete policy,
-- so run this file again after it.

DROP POLICY IF EXISTS api_keys_select ON public.api_keys;
CREATE POLICY api_keys_select ON public.api_keys FOR SELECT
  USING (public.is_account_member(account_id)
         OR public.is_account_member_any_state(account_id, 'admin'));

-- Browsers may change revoked_at only (073). While cancelled, the one change
-- allowed is to set it.
DROP POLICY IF EXISTS api_keys_update ON public.api_keys;
CREATE POLICY api_keys_update ON public.api_keys FOR UPDATE
  USING (public.is_account_member_any_state(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin')
              OR (public.is_account_member_any_state(account_id, 'admin')
                  AND revoked_at IS NOT NULL));

DROP POLICY IF EXISTS account_invitations_select ON public.account_invitations;
CREATE POLICY account_invitations_select ON public.account_invitations FOR SELECT
  USING (public.is_account_member_any_state(account_id, 'admin'));

DROP POLICY IF EXISTS account_invitations_delete ON public.account_invitations;
CREATE POLICY account_invitations_delete ON public.account_invitations FOR DELETE
  USING (public.is_account_member_any_state(account_id, 'admin'));

NOTIFY pgrst, 'reload schema';
