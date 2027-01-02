# 0008. Queue, worker and durable inbox: choices for phase 6

Status: proposed. Date: 2 January 2027. The owner has not reviewed this record.

## Why

`docs/SAAS_ARCHITECTURE.md` sections 6.5, 6.6, 9.5, 9.6 and 11 were written before phases 4 and 5.
Built as written, they would break the old broadcast screen on deploy, send some broadcasts twice,
lose track of reserved quota, and keep message text for accounts that must store none.

## Choices

1. Two migrations. 091 only adds (jobs, inbox, columns, wider status checks) and is applied before
   the new code. 092 takes INSERT and UPDATE on broadcasts and recipients from browsers, and is
   applied after every account uses the queue and the old route is deleted. Later files move up by one.
2. A recipient is claimed one at a time, pending to sending, just before its own send, and only while
   its broadcast is sending and was queued by the server.
3. The worker sends only broadcasts the server queued (`broadcasts.queued_at`). A broadcast the
   browser is sending is never picked up and never restarts by itself.
4. Reserved quota is stored on the broadcast and settled by one database function whenever the
   broadcast stops sending. Settling twice gives nothing back twice. A recipient left in sending
   counts as charged. A resume reserves again.
5. A recipient Meta refuses for its rate limit goes back to pending and is not charged again.
6. Each chunk loads the WhatsApp connection, token and template afresh. A job holds ids only. If the
   connection or the template for the current WhatsApp Business Account is gone, the broadcast stops.
7. A delivery is saved as one inbox row per change, so a row belongs to one account.
8. The order is: signature, save, record STOP, answer. This changes record 0007 item 9: when the
   delivery is saved but a STOP in it cannot be recorded, Meta is answered 200 and the worker records
   it at once. A failed row that still holds a STOP is kept and alerts.
9. A finished inbox row keeps no payload. Only rows still being processed, or failed, hold message text.
10. The inbox stores a fingerprint of the signing app secret, never the secret.
11. Follow-up work on an incoming message records its stage, so a retry does not repeat finished steps.
    Only the holder of the current lease may continue.
12. Suspending an account deletes its waiting jobs. Nothing fires late.
13. Cancel is allowed while suspended. A cancelled recipient is failed with a fixed code and is not resumed.
14. A scheduled broadcast has no job until its time; a sweep in the tick starts it.
15. Retry by the platform admin is a database function that writes the audit row. A retried inbox row
    older than one hour skips template category events.
16. Queue tests run against the throwaway CI database with Meta replaced in the test process. Shipped
    code has no setting that points Meta somewhere else. This amends record 0002 for CI only.

## What follows

- Until 092 is applied, an account still on the old screen can message recipients again after a
  suspension and a resume.
- A STOP confirmation can be lost after a crash. It is never sent twice.
- A crash during one send leaves that recipient failed as unknown and charged.
- Quota reserved for a scheduled broadcast is charged to the month it was created in.
- Phase 9 must delete inbox and job rows with the account.
- `docs/SAAS_ARCHITECTURE.md` sections 6, 6.5, 6.6, 7.6, 8.2, 9.5, 9.6, 11, 14.3, 17.4 and 18, and
  `docs/phase.md` phase 6, are corrected in this phase.
