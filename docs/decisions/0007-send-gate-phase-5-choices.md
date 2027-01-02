# 0007. Send gate and opt-out: choices for phase 5

Status: proposed. Date: 2 January 2027. The owner has not reviewed this record.

## Why

`docs/SAAS_ARCHITECTURE.md` sections 6.4 and 10 were written before phases 3, 4 and R.
Built as written, they would miss send paths, count the broadcast quota twice,
and let some senders skip the opt-out check.

## Choices

1. One authorisation for each message, before any call to Meta. Retrying the same message with another
   form of the phone number is the same message.
2. `authorize_send` returns the result, the account status and the quota period it charged.
   It refuses a kind or source it does not know, and a template with no contact and no phone number.
3. All broadcast paths have already reserved their quota, so the gate does not charge them again.
4. A single template that is Marketing, or whose category is unknown, costs one unit of the monthly quota.
   The unit is given back only if the request was never handed to Meta.
5. Broadcasts keep charging every recipient, as in record 0006.
6. A contact who opted out gets no template from any source, and nothing from automations, flows,
   AI replies or broadcasts. A team member (inbox) and the public API may still send free-form messages
   and reactions, which Meta only allows inside the 24-hour window.
7. Opt-out is found by contact, by normalised phone number (including the forms that differ only by a
   trunk 0) or by WhatsApp user id, always inside one account.
8. Only the contact can clear an opt-out (by sending START). Browsers, the API and imports cannot.
   The opt-out outlives the contact row: it is kept by phone number (including trunk-zero forms) and by
   WhatsApp user id, in tables only the database's own functions can reach. START clears only the phone
   number and user id the incoming message proves.
9. STOP and START are recorded for every account that still stores messages, before flows, automations
   and AI, and start none of them. One confirmation is sent after a STOP, only when the state changes
   and only while the account may send.
10. When the account may no longer send, a broadcast pass stops and leaves the remaining recipients pending.
    A recipient who opted out is marked with a fixed code and never retried.
11. An unknown delivery (Meta may or may not have the message) is passed through, never retried,
    and stays charged.
12. The gate refuses when it cannot decide.
13. `messages_sent` counts authorisations, not confirmed deliveries.
14. Meta's own "stop marketing messages" setting (`user_preferences` webhook) is not handled yet.
    Meta itself refuses those sends (error 131050), and the webhook needs setup in the Meta app.
    It is a marketing-only choice, so it must not later be merged with STOP, which blocks every template.

15. A template's category holds only for the WhatsApp Business Account it was reported for. Each row
    records that account (`waba_id`, migration 090) when it is synced, submitted, or named by a category
    webhook. A send counts the stored category only when it matches the account the send goes out on;
    a missing or different one counts as Marketing. A submission Meta answers without a category is
    stored as Marketing, and so is a local row that a webhook names under another Meta id.
16. A team member opting a contact out by hand ends the contact's active flow runs and waiting
    automations, as STOP does.

## What follows

- Migration 087 must be applied before the new code, or every send is refused.
- Migration 090 must be applied before the new code. Every account then presses "Sync from Meta" once;
  until then its templates count as Marketing.
- Migration 088 must be applied before the new code, or every delivery holding a STOP is answered 500.
- An opted-out contact who writes again gets only an answer typed by a person (or sent by the API).
- A STOP sent to a cancelled account is not recorded, because its messages are not stored.
- A crash between authorisation and the call to Meta loses one quota unit.
- After a contact's number changes, START clears only the current number.
- An account with a listed opt-out cannot join another account.
- Adding and deleting opted-out contacts can grow only that account's own list.
- If a START arrives without the user id that is listed, that id stays refused.
- Two real numbers that differ only by a trunk 0 share an opt-out.
- An automation run that is queued again is charged again.
- STOP is saved before Meta is answered, so a long database outage makes Meta retry the delivery.
- A redelivered STOP that arrives after a START opts the contact out again.
- A button payload START under another label does not opt the contact back in.
- A running automation that parks after STOP could send if the person later sends START.
- Flows and automations keyed on STOP or START words no longer start from them.
- An older START never undoes a newer STOP: the two are ordered by the time Meta gives each message (migration 088).
- With several Meta apps, a delivery whose app cannot be confirmed is dropped with 200, so a STOP in it is lost
  (unchanged behaviour, open for the owner).
- Browsers read and delete templates but cannot insert or change them; only the server does (migration 089).
- A template's category counts only when Meta accepted the row (it has a Meta id) and its language is exactly
  the one sent. Any other send with a row is charged as Marketing, so an `en_US` step that finds only `en` costs a unit.
- A category change is stored from Meta's `template_category_update` webhook, which must be switched on in the
  Meta app; without it the change arrives only with "Sync from Meta".
- Migration 089 goes with or after the new code: the old template submit, sync and edit fail under it.
- Category events carry no order, so a late or repeated one can overwrite a newer category until the next sync.
- A category changed by an edit counts as Marketing until sync or the webhook reports it.
- When the WhatsApp Business Account id changes, is cleared or is saved after a disconnect, all of the account's
  templates become Marketing until the next sync.
- `docs/SAAS_ARCHITECTURE.md` sections 4.1, 5.3, 6.3, 6.4, 7.6, 10 and 18 are corrected in this phase.
