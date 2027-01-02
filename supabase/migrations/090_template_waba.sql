-- The WhatsApp Business Account a template row was read from or submitted to.
-- A template's category counts for the quota only while the account still uses
-- that WhatsApp Business Account (docs/decisions/0007). Null means unknown,
-- which counts as Marketing: existing rows stay null until "Sync from Meta".
--
-- Grants are unchanged: since 089 only the server writes templates, and members
-- may read this column like the rest of the row.
--
-- Safe to run twice.

ALTER TABLE public.message_templates ADD COLUMN IF NOT EXISTS waba_id text;

NOTIFY pgrst, 'reload schema';
