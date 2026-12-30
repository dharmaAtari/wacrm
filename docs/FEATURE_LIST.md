# Fgito WACRM feature list

WhatsApp CRM on the official WhatsApp Business API: your whole team sells and supports from one number.

- **Part A** is what the product has today and can be shown to customers.
- **Parts B and C** are our internal plan. Do not sell them as available.

---

## Part A: features available today

### Shared team inbox
- Several agents work on one WhatsApp number.
- Assign chats to people; mark them open, pending or closed.
- Filters for unread, waiting, unassigned and expiring chats.
- Photos, documents, voice notes, reactions and quoted replies.
- Saved quick replies, buttons, lists and approved templates.

### Contacts
- Customer profiles with notes, tags and your own custom fields.
- Import from CSV with duplicate removal.
- Filter by tag and phone country.
- See where a contact first came from and their related deals.

### Sales pipelines
- Drag-and-drop board with your own stages.
- Deals with value, owner and status, plus pipeline analytics.

### Broadcast campaigns
- Send approved templates to all contacts, tags, filtered groups or a CSV list.
- Personalise each message.
- Track delivery, reads, replies and failures; resume unfinished campaigns.

### Automations
- Start from a new message, keyword, new contact, assignment, tag, button reply or time.
- Send messages, wait, branch on conditions, tag, assign, create deals and call other systems.
- Run history for every automation.

### Visual chat flows (beta)
- Build menu-style chatbots visually.
- Starter flows: welcome menu, FAQ bot and lead capture.

### AI assistant
- Suggested replies for agents, or automatic replies with a limit per chat.
- Answers from your own FAQs and documents.
- Hands the chat to a person when needed.
- Works with your own OpenAI, Anthropic or compatible account, with usage tracking.

### Dashboard and alerts
- Message volume, reply queue, team, pipeline, campaigns and number health.
- Browser and in-app notifications.

### Team and security
- Owner, admin, agent and viewer roles; invite by link.
- Each business's data is kept separate.
- Saved access tokens and keys are encrypted.

### Integrations and more
- REST API with revocable keys, outgoing webhooks and an MCP server for AI tools.
- English, Spanish, Portuguese and Korean; light and dark themes.

---

## Part B: existing features to upgrade

| Priority | Upgrade | Why |
|---|---|---|
| High | Broadcasts keep sending after the browser tab is closed | A closed tab can leave messages unsent |
| High | Scheduled broadcasts | Campaigns can only be saved as draft or sent now |
| High | Leads added through the API start automations (verify first) | Website leads may get no message |
| High | Opt-in and opt-out handling | Protects the number's quality rating |
| Medium | AI replies work alongside message and keyword automations | One active rule of that kind currently turns AI replies off for the account |
| Medium | Take chat flows out of beta | Customers expect finished features |
| Medium | Add Hindi and other languages your buyers use | Wider market |

## Part C: connecting WACRM to the food platform

Our platform: home kitchens sell food through our backend, customer app, chef app, delivery partner app and admin panel.

**How they connect:** the backend stays the only source of truth for orders, money and GST. It sends events to WACRM, WACRM sends the WhatsApp message, and button replies go back to the backend to act on.

```
Customer app ─┐
Chef app ─────┤
Delivery app ─┼─► Backend ──events──► WACRM ──► WhatsApp
Admin panel ──┘      ▲                  │
                     └── button replies ┘
```

### C1. Connection layer (build first)
1. Secure endpoint that receives events from the backend.
2. No duplicate messages when an event is sent twice; retries and a failed-event list.
3. Contacts synced by phone number and typed as customer, chef or delivery partner (one person can be more than one).
4. Orders, kitchens and delivery details stored for templates and chat view.
5. Signed callbacks to the backend for button replies (accept, reject, confirm, cancel).
6. Delivery status of each message visible to the backend, with SMS or app push as fallback.
7. Opt-in and opt-out, asked in the customer app.

### C2. Customer
- Welcome, and first-order follow-up.
- Order placed, accepted, being cooked, picked up, out for delivery, delivered.
- Payment failed, retry link and refund status.
- Delay or kitchen rejection, with alternatives.
- Invoice sent as a PDF.
- Rating and feedback request; a low rating goes to support.
- Abandoned cart, repeat order and offers (opted-in customers only).

### C3. Home kitchen (chef)
- Onboarding: documents requested, verification status, food licence (FSSAI) expiry reminders.
- New order with accept and reject buttons; escalate if there is no answer.
- Ready-for-pickup confirmation; cancellation alerts.
- Daily sales summary and payout statement showing commission, margin, GST and net amount.
- Menu and availability reminders; rating alerts.

### C4. Delivery partner
- Onboarding and document reminders.
- Pickup details and location; order ready alert.
- Delay escalation and earnings summary.
- The delivery app stays the main tool for job assignment and tracking.

### C5. Admin panel and operations
- Open a customer's, chef's or partner's chat from the admin panel.
- Show order history beside the chat in the WACRM inbox.
- Alerts for unaccepted, delayed or failed orders.
- Route complaints and refunds to the right support agent, with response targets.
- Broadcasts by city, kitchen, order history or inactivity.
- Reports: messages per order event, failures, repeat orders, recovered carts and campaign revenue.
- AI answers to "where is my order?", only for the person who owns the order.

### C6. Money and GST rules
- The backend calculates commission, margin, GST and payouts. WACRM only displays and sends what it receives.
- Invoices and statements are generated by the backend.
- Confirm GST treatment with your accountant.

### Suggested build order
| Phase | Scope |
|---|---|
| 1 | C1, plus order status messages to customers |
| 2 | Chef accept or reject, delivery alerts |
| 3 | Payment, refund, invoice and payout messages |
| 4 | Support inbox with order view, AI answers |
| 5 | Offers, re-ordering campaigns and reports |

## Selling WACRM to other businesses (only if we decide to)
Billing and plans, super-admin panel, one-click WhatsApp number connection, per-customer branding, help pages and legal terms.
