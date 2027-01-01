# 0006. Plan limits: choices for phase 4

Status: proposed, 2 January 2027. The owner has not reviewed these.

## Context

SAAS_ARCHITECTURE.md 6.3 was written before migrations 077 to 083. An architecture check against
the code found places where it fails open, can be bypassed, or never refuses.

## Decisions

1. The broadcast quota is charged where the server sends a broadcast (send route, public API,
   resume). Single marketing templates stay uncounted until the phase 5 send gate.
2. A recipient is charged once it is handed to Meta, even if Meta rejects it. A retry is charged again.
3. Storage used is summed live from `storage.objects` under `account-<id>/` in chat-media and
   flow-media, not from a nightly counter. The check cannot know the size of a file still being
   sent, so the overshoot is the number of uploads in flight at once, not one file. Upload links
   are refused, because a file sent to one is not checked. Avatars are not counted; instead a
   person may keep ten of them.
4. Incoming messages, contacts and media are counted and never refused. Manual adds and uploads are
   refused while over the limit. Nothing is deleted.
5. `limit_overrides` may hold the five limit keys (whole numbers) and `api_access` (boolean).
   `features` holds booleans only.
6. On a plan without API access: no new keys, existing keys are refused, outgoing webhooks stop.
7. Limit triggers are AFTER triggers and refuse when a limit cannot be read.
8. Browsers lose direct INSERT on `api_keys`; only the server route creates keys.
9. An API send to a new number at the contact limit answers 402. A CSV import over the limit keeps
   what was already saved and stops.
10. The invitation warning counts open invitations as taken seats.
11. `reserve_quota` returns the period it charged (or null), so that a release hits the same period.

## Consequences

- Migration 084 must ship together with Task 2's code. Without it the webhook does not mark incoming
  contacts as `inbound`, and an account at its contact limit would refuse messages from new numbers.
- Migration 084 is applied before the API access code runs. Without it the check errors, so every
  API key is refused and event webhooks stop.
- Item 6 covers the automation "send webhook" step too: it sends nothing and the step fails.
- The phase 4 exit check reads "every limit except single marketing sends".
- A crash between reserving and sending loses quota. That is the safe direction.
