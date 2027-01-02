-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- The BSUID index (040) is the only thing stopping a username-only
  -- WhatsApp sender from forking a new contact per inbound message. A
  -- typo in its name would apply cleanly and guarantee nothing.
  IF to_regclass('public.idx_contacts_account_wa_user_id') IS NULL THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_user_id is missing — migration 040 did not apply';
  END IF;

  -- 041 repairs create_broadcast_with_recipients, which 037/038 shipped
  -- with an ambiguous bare `RETURNING id, contact_id` (SQLSTATE 42702 on
  -- first call — plpgsql resolves names at execution, not CREATE, so a
  -- plain replay can't catch it). Assert the qualified form is what's
  -- actually installed.
  IF pg_get_functiondef(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb)'::regprocedure
     ) NOT LIKE '%RETURNING id, broadcast_recipients.contact_id%' THEN
    RAISE EXCEPTION
      'create_broadcast_with_recipients still has the ambiguous RETURNING — migration 041 did not apply';
  END IF;

  IF to_regprocedure(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb[])'
     ) IS NOT NULL THEN
    RAISE EXCEPTION
      'the JSONB[] overload of create_broadcast_with_recipients still exists — migration 049 did not apply';
  END IF;

  -- The failure-reason columns (042) are only ever written by the
  -- status webhook, which uses an untyped update — a missing column
  -- there is a runtime PostgREST error on every failed send, not a
  -- compile error.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name IN ('error_code', 'error_title', 'error_details')
  ) <> 3 THEN
    RAISE EXCEPTION
      'messages.error_code/error_title/error_details are missing — migration 042 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND cmd IN ('SELECT', 'ALL')
      AND (roles && ARRAY['public', 'anon']::name[])
      AND (qual LIKE '%avatars%' OR qual LIKE '%flow-media%' OR qual LIKE '%chat-media%')
  ) THEN
    RAISE EXCEPTION
      'a storage SELECT policy on avatars/flow-media/chat-media still applies to anon — migration 043 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
      AND policyname IN (
        'Users can read their own avatar',
        'Members can read flow media',
        'Members can read chat media'
      )
  ) <> 3 THEN
    RAISE EXCEPTION
      'the scoped storage SELECT policies are missing — migration 043 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public._bcast_bump(uuid,text,integer)',
      'public.recompute_broadcast_counts(uuid)',
      'public.claim_ai_reply_slot(uuid,integer)',
      'public.record_webhook_failure(uuid,integer)',
      'public.merge_duplicate_contacts()',
      'public.merge_duplicate_conversations()'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION
      'an internal SECURITY DEFINER function is still executable by anon/authenticated — migration 044 did not apply';
  END IF;

  -- 045 widens the automation_pending_executions status CHECK. It is a
  -- DROP + ADD by name, so a wrong constraint name would leave the old
  -- CHECK in place and every "wait for reply" park would be rejected at
  -- runtime, not at migration time.
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'automation_pending_executions_status_check')
     ) NOT LIKE '%awaiting_reply%' THEN
    RAISE EXCEPTION
      'automation_pending_executions_status_check does not allow awaiting_reply — migration 045 did not apply';
  END IF;
  IF to_regclass('public.idx_automation_pending_awaiting_reply') IS NULL THEN
    RAISE EXCEPTION
      'idx_automation_pending_awaiting_reply is missing — migration 045 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND column_default LIKE '%uuid_generate_v%'
  ) THEN
    RAISE EXCEPTION
      'a public column default still calls uuid-ossp; use gen_random_uuid() so a fresh hosted db push does not hit 42883';
  END IF;

  IF to_regprocedure('public.dashboard_overview(integer,text)') IS NULL THEN
    RAISE EXCEPTION 'public.dashboard_overview(integer, text) is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'messages_track_conversation_times') THEN
    RAISE EXCEPTION 'messages_track_conversation_times trigger is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'conversations_stamp_closed_at')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_stamp_closed_at') THEN
    RAISE EXCEPTION 'closed_at triggers are missing — migration 059 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.dashboard_overview(integer,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute dashboard_overview — migration 059 grants are wrong';
  END IF;

  IF to_regprocedure('public.leave_account()') IS NULL THEN
    RAISE EXCEPTION 'public.leave_account() is missing — migration 061 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.leave_account()', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute leave_account — migration 061 grants are wrong';
  END IF;
  IF has_function_privilege('authenticated', 'public.detach_member_to_personal_account(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated can execute detach_member_to_personal_account — migration 061 grants are wrong';
  END IF;
  IF pg_get_functiondef('public.remove_account_member(uuid)'::regprocedure)
     NOT LIKE '%detach_member_to_personal_account%' THEN
    RAISE EXCEPTION 'remove_account_member does not use the shared detach helper — migration 061 did not apply';
  END IF;
  IF to_regprocedure('public.filter_contacts_by_tags(uuid[],text,integer,integer,text)') IS NULL THEN
    RAISE EXCEPTION 'public.filter_contacts_by_tags with p_phone_pattern is missing — migration 062 did not apply';
  END IF;
  IF to_regprocedure('public.filter_contacts_by_tags(uuid[],text,integer,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'the four-argument filter_contacts_by_tags still exists — migration 062 did not drop it';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name IN ('referral_source', 'referral_received_at')
  ) <> 2 THEN
    RAISE EXCEPTION 'contacts referral columns are missing — migration 063 did not apply';
  END IF;
  IF to_regclass('public.uq_automation_pending_wait_per_contact_step') IS NULL THEN
    RAISE EXCEPTION 'uq_automation_pending_wait_per_contact_step is missing — migration 065 did not apply';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'messages' AND policyname = 'messages_modify') THEN
    RAISE EXCEPTION 'messages_modify still exists — migration 066 did not apply';
  END IF;
  IF has_table_privilege('authenticated', 'public.whatsapp_config', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.whatsapp_config', 'INSERT') THEN
    RAISE EXCEPTION 'authenticated can still write whatsapp_config directly — migration 067 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name = 'app_secret_binding'
  ) THEN
    RAISE EXCEPTION 'whatsapp_config.app_secret_binding is missing — migration 070 did not apply';
  END IF;
  IF has_column_privilege('authenticated', 'public.whatsapp_config', 'app_secret_binding', 'UPDATE') THEN
    RAISE EXCEPTION 'authenticated can write whatsapp_config.app_secret_binding';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_enforce_pipeline_account') THEN
    RAISE EXCEPTION 'deals_enforce_pipeline_account trigger is missing — migration 068 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
  ) <> 3 THEN
    RAISE EXCEPTION 'the avatars, flow-media and chat-media bucket rows are not all present';
  END IF;
  IF EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
      AND public IS DISTINCT FROM FALSE
  ) THEN
    RAISE EXCEPTION 'a media bucket is still public — migration 069 did not apply';
  END IF;
  IF public.storage_media_proxy_url(
       'https://ci.example.supabase.co/storage/v1/object/public/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     ) IS DISTINCT FROM
       '/api/media/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     OR public.storage_media_proxy_url('https://cdn.example.com/photo.png')
       IS DISTINCT FROM 'https://cdn.example.com/photo.png' THEN
    RAISE EXCEPTION 'storage_media_proxy_url does not rewrite public bucket URLs — migration 069 did not apply';
  END IF;
  IF (
    SELECT COUNT(DISTINCT tgrelid) FROM pg_trigger
    WHERE tgname = 'normalize_storage_media_urls'
      AND tgrelid IN (
        'public.messages'::regclass,
        'public.profiles'::regclass,
        'public.message_templates'::regclass,
        'public.flow_nodes'::regclass
      )
  ) <> 4 THEN
    RAISE EXCEPTION 'normalize_storage_media_urls triggers are missing — migration 069 did not apply';
  END IF;

  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'accounts'
      AND column_name IN ('slug', 'status', 'plan_id', 'trial_days', 'trial_ends_at',
        'current_period_end', 'grace_ends_at', 'suspended_at', 'suspended_reason',
        'cancelled_at', 'delete_after', 'limit_overrides', 'features', 'billing_name',
        'billing_gstin', 'billing_address', 'billing_state_code', 'billing_email',
        'created_by_admin')
  ) <> 19 THEN
    RAISE EXCEPTION 'the accounts state columns are missing — migration 077 did not apply';
  END IF;
  IF to_regclass('public.plans') IS NULL OR to_regclass('public.platform_audit_log') IS NULL THEN
    RAISE EXCEPTION 'plans or platform_audit_log is missing — migration 077 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'accounts_fill_slug')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'platform_audit_log_no_change') THEN
    RAISE EXCEPTION 'the slug or audit log triggers are missing — migration 077 did not apply';
  END IF;
  IF to_regprocedure('public.account_transition(uuid,public.account_status_enum,text,text,uuid,jsonb)') IS NULL
     OR to_regprocedure('public.start_trial_if_created()') IS NULL
     OR to_regprocedure('public.can_write_account(uuid,public.account_role_enum)') IS NULL
     OR to_regprocedure('public.assert_account_writable(uuid)') IS NULL THEN
    RAISE EXCEPTION 'the account state functions are missing — migration 077 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') || coalesce(with_check, '')) ~ 'my_account_is_(writable|readable)'
  ) <> 10 THEN
    RAISE EXCEPTION 'the storage policies do not ask for the account state — migration 077 did not apply';
  END IF;

  IF to_regclass('public.platform_admins') IS NULL OR to_regclass('public.platform_settings') IS NULL THEN
    RAISE EXCEPTION 'the platform admin tables are missing — migration 081 did not apply';
  END IF;
  -- Asked through query_to_xml so that a missing table reaches the message above.
  IF (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.platform_settings', false, true, '')))[1]::text <> '1' THEN
    RAISE EXCEPTION 'platform_settings does not hold exactly one row — migration 081 did not apply';
  END IF;
  IF to_regprocedure('public.assert_platform_admin(uuid,boolean)') IS NULL
     OR to_regprocedure('public.is_platform_admin()') IS NULL
     OR to_regprocedure('public.is_reserved_slug(text)') IS NULL
     OR to_regprocedure('public.admin_provision_account(uuid,uuid,text,text,text,text,text,integer,inet,text)') IS NULL
     OR to_regprocedure('public.discard_empty_pending_account(uuid)') IS NULL
     OR to_regprocedure('public.admin_set_account_status(uuid,uuid,public.account_status_enum,text,inet,text)') IS NULL
     OR to_regprocedure('public.admin_update_account(uuid,uuid,jsonb,inet,text)') IS NULL
     OR to_regprocedure('public.admin_update_settings(uuid,jsonb,inet,text)') IS NULL
     OR to_regprocedure('public.admin_update_plan(uuid,text,jsonb,inet,text)') IS NULL
     OR to_regprocedure('public.admin_record_action(uuid,uuid,text,jsonb,inet,text)') IS NULL THEN
    RAISE EXCEPTION 'the platform admin functions are missing — migration 081 did not apply';
  END IF;

  IF to_regclass('public.account_usage') IS NULL OR to_regclass('public.usage_counters') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'contacts' AND column_name = 'created_via') THEN
    RAISE EXCEPTION 'the usage tables or contacts.created_via are missing — migration 084 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_trigger
    WHERE tgname IN ('accounts_create_usage_row', 'contacts_stamp_created_via', 'contacts_count_insert',
      'contacts_count_delete', 'enforce_member_limit', 'automations_limit_insert', 'automations_limit_update',
      'flows_limit_insert', 'flows_limit_update', 'require_api_plan')
  ) <> 10 THEN
    RAISE EXCEPTION 'the plan limit triggers are missing — migration 084 did not apply';
  END IF;
  IF to_regprocedure('public.account_limit(uuid,text)') IS NULL
     OR to_regprocedure('public.account_has_api_access(uuid)') IS NULL
     OR to_regprocedure('public.account_storage_bytes(uuid)') IS NULL
     OR to_regprocedure('public.my_account_has_storage_room()') IS NULL
     OR to_regprocedure('public.reserve_quota(uuid,integer)') IS NULL
     OR to_regprocedure('public.release_quota(uuid,date,integer)') IS NULL THEN
    RAISE EXCEPTION 'the plan limit functions are missing — migration 084 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND with_check ~ 'my_account_has_storage_room'
  ) <> 4 THEN
    RAISE EXCEPTION 'the upload policies do not check storage room — migration 084 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND with_check ~ 'sign_upload_url'
  ) <> 6 THEN
    RAISE EXCEPTION 'the upload policies allow upload links — migration 084 did not apply';
  END IF;
  IF to_regprocedure('public.my_avatar_folder_has_room()') IS NULL THEN
    RAISE EXCEPTION 'the avatar cap is missing — migration 084 did not apply';
  END IF;
  IF to_regclass('public.contact_opt_outs') IS NULL
     OR to_regclass('public.contact_opt_out_user_ids') IS NULL
     OR to_regprocedure('public.opt_out_phone_forms(text)') IS NULL
     OR to_regprocedure('public.opt_out_user_key(text)') IS NULL
     OR (SELECT count(*) FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'contacts'
           AND column_name IN ('opted_out_at', 'opt_out_source')) <> 2
     OR (SELECT count(*) FROM pg_trigger
         WHERE tgname IN ('contacts_opt_out_guard', 'contacts_opt_out_inherit', 'contacts_opt_out_remember')) <> 3
     OR to_regprocedure('public.authorize_send(uuid,uuid,text,text,text,text,boolean)') IS NULL THEN
    RAISE EXCEPTION 'the send gate or the opt-out list is missing — migration 087 did not apply';
  END IF;
  IF to_regprocedure('public.set_contact_opt_out(uuid,uuid,boolean,text,text,text,timestamptz)') IS NULL
     OR (SELECT count(*) FROM information_schema.columns
         WHERE table_schema = 'public' AND column_name = 'last_stop_at'
           AND table_name IN ('contact_opt_outs', 'contact_opt_out_user_ids')) <> 2 THEN
    RAISE EXCEPTION 'the opt-out does not know when a STOP was sent — migration 088 did not apply';
  END IF;
  IF has_any_column_privilege('authenticated', 'public.message_templates', 'INSERT, UPDATE')
     OR has_any_column_privilege('anon', 'public.message_templates', 'INSERT, UPDATE') THEN
    RAISE EXCEPTION 'a browser can write a template category — migration 089 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_constraint
    WHERE conname IN ('accounts_limit_overrides_valid', 'accounts_features_valid')
  ) <> 2 THEN
    RAISE EXCEPTION 'the override and feature checks are missing — migration 084 did not apply';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'broadcasts'
                   AND column_name = 'header_media_url') THEN
    RAISE EXCEPTION 'broadcasts.header_media_url is missing — migration 085 did not apply';
  END IF;

  IF to_regclass('public.jobs') IS NULL OR to_regclass('public.worker_heartbeats') IS NULL
     OR to_regclass('public.jobs_one_live_per_dedupe_key') IS NULL THEN
    RAISE EXCEPTION 'the job queue is missing — migration 091 did not apply';
  END IF;

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
