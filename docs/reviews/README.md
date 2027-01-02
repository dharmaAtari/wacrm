# Code review, 31 December 2026

Three independent reviewers read the code. Nothing was changed. Details, with file and line for every finding:

| Report | Critical | High | Medium | Low |
| --- | --- | --- | --- | --- |
| [Backend and reliability](backend.md) | 2 | 6 | 18 | 10 |
| [Security and tenant isolation](security.md) | 0 | 0 | 5 | 10 |
| [Screens, tests and delivery](frontend-and-delivery.md) | 0 | 2 | 15 | 18 |

Some findings appear in two reports (CSV injection, browser-driven broadcasts, rate limits, opt-out).

**Checks:** typecheck clean; lint 0 errors, 39 warnings; 2,039 of 2,041 tests pass at the default timeout (the two failures pass with a longer one); production dependencies have no known advisories; no dependency licence found that blocks selling.

**Limits:** nothing was reproduced against a live database, Meta or a browser, and there was no live two-account test.

## Fix now, before any real customer

These are not solved by the SaaS phases. Status on 2 January 2027 (phase R). "Fixed" means code and unit tests; nothing here was tried in a browser, a spreadsheet, docker or against Meta.

| Finding | Where | Status |
| --- | --- | --- |
| Text or a file typed for one customer can be sent to the next one selected | frontend H1 | Fixed: c585e09, 014fab4 |
| "Delete pipeline" says deals are archived; they are permanently deleted | frontend H2 | Fixed: 9df8b43 |
| A contact note can be saved on the wrong contact; one chat's messages can appear in another | frontend M1, M2 | Fixed: c585e09, 014fab4 |
| Clicking into the embeddings key field deletes the stored key on save | frontend M9 | Fixed: 9df8b43 |
| Deleting a contact deletes the whole chat history without saying so | frontend M10 | Fixed: 9df8b43 (the warning now says so) |
| CSV export can run a formula in Excel from a customer's profile name | security M1 | Fixed: d7a8774, 7231fda, 785b5db, 071d0cd |
| One bad item drops the rest of a webhook batch; most Meta calls have no timeout | backend H2, H6 | Fixed: 68578e9, bed8d9e, 4dbe792 |
| Out-of-office can be 5.5 hours off; deals in different currencies are added together | backend M9, M16 | M16 fixed (8842308, migration 086, 0b26c61). M9 **partly fixed** (8842308, 184700e): see below |
| Nothing calls the scheduled jobs, so wait steps never resume | backend M13 | Fixed: fb828c6. Docker not run |

## Medium findings: triage

**Proposed, owner to confirm.** Every medium finding in the three reports. "Fix now" means before any real customer. "Later" names the phase in [phase.md](../phase.md) where it should be done; naming a phase does not mean that phase already has a task for it. No finding is marked "accept".

| Verdict | Backend | Security | Screens | Total |
| --- | --- | --- | --- | --- |
| Fixed | 5 | 3 | 8 | 16 |
| Fix now | 0 | 0 | 0 | 0 |
| Later | 13 | 2 | 7 | 22 |
| Accept | 0 | 0 | 0 | 0 |

### Backend

| ID | Finding | Verdict | Reason |
| --- | --- | --- | --- |
| M1 | A run resumed by a reply can stay "running" for good after a crash | Fixed (phase R, task 8) | A reply claim is timed and keeps the reply; stale runs are requeued one by one. A run stuck before this change stays stuck. Not tried against a database |
| M2 | A crash part way through a resumed run sends its messages again | Later (phase 6) | Needs progress saved per step, which belongs with the worker. Since the M1 fix this covers runs resumed by a reply too |
| M3 | A delivery status can be missed for bot, flow and AI messages | Fixed (phase 5) | These senders now apply a status that arrived before the message row was saved. Unit tests only |
| M4 | A retried public API send can create a duplicate | Later (phase 6) | Needs an idempotency key and intent recorded before sending |
| M5 | Public API broadcasts look up contacts one at a time inside the request | Later (phase 6) | The create route is rewritten there |
| M6 | Broadcasts do not slow down for Meta's rate limit, and recipient writes are unchecked | Later (phase 6) | Server-side sending replaces both loops |
| M7 | Some automation steps report success when the database write failed | Fixed (phase R, task 8) | A database error now fails the step and later steps do not run; this includes a failed `create_deal`, and a condition that cannot be read. Limits: an update that matches no row, "no agent resolved" and a field that is not writable still show success, and writes to the run log itself are not checked |
| M8 | "Round robin" always picks the same person | Later (no phase yet) | Wrong behaviour but nothing is lost; choose one person in the meantime |
| M9 | Business hours can be evaluated in UTC | Later (no phase yet) | **Partly fixed** (8842308, 184700e): new template and builder conditions store a zone. A condition stored without one, or sent to the API without one, still runs in UTC. The owner decides |
| M10 | One message automation turns AI reply off for the whole account | Later (no phase yet) | Which automatic sender wins is a product choice for the owner; phase 5 did not change it |
| M11 | Text followed by a photo can get no AI reply at all | Later (phase 6) | Belongs with the new inbound processing |
| M12 | The scheduled job drains 50 waits a call, and a brief database error fails a wait | Later (phase 6) | Replaced by the job queue |
| M13 | Nothing calls the scheduled jobs | Fixed (fb828c6) | A `ticker` service; not run in docker. Without Compose it must be started by hand |
| M14 | Outgoing webhooks get one attempt | Later (phase 6) | Task 6.5 moves them to the queue |
| M15 | No index on `broadcast_recipients(contact_id)` | Later (phase 6) | Add it with migration 091, or sooner with any migration |
| M16 | Deals in different currencies are added together | Fixed (8842308, phase R task 10) | Pipeline board, analytics and dashboard. The dashboard needs migration `086` applied |
| M17 | The dashboard scans all messages on every load | Later (phase 12) | Suspected only; measure with real volume |
| M18 | Rate limits are counted per process | Later (phase 12) | Task 12.1; consider before hosting |

### Security

| ID | Finding | Verdict | Reason |
| --- | --- | --- | --- |
| M1 | Formula injection in the broadcast CSV export | Fixed (d7a8774, 7231fda, 785b5db, 071d0cd) | Not tested in a spreadsheet |
| M2 | The unauthenticated webhook verification request does work for every account, with no limit | Later (phase 6) | Task 6.4 moves to one platform verify token. Still open until then |
| M3 | No recipient cap on the dashboard broadcast route | Fixed (6ce1742) | Capped like the public API |
| M4 | Rate limits do not hold for a multi-customer service | Later (phase 12) | Still open; the owner should consider it before hosting |
| M5 | Account admins can update any column of their account row | Fixed (b181025, migration 077) | Column grants. The suggested length check on `name` was not added. The database check has not run in CI |

### Screens, tests and delivery

| ID | Finding | Verdict | Reason |
| --- | --- | --- | --- |
| M1 | Contact notes saved on the wrong contact | Fixed (c585e09, 014fab4) | Not tried in a browser |
| M2 | Older messages from one chat appear in another | Fixed (c585e09, 014fab4) | Not tried in a browser |
| M3 | Delivery ticks scroll the chat to the bottom | Later (no phase yet) | Annoying, nothing is lost or misdirected |
| M4 | Enter sends half-typed Korean or other IME text | Fixed (phase R task 9) | Not tried in a browser or with a real input method |
| M5 | Lists and totals are cut at the database row limit | Later (phase 12) | Needs more than 1,000 rows; do it sooner for a large customer |
| M6 | Broadcasts depend on the browser tab and can resend | Later (phase 6) | **Partly fixed** (bed8d9e): a lost answer is no longer retried. A closed tab or an unchecked write can still cause a duplicate |
| M7 | CSV formula injection | Fixed (same as security M1) | Not tested in a spreadsheet |
| M8 | CSV import removes apostrophes and breaks on multi-line cells | Fixed (phase R task 9) | Unit tests only. Limits: a stray quote in a column before phone plus an extra comma can still drop a row silently; national-format rows (no +) can be merged; a + number in the phone position on a later line of a quoted value becomes its own row |
| M9 | Focusing the embeddings key field deletes the stored key | Fixed (9df8b43) | Not tried in a browser |
| M10 | Deleting a contact deletes the chat history without saying so | Fixed (9df8b43) | Warning text in four languages |
| M11 | Realtime subscriptions are not filtered by account | Later (phase 12) | A load question |
| M12 | A saved broadcast draft cannot be reopened | Later (phase 6) | The broadcast routes and wizard change there |
| M13 | No opt-out for marketing broadcasts | Fixed (phase 5) | STOP and START, a server-side send gate, and opted-out contacts left out of broadcasts. Not tried against WhatsApp or in a browser; the database checks have not run in CI |
| M14 | The automation builder discards unsaved work | Later (no phase yet) | Nothing reaches a customer |
| M15 | No component, hook or end-to-end tests | Later (no phase yet) | Phase R added some tests, but the screen flows are still untested |

## High findings left to a planned phase

| Finding | Phase in [phase.md](../phase.md) |
| --- | --- |
| Incoming messages lost on restart or database error (backend C1, critical) | 6 |
| Broadcasts sent twice, stopping part way, or depending on the browser tab (backend C2, critical; H1, H5) | 6 |
| Slow work runs inline, message by message (backend H3) | 6 |
| Broadcast delivery and failure statuses can be dropped (backend H4) | 6 |

Until phase 6, a broadcast can still stop part way or send a message twice.

## Open follow-ups from phase R (2 January 2027)

| Finding | When |
| --- | --- |
| A few screens and toasts can still show raw database error text (broadcast list and wizard, paged lookups) | Next change to those screens |
| Reply runs left "running" with no `claimed_at` before the backend M1 fix stay stuck; they need a one-off repair in the database | Before hosting |
| A failed `create_deal` step now stops the steps after it, where before they ran | Accepted with the M7 fix; tell users of existing automations |
| The inbox keeps no record of a send that WhatsApp did not confirm | Later |
| No opt-out for marketing broadcasts (screens M13) | Fixed in phase 5 |
| A stored media upload kept because its send may still arrive is never cleaned up | Later |
| The send-failure toast does not name the customer | Later |
| One stray Backspace in the embeddings key field marks the saved key for removal | Later |
| The AI settings screen shows "failed to load" text while it is loading | Next change to that screen |
| The AI settings screen can keep the previous account's values after an account change in another tab | Later |
| A deal with no currency is shown in two different ways | Later |
| Nothing alerts when the scheduled job calls keep failing; only the ticker log shows it | Phase 7 (task 7.8) |
| Not tried: the chat and contact switching flows in a browser; any changed screen in light, dark and phone width; the CSV file in a spreadsheet; the `ticker` service in docker | Before a real customer |

## Open follow-ups from phase 1 (1 January 2027)

| Finding | When |
| --- | --- |
| `contact_notes.contact_id` and `deals.conversation_id` can point at another account's record (no data can be read; a linked deal can block the other account's delete) | Fixed by migration 078 (phase 2) |
| A foreign id can be saved inside automation or flow settings (engines do not act on it) | Before a second business |
| Media lookup at Meta does not send `phone_number_id`; needs a live test | Before a second business |
| `messages.media_url` has no index | Next migration that touches messages |
| ~~Log lines print a database `error.message` or a whole error~~ | Fixed: log lines print a code or `errorForLog`. `src/guards/route-errors.test.ts` fails on a new one, but it reads `src/` only and does not follow an error copied to another variable |
| Automation PATCH counts steps after checking their ids | Later |
| Rows written before phase 1 may hold database error text in automation and flow logs | Later |
| Guard tests do not cover every form; extend the row-level security check to views before adding one | Later |

## Open follow-ups from phase 2 (1 January 2027)

| Finding | When |
| --- | --- |
| Only a platform admin can move a policy-locked account, so the worker cannot cancel it | Phase 8 |
| An automation or flow already running when the account is suspended can finish its remaining immediate steps that do not send a WhatsApp message | Fixed in phase 5: each step asks for the account status again |
| A wait can still be parked in a narrow race with a suspension | Later |
| The cron sweeps put every account id in one request address, which has a length limit | Before many accounts |
| Billing columns of `accounts` are readable by every member | Before a second business |
| `peek_invitation` answers whatever the inviting account's status | Later |
| A signed file link made before a suspension or cancellation works until it expires | Later |
| Some routes look the account up twice; the route guards do not cover every form | Later |
| A suspended account still sees enabled buttons that the server then refuses | Phase 3 or 4 |
| A status change during a session shows only after a reload or "Check again" | Later |
| No billing page or support address for the banner and status pages; no banner during a trial | Phase 8 |
| The Spanish top bar shows a cut-off tagline instead of the product name | Next interface change |
| A cancelled account's owner or admin can revoke keys and delete invitations, but the app cannot list them for them | Phase 3 |
| No rate limit on `GET /api/account/state` | Later |
| A limit override typed as text could be read differently by the server than by SQL `account_limit`; validate it in the admin route | Phase 3 |
| A pending account has no screen to leave, transfer ownership or revoke (the owner decides on a "Leave account" button) | Phase 3 |
| The redirect to the status pages is not tested at component level | Later |
| A slow account state endpoint delays the app by up to 10 seconds | Later |
| The proxy matcher skips paths ending in image extensions (older than phase 2) | Later |
| A rate-limited load of the WhatsApp settings shows "not connected" | With the next settings change |

## Open follow-ups from phase 3 (1 January 2027)

| Finding | When |
| --- | --- |
| Default grants still give `service_role` `TRUNCATE`, `REFERENCES`, `TRIGGER` and `MAINTAIN` on tables, and new tables start with privileges for `authenticated` | Before hosting |
| The launcher in `docker-compose.supabase.yml` likely cannot mount the recovery email template (found by reading, not run); `README.md`, `docs/docker.md` and the `local-stack` skill now say to use the CLI on the host, and the launcher itself is not fixed | Later |
| `/reset-password` does not show which account's password is being changed; it should show the account's email | Fixed in phase 3 |

## Open follow-ups from the phase 3 final review (2 January 2027)

The leftover default grants are in the table above and are also needed before hosting.

| Finding | When |
| --- | --- |
| The admin two-factor freshness rule needs strengthening against a stolen session. Details are held privately by the owner | Needs the owner's decision, before the admin is used on a hosted system |
| `TRUSTED_CLIENT_IP_HEADER` must be set before hosting | Before hosting |
| Not yet tested live: two-factor login, changing the admin password, and creating an organization (new, repeated and taken slug) | Before hosting |
| Rate limits are counted per process | Before hosting |
| Admin reads are neither rate limited nor written to the audit log | Before a support admin is added |
| SQL does not refuse an edit of the `internal` plan | Next migration |
| SQL does not refuse bad values inside `limit_overrides` and `features` | Next migration |
| The account deletion job must require `status = cancelled` as well as `delete_after` | Phase 9 |

## Open follow-ups from phase 5 (2 January 2027)

The accepted limits are under "What follows" in [decision 0007](../decisions/0007-send-gate-phase-5-choices.md).

| Finding | When |
| --- | --- |
| With several Meta apps, a delivery whose app cannot be confirmed is dropped with 200, so a STOP in it is lost | Needs the owner's decision |
| The SQL checks of migrations 087 to 090 have never run in CI | First CI run |
| Nothing of phase 5 has been tried against a real WhatsApp account, and the opt-out screens were not looked at in light, dark or at phone width | Before a real customer |
| An account suspended in the middle of a dashboard broadcast: the browser may be unable to record recipients already sent, and a resume could message them again | Phase 6 |
| Nothing tells an admin to "Sync from Meta" after template categories were reset | Later |
| `template_category_update` must be switched on in the Meta app | Before a real customer (owner) |
| `src/lib/sending/` is not yet named in `AGENTS.md` section 6 | Owner |
| Meta's `user_preferences` webhook ("stop marketing messages") is not handled | Later |
