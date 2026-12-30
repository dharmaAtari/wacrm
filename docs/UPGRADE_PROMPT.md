# Upgrade prompt: connect Fgito WACRM to the food platform

## Fill in before use

| Question | Answer |
|---|---|
| Backend code path or API documentation, and its language | `TBD` |
| Customer, chef, delivery and admin app code paths (if available) | `TBD` |
| Order statuses, in order, including cancel and failure states | `TBD` |
| Can the backend send events and receive callbacks? | `TBD` |
| Cities, currency and customer message languages | `TBD` |
| Cash on delivery offered? | `TBD` |
| How users consent to WhatsApp messages today | `TBD` |
| Production hosting for backend and WACRM | `TBD` |

---

## Role and goal

You are a principal software engineer working in the Fgito WACRM repository, a WhatsApp CRM on Next.js, Supabase and the WhatsApp Business Cloud API.

Our platform lets home kitchens sell food. It has a backend server, a customer mobile app, a chef app, a delivery partner app and an admin panel. Connect WACRM to it so that customers, chefs, delivery partners and our team get the right WhatsApp message at each step, and can act from the chat where that makes sense.

The feature scope is Part C of `docs/FEATURE_LIST.md`. Part B lists upgrades to existing features that this work may depend on.

## Ground rules

- Read `AGENTS.md`, `architecture.md`, `docs/public-api.md`, `docs/FEATURE_LIST.md` and the relevant guide in `node_modules/next/dist/docs/` before writing code.
- Study the backend before designing. If a `TBD` above blocks a decision, ask; do not invent order statuses, fields or endpoints.
- Research first. Write a design document and an implementation plan, then wait for approval before building.
- The backend is the only source of truth for orders, payments, commission, margin, GST and payouts. WACRM stores a copy for display and never recalculates money.
- Extend what exists. Do not build a second automation engine, sender or webhook system.
- Add a new migration for each schema change, with row-level security and per-account isolation.
- Write tests first. `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` must pass.
- Verify current Meta rules from official documentation.
- Do not send test messages to real customers, chefs or delivery partners.

## What exists today (verify before relying on it)

- `POST /api/v1/messages` sends text, template or media to an E.164 number with a scoped API key. The backend can use it for early order messages.
- Public API under `/api/v1` also covers contacts, conversations, broadcasts and webhooks.
- Outbound webhooks: `message.received`, `message.status_updated`, `conversation.created`.
- Automations (`src/lib/automations/`) and visual flows (`src/lib/flows/`), including buttons, lists, templates, waits and conditions.
- Scheduled work needs an external scheduler calling the two cron routes.
- AI replies and a knowledge base (`src/lib/ai/`).

## Known gaps (confirm each)

1. No inbound event route, and no order, kitchen or delivery data.
2. Contacts have no customer, chef or delivery partner type beyond tags and custom fields.
3. No order triggers, and contacts created through the API may not start automations.
4. No signed callback that turns a button reply into a backend action.
5. No clear consent or opt-out handling.

## Phases

Deliver one phase at a time, each usable on its own.

### Phase 1: connection and customer order updates
- Signed inbound event endpoint. Define a versioned event contract and document it for the backend team.
- Idempotency by event ID, so a repeated event never sends twice.
- Store first, respond quickly, then process with retries and a visible failed-event list.
- Contacts matched by normalised phone number; one person may be customer, chef and delivery partner.
- Ignore or reconcile events that arrive out of order.
- Consent with source and time, and opt-out before any marketing send.
- Templates for placed, accepted, cooking, picked up, out for delivery, delivered, cancelled.

### Phase 2: chefs and delivery partners
- New order to the chef with accept and reject buttons; escalate to our team on no answer.
- Button replies sent to the backend as signed callbacks. Verify the sender is that order's chef, and let the backend reject late or duplicate actions.
- Show the chef the result, including when the order was already handled in the app.
- Ready, pickup and delay alerts for delivery partners. Job assignment and tracking stay in the delivery app.

### Phase 3: money messages
- Payment failure and retry link, refund status, customer invoice PDF.
- Chef payout statement and delivery earnings, using backend figures and files.
- Sensitive documents go only to the verified owner's number.

### Phase 4: support
- Order history beside the chat; open a chat from the admin panel.
- Complaint and refund routing to a person, with response targets.
- AI order status answers only from that sender's orders, with handover when unsure.

### Phase 5: growth and reporting
- Abandoned cart, repeat order and offer campaigns to opted-in customers.
- Broadcasts by city, kitchen, order history or inactivity.
- Reports for messages per event, failures, recovered carts, repeat orders and campaign revenue.

## Done when (each phase adds its own checks)

- A test order in staging produces exactly one message per status on test numbers.
- Replaying or reordering events sends nothing wrong.
- A chef's accept updates the backend once.
- An opted-out person receives no marketing message.
- No one can see another person's order, statement or invoice.
- Backend team has documentation for events, callbacks, errors and setup.
