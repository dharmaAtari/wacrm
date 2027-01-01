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

These are not solved by the SaaS phases.

| Finding | Where |
| --- | --- |
| Text or a file typed for one customer can be sent to the next one selected | frontend H1 |
| "Delete pipeline" says deals are archived; they are permanently deleted | frontend H2 |
| A contact note can be saved on the wrong contact; one chat's messages can appear in another | frontend M1, M2 |
| Clicking into the embeddings key field deletes the stored key on save | frontend M9 |
| Deleting a contact deletes the whole chat history without saying so | frontend M10 |
| CSV export can run a formula in Excel from a customer's profile name | security M1 |
| One bad item drops the rest of a webhook batch; most Meta calls have no timeout | backend H2, H6 |
| Out-of-office can be 5.5 hours off; deals in different currencies are added together | backend M9, M16 |
| Nothing calls the scheduled jobs, so wait steps never resume | backend M13 |

## Solved by a planned phase (check them when you build it)

| Finding | Phase in [phase.md](../phase.md) |
| --- | --- |
| Incoming messages lost on restart or database error (backend C1) | 6 |
| Broadcasts sent twice, stopping part way, or depending on the browser tab (backend C2, H1, H5; frontend M6) | 6 |
| Admins can edit any column of their account row (security M5) | 2 |
| No marketing opt-out (frontend M13) | 5 |
| Shared rate limits (backend M18; security M4) | 12, consider earlier |

## Open follow-ups from phase 1 (1 January 2027)

| Finding | When |
| --- | --- |
| `contact_notes.contact_id` and `deals.conversation_id` can point at another account's record (no data can be read; a linked deal can block the other account's delete) | Fixed by migration 078 (phase 2) |
| A foreign id can be saved inside automation or flow settings (engines do not act on it) | Before a second business |
| Media lookup at Meta does not send `phone_number_id`; needs a live test | Before a second business |
| `messages.media_url` has no index | Next migration that touches messages |
| ~~Log lines print a database `error.message` or a whole error~~ | Fixed: every log line prints a code or `errorForLog`, and `src/guards/route-errors.test.ts` fails on a new one |
| Automation PATCH counts steps after checking their ids | Later |
| Rows written before phase 1 may hold database error text in automation and flow logs | Later |
| Guard tests do not cover every form; extend the row-level security check to views before adding one | Later |

## Open follow-ups from phase 2 (1 January 2027)

| Finding | When |
| --- | --- |
| Only a platform admin can move a policy-locked account, so the worker cannot cancel it | Phase 8 |
| An automation or flow already running when the account is suspended can finish its remaining immediate steps that do not send a WhatsApp message | Phase 5 |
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
| A send to Meta has no timeout, and the broadcast delivery lease is renewed by count of sends, not by time, so a send that hangs for 30 minutes can still be sent twice | Before hosting |
| Default grants still give `service_role` `TRUNCATE`, `REFERENCES`, `TRIGGER` and `MAINTAIN` on tables, and new tables start with privileges for `authenticated` | Before hosting |
| The launcher in `docker-compose.supabase.yml` likely cannot mount the recovery email template (found by reading, not run); `README.md`, `docs/docker.md` and the `local-stack` skill now say to use the CLI on the host, and the launcher itself is not fixed | Later |
| `/reset-password` does not show which account's password is being changed; it should show the account's email | Fixed in phase 3 |

## Open follow-ups from the phase 3 final review (2 January 2027)

The Meta send timeout and the leftover default grants are in the table above and are also needed before hosting.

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
