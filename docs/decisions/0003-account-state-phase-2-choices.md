# 0003. Account state and write gate: choices made while building phase 2

Status: proposed, 1 January 2027 (taken by the builder while the owner was away; each is reversible)

## Context

Phase 2 adds account status and the write gate (SAAS_ARCHITECTURE.md sections 5.3, 6.1, 7.1).
The architecture left some paths unnamed, and phase 1 changed what it assumed.

## Decisions


1. A self sign-up is `pending`. Until Phase 3 it is activated with `account_transition` in SQL.
2. Webhook: an account that is not writable still stores the incoming contact and message, but runs no automation, flow, AI reply or customer webhook. A cancelled account stores nothing.
3. Own profile edits are allowed in every status, and marking notifications read in every status but `cancelled` (see 11). Avatar upload and replace need a writable account.
4. `touch_presence` is not gated.
5. Disconnecting WhatsApp and deleting the AI key are refused while not writable.
6. Integration tests set a test account's status by a direct service-role update on that account id, so no permanent audit rows enter the owner's database. `account_transition` is tested only in SQL checks inside a rolled-back transaction.
7. `start_trial_if_created` ships in 077; nothing calls it before Phase 3. The UI treats `created` like `pending`.
8. API-access plan limits are enforced in Phase 4, not now.
9. Status is read on every request, never cached in server memory.
10. No account's status is changed by the builder except test accounts. Task 2.9 (review real accounts) is the owner's.
11. A `cancelled` account reads no notifications, and so cannot mark them read (migration 078). Notification text can name a customer, and a cancelled account reads nothing. Reactivating brings them back.
12. To suspend an account for a rule breach, suspend it with reason `policy` first; never move it straight to `cancelled`. Only a suspension records the lock that stops a payment reactivating it. This needs a fix in a new migration before the phase 3 admin screens.
13. Running `077_account_state.sql` again by hand restores its own `account_transition` and invitation delete policy. Run 078 and 079 again after it.
14. A first message received while an account is not writable still counts as the first, so the `first_inbound_message` automation does not fire for that conversation after reactivation.
15. A cancelled account's owner or admin can still revoke an API key and delete an invitation (migration 079). A revoke or delete must be able to see the row, so they can also still read those two tables. Nothing else opens.

## Consequences

- A broadcast already being delivered when an account is suspended keeps sending until phase 5.
- SAAS_ARCHITECTURE.md was corrected in task 6 (sections 4.1, 5.2, 5.3, 6.1, 7.1 and 17.3).
