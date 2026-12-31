-- Close function access by default. Postgres lets every role run a new
-- function, so anon and authenticated could call internal helpers that no
-- migration ever granted to them.
--
-- After this, a browser role can run a function only if it is named below.
-- The approved list is checked by supabase/ci/function-grants-checks.sql.
-- Firing a trigger needs no EXECUTE, so trigger functions are closed too.
--
-- Functions that belong to an extension are not touched. Safe to run twice.

-- One statement, so no request ever sees the functions half closed.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO service_role', fn);
  END LOOP;

  -- The invite page, before and after sign-in.
  GRANT EXECUTE ON FUNCTION public.peek_invitation(TEXT) TO anon, authenticated;

  GRANT EXECUTE ON FUNCTION
    -- Called by row-level security policies.
    public.is_account_member(UUID, account_role_enum),
    -- Called by the trigger normalize_storage_media_urls, which runs as the user.
    public.storage_media_proxy_url(TEXT),
    -- Called by the app with the user's session.
    public.acquire_broadcast_delivery_lease(UUID),
    public.broadcast_delivery_in_flight(UUID),
    public.dashboard_overview(INTEGER, TEXT),
    public.filter_contacts_by_tags(UUID[], TEXT, INTEGER, INTEGER, TEXT),
    public.leave_account(),
    public.match_ai_knowledge_fts(UUID, TEXT, INTEGER),
    public.match_ai_knowledge_semantic(UUID, TEXT, INTEGER),
    public.redeem_invitation(TEXT),
    public.remove_account_member(UUID),
    public.renew_broadcast_delivery_lease(UUID, TIMESTAMPTZ),
    public.replace_flow_graph(UUID, JSONB, JSONB),
    public.set_member_role(UUID, account_role_enum),
    public.touch_presence(TEXT),
    public.transfer_account_ownership(UUID)
  TO authenticated;
END
$$;

-- New functions start closed. The built-in grant to PUBLIC can only be
-- removed for the role as a whole, not for one schema.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO service_role;

-- Only the server writes these tables, and no policy lets a member write
-- them. Members keep SELECT.
REVOKE INSERT, UPDATE, DELETE ON
  public.ai_usage_log,
  public.automation_logs,
  public.automation_pending_executions,
  public.flow_runs,
  public.flow_run_events,
  public.member_presence
FROM authenticated;
