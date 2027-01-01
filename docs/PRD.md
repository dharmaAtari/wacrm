# Fgito WACRM: product requirements

Version 0.2 (draft), 1 January 2027. Owner: Dharmvir Dharmacharya.

This says **what** the product must do and for whom. How it is built is in [SAAS_ARCHITECTURE.md](SAAS_ARCHITECTURE.md), prices and costs in [SAAS_PLAN.md](SAAS_PLAN.md), the task list in [phase.md](phase.md).

## 1. Summary

Fgito WACRM is a WhatsApp CRM on the official WhatsApp Business Cloud API. A business's whole team sells and supports from one WhatsApp number, with contacts, a sales pipeline, broadcasts, automations and AI-assisted replies.

The product exists for one business today. The work now turns it into a service sold to many separate businesses (SaaS).

## 2. Problem

- A small business runs sales and support on one phone. Only one person can answer, and chats are lost when staff change.
- Nobody can see who promised what, which leads are open, or whether a broadcast reached anyone.
- Selling the system to a second business is not possible yet: there is no way to create, limit, suspend or bill a customer.

## 3. Users

| User | Wants |
| --- | --- |
| Business owner | Control of the account, the team, the bill and the data |
| Admin | Set up WhatsApp, templates, automations and team members |
| Agent | Answer chats, update contacts and deals, send broadcasts |
| Viewer | See everything, change nothing |
| Platform operator (Fgito) | Create customers, set plans, suspend, get paid, keep it running |
| Developer or AI tool | Send and read through the public API or MCP server |

## 4. Goals and non-goals

**Goals**
1. A team shares one WhatsApp number without losing or double-answering chats.
2. One business can never see or change another business's data.
3. The operator can sell the product: create a customer, set a plan, take payment, suspend.
4. A customer can see what they pay for and how much they have used.

**Not goals (for now)**
- Unofficial WhatsApp automation or scraping.
- Channels other than WhatsApp.
- Reselling Meta's message fees or adding a markup to them.
- A native mobile app.
- Per-customer subdomains or custom domains.

## 5. Features available today

"Works" means the feature is in the app and wired up. "Partly" means it has a known gap, named in the row. Nothing here has been confirmed with a live WhatsApp number.

| Area | Requirements | Status |
| --- | --- | --- |
| WhatsApp connection | Connect a number, register it, health check, setup checklist; manual until phase 11 | Works; not tested live |
| Shared inbox | Many agents on one number; assign; open, pending, closed; filters for unread, waiting, unassigned, expiring; media, voice notes, reactions, quoted replies; quick replies, buttons, lists, templates; the 24-hour reply window | Partly: a draft can follow to another customer's chat (Phase R); nothing warns that a colleague is already replying; incoming messages can be lost on a crash (phase 6) |
| Contacts | Profiles, notes, tags, custom fields; CSV import with duplicate removal; filter by tag and country; source and related deals | Partly: CSV export does not escape formulas (Phase R) |
| Sales pipelines | Drag-and-drop stages; deals with value, owner, status; analytics | Partly: different currencies are added together; the delete warning is wrong (Phase R) |
| Templates | Create, submit to Meta, sync status | Partly: one-time-password templates cannot be submitted |
| Broadcasts | Send a template to all, tags, filters or CSV; personalise; track delivered, read, replied, failed; resume | Partly: a browser broadcast stops if the tab closes; Resume on an API broadcast can send twice (do not press it); saved drafts cannot be reopened; no scheduled sending |
| Automations | Triggers (message, keyword, new contact, tag, button); send, wait, branch, tag, assign, create deal, call a webhook; run history; up to 200 steps | Partly: the time and assignment triggers can be saved but never run; wait steps never resume until something calls the scheduled job; round robin always picks the same person |
| Chat flows | Visual builder, buttons and lists, collect answers, hand over to a person | Works (beta) |
| AI assistant | Draft replies, auto-reply with a limit, knowledge base, playground, usage; hand over to a person; the customer's own AI key | Partly: any active new-message or keyword automation switches auto-reply off |
| Dashboard and notifications | Overview figures, notifications, browser alerts, presence | Works |
| Team and security | Four roles, invite links, ownership transfer; secrets stored encrypted | Works |
| Public API and MCP | API keys with scopes; contacts, conversations, messages, broadcasts, signed webhooks | Works |
| Languages and appearance | English, Spanish, Portuguese, Korean; light, dark, phone width | Partly: one language for the whole installation, not per customer; no Hindi; some screens not yet restyled |

## 6. What we are building: SaaS

| Phase | What the product must do | Status |
| --- | --- | --- |
| R. Fix review findings | The faults marked "fix now" in the code review (drafts, pipeline warning, notes on the wrong chat, CSV export, webhook batches, time zones, scheduled jobs) | Not started. Required before any real customer |
| 1. Safety baseline | Tests prove one business can't reach another's data; secrets and message text stay out of logs and errors | Built and reviewed. Waiting for a real send test and a first CI run |
| 2. Account states | Accounts are pending, created, trial, active, past due, suspended or cancelled. Suspended is read-only; cancelled offers only reactivate or export | In progress: database done and under review |
| 3. Admin dashboard | Operator creates a customer, who gets a set-password email and a 14-day trial; suspend and reactivate without touching the database; two-factor login for operators | Not started |
| 4. Plan limits | Users, contacts, broadcasts, automations, storage and API access refused by the server at the limit; usage panel | Not started |
| 5. Send gate and opt-out | Every send passes one check; STOP and START are honoured | Not started |
| 6. Queue and worker | Broadcasts finish with the browser closed and never send twice; no incoming message lost | Not started |
| 7. Production | Deploy, backups, restore drill, alerts, login emails from our domain | Not started |
| 8. Lifecycle and manual payment | Reminders, trial end, suspension after non-payment, GST invoices, first pilots | Not started |
| 9. Export and delete | Give a customer their data; delete it on request | Not started |
| 10. Razorpay | Self-serve subscription and renewal | Not started |
| 11. Embedded Signup | Customer connects WhatsApp alone, after Meta approval | Not started |
| 12. Scale | Shared rate limits, media retention, load testing | Not started |

## 7. Plans

Prices are proposals and have not been tested with customers. Meta's message fees are paid by the customer to Meta.

| | Starter | Growth | Business |
| --- | --- | --- | --- |
| Per month | ₹999 | ₹1,999 | ₹4,499 |
| Per year | ₹9,990 | ₹19,990 | ₹44,990 |
| Users | 3 | 8 | 20 |
| Contacts | 2,000 | 10,000 | 50,000 |
| Broadcast recipients per month | 5,000 | 30,000 | 100,000 |
| Active automations and flows | 5 | 25 | 100 |
| Media storage | 1 GB | 5 GB | 25 GB |
| API and webhooks | No | Yes | Yes |

Trial: 14 days, Growth limits and API, except 1 GB of storage and 100 broadcast recipients in total.

**Release gate for the first pilot** (proposed)

- Phase R is done, and the time and assignment triggers are either built or hidden.
- Phases 1 to 8 meet their exit checks in [phase.md](phase.md), including the manual checks in task 8.8.
- A live send, template submit and STOP test has passed; a backup has been restored.
- The "before a second business" items in [reviews/README.md](reviews/README.md) are closed.
- Privacy policy and terms are published.

## 8. Requirements that apply to everything

1. **Security comes first.** Every business record belongs to one account and is protected in the database. Anything unclear is refused.
2. Roles are checked on the server. Hiding a button is not a permission.
3. Incoming webhooks are verified by signature. Stored secrets are encrypted and never sent to the browser.
4. No secrets, tokens or message text in logs or error responses.
5. Every screen works in light, dark and phone width, with loading, empty and error states, in four languages.
6. Database changes are add-only.

## 9. Success measures (proposed, not yet agreed)

| Measure | Target |
| --- | --- |
| Cross-business data leaks | 0 |
| Pilot customers paying | 3 to 5 |
| Time from creating a customer to their first message sent | Under 1 day with help |
| Broadcasts that finish without a double send | 100% |
| Support time per customer per week | Measured during the pilot |

## 10. Dependencies and risks

- **Meta approval.** Business verification and App Review are needed before customers can connect themselves. Until then, at most 5 pilots (10 at the very most).
- **Meta limits.** A new business can message 250 people a day at first. Customers must be told before they buy.
- **Meta API version.** v21.0 stops on 21 January 2027. The app now defaults to v25.0; a server that sets an older version must change it, and a live send is still untested.
- **Data protection law.** India's DPDP duties start in May 2027.
- **Opt-out** does not exist until phase 5.
- **One operator.** About 40 customers is the ceiling for one person.
- **Open security items** are listed in [reviews/README.md](reviews/README.md).

## 11. Open questions

The decisions waiting for the owner are in [phase.md](phase.md#decisions-to-make). The ones that block building soonest: the domain, whether the public sign-up page stays, the grace and suspension periods, and the GST and invoice format.
