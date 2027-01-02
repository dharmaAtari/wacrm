# Phase 5: send gate and opt-out - task plan

> For agentic workers: build with superpowers:subagent-driven-development, one task at a time. This plan has no code on purpose (`CLAUDE.md`).

**Goal:** every WhatsApp message leaves through one gate, and a contact who says STOP is left alone.

**Architecture:** the database function `authorize_send` decides. `src/lib/sending/` is the only code that may call Meta's send functions, and hands them out only after that decision. Opt-out is stored on the contact and in a server-only list by phone number.

**Spec:** `docs/decisions/0007-send-gate-phase-5-choices.md`. Where it differs from `docs/SAAS_ARCHITECTURE.md` sections 6.4 and 10, the decision record wins.

## Global constraints

- Hard rules in `AGENTS.md` section 4. Every service-role query filters by an `account_id` from a checked source.
- The gate refuses when it cannot decide.
- Migrations are add-only. 087 must be safe to run twice.
- All user-visible text comes from `messages/` in en, es, pt and ko.
- UI follows `docs/DESIGN_SYSTEM.md`.
- No new dependencies. Do not run `npm run format`.
- Security review is required for every task here before it counts as done.
- Migration 087 is applied to the local database (backup first) as soon as Task 1 is SAFE, because later tasks change code that the running dev server uses.

## Review focus

1. A send path that reaches Meta without a permit.
2. A quota unit charged twice, or given back after Meta may have the message.
3. An opted-out contact reached through a second contact row, a re-import or a resume.
4. A STOP that still starts a flow, automation or AI reply, or that answers in a loop.
5. A refusal turned into a "Meta error", or a recipient written off when the account is merely suspended.

---

### Task 1: Migration 087 and its checks

**Files:** create `supabase/migrations/087_send_gate.sql`, `supabase/ci/send-gate-checks.sql`; change `.github/workflows/migrations.yml` (add a step for the checks, run inside BEGIN/ROLLBACK), and `supabase/ci/function-grants-checks.sql` or `rls-coverage-checks.sql` only if their lists need the new objects (never to loosen a check).

**Interfaces:**

- Table `public.contact_opt_outs`: `account_id` (references accounts, cascade delete), `phone_normalized` text (not empty), `opted_out_at` timestamptz default now, `source` text in `keyword`, `manual`, `api`. Primary key (account_id, phone_normalized). RLS on, no policies, all rights revoked from anon and authenticated.
- `contacts.opted_out_at` timestamptz and `contacts.opt_out_source` text with the same three values.
- BEFORE trigger on contacts (insert and update). For any role that is not `service_role` or `postgres` (same test as 084's `contacts_stamp_created_via`): setting an opt-out stamps now() and `manual`; clearing one raises `opt_out_cannot_be_cleared` (insufficient_privilege); an existing opt-out keeps its time and source.
- BEFORE trigger on contacts insert and update of phone (security definer): if the digits of the phone are listed in `contact_opt_outs` for that account, the row takes that time and source. Build the digits exactly as the generated column `phone_normalized` of migration 022 does (the generated value is not available in a BEFORE trigger).
- AFTER trigger (security definer): a contact that has an opt-out and a phone number is added to `contact_opt_outs` (do nothing on conflict).
- `public.set_contact_opt_out(p_account_id uuid, p_contact_id uuid, p_opted_out boolean, p_source text, p_phone text default null, p_user_id text default null)` returns boolean "did the state change". `p_phone` and `p_user_id` are the identities the signature-verified webhook proves. Setting stamps the contact and lists its identities and the two given. Clearing raises when both are empty, removes from the lists only the forms of `p_phone` and `p_user_id` (never identities collected from a row), and clears a contact (the one named, and others with those identities) only when none of its own identities is still listed. Unknown contact for that account, or unknown source: raise. Execute for service_role only.
- `public.authorize_send(p_account_id uuid, p_contact_id uuid, p_phone text, p_kind text, p_category text, p_source text, p_prepaid boolean default false)` returns jsonb with `result`, `status` (account status) and `period` (the quota period charged, or null). Security definer, empty search_path, execute for service_role only.
  - `p_kind`: `session`, `template`, `reaction`. `p_source`: `inbox`, `api`, `automation`, `flow`, `ai`, `broadcast`, `system`. Anything else raises. `system` with a kind other than `session` raises. `template` with neither contact nor phone raises.
  - Order: account writable (trial, active, past_due) else `account_not_writable`; contact id, if given, must belong to the account else `contact_not_found`; opt-out found by the contact id or by the phone digits (in contacts or `contact_opt_outs`) inside the account; opted out and (kind is template, or source is automation, flow, ai or broadcast) gives `contact_opted_out`; kind template, category `Marketing` or null, not prepaid: reserve one unit with 084's `reserve_quota`, none left gives `plan_limit_broadcast_recipients`; add one to the `messages_sent` usage counter of the current IST month (extend 084's metric constraint if it has one); `ok`.
  - A refusal charges and counts nothing.

**Test cases (in send-gate-checks.sql):** 1 suspended account: `account_not_writable`, no counter change. 2 another account's contact: `contact_not_found`. 3 opted-out contact, template from inbox: refused; session from inbox: ok; session from flow: refused; reaction from inbox: ok; session from system: ok. 4 opted-out number given only as phone, formatted differently: refused. 5 Marketing template takes one unit; Utility takes none; null category takes one; prepaid takes none. 6 quota full: refused. 7 unknown kind, unknown source, template with no contact and no phone, system template: each raises. 8 as a signed-in member: clearing an opt-out raises; setting one stamps `manual` and now whatever was sent; `contact_opt_outs` cannot be read; both functions cannot be executed. 9 delete an opted-out contact and insert the same number: the new row is opted out. 10 `set_contact_opt_out` returns true then false for the same state; clearing allows sending again.

**Done when:** the migration applies twice without error on a database with 001 to 086; `npm test` passes. Do not apply it to the local database yourself.

### Task 2: The gate and opt-out library

**Files:** create `src/lib/sending/gate.ts`, `src/lib/sending/opt-out.ts` and their tests; change `src/guards/service-role.test.ts` (approve the two files with a reason), `messages/*.json`.

**Interfaces:**

- `SendContext`: `accountId`, `contactId` (string or null), `phone` (string or null), `kind`, `templateCategory` (string or null), `source`, `prepaid` (optional).
- `withSendPermit(ctx, work)`: calls `authorize_send`; on `ok` runs `work(sender)` and returns its result. `sender` has `text`, `template`, `media`, `buttons`, `list` and `reaction`, each taking the same argument as the matching function in `meta-api.ts`. A method that does not fit `ctx.kind` throws without calling Meta (`template` only for template, `reaction` only for reaction, the other four only for session). If `work` throws and a unit was charged and no template request was handed to Meta (use the existing `onRequest` of `sendTemplateMessage`, still calling the caller's own `onRequest`), give the unit back once with the quota release used by broadcasts. After a `MetaUnknownDeliveryError` nothing is given back.
- `SendRefusedError` (a `UserFacingError`): `code` and `status`. `account_pending`, `account_suspended`, `account_cancelled` (403, from `writeRefusalCode`, falling back to `account_suspended`), `contact_opted_out` (409), `plan_limit_broadcast_recipients` (402, existing plan limit message), `contact_not_found` (404). A database error or an unknown result throws a plain error (nothing is sent).
- `opt-out.ts`: `classifyOptKeyword(text)` returns `stop`, `start` or null; `setOptOut(accountId, contactId, optedOut, source, proven)` returns whether the state changed, where `proven` holds the phone number and WhatsApp user id proven by the signature-verified webhook (both may be absent only when opting out; never taken from a contact row or a request body); `isContactOptedOut(accountId, contactId)` returns true when it cannot tell.
- Keywords, whole message, trimmed, case ignored, inner spaces collapsed: stop = `STOP`, `UNSUBSCRIBE`, `STOP ALL`, `बंद`, `रोको`; start = `START`, `SUBSCRIBE`.

**Address rule (also for Tasks 3, 4 and 5):** `authorize_send` is always given, as `p_phone`, the exact address being sent to (the phone number, or the WhatsApp user id for a contact without one), together with the contact id.

**Test cases:** 1 ok result runs work once. 2 each refusal code gives the matching error and status, work not run. 3 RPC error: throws, work not run. 4 wrong method for the kind: throws, Meta not called. 5 failure before the request: one release with the charged period. 6 failure after `onRequest`: no release. 7 unknown delivery: no release, error passed through unchanged. 8 prepaid or uncharged: never releases. 9 two variant attempts under one permit authorise once. 10 keywords: ` stop `, `Stop   All`, `रोको` match; `stop it`, empty and `stopp` do not. 11 `isContactOptedOut` with a database error: true.

**Done when:** `npm test`, `npm run typecheck`, `npm run lint` pass.

### Task 3: Inbox, public API and reactions

**Files:** change `src/lib/whatsapp/send-message.ts`, `src/app/api/whatsapp/send/route.ts`, `src/app/api/v1/messages/route.ts`, `src/app/api/whatsapp/react/route.ts` and their tests.

**Address rule:** as in Task 2, `SendContext.phone` is the exact address being sent to, with the contact id.

**Interfaces:** `SendMessageParams` gains required `source` (`inbox` or `api`). One permit per message, around the whole phone variant loop; the template category comes from the loaded template row (null when there is none). `SendRefusedError` becomes a `SendMessageError` with the same code and status, and is never reported as a Meta error. The reaction route uses kind `reaction`, source `inbox`, and answers a refusal with its status, translated message and code.

**Test cases:** 1 suspended account: 403 `account_suspended`, Meta not called. 2 opted-out contact, template via API: 409 `contact_opted_out`. 3 opted-out contact, text from inbox: sent. 4 Marketing template over quota: 402, Meta not called. 5 rejected first variant then success: one authorisation. 6 reaction on a suspended account: refused. 7 Meta rejects a template after the request: message error as today, unit not returned.

**Done when:** tests, typecheck and lint pass.

### Task 4: Automations, flows and AI

**Files:** change `src/lib/automations/meta-send.ts`, `src/lib/flows/meta-send.ts`, their callers, `src/lib/ai/auto-reply.ts`, `src/lib/automations/engine.ts`, `src/lib/flows/engine.ts`, `src/lib/whatsapp/engine-send.ts`, tests.

**Interfaces and rules:**

- Every `engineSend*` argument type gains a required `source` (`automation`, `flow` or `ai`). The automation interactive send passes `automation` through the flow functions. The AI reply passes `ai`.
- One permit per message around `sendWithPhoneVariants`.
- As in Task 2, each permit is given the exact address being sent to as `phone`, with the contact id.
- `dispatchInboundToAiReply` returns at once for an opted-out contact: no model call, no typing indicator, no claimed reply slot.
- An automation or flow run checks before each step that the account may still write; if not, it stops and is recorded as failed with the account message.
- After `persistBotMessage` inserts, apply parked delivery statuses the same way `send-message.ts` does (review finding backend M3).
- The recipient and reply lookups in `engine-send.ts` and `auto-reply.ts` that lack an `account_id` filter get one where the table has the column.

**Test cases:** 1 automation template to an opted-out contact: step fails with the translated reason, Meta not called. 2 flow text, suspended account: not sent. 3 AI with opted-out contact: model not called. 4 account suspended between two non-sending steps: second step does not run. 5 status parked before the insert is applied to the bot message. 6 automation buttons authorise with source `automation`.

**Done when:** tests, typecheck and lint pass.

### Task 5: Broadcasts and the guard test

**Files:** change `src/lib/whatsapp/broadcast-core.ts`, `broadcast-resume.ts`, `src/app/api/v1/broadcasts/route.ts` (response), `src/app/api/whatsapp/broadcast/route.ts`, `src/hooks/use-broadcast-sending.ts`, `src/lib/broadcast-retry.ts`, `src/lib/broadcast-audience.ts`, the broadcast detail page and export that call `recipientErrorText`, `messages/*.json`, tests; create `src/guards/send-gate.test.ts` (move the import reader out of `service-role.test.ts` into a shared file in `src/guards/`).

**Interfaces and rules:**

- `OPTED_OUT_ERROR` = `contact_opted_out` in `broadcast-retry.ts`, handled like `UNKNOWN_DELIVERY_ERROR`: not retryable, excluded from every resume scope, shown as a translated sentence.
- All three broadcast paths use one permit per recipient with source `broadcast`, `prepaid` true.
- As in Task 2, each permit is given the exact address being sent to as `phone`, with the contact id (none only for a dashboard number with no contact row).
- A planned recipient carries its contact id. `createBroadcast` drops opted-out contacts before reserving quota and reports `opted_out` (a count) in the public response; none left is a 400. Resume planning marks opted-out pending rows failed with `OPTED_OUT_ERROR`.
- Account refusal during a pass: stop, leave the rest pending, mark the broadcast failed, release unsent quota as today. The dashboard route answers `not_sent` for those recipients; the hook leaves them pending, stops the batches and shows the reason. The old every-N status check goes; the lease renewal stays.
- Audience preview, count and send leave out opted-out contacts (a CSV count before upload may stay an estimate).
- Guard: outside `src/lib/sending/`, no runtime import of `sendTextMessage`, `sendTemplateMessage`, `sendMediaMessage`, `sendInteractiveButtons`, `sendInteractiveList` or `sendReactionMessage`, in any form (named, renamed, namespace, re-export, dynamic import, require). `sendTypingIndicator` is allowed in `lib/ai/auto-reply.ts` only.

**Test cases:** 1 opted-out recipient in an API broadcast: not charged, not sent, counted. 2 all opted out: 400. 3 resume with an opted-out pending row: marked, not sent, never picked by `failed`. 4 suspension mid-pass: rest stay pending, unit count released once. 5 opted out between planning and sending: recipient failed with the code, quota released. 6 dashboard route: same for a number with no contact row that is on the list. 7 audience count excludes an opted-out contact. 8 guard fails for a sample of each forbidden import form and passes on the tree.

**Done when:** tests, typecheck and lint pass.

### Task 6: STOP and START in the webhook

**Files:** change `src/app/api/whatsapp/webhook/route.ts`, tests; create `src/lib/sending/confirmation.ts` and test; `messages/*.json`.

**Interfaces and rules:**

- The check uses the text of a text message, or the label (then payload) of a template quick-reply button.
- The proven identity is `message.from` and `message.from_user_id`. The contact entry of the delivery may supply the user id only when its `wa_id` equals `message.from`; otherwise there is no user id. The webhook today pairs messages and contact entries by position (`contacts[i] || contacts[0]`), so check the same rule wherever that pairing writes a user id onto a contact. Extra test: a two-sender delivery with one contact entry never clears the other person.
- It runs after the duplicate check and the conversation update, before the `mayAct` return, so a suspended account still records it.
- `setOptOut` is given the identity of the incoming message (sender phone and WhatsApp user id, from the signature-verified payload), for `stop` and for `start`. Never the values stored on the contact row.
- `stop`: record with source `keyword`; end the contact's active flow run and expire its waiting automation runs. `start`: clear. In both cases no flow, automation or AI starts; the `message.received` customer webhook still fires when `mayAct`.
- If recording fails, log the error code only and start no flow, automation or AI.
- One confirmation, only after a `stop` that changed the state, only when `mayAct`, sent with source `system`, stored as a bot message. English text for now: "You will get no more messages from us. Reply START to resume." Its failure never fails the webhook.

**Test cases:** 1 STOP: opted out, one confirmation, no flow, automation or AI. 2 second STOP: no second confirmation. 3 START: cleared, no confirmation. 4 STOP on a suspended account: recorded, nothing sent. 5 redelivered STOP: nothing happens. 6 quick-reply button labelled STOP works. 7 "please stop calling" is an ordinary message. 8 record failure: no automatic sender runs.

**Done when:** tests, typecheck and lint pass.

### Task 7: Screens

**Files:** change `src/components/contacts/contact-detail-view.tsx`, `src/components/inbox/contact-sidebar.tsx`, `src/types/index.ts`, the broadcast detail page text, `messages/*.json`, tests.

**Rules:**

- An opted-out contact shows an "Opted out" badge (token colors) in both places, with the date.
- "Mark as opted out" (agents and above, hidden for viewers) opens a confirm modal that says only the contact can undo it by sending START. No button undoes it.
- A failed save shows the error; the badge appears only after the save succeeded.
- `resumeStalledHint` no longer says the browser tab was closed; it says the campaign stopped before these recipients were sent.
- Works in light, dark and phone width.

**Test cases:** 1 badge shown when `opted_out_at` is set. 2 no button for a viewer or for an already opted-out contact. 3 confirm writes `opted_out_at`. 4 save error: no badge, message shown.

**Done when:** tests, typecheck and lint pass; screen check noted as done or not done.

### Task 9: The template category cannot be edited to dodge the quota (build before Task 8)

**Files:** migration 089, a check in `supabase/ci/`, the template routes and sync code under `src/app/api/whatsapp/templates/` and `src/lib/whatsapp/`, the gate callers.
Also in migration 089 (follow-up from the review of 088): the two `DELETE`s in `set_contact_opt_out` repeat the time condition, so an older START can never remove a STOP saved just after its check.

**Rules:** signed-in browser roles cannot insert or change `message_templates.category`, `status` or `meta_template_id`; the server routes write them with the service role, filtered by the checked account, after the same role check as today. A category change reported by Meta's webhook is stored. The category counts only when the template row's language equals the language sent; otherwise the gate treats it as Marketing.

**Test cases:** 1 a signed-in admin updating `category` directly is refused (CI SQL). 2 direct insert with a category is refused. 3 sync and submit still save the three fields, for the caller's account only. 4 webhook category change is stored. 5 send in `en_GB` with only an `en` row marked Utility is charged.

**Done when:** tests, typecheck and lint pass; security review SAFE.

### Task 8: Documents

**Files:** `docs/SAAS_ARCHITECTURE.md` (sections 4.1, 5.3, 6.3, 6.4, 7.6, 10, 18 match record 0007), `docs/reviews/README.md` (M3 fixed; M10 moved to "Later (no phase yet)" because which automatic sender wins is a product choice for the owner; frontend M13 fixed; the suspension follow-up fixed), `docs/phase.md` (tick what is built; say the exit check has not been run against a live account).

Also `docs/public-api.md`: `POST /api/v1/messages` can answer 402 `plan_limit_broadcast_recipients` and 409 `contact_opted_out`; the broadcast response gains `opted_out`.

**Done when:** no section still describes `authorize_send` or `sendGated` in the old shape.

## Owner items (not built here)

- Add `src/lib/sending/` to `AGENTS.md` section 6.
- Apply 087 before deploying this code, or every send is refused.
- Later: subscribe to Meta's `user_preferences` webhook and skip marketing for those users (record 0007, choice 14). Until then such sends fail at Meta with error 131050 and still use one quota unit.
