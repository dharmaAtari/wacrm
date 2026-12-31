# Fgito WACRM feature list

WhatsApp CRM on the official WhatsApp Business API: your whole team sells and supports from one number.

- **How the system works** shows each feature as a diagram.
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

## How the system works

These diagrams describe the product as built today.

### 1. Big picture
```mermaid
flowchart LR
  C["Customer on WhatsApp"] <--> M["Meta WhatsApp Cloud API"]
  M <--> W["Fgito WACRM"]
  T["Your team in the browser"] <--> W
  W <--> DB[("Supabase: database, login, files")]
  W <--> AI["AI provider (optional)"]
  S["Other systems"] <--> |"API and webhooks"| W
```

### 2. When a customer sends a message
```mermaid
flowchart TD
  A["Message arrives from Meta"] --> B{"Signature valid?"}
  B -- no --> X["Rejected"]
  B -- yes --> C["Find or create contact and chat"]
  C --> D{"Already received?"}
  D -- yes --> Y["Ignored"]
  D -- no --> E["Save message, reopen chat, show in inbox"]
  E --> F{"Does a chat flow take it?"}
  F -- yes --> G["Flow sends the next step"]
  F -- no --> H{"Is an automation waiting for this reply?"}
  H -- yes --> I["Automation continues"]
  H -- no --> J["Start matching message and keyword automations"]
  J --> K{"Plain text and AI allowed?"}
  K -- yes --> L["AI replies or hands over"]
```

New-contact and first-message automations start even when a flow takes the message.

### 3. When your team sends a message
```mermaid
sequenceDiagram
  participant Agent
  participant CRM as WACRM
  participant Meta
  participant Customer
  Agent->>CRM: Type a reply or pick a template
  Note over Agent,CRM: After 24 hours of customer silence, only templates are allowed
  CRM->>Meta: Send using the saved access token
  Meta->>Customer: WhatsApp message
  CRM->>CRM: Save as sent and pause any active flow
  Meta-->>CRM: Delivered, read or failed
  CRM-->>Agent: Ticks update in the chat
```

### 4. How contacts are created
```mermaid
flowchart LR
  A["Customer messages you"] --> N["Clean up the phone number"]
  B["Added by hand"] --> N
  C["CSV import"] --> N
  D["API"] --> N
  N --> Q{"Number already exists?"}
  Q -- yes --> U["Use the existing contact"]
  Q -- no --> V["Create a new contact"]
  U --> P["Tags, custom fields, notes, deals, chats"]
  V --> P
```

### 5. How templates are saved and approved
Create them in **Settings → Templates**. They are stored in your database and reviewed by Meta.
```mermaid
stateDiagram-v2
  [*] --> Draft: submission to Meta fails
  [*] --> Pending: submitted to Meta
  Draft --> Pending: fix and submit again
  Pending --> Approved: Meta accepts
  Pending --> Rejected: Meta refuses
  Rejected --> Pending: edit and resubmit
  Approved --> Paused: poor quality
  Paused --> Approved: quality recovers
  Approved --> Disabled: repeated problems
```

- Status updates arrive from Meta automatically; **Sync from Meta** pulls templates created elsewhere.
- Only approved templates can be sent.
- Image, video or document headers need the Meta App ID configured.
- **Authentication (OTP) templates are not supported** in this screen.

### 6. Broadcast campaigns
```mermaid
flowchart LR
  A["Choose approved template"] --> B["Choose audience"]
  B --> C["Fill variables"]
  C --> D{"Send now?"}
  D -- no --> E["Save draft"]
  D -- yes --> F["Send in batches, keep the tab open"]
  F --> G["Track sent, delivered, read, replied, failed"]
  G --> H["Resume pending or failed"]
```

### 7. Automations
```mermaid
flowchart LR
  T["Trigger"] --> S["Steps run in order"]
  S --> C{"Condition"}
  C -- yes --> A["Send, tag, assign, create deal"]
  C -- no --> B["Other actions"]
  A --> W["Wait"]
  W --> K["Scheduler resumes it later"]
  S --> L["Run history"]
```

Waits need an external scheduler to be set up.

### 8. Chat flows (beta)
```mermaid
flowchart TD
  A["Customer starts the flow"] --> B["Menu with buttons"]
  B -- "Choice 1" --> C["Ask a question, save the answer"]
  B -- "Choice 2" --> D["Send information"]
  B -- "Talk to a person" --> E["Hand over to the team"]
  C --> F["End"]
  D --> F
```

This is an example; you draw your own steps.

### 9. AI auto-reply
```mermaid
flowchart TD
  A["Text message not taken by a flow or waiting automation"] --> B{"AI on, chat unassigned, under reply limit,<br/>no active message or keyword automation?"}
  B -- no --> X["No AI reply"]
  B -- yes --> C["Read chat and your knowledge base"]
  C --> D{"Can it answer?"}
  D -- yes --> E["Send reply"]
  D -- no --> F["Stop AI, write summary, hand to a person"]
```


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

**Planned, not built yet.**

```mermaid
flowchart LR
  CA["Customer app"] --> B["Backend: orders, money, GST"]
  CH["Chef app"] --> B
  DP["Delivery app"] --> B
  AD["Admin panel"] --> B
  B -- "events" --> W["WACRM"]
  W -- "button replies" --> B
  W <--> WA["WhatsApp"]
```

One order, from start to finish:

```mermaid
sequenceDiagram
  participant C as Customer
  participant B as Backend
  participant W as WACRM
  participant H as Home kitchen
  participant D as Delivery partner
  C->>B: Places order in the app
  B->>W: Order placed
  W->>C: Confirmation on WhatsApp
  W->>H: New order, accept or reject
  H->>W: Taps Accept
  W->>B: Signed callback
  B->>W: Order accepted
  W->>C: Being cooked
  B->>W: Food ready, partner assigned
  W->>D: Pickup details
  B->>W: Picked up, then delivered
  W->>C: Status updates, invoice, rating request
  B->>W: Payout figures
  W->>H: Payout statement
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
