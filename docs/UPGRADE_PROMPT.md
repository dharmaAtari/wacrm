# Upgrade prompt: e-commerce automation for Fgito WACRM

## Fill in before use

| Question | Answer |
|---|---|
| Store platform (Shopify, WooCommerce, custom, other) | `TBD` |
| Countries you sell to, and currency | `TBD` |
| Languages for customer messages | `TBD` |
| Cash on delivery offered? | `TBD` |
| Where leads come from (site forms, ads, Instagram, other) | `TBD` |
| Production hosting | `TBD` |

---

## Role and goal

You are a principal software engineer working in the Fgito WACRM repository, a WhatsApp CRM on Next.js, Supabase and the WhatsApp Business Cloud API.

Goal: connect our e-commerce store so that every new lead and every order event starts the right WhatsApp conversation automatically, and the dashboard shows what happened.

## Ground rules

- Read `AGENTS.md`, `architecture.md`, `docs/public-api.md` and the relevant guide in `node_modules/next/dist/docs/` before writing code.
- Research first. Write a design document and an implementation plan, then wait for approval before building.
- Extend what exists. Do not build a second automation engine, sender or webhook system.
- Add a new migration for each schema change. Keep row-level security and per-account isolation on every new table.
- Write tests first. `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` must pass.
- Verify current Meta and store-platform rules from their official documentation.

## What exists today (verify before relying on it)

- Automation triggers: new message, first inbound message, keyword, new contact, conversation assigned, tag added, time based, interactive reply (`src/types/index.ts`).
- Automation steps: send text, buttons, list or template; tags; assignment; contact fields; create deal; wait; condition; outbound webhook; close conversation.
- Automation engine: `src/lib/automations/engine.ts`. Visual flows: `src/lib/flows/`.
- Scheduled work needs an external scheduler calling `/api/automations/cron` and `/api/flows/cron` with `x-cron-secret`.
- Public API under `/api/v1`: contacts, conversations, messages, broadcasts, webhooks, with scoped API keys.
- Outbound webhook events: `message.received`, `message.status_updated`, `conversation.created`.
- AI replies and a knowledge base: `src/lib/ai/`.

## Gaps to close

1. No inbound route for store events, and no order, cart or product data.
2. Automations appear to start only from the WhatsApp webhook, tag changes and the engine route. A lead created with `POST /api/v1/contacts` may trigger nothing.
3. No order or lead triggers.
4. No clear record of marketing consent or opt-out was found.

## What to build

### Phase 1: foundation
- An authenticated inbound endpoint for store events, verifying the platform's signature.
- Idempotency: a repeated delivery of the same event must never send a second message.
- Store events first, respond quickly, then process with retries and a visible failure list.
- Tables for orders, order items and store events, linked to contacts by normalised E.164 phone number.
- Consent with source and time, opt-out on "STOP" and local equivalents, and a check before every marketing send.
- Make leads created by API or store start `new_contact_created`.

### Phase 2: automations
New triggers, each usable in the automation builder with order fields as template variables:

| Event | Message |
|---|---|
| New lead | Welcome and qualifying buttons; assign to a person |
| Order placed | Confirmation |
| Cash-on-delivery order | Confirm or cancel buttons; record the answer |
| Payment failed | Retry link |
| Order shipped, out for delivery, delivered | Status with tracking link |
| Cancelled or refunded | Notice |
| Abandoned cart | Reminder after a delay, stopped if the order is placed |
| After delivery | Review request |

Outside WhatsApp's 24-hour window, send only approved templates. Ship a starter template set and show each template's approval status.

### Phase 3: conversations
- AI replies that answer "where is my order?" from real order data, only for the number that owns the order.
- Hand over to a person for refunds, complaints, low confidence or on request.
- Show the customer's orders beside the chat in the inbox.

### Phase 4: dashboard
- Leads, orders, messages sent, delivered, read and replied.
- Recovered carts and confirmed cash-on-delivery orders, with revenue attributed to each automation.
- Failed events and failed messages, with retry.
- Live updates without reloading.

## Done when

- A test order in a store sandbox produces exactly one confirmation on a test number.
- Replaying the same event sends nothing more.
- An opted-out contact receives no marketing message.
- One account cannot read another account's orders or events.
- Setup steps for the store, Meta templates and the scheduler are documented.

## Out of scope unless approved

Payments inside WhatsApp, product catalogue messages, other channels and billing.
