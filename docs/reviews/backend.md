# Backend correctness and reliability review

Date: 2026-12-31. Branch: `rebrand/fgito-wacrm`. Report only, no code changed.

"Verified" means confirmed by reading the code and, where relevant, the migrations. Nothing was run against a database or Meta, so no finding was reproduced at runtime. "Suspected" means it depends on timing, load or platform behaviour that was not observed.

Note on hosting: `maxDuration` is enforced by serverless platforms such as Vercel. On the Docker self-host path it does not stop a running `after()` callback, but a restart, deploy or crash does.

**Counts:** critical 2, high 6, medium 18, low 10.

## Critical

### C1. Inbound messages are acknowledged before they are stored, with no retry
- **Where:** `src/app/api/whatsapp/webhook/route.ts:289-297`, `:783-785`, `:792-797`
- **Scenario:** The route returns 200, then does all the work in `after()`. A restart, a timeout, a database error on the message insert (it only logs and returns), or a failed contact or conversation lookup loses the customer's message. Meta got a 200 and will not resend it. If a replay does arrive, the duplicate check returns early, so side effects that did not finish (flows, automations, outgoing webhooks) are never run.
- **Fix:** Write the raw event to a durable inbox table before returning 200 (return 5xx if that write fails). Process from that table with per-step completion state and retries.
- **Status:** Verified.

### C2. A public-API broadcast can be sent twice to the same people
- **Where:** `src/app/api/v1/broadcasts/route.ts:80`; `src/app/(dashboard)/broadcasts/[id]/page.tsx:334`; `src/lib/whatsapp/broadcast-resume.ts:74-88`
- **Scenario:** `deliverBroadcast` from `/api/v1/broadcasts` takes no delivery lock or lease. The dashboard treats any `sending` broadcast with pending recipients as stalled and offers Resume. Clicking it while the API send is still running passes the claim (both lock columns are null), and both loops send to the same pending rows. `deliverBroadcast` has no per-recipient claim either (`broadcast-core.ts:272-319`).
- **Fix:** Claim the lock inside `deliverBroadcast` for every caller and renew it while sending. Claim each recipient (`pending` to `sending`, conditional update) before calling Meta. Show "stalled" only when no lock or lease is live.
- **Status:** Verified.

## High

### H1. API broadcasts stop part way and stay "sending"
- **Where:** `src/app/api/v1/broadcasts/route.ts:37,80`; `src/lib/whatsapp/broadcast-core.ts:272-319`
- **Scenario:** Up to 1,000 sequential Meta calls run in `after()` with a 60 s budget. On Vercel, or on any restart, the rest stay `pending`. Nothing resumes them automatically and the v1 API has no resume endpoint.
- **Fix:** Queue recipients and send them from a worker in small leased batches.
- **Status:** Verified by code; the cut-off point depends on the platform.

### H2. One bad item drops the rest of a webhook batch
- **Where:** `src/app/api/whatsapp/webhook/route.ts:289-295`, `:336-440`, `:416`, `:492`, `:738`
- **Scenario:** A single `try` covers all entries. A `decrypt()` failure for one account (for example after a key change), a non-numeric timestamp (`toISOString` throws) or any other throw skips every later status and message, possibly for other accounts.
- **Fix:** Catch per entry, change, status and message. C1's inbox makes the failed item retryable.
- **Status:** Verified.

### H3. Slow work runs inline, message by message
- **Where:** `src/app/api/whatsapp/webhook/route.ts:45`, `:418-437`, `:960-979`
- **Scenario:** Media download, flows, automations (including `send_webhook`), AI generation and outgoing webhooks all finish before the next message starts. A burst or a slow model exceeds 60 s and the rest of the batch is lost. `message.received` is dispatched last, so it is the first to be lost.
- **Fix:** Store all messages first, then run side effects as separate jobs.
- **Status:** Suspected (timing); the ordering is verified.

### H4. Broadcast delivery and failure statuses are dropped
- **Where:** `src/hooks/use-broadcast-sending.ts:491-555`; `src/app/api/whatsapp/broadcast/route.ts:171-237`; `src/lib/whatsapp/broadcast-recipient-webhook.ts:42-60`
- **Scenario:** The browser saves `whatsapp_message_id` only after the whole batch of 10 has been sent. A `delivered` or `failed` status that arrives first matches no recipient and returns `skipped`. It is not parked. Delivered counts read low, and a failed send can stay "sent" for good.
- **Fix:** Have the server write the recipient row right after each send, and park unmatched broadcast statuses as is already done for messages.
- **Status:** Code path verified; how often statuses win the race is suspected.

### H5. A lost batch response marks sent messages as failed, and retry sends them again
- **Where:** `src/hooks/use-broadcast-sending.ts:557-570`, `:520-555`
- **Scenario:** The server sends the batch but the browser loses the response (network drop, proxy timeout). The `catch` marks all 10 `failed`, and "Retry failed" sends them again. Closing the tab mid-batch leaves them `pending`, with the same result on Resume. The row updates are also unchecked.
- **Fix:** Make the server own the send and the status write, with an idempotency key per recipient.
- **Status:** Verified.

### H6. Most Meta API calls have no timeout
- **Where:** `src/lib/whatsapp/meta-api.ts:437` (all message sends), `:1234`, and the template and phone-number calls
- **Scenario:** One hung Graph request stalls the webhook batch, broadcast loop or cron run until the runtime gives up.
- **Fix:** Add `AbortSignal.timeout()` to every Graph call. Treat a timed-out send as "unknown", not "failed", so it is not blindly resent.
- **Status:** Verified that no signal is passed; Node's own fetch limits are long.

## Medium

| # | Where | Failure scenario | Fix | Status |
|---|---|---|---|---|
| M1 | `src/lib/automations/engine.ts:263-266`, `:403-414` | Claiming an `awaiting_reply` row sets `running` without `claimed_at`. A crash leaves it `running` forever, because requeue filters `claimed_at < cutoff` and null never matches. | Set `claimed_at` in this claim. | Verified |
| M2 | `src/lib/automations/engine.ts:403-414` | A crash after some steps ran: 15 min later the run restarts from the parked position and sends those messages again. | Save progress after each step. | Verified |
| M3 | `src/lib/whatsapp/engine-send.ts:102-124`; `message-status-sync.ts:178-189` | A status for a bot, flow or AI message parks between Meta's reply and the row insert. Unlike `send-message.ts:514`, nothing applies it afterwards. | Call `applyPendingMessageStatuses` after the insert. | Verified gap; timing suspected |
| M4 | `src/app/api/v1/messages/route.ts:104-125`; `send-message.ts:484-512`; `api/v1/broadcasts/route.ts:64` | Meta accepts, the insert fails or the response is lost, the client retries: duplicate message or second broadcast. | Accept an `Idempotency-Key`; record intent before sending. | Verified |
| M5 | `src/lib/whatsapp/broadcast-core.ts:155-171` | 1,000 sequential contact lookups or creates run inside the request. It can time out with contacts created and no broadcast; the client retries. | Look up in bulk. | Verified N+1; timeout suspected |
| M6 | `src/lib/whatsapp/broadcast-core.ts:272-319`; `api/whatsapp/broadcast/route.ts:171-237` | No pacing or 429 backoff, so rate-limited recipients are marked permanently failed. Recipient update errors are ignored, so a sent row can stay `pending` and be resent. | Back off on rate-limit codes; check and retry the writes. | Verified |
| M7 | `src/lib/automations/engine.ts:895-1041` | `remove_tag`, `assign_conversation`, `update_contact_field`, `create_deal` and `close_conversation` ignore database errors and log success. A failed deal insert loses the deal silently. | Check `error` and throw. | Verified |
| M8 | `src/lib/automations/engine.ts:907-917` | "Round robin" always picks the first profile returned, so one person gets every conversation. | Keep a rotation cursor or pick the least loaded agent. | Verified |
| M9 | `src/lib/automations/templates.ts:75-79`; `src/app/api/automations/route.ts:73-80`; `engine.ts:1207` | The out-of-office template stores `18:00-09:00` with no timezone when created through this path, so it is evaluated in server time (UTC in Docker). An Indian business is 5.5 hours off. | Store the account or browser timezone when seeding; require it. | Verified for the API path |
| M10 | `src/lib/ai/auto-reply.ts:75-82` | Any active `new_message_received` or `keyword_match` automation turns AI reply off for the whole account, even when its keyword does not match. | Skip AI only when an automation actually handled the message. | Verified |
| M11 | `src/lib/ai/auto-reply.ts:186-191`; `webhook/route.ts:960` | A customer sends text, then a captionless photo. The text reply is dropped as "superseded" and the photo never triggers AI, so nothing is sent. | Count only newer messages that will themselves trigger a reply. | Verified |
| M12 | `src/app/api/automations/cron/route.ts:41-70`; `due-executions.ts:3` | 50 waits per call, run one after another, with no `maxDuration`. The backlog grows as tenants are added. A transient database error while loading the automation marks the wait `failed` (`engine.ts:178-188`). | Loop until a time budget; retry transient errors. | Verified cap; load suspected |
| M13 | `docs/docker.md:132`; `docker-compose.yml` | Nothing calls the two cron routes. Without an external scheduler, Wait steps never resume and flows never time out. | Ship a scheduler container, or a startup check and alert. | Verified (documented behaviour) |
| M14 | `src/lib/webhooks/deliver.ts:87-160` | Outgoing webhooks get one attempt, so a short subscriber outage loses events. 15 consecutive failures, reachable in one burst, disable the endpoint with no notice. | Queue with backoff; notify before disabling. | Verified |
| M15 | `src/lib/whatsapp/broadcast-recipient-webhook.ts:96-103`; `supabase/migrations` | No index on `broadcast_recipients(contact_id)`. Every inbound message filters and sorts on it, and contact deletes scan it too. | Add `(contact_id, created_at DESC)`. | Verified no index |
| M16 | `supabase/migrations/068_deals_same_account_pipeline.sql:358`, `:399`; `components/pipelines/deal-form.tsx:357` | Each deal has its own currency, but won value and stage totals add raw numbers: ₹1,000 + $1,000 shows as 2,000 in the account currency. | Enforce one currency per account, or group or convert. | Verified |
| M17 | `supabase/migrations/068_deals_same_account_pipeline.sql:165-260` | The dashboard scans all messages for twice the period (180 days at "90d") with a lookup per turn, on every load. It will hit statement timeouts on busy accounts. | Precompute daily rollups. | Suspected (not measured) |
| M18 | `src/lib/rate-limit.ts:49-92` | Limits live in process memory. They reset on deploy and multiply with each instance, including AI spend and API limits. | Use a shared store before scaling out. | Verified |

## Low

| # | Where | Failure scenario | Fix | Status |
|---|---|---|---|---|
| L1 | `src/lib/currency.ts:77,83` | `maximumFractionDigits: 0` hides paise and cents: 99.50 shows as 100. | Use the currency's default digits where exact amounts matter. | Verified |
| L2 | `src/app/api/flows/[id]/runs/route.ts:71-75` | The events query is unpaginated and ascending, so beyond 1,000 rows the newest events disappear. | Paginate or load per run. | Verified |
| L3 | `src/lib/flows/engine.ts:826-865`, `:736-755` | The prompt is sent before `current_node_key` advances. A very fast reply is matched against the previous node. | Advance first, then send. | Suspected |
| L4 | `src/lib/flows/engine.ts:322-350` | The duplicate check loads every past run id for the contact into an `in` filter. It grows without limit, and query errors read as "not a duplicate". | Query events through a join, and index the message id. | Verified |
| L5 | `src/lib/ai/auto-reply.ts:194-224` | A failed send still uses one of the conversation's AI reply slots. | Release the slot on failure. | Verified |
| L6 | `src/app/api/whatsapp/webhook/route.ts:182-206` | Webhook verification selects all configs without paging, so tenants past 1,000 rows cannot verify. | Page, or look up by token hash. | Verified |
| L7 | `src/lib/whatsapp/broadcast-core.ts:337-366` | A failed count query is read as 0, which can mark a broadcast `sent` while recipients are pending. | Return early on error. | Verified |
| L8 | `src/lib/automations/steps-tree.ts` (`replaceSteps`); `api/automations/[id]/route.ts` | Separate writes with no transaction: a mid-way failure leaves half a step tree live. | Do it in one database function. | Verified |
| L9 | `src/app/api/whatsapp/broadcast/route.ts:99-237` | No cap on the recipients array; a large direct call runs until it is killed. | Cap the batch size. | Verified |
| L10 | `src/lib/automations/engine.ts:329-345` | Expiring reply waits updates one log per row, sequentially. | Bulk update. | Verified |

## Tests
`npx vitest run`: with the default 5 s timeout, 2,038 of 2,041 tests passed and 3 failed; the two failures seen in the output were timeouts. Rerun with `--testTimeout=60000`: all 183 files and 2,041 tests passed. The passing suite does not exercise the crash, concurrency or timing cases above.

## Not covered
- Test files, and UI components and hooks other than the broadcast sending hook and the spots cited above.
- `messages/` translations, `mcp-server/`, `docker/`, `scripts/`.
- `src/lib` was read with comments and brace-only lines stripped.
- Migrations: only the functions, triggers and indexes relevant to these paths. RLS policies, grants and storage policies were not reviewed (not this area).
- Security and authorization, beyond where it affected correctness.
- Nothing was load-tested or run against Supabase or Meta; `next build` was not run.
