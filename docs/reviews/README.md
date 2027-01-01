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

**Broadcast warning:** until phase 6 is done, do not press Resume on a broadcast that was started through the API.

## Open follow-ups from phase 1 (1 January 2027)

| Finding | When |
| --- | --- |
| `contact_notes.contact_id` and `deals.conversation_id` can point at another account's record (no data can be read; a linked deal can block the other account's delete) | Fixed by migration 078 (phase 2) |
| `api_keys.key_hash` is readable by every member | Before a second business |
| A foreign id can be saved inside automation or flow settings (engines do not act on it) | Before a second business |
| Media lookup at Meta does not send `phone_number_id`; needs a live test | Before a second business |
| `messages.media_url` has no index | Next migration that touches messages |
| About 45 log lines print a database `error.message` | Later |
| Automation PATCH counts steps after checking their ids | Later |
| Rows written before phase 1 may hold database error text in automation and flow logs | Later |
| Guard tests do not cover every form; extend the row-level security check to views before adding one | Later |

## Open follow-ups from phase 2 (1 January 2027)

| Finding | When |
| --- | --- |
| Cancelling an account directly with reason `policy` records no lock, so a payment could reactivate it. Suspend with `policy` first | New migration before the phase 3 admin screens |
| Only a platform admin can move a policy-locked account, so the worker cannot cancel it | Phase 8 |
| A broadcast already sending when the account is suspended keeps sending | Phase 5 |
| An automation or flow already running when the account is suspended can finish its remaining immediate steps | Phase 5 |
| The automation and flow send helpers do not check the account status again just before sending | Phase 5 |
| A wait can still be parked in a narrow race with a suspension | Later |
| The cron sweeps put every account id in one request address, which has a length limit | Before many accounts |
| No test covers broadcast delivery when the account status cannot be loaded | Later |
| Billing columns of `accounts` are readable by every member | Before a second business |
| `peek_invitation` answers whatever the inviting account's status | Later |
| A signed file link made before a suspension or cancellation works until it expires | Later |
| A cancelled account's admin can read its API key rows, `key_hash` included, and its invitations (needed to revoke them) | With the `key_hash` fix above |
| `GET /api/whatsapp/config` has no rate limit and calls Meta for a writable account | Before a second business |
| "Test API Connection" reports success for an account that may not write, although nothing was sent to Meta (the response says `live_check: false`) | With the next settings change |
| Some routes look the account up twice; the route guards do not cover every form | Later |
| A suspended account still sees enabled buttons that the server then refuses | Phase 3 or 4 |
| A status change during a session shows only after a reload or "Check again" | Later |
| No billing page or support address for the banner and status pages; no banner during a trial | Phase 8 |
| The Spanish top bar shows a cut-off tagline instead of the product name | Next interface change |
