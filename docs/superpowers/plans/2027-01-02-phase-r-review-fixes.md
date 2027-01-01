# Phase R: review fixes

**Goal:** close the "fix now, before any real customer" findings of `docs/reviews/` (tasks R.1 to R.10 in `docs/phase.md`).

**Source:** `docs/reviews/backend.md`, `security.md`, `frontend-and-delivery.md`. Read the named finding before starting a task.

## Rules that apply to every task

- `AGENTS.md` hard rules. Test first, one commit per task.
- UI follows `docs/DESIGN_SYSTEM.md`. All user text comes from `messages/`, in en, es, pt and ko.
- No database writes, no new dependency, no `.env*`, no push.
- Done when: `npm test -- --testTimeout=30000` passes, typecheck has no error outside `.next`, lint has 0 errors.

## Task 1: inbox and contact panels never mix customers (R.1, R.3) — ui-implementer

**Files:** `components/inbox/message-thread.tsx`, `message-composer.tsx`, `contact-sidebar.tsx`, `components/contacts/contact-detail-view.tsx`, `app/(dashboard)/inbox/page.tsx`, `lib/inbox/optimistic-messages.ts`.

- The composer is keyed by conversation id, so draft text, staged files, AI draft, interactive builder and reply-to all reset on a switch. A staged upload that is dropped by the switch is cleaned up the same way as when the user removes it.
- The note draft is cleared when the contact changes. A response that arrives for a contact or conversation that is no longer selected is ignored. `prependOlderMessages` drops messages whose `conversation_id` is not the open one.

**Test cases:** 1. Type for A, switch to B: the box is empty and nothing can be sent to B. 2. A late "load older" for A adds nothing to B. 3. A late note or sidebar response for A does not show under B. 4. A note draft does not survive a contact change.

## Task 2: honest warnings and the embeddings key (R.2, R.4, R.5) — ui-implementer

**Files:** `messages/*.json`, `components/pipelines/pipeline-settings.tsx`, `components/settings/ai-config.tsx`, every contact delete confirmation (single and bulk).

- "Delete pipeline" says the pipeline and all its deals are permanently deleted. Text only; no archiving.
- The embeddings key is cleared only when the user types. Focus and blur alone leave the saved key unchanged. Check the chat model key field for the same fault.
- Deleting contacts says their conversations and messages are deleted too.
- `components/settings/password-form.tsx`, `sessions-card.tsx`, and any raw `.message` from the database or Auth in `template-manager.tsx` and `whatsapp-config.tsx`, stop showing raw Auth error text (hard rule 7); they show translated generic messages.

**Test cases:** 1. Focus the key field, change the prompt, save: the request does not clear the key. 2. Typing a new key sends it. 3. The three confirmations carry the new text in four languages.

## Task 3: no formulas in CSV exports (R.6) — implementer

**Files:** new `lib/csv/escape.ts`; `app/(dashboard)/broadcasts/[id]/page.tsx`.

- Interface: `escapeCsvCell(value: string): string`. A value starting with `=`, `@`, tab or carriage return gets a leading `'`. A value starting with `+` or `-` gets it too, unless the whole value is a number or a phone number (digits, spaces, brackets, dots and hyphens after the sign). Then quote as today.

**Test cases:** 1. `=HYPERLINK(...)` is prefixed. 2. `+91 98765 43210` and `-42` are unchanged. 3. `+SUM(A1)` is prefixed. 4. Quotes and commas still round-trip. 5. The export uses the function.

## Task 4: one bad webhook item does not drop the batch; Meta calls time out (R.7) — implementer

**Files:** `app/api/whatsapp/webhook/route.ts`, `lib/whatsapp/meta-api.ts`, `send-message.ts`, `broadcast-core.ts`, the broadcast send route, `broadcast-resume.ts`.

- Errors are caught per entry, per change, per status and per message. A failure is logged with an error code only and the rest is processed. The signature check stays first and unchanged.
- Every request to Meta carries `AbortSignal.timeout`: 30 seconds for sends and other JSON calls, 120 seconds for media upload and download.
- A send that times out is "unknown", not "failed to send": new error class `MetaTimeoutError`. A broadcast recipient is recorded `failed` with the fixed `error_message` value exported as `UNKNOWN_DELIVERY_ERROR`, and the resume scope that retries failed recipients skips that value. It stays charged against the quota.

**Test cases:** 1. A message that throws does not stop the next message, status or entry. 2. A bad signature is still refused. 3. Every exported Meta call passes a signal. 4. A timed-out broadcast recipient is not picked by a retry. 5. A single send that times out tells the user it may have been delivered.

## Task 5: time zone and currencies (R.8) — implementer

**Files:** `lib/automations/templates.ts`, `app/api/automations/route.ts`, the screen that creates from a template, `components/pipelines/deal-form.tsx`, `pipeline-analytics.tsx`, the pipeline board totals.

- `POST /api/automations` accepts optional `timezone` (a valid IANA name, else 422). The screen sends the browser's. A business-hours condition seeded from a template stores it; with none given it stores `Asia/Kolkata`.
- A new deal takes the account currency and cannot pick another. An existing deal keeps its currency. Totals on the board and analytics are shown per currency and never added across currencies.

**Test cases:** 1. Seeded out-of-office stores the sent zone. 2. An invalid zone is refused. 3. No zone gives `Asia/Kolkata`. 4. INR 1000 and USD 1000 show as two totals.

## Task 6: something calls the scheduled jobs (R.9) — implementer

**Files:** new `scripts/ticker.mjs`, `docker-compose.yml`, `docs/docker.md`.

- The script calls both cron routes every minute with the cron secret from the environment, refuses to start without the secret, never prints it, and does not overlap runs. A compose service runs it. Do not run docker.

**Test cases:** 1. No secret: exits non-zero. 2. Both routes are called with the header the routes check. 3. A failed call is logged without the secret and the loop goes on.

## Task 7: triage the rest (R.10) — implementer

**Files:** `docs/reviews/README.md`, `docs/phase.md`.

- One row for every medium finding in the three reports: fixed (commit), fix now, later (phase), or accept, with one line of reason. Mark it "proposed, owner to confirm". A security finding is never "accept". Tick only what is done.

## Task 8: engine faults marked "fix now" (backend M1, M7) and scheduler follow-ups — implementer

- M1: claiming a run that waits for a reply also sets `claimed_at`, so a crashed run is requeued.
- M7: an automation step whose database write fails is recorded as failed, with a translated or fixed message, never the database text.
- Ticker: warn at start when the base URL is plain http and the host is not `app`, `localhost` or `127.0.0.1`; refuse a base URL with a path; `init: true` on the compose service. Route tests: automations cron answers 503 without a secret and 401 with a wrong one.
- `messages/ko.json` `accountNotLoaded` uses the same word for "deal" as its neighbours.

**Test cases:** 1. A reply claim stores `claimed_at`. 2. A failed write marks the step failed. 3. A base URL with a path is refused. 4. Wrong cron secret gets 401.

## Task 9: Enter while composing text, and CSV import (screens M4, M8) — ui-implementer

- Enter does not send or submit while an input method is composing text, everywhere Enter sends.
- CSV import keeps apostrophes inside values and reads quoted fields that contain line breaks, commas and doubled quotes. No new dependency.

**Test cases:** 1. Enter during composition sends nothing. 2. `O'Brien` is unchanged. 3. A quoted field with a line break is one value. 4. A doubled quote becomes one quote.

## Task 10: the dashboard never adds currencies (backend M16) — implementer

- New add-only migration (next free number) replacing the dashboard function so won value and stage totals are grouped by currency, with the same access rules and grants as today. The screen shows one total per currency. Renumber the planned phase 5 and later migrations in the docs.

**Test cases:** 1. INR and USD won deals give two totals. 2. Another account's deals are never counted (database check in `supabase/ci/`). 3. The screen shows both.
