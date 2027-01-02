# Fgito WACRM as a SaaS product: plan

Prepared 31 December 2026. Prices are in Indian rupees, before 18% GST, unless stated. Costs in US dollars are converted at about ₹93.

## Do this first

**Check your own WhatsApp billing currency today.** Meta's pricing page says eligible customers in India must move every messaging account in their business portfolio to INR by **31 December 2026**, and that messages from non-INR accounts stop being delivered after that. Look in Meta Business Manager → Billing. This applies only if you already have a live account.

## 1. Summary

| Question | Answer |
| --- | --- |
| Is the code built for one business only? | No. Many businesses can already share one installation, each with its own data. |
| What is missing to sell it? | A platform admin dashboard, plans and limits, billing, suspension, and easy WhatsApp connection. |
| One installation per customer? | No. One shared installation and one login link for everybody. |
| What to charge | A low service fee: Starter ₹999, Growth ₹1,999, Business ₹4,499 per month. New features are quoted separately. |
| Who pays Meta's message fees? | The customer, directly to Meta. You add no markup. |
| Monthly server cost | About ₹7,000 at 20 customers, ₹17,000 at 100, ₹56,000 at 500 |
| Longest external dependency | Meta's approval as a Tech Provider. Start it now. |

## 2. What the code already does

Every business is an **account**. Contacts, conversations, templates, broadcasts, automations, flows, pipelines, API keys and WhatsApp settings all carry an account ID, and the database itself (row-level security) stops one account reading another's rows.

| Already there | Detail |
| --- | --- |
| Separate data per business | `accounts` table and `is_account_member()` checks |
| Roles | owner, admin, agent, viewer |
| Team invite links | Single-use, expiring links |
| Own WhatsApp number per business | One connection per account; incoming messages are routed by phone number ID |
| Public API and webhooks per business | API keys with scopes |
| AI with the customer's own key | No AI cost for you |

Today anyone who opens `/signup` gets a new account automatically, with everything unlocked and no limits.

Two rules to know:

- **One person belongs to one business.** An email address cannot be a member of two organizations.
- **One business has one WhatsApp number.** A customer with two numbers needs two organizations and two email addresses.

## 3. Target design

```mermaid
flowchart TD
  You["You: platform admin"] --> Admin["Admin dashboard /admin"]
  Admin -->|create organization| App
  C1["Business A: owner and team"] --> App["One app: app.yourdomain.com"]
  C2["Business B: owner and team"] --> App
  App --> DB[("One database<br/>rows separated by account")]
  App <--> Meta["WhatsApp Cloud API"]
  Meta -->|bills message fees| C1
  Meta -->|bills message fees| C2
  Pay["Razorpay"] -->|subscription status| App
```

One shared installation means one server bill, one update for everyone, and no setup work per customer. A separate installation is worth offering only to a large client who requires it, at a much higher price.

## 4. Creating organizations

### 4.1 How it will work

```mermaid
sequenceDiagram
  participant You
  participant Admin as Admin dashboard
  participant App
  participant Owner as Customer owner
  You->>Admin: New organization (name, owner email, plan)
  Admin->>App: Create user with the service key
  App->>App: Database creates the account automatically
  App->>App: Set name, plan, trial end date
  App->>Owner: Email with a set-password link
  Owner->>App: Sets password and logs in
  Owner->>App: Connects WhatsApp, imports contacts, invites team
```

The existing database trigger already creates an account whenever a user is created. The admin dashboard only has to create the user from the server, then fill in the plan. The trigger swallows its own errors, so the admin screen must confirm that the account row really exists before reporting success.

**About the "direct link":** every customer uses the same address. Their email and password decide which organization they see. The set-password link is what you send them once. Per-customer subdomains or custom domains can come later as a paid extra.

### 4.2 Admin dashboard screens

| Screen | What you can do |
| --- | --- |
| Overview | Organizations by status, monthly revenue, failed payments, message volume |
| Organizations | Search, create, open one |
| Organization detail | Plan, trial end, usage against limits, WhatsApp health, team size, suspend, reactivate, resend setup link, export, delete |
| Plans | Prices and limits |
| Payments | Subscription status and invoices |
| Audit log | Every admin action, with who and when |

Do not let the admin dashboard read customers' conversations. If support ever needs access, make it a time-limited action the customer approves, and record it.

### 4.3 Database changes

| Change | Purpose |
| --- | --- |
| `platform_admins` | Who may open `/admin`. Never a role inside a customer account. |
| `plans` | Price and limits for each plan |
| `accounts`: add `status`, `plan_id`, `trial_ends_at` | `pending`, `trial`, `active`, `past_due`, `suspended`, `cancelled` |
| `subscriptions`, `payments` | Razorpay references and history |
| `usage_counters` | Broadcast recipients per month; contacts and storage as running totals |
| `platform_audit_log` | Admin actions |

Customers must not be able to change their own `status` or `plan_id`. Only the server may write those columns.

### 4.4 Rules that must be enforced in the database

The browser writes directly to Supabase, so hiding a button does not stop anyone. Plan limits and suspension must be enforced in all of these places:

1. Database policies and triggers (contacts, users, automations, flows).
2. Server routes that send messages.
3. Public API key checks.
4. Broadcasts (including `/api/whatsapp/broadcast`), both scheduled jobs and file uploads.
5. The WhatsApp webhook: keep storing incoming messages for a suspended account, but send no replies.

### 4.5 Public signup

Keep signup working, because team invites depend on it. Make every new self-created account start as `pending`, which can log in but cannot send until you activate it or a payment arrives. Turning signup off completely would break invite links.

## 5. Connecting each customer's WhatsApp

This is the biggest hurdle, and it is not mainly a coding problem.

| Stage | How a customer connects | Good for | Catch |
| --- | --- | --- | --- |
| Now (manual) | You help them create a token and paste their IDs into Settings | First few pilot customers | Slow, error-prone. If they use their own Meta app, you must add its secret to the server and restart. |
| Target: Embedded Signup | Customer clicks "Connect WhatsApp" and logs in with Facebook | Selling at scale | Needs Meta Tech Provider approval and new code |

To become a Tech Provider, Meta requires:

1. Business verification of **your** company.
2. App Review, with two videos (sending a message from your app, creating a template), a privacy policy and app settings.
3. Advanced access to `whatsapp_business_messaging` and `whatsapp_business_management`.
4. Embedded Signup version 4 (versions 2 and 3 are deprecated).

Each customer must also add their own payment card in WhatsApp Manager. Until they do, only the free allowance of replies is delivered.

Meta's limit on how many people a business can message starts at **250 per day** for a new business portfolio and rises to 2,000 after verification, then 10,000 and higher automatically. Tell customers this before they buy, or they will think your product is broken on day one.

## 6. Pricing

### 6.1 Meta's fees (paid by the customer, not by you)

| Message type | India rate per delivered message |
| --- | --- |
| Marketing | ₹0.8631 |
| Utility | ₹0.115 |
| Authentication | ₹0.115 |
| Service (a reply within 24 hours) | First 1,000 per number per month free, then charged (₹0.115 per third-party rate tables) |

The free allowance and the charging of replies from 1 October 2026 are from Meta's pricing page. The rupee figures are from third-party summaries of Meta's rate card, so confirm them on the card before publishing them. The app does not support sending authentication (OTP) templates.

### 6.2 What others charge (platform fee per month)

| Product | Entry paid plan | Higher plan |
| --- | --- | --- |
| AiSensy | ₹1,500 | ₹3,200 |
| Interakt | ₹2,799 | ₹3,799 |
| Wati | ₹2,999 | ₹6,499 |

These come from comparison sites, not the vendors' own pages, and several of those vendors also add a markup per message.

### 6.3 Your plans

| | Starter | Growth | Business |
| --- | --- | --- | --- |
| Service fee per month | **₹999** | **₹1,999** | **₹4,499** |
| Per year (two months free) | ₹9,990 | ₹19,990 | ₹44,990 |
| Users | 3 | 8 | 20 |
| Contacts | 2,000 | 10,000 | 50,000 |
| Broadcast recipients per month | 5,000 | 30,000 | 100,000 |
| Active automations plus flows | 5 | 25 | 100 |
| Media storage | 1 GB | 5 GB | 25 GB |
| Shared inbox, contacts, pipelines, templates | Yes | Yes | Yes |
| API and webhooks | No | Yes | Yes |
| AI replies (customer's own key) | Yes | Yes | Yes |
| Support | Email | Email and chat | Priority |

Extras:

| Item | Price |
| --- | --- |
| Extra user | ₹299 per month |
| Guided setup (number, templates, first automation) | ₹4,999 once, waived for the first 10 customers |
| A new feature a customer asks for | Quoted separately |
| Custom integration, such as an ordering system | Quoted, from ₹50,000 |
| Free trial | 14 days, limited to 100 broadcast recipients |

The service fee covers hosting and maintenance. These prices have not been tested with real customers: ask a few shop owners what they would pay.

Your selling line: **"Meta's rates, no markup on messages."**

Example bill for a Growth customer sending 5,000 marketing messages: ₹1,999 to you, and about ₹4,316 to Meta, each plus GST.

## 7. Running costs and profit

These are planning estimates, not quotes. Server prices changed several times during 2026, so check the vendors' pages before buying.

### 7.1 Infrastructure per month

| Item | 20 customers | 100 customers | 500 customers |
| --- | --- | --- | --- |
| Supabase (Pro, Mumbai, growing compute) | ₹2,800 | ₹8,000 | ₹28,000 |
| App server(s), 4 to 8 GB | ₹2,500 | ₹4,500 | ₹11,000 |
| Redis, only once there is a second app server | ₹0 | ₹0 | ₹3,000 |
| Email sending | ₹0 | ₹2,000 | ₹4,000 |
| Monitoring, backups, point-in-time recovery, domain | ₹1,700 | ₹2,500 | ₹10,000 |
| **Total** | **₹7,000** | **₹17,000** | **₹56,000** |
| Per customer | ₹350 | ₹170 | ₹112 |

Assumed per customer: about 1,500 contacts, 10,000 messages and 200 MB of new media a month. Media is the part that grows without stopping, so set a retention period.

### 7.2 Monthly profit picture

Assumed mix: 50% Starter, 35% Growth, 15% Business, all paying monthly.

| | 20 customers | 100 customers | 500 customers |
| --- | --- | --- | --- |
| Revenue | ₹37,480 | ₹1,87,400 | ₹9,37,000 |
| Infrastructure | ₹7,000 | ₹17,000 | ₹56,000 |
| Payment gateway (about 2% plus GST) | ₹900 | ₹4,400 | ₹22,100 |
| Support and operations staff | ₹0 (you) | ₹80,000 | ₹2,40,000 |
| Developers | ₹0 (you) | ₹0 (you) | ₹3,00,000 |
| Accounting, legal, tools | ₹5,000 | ₹10,000 | ₹40,000 |
| Sales and marketing | ₹0 | ₹40,000 | ₹2,50,000 |
| **Left over** | **₹24,580** | **₹36,000** | **₹28,900** |

"Left over" is before income tax and before paying yourself. GST is collected on top and passed to the government.

The servers are cheap. **People are the cost**: onboarding, template rejections and "why was my message not delivered" questions. At these prices the business works while you run it yourself; hiring staff and paying for marketing leaves very little. Keep support light with good help pages, charge for setup and new features, and review the price for new customers at around 50 customers. Setup fees are not counted above.

## 8. Limitations you must fix

| Limitation | Effect on a SaaS | Fix | Needed by |
| --- | --- | --- | --- |
| No platform admin, plans, billing or suspension | Cannot sell | Sections 4 and 9 | First sale |
| Broadcasts from the dashboard are sent by the user's browser, 10 at a time | Closing the tab stops the send until someone presses Resume (up to 1,000 per press) | Server-side job queue | General sale (pilots can manage) |
| Meta API version defaults to `v21.0`, an old version | Calls fail or change behaviour when Meta retires it | Set `META_API_VERSION` to a current version and test | First sale |
| No opt-in or opt-out handling | One careless customer gets their number restricted | Honour STOP, record consent | First sale |
| Nothing in the repository calls the two scheduler addresses | Waits and timeouts never run | Set up a scheduled job on the server | First sale |
| Scheduled automations run at most 50 per call, shared fairly between customers | Delays grow as total volume grows | Call more often, then use a job queue | 100 customers |
| Rate limits are held in one server's memory | Fails with two servers | Move to Redis | Second server |
| Background work runs inside web requests | A restart can lose work in progress | Job queue and worker | 100 customers |
| Media is kept forever | Storage cost only rises | Retention per plan | 100 customers |
| One WhatsApp number per organization | Loses multi-branch customers | Schema change | Later |
| One organization per email | Agencies need several logins | Membership table | Later |
| No authentication (OTP) templates | Cannot sell OTP sending | Add template type | Later |

No load test has been run. The customer counts above are estimates until you test with a few hundred simulated accounts.

## 9. Build order

| Phase | Contents | Size | Done when |
| --- | --- | --- | --- |
| 0. Start now | Company and GST registration, Meta business verification, domain, privacy policy, terms | Paperwork | Verification submitted |
| 1. Admin and organizations | `/admin`, platform admins, create and suspend, account status, audit log | Medium | You can create a customer without touching the database |
| 2. Limits and safety | Plans, enforced limits, usage counters, opt-out, tests proving one account cannot see another | Medium | Every limit is refused by the server, not just hidden |
| 3. Production | Hosting, scheduled jobs, backups with a tested restore, monitoring, error alerts, email sender | Medium | A restore has been rehearsed |
| 4. Pilot | 3 to 5 friendly businesses, manual WhatsApp connection | Small | Two weeks of real use without data problems |
| 5. Billing | Razorpay subscriptions, GST invoices, failed-payment grace period | Medium | A test customer pays, lapses and recovers |
| 6. Self-service connect | App Review, Embedded Signup v4 | Large | A stranger connects a number without your help |
| 7. Scale | Job queue, retention, load test | Large | Load test passes at three times current volume |

Phases 1 to 4 are enough to start earning from pilot customers. Do not wait for phase 6. Section 14.13 has the detailed order; where the two differ, follow 14.13.

## 10. Updating the system

All customers share one installation, so one release updates everyone. That also means one bad release affects everyone.

```mermaid
flowchart LR
  A["Change on a branch"] --> B["Tests pass"]
  B --> C["Deploy to staging"]
  C --> D["Back up production"]
  D --> E["Apply database migrations"]
  E --> F["Deploy the app"]
  F --> G["Check health, login, send a test message"]
  G -->|problem| H["Redeploy previous app image"]
```

Rules:

- Keep a **staging** copy with its own database and test number.
- Database changes go in new numbered files in `supabase/migrations/`. Never edit one that has been applied.
- Add first, remove later: add the new column, deploy the app that uses it, and drop the old one in a later release. This keeps rolling back the app safe.
- Release risky features to one organization first, using a per-account switch.
- Release outside customers' busy hours and tell them about visible changes.
- Fixes from the original open-source project are still available through the `upstream` remote. Bring them over one at a time, because the rename will cause conflicts.

Production release commands, run after the backup:

```bash
git pull
npx supabase db push          # applies new migrations to the linked production project
docker compose up -d --build  # rebuilds and restarts the app
```

## 11. Legal and business

This is a checklist, not legal advice. Have a lawyer and an accountant confirm it.

| Item | Why |
| --- | --- |
| GST registration and invoices at 18% | Required to sell software services |
| Terms of service, including acceptable use | So you can suspend a spamming customer |
| Privacy policy | Required by Meta's App Review |
| Data processing agreement with customers | Under India's DPDP Rules, main duties apply from May 2027; your customers are responsible for their data and will pass duties to you |
| Export and delete on request | Customers own their data |
| Keep the MIT notice in `LICENSE` | The licence allows you to sell the software but requires the original notice to stay |
| Meta's WhatsApp Business policies | A breach by one customer can restrict their number; breaches across many can affect your app |
| Recurring payments | UPI autopay needs extra approval above ₹15,000, which affects the yearly Growth and Business plans |

## 12. Your food platform

Treat your food business as **organization number one**. It is a free, real test customer. Its integration (see [FEATURE_LIST.md](FEATURE_LIST.md)) should use only the public API and webhooks, so the same product stays sellable to anyone else.

## 13. Decisions made here that you can change

| Decision | Reason | Change it if |
| --- | --- | --- |
| One shared installation | Cheapest to run and update | A large client demands their own server |
| Customers pay Meta directly | No credit risk, no money tied up | You want to resell messages and can carry unpaid bills |
| You create organizations (signups stay pending) | Controls quality early on | You want instant self-service trials |
| India first, prices in rupees | Matches your market and Meta's INR billing | You have buyers abroad |
| Supabase Cloud plus your own app server | Least database work for you | Cost or data rules push you to self-host |

## 14. SaaS architecture

Written 31 December 2026 against the code on branch `rebrand/fgito-wacrm` (version 0.8.2, migrations 001 to 074). Statements about what the code does today were checked in the files named. Everything marked **new** does not exist yet. Figures marked *estimate* are starting values to tune, not measurements.

Words used in this section:

- **Organization**: one customer business. In the code and database it is called an **account** (`accounts` table). The two words mean the same thing here.
- **RLS (row-level security)**: rules stored inside the Postgres database that decide which rows a logged-in user may read or change. They apply even when the browser talks to the database directly.
- **Service role**: a master database key held only by the server (`SUPABASE_SERVICE_ROLE_KEY`). Code that uses it skips RLS, so that code must filter by organization itself.
- **Migration**: a numbered SQL file in `supabase/migrations/` that changes the database structure.
- **Webhook**: a web address that another company calls to tell us something happened (Meta for messages, Razorpay for payments).
- **Job queue**: a list of work to be done later, kept in a database table. A **worker** is a program that takes work from the list and does it.

### 14.1 Overview

```mermaid
flowchart TD
  subgraph People
    OWN["Customer owner and team<br/>browser"]
    PA["You: platform admin<br/>browser"]
    EXT["Customer's own systems<br/>API key"]
  end

  subgraph Server["One server: Docker Compose"]
    CADDY["Caddy reverse proxy, HTTPS<br/>NEW"]
    APP["Next.js app container<br/>pages, API routes, webhook<br/>EXISTS"]
    ADMIN["/admin pages and /api/admin<br/>NEW, inside the app"]
    BILL["/api/billing routes<br/>NEW, inside the app"]
    WORK["Worker container<br/>same image, no public port<br/>NEW"]
  end

  subgraph Supabase["Supabase Cloud project"]
    AUTH["Auth: logins, email links, two-factor<br/>EXISTS"]
    DB[("Postgres with RLS<br/>EXISTS, plus NEW tables")]
    JOBS[("jobs and webhook_inbox tables<br/>NEW")]
    STORE["Storage: media files<br/>EXISTS"]
    RT["Realtime: live inbox updates<br/>EXISTS"]
  end

  META["Meta WhatsApp Cloud API"]
  RZP["Razorpay<br/>NEW"]
  SMTP["Email sending service<br/>NEW"]
  MON["Uptime monitor<br/>NEW"]

  OWN -->|pages, send message| CADDY
  PA -->|admin pages| CADDY
  EXT -->|/api/v1 with API key| CADDY
  CADDY --> APP
  APP --- ADMIN
  APP --- BILL
  OWN -->|login, read and write rows, uploads| AUTH
  OWN --> DB
  RT -->|live changes| OWN
  APP -->|user session or service role| DB
  APP --> STORE
  META -->|signed webhook| CADDY
  APP -->|send message| META
  WORK -->|send broadcast, automation, flow messages| META
  APP -->|save event first| JOBS
  WORK -->|claim work| JOBS
  WORK --> DB
  RZP -->|signed webhook| CADDY
  BILL -->|create subscription| RZP
  AUTH -->|invite and reset emails| SMTP
  WORK -->|reminder emails| SMTP
  MON -->|GET /api/health| CADDY

  classDef new stroke-dasharray: 5 5
  class CADDY,ADMIN,BILL,WORK,JOBS,RZP,SMTP,MON new
```

Dashed boxes are new. How things move:

1. **A team member uses the dashboard.** The browser loads pages from the app, but reads and writes most data (contacts, deals, notes) **directly** in Supabase under the user's login. Sending a WhatsApp message goes through the app, because only the server can read the WhatsApp token. This is how it works today (`src/lib/supabase/client.ts`, `src/app/api/whatsapp/send/route.ts`).
2. **A customer's customer sends a WhatsApp message.** Meta calls `/api/whatsapp/webhook`. The app checks Meta's signature, finds the organization by the phone number ID, stores the message and runs flows, automations and AI. Today all of that runs in memory after the reply to Meta. **New:** the raw event is saved to `webhook_inbox` first, so a restart cannot lose it.
3. **Slow or scheduled work** (broadcasts, automation waits, flow timeouts, reminders, storage counts) is done by the **new worker**, which reads the `jobs` table. Today broadcasts are sent by the user's browser tab and waits depend on an outside scheduler calling two URLs.
4. **You** open `/admin`. Those pages talk only to `/api/admin/*`, which check that you are a platform admin with two-factor login, do the work with the service role, and write an audit record.
5. **Razorpay** calls `/api/billing/razorpay/webhook` when a payment succeeds or fails. That changes the organization's status.

Added pieces, and why the existing app and Postgres cannot do the job:

| Added piece | Why it is needed | Extra cost per month |
| --- | --- | --- |
| Worker container | The web app only works while it is answering a request. Broadcasts and timers need a process that keeps running. It is the same Docker image started a second time on the same server. | ₹0 |
| `jobs` and `webhook_inbox` tables | This **is** the existing Postgres doing the job. No Redis or message broker is added. | ₹0 |
| Caddy reverse proxy | The app speaks plain HTTP on port 3000 (`Dockerfile`). Something must provide HTTPS certificates. Caddy does this automatically. | ₹0 |
| Email sending service (SMTP) | Supabase's built-in sender is restricted and not meant for real users (noted in `architecture.md`). Invite and reset emails need a real sender on your domain. | See section 7.1, "Email sending" |
| Razorpay | Postgres cannot charge a card or a UPI mandate. | A percentage of each payment, see section 7.2 |
| Uptime monitor (outside service) | A server cannot report that it is down. Something outside must check `/api/health`. | Free tiers exist; check the vendor's current terms |
| Off-site backup storage | Supabase database backups do not contain media files (noted in `architecture.md`). A second copy must live elsewhere. | Small at launch, grows with media. *Estimate:* a few hundred rupees. Check the vendor's price. |
| Redis | **Not added.** See 14.10 and 14.11 for when it would be. | ₹0 |

### 14.2 Tenancy model

"Tenancy" means how many customers share one system while each sees only its own data. Fgito WACRM uses **one shared database where every row is labelled with its organization** (`account_id`). This already exists and is the right choice here: it is the cheapest to run and one update covers everybody.

**Where separation is enforced today**

| Layer | How | Where |
| --- | --- | --- |
| Database rows | Every table has RLS switched on. Policies call `is_account_member(account_id, minimum_role)`, which looks up the caller in `profiles`. | `supabase/migrations/017_account_sharing.sql` and later files |
| Membership | A user's organization and role live in `profiles.account_id` and `profiles.account_role`. A trigger stops users changing those two columns themselves. | `034_fix_profiles_update_rls.sql` |
| Organization identity | A trigger stops browsers changing `accounts.id`, `owner_user_id` and `created_at`. | `047_account_membership_integrity.sql` |
| Secrets | Browsers cannot read WhatsApp tokens, AI keys or webhook secrets at all; only named columns are readable. Browsers cannot insert or update `whatsapp_config` except one setting. | `067_…`, `074_hide_stored_secrets.sql` |
| Links between rows | Rows cannot point at another organization's rows (deal to pipeline, conversation to contact). | `068_…`, `072_same_account_row_links.sql` |
| Files | Paths start with `account-<id>/`; storage policies compare that with the caller's profile. Buckets are private. | `043_storage_scoped_select.sql`, `069_private_storage_buckets.sql` |
| Server routes (dashboard) | `requireRole()` reads the caller's organization from their profile, never from the request. | `src/lib/auth/account.ts` |
| Public API | The API key decides the organization. | `src/lib/auth/api-context.ts` |
| WhatsApp webhook | Meta's signature is checked, then the organization is found by the unique `phone_number_id`. | `src/app/api/whatsapp/webhook/route.ts` |

**Code that skips RLS (service role)**

These files create or use a service-role client. In them, the only thing keeping organizations apart is the `account_id` filter written in the code. Every change to them needs a second look.

| Group | Files |
| --- | --- |
| Client factories | `src/lib/flows/admin-client.ts`, `src/lib/automations/admin-client.ts`, `src/lib/ai/admin-client.ts`, plus private copies inside `src/app/api/whatsapp/webhook/route.ts` and `src/app/api/whatsapp/config/route.ts` |
| Webhook and WhatsApp routes | `src/app/api/whatsapp/webhook/route.ts`, `…/whatsapp/config/route.ts`, `…/whatsapp/config/verify-registration/route.ts`, `…/whatsapp/health/route.ts`, `…/whatsapp/media/[mediaId]/route.ts`, `…/whatsapp/react/route.ts`, `…/whatsapp/templates/[id]/route.ts`, `…/whatsapp/broadcast/route.ts`, `…/whatsapp/broadcast/[id]/resume/route.ts` |
| Sending and broadcasts | `src/lib/whatsapp/send-message.ts`, `src/lib/whatsapp/broadcast-resume.ts`, `src/lib/whatsapp/template-route-helpers.ts`, `src/lib/storage/media-access.ts` |
| Automations | `src/lib/automations/engine.ts`, `due-executions.ts`, `meta-send.ts`, `steps-tree.ts`, and routes `src/app/api/automations/route.ts`, `…/[id]/route.ts`, `…/[id]/duplicate/route.ts` |
| Flows | `src/lib/flows/engine.ts`, `meta-send.ts`, `types.ts`, and routes `src/app/api/flows/route.ts`, `…/[id]/route.ts`, `…/[id]/activate/route.ts`, `…/cron/route.ts` |
| AI | `src/lib/ai/auto-reply.ts`, `src/lib/ai/config.ts`, `src/app/api/ai/config/route.ts`, `src/app/api/ai/draft/route.ts` |
| Public API and keys | `src/lib/auth/api-context.ts`, `src/lib/api-keys/store.ts`, and every route under `src/app/api/v1/` (they receive the service-role client from `requireApiKey`) |
| Other | `src/app/api/quick-replies/route.ts`, `…/quick-replies/[id]/route.ts`, `src/app/api/health/route.ts` |

All new `/api/admin/*`, `/api/billing/*` and worker code will join this list.

**Three gaps to close**

1. **New tables are open by default.** Migration `064_explicit_api_grants.sql` sets a database default that gives every logged-in user read and write permission on any table created later. RLS still blocks them if it is switched on, but a new table created without RLS would be readable by every customer. Every new table in this plan must (a) switch RLS on and (b) explicitly remove permissions from `anon` and `authenticated` unless customers are meant to read it.
2. **An organization admin can change any ordinary column on their own `accounts` row.** The `accounts_update` policy allows it, and the guard trigger only protects three columns. When `status` and `plan_id` are added they must be added to that guard, or a customer could un-suspend themselves.
3. **Five copies of the service-role client.** Replace them with one module and one helper that always takes an organization ID, so a missing filter is harder to write.

**How to test that one organization cannot reach another's data**

| Test | What it does | Where it runs |
| --- | --- | --- |
| Every table has RLS | SQL check: fail if any table in `public` has RLS off, or has RLS on with a write policy that does not call `is_account_member`. An explicit allow-list covers the exceptions. | New file in `supabase/ci/`, run by the existing `.github/workflows/migrations.yml` |
| No stray permissions | SQL check: the platform tables (14.4) grant nothing to `anon` or `authenticated`. | Same |
| Two-organization attack test | Create organizations A and B. Logged in as B's owner, for **every** table: select, insert, update and delete using A's IDs. Every attempt must return nothing or an error. The existing `supabase/ci/tenant-write-checks.sql` already does this for some tables; extend it to all of them and to the new ones. | Same |
| Status and plan are locked | As an organization owner, try to update `accounts.status`, `plan_id`, `trial_ends_at` and `limit_overrides`. Must fail. | Same |
| Route test | With B's session cookie and B's API key, call every dashboard and `/api/v1` route with A's record IDs. Expect 404 or 403, never data. | Vitest, against a local Supabase |
| Service-role allow-list | A test lists every source file that imports a service-role client and compares it with an approved list. A new file fails the build until someone reviews it. (`src/middleware.test.ts` already uses this "read the folder and compare" pattern.) | Vitest |
| File test | B requests `/api/media/chat-media/account-<A>/…`. Expect refusal. | Vitest |
| Live update test | B subscribes to Realtime changes on `messages`; A receives a message; B must receive nothing. | Manual before launch, then scripted |

"Done" for tenancy is: all of the above run on every pull request and pass.

### 14.3 Organization URLs

**The fact that decides this:** in the current code one email address belongs to exactly one organization (`profiles.account_id`; unique index `idx_accounts_one_per_owner`). So the login itself tells the app which organization to show. The address does not need to.

| Option | Example | What it needs | Verdict |
| --- | --- | --- | --- |
| **A. One shared address** | `https://app.yourdomain.com/dashboard` | Nothing. This is how the code works today. One certificate, one Supabase login setting, one webhook address. | **Launch with this** |
| B. Path per organization | `https://app.yourdomain.com/o/acme/dashboard` | Every page, link and redirect in the app must be rewritten to carry `/o/acme`. Large change touching every screen, and it adds nothing while one login means one organization. | Do not do |
| C. Subdomain per organization | `https://acme.yourdomain.com/dashboard` | Wildcard DNS and a wildcard certificate (needs your DNS provider's API), a wildcard entry in Supabase's allowed redirect addresses, per-host login cookies, and a check that the logged-in user belongs to `acme`. | Later, as a paid extra |
| D. Customer's own domain | `https://crm.acme.in/dashboard` | Everything in C, plus a table of customer domains, the customer editing their DNS, a certificate issued per domain, and each domain added to Supabase's allowed redirects. Each one is support work. | Only for a customer who pays for it |

**What the URLs look like at launch (option A)**

Every organization uses the same addresses. `Acme Foods` and `Blue Tailors` both log in at the same page and each lands in its own data.

| Purpose | URL | Who uses it |
| --- | --- | --- |
| Login | `https://app.yourdomain.com/login` | Everyone |
| Password setup (first login) | `https://app.yourdomain.com/auth/callback?token_hash=<one-time-code>&type=invite&next=/reset-password` | The owner, once, from the email you trigger in the admin dashboard |
| Forgot password | `https://app.yourdomain.com/forgot-password` | Everyone |
| Team invite | `https://app.yourdomain.com/join/<invite-token>` | A teammate, from a link the owner creates in Settings → Members |
| Dashboard | `https://app.yourdomain.com/dashboard` (also `/inbox`, `/contacts`, `/broadcasts`, …) | The team |
| Billing (new) | `https://app.yourdomain.com/settings?tab=billing` | Owner |
| Platform admin (new) | `https://app.yourdomain.com/admin` | You only |
| WhatsApp webhook | `https://app.yourdomain.com/api/whatsapp/webhook` | Meta. One address for every organization; routing is by phone number ID. |
| Razorpay webhook (new) | `https://app.yourdomain.com/api/billing/razorpay/webhook` | Razorpay |
| Public API | `https://app.yourdomain.com/api/v1/contacts`, `/api/v1/messages`, … with header `Authorization: Bearer fgito_live_…` | The customer's own software. The key decides the organization. |
| Health check | `https://app.yourdomain.com/api/health` | Uptime monitor |

So the "direct link" you send a new customer is simply the password-setup email. After that they bookmark `app.yourdomain.com`.

Two things customers may notice: the browser also talks to your Supabase project address (`https://<project>.supabase.co`), visible only in developer tools; and the password-setup link must be opened once, because it is single-use.

**Do these now so a later move is cheap**

- Add `accounts.slug` (a short unique name such as `acme`) when the organization is created. It costs nothing today and is the future subdomain.
- Treat `app.yourdomain.com` as permanent for the **webhook** and **public API**. Customers paste these addresses into Meta and into their own software; changing them later means asking every customer to change settings. Subdomains, if added, are only for the pages people look at.
- Set `NEXT_PUBLIC_SITE_URL=https://app.yourdomain.com` and `ALLOWED_INVITE_HOSTS=app.yourdomain.com`. Without the first, invite links are built from the request's `Host` header (`src/app/api/account/invitations/route.ts`), which an attacker can fake on a server exposed without a proxy.

**What a later move to subdomains (C) would require**

1. Wildcard DNS record `*.yourdomain.com` and a wildcard certificate. Let's Encrypt only issues wildcards through a DNS challenge, so Caddy needs a plugin for your DNS provider.
2. In `src/middleware.ts`: read the host, look up the slug, and if the logged-in user's organization has a different slug, redirect them to their own.
3. Supabase Auth: add `https://*.yourdomain.com/**` to the allowed redirect addresses. Email links already return to the host the user started from (`window.location.origin`, see `docs/auth-emails.md`).
4. Invite links: `NEXT_PUBLIC_SITE_URL` is one fixed value baked in at build time, so the invite route must build links from the organization's slug instead.
5. The security header list in `next.config.ts` must allow the new hosts.
6. Keep `app.yourdomain.com` working forever as the shared login, webhook and API host.

A custom domain (D) adds: an `account_domains` table, Caddy "on-demand" certificates with an **ask** address (Caddy calls the app to confirm the domain belongs to a customer before issuing a certificate), and adding each domain to Supabase's redirect list.

### 14.4 Data model

New migrations start at **077**; the numbers here follow [phase.md](phase.md), 078 to 080 are fixes added during phase 2, 082 fixes 081, and 083 makes the trial start lock the account row. Every table below has RLS switched on. "Server only" means: no policies, and `REVOKE ALL … FROM anon, authenticated`, so only the service role can touch it. Money is stored in **paise** (1 rupee = 100 paise) as whole numbers to avoid rounding errors.

```mermaid
erDiagram
  plans ||--o{ accounts : "plan_id"
  accounts ||--o{ profiles : "members"
  accounts ||--o| whatsapp_config : "one number"
  accounts ||--o| account_usage : "running totals"
  accounts ||--o{ usage_counters : "per month"
  accounts ||--o{ subscriptions : "has"
  subscriptions ||--o{ payments : "collects"
  accounts ||--o{ payments : "pays"
  payments ||--o| invoices : "documented by"
  accounts ||--o{ jobs : "work for"
  accounts ||--o{ data_exports : "requests"
  platform_admins ||--o{ platform_audit_log : "performs"
  accounts ||--o{ platform_audit_log : "subject of"

  plans {
    text id PK
    text name
    int price_monthly_paise
    int price_yearly_paise
    int max_users
    int max_contacts
    int max_broadcast_recipients_month
    int max_active_automations
    int storage_mb
    boolean api_access
  }
  accounts {
    uuid id PK
    text name
    uuid owner_user_id
    text slug UK
    text status
    text plan_id FK
    timestamptz trial_ends_at
    timestamptz current_period_end
    timestamptz grace_ends_at
    jsonb limit_overrides
  }
  subscriptions {
    uuid id PK
    uuid account_id FK
    text provider
    text razorpay_subscription_id UK
    text status
    timestamptz current_period_end
  }
  payments {
    uuid id PK
    uuid account_id FK
    uuid subscription_id FK
    text provider
    text razorpay_payment_id UK
    int amount_paise
    text status
  }
  invoices {
    uuid id PK
    uuid account_id
    uuid payment_id FK
    text invoice_number UK
    int taxable_paise
    int total_paise
  }
  account_usage {
    uuid account_id PK
    int contacts_count
    int members_count
    int active_automations_count
    bigint storage_bytes
  }
  usage_counters {
    uuid account_id PK
    text metric PK
    date period_start PK
    bigint value
  }
  jobs {
    bigint id PK
    uuid account_id FK
    text kind
    text status
    timestamptz run_at
    timestamptz locked_until
  }
  webhook_inbox {
    bigint id PK
    text source
    text status
    jsonb payload
  }
  billing_events {
    text id PK
    text event_type
    timestamptz processed_at
  }
  platform_admins {
    uuid user_id PK
    text email
    text role
  }
  platform_audit_log {
    bigint id PK
    uuid admin_user_id FK
    uuid account_id
    text action
  }
  data_exports {
    uuid id PK
    uuid account_id FK
    text status
  }
```

**Changed table: `accounts`** (migration 077)

| Column | Type | Rule | Purpose |
| --- | --- | --- | --- |
| `slug` | `text` | Unique, not null, lower-case letters, digits and hyphens, 3 to 40 characters, not in a reserved list (`app`, `admin`, `api`, `www`, …). Filled for existing rows from the name plus a short random suffix. | Future subdomain; readable name in admin |
| `status` | `account_status_enum` | One of `created`, `pending`, `trial`, `active`, `past_due`, `suspended`, `cancelled`. Default `pending`. **Existing rows are set to `active`** so the current installation keeps working. | Lifecycle, 14.6 |
| `plan_id` | `text` | Foreign key to `plans.id`, not null, default `trial` | Limits |
| `trial_ends_at`, `current_period_end`, `grace_ends_at`, `suspended_at`, `cancelled_at`, `delete_after` | `timestamptz` | Nullable | Lifecycle dates |
| `suspended_reason` | `text` | Nullable; `non_payment`, `policy`, `requested` | Shown to the customer |
| `limit_overrides` | `jsonb` | Default `{}`. Example `{"max_users": 5}` | Extra seats and one-off deals without a new plan |
| `features` | `jsonb` | Default `{}` | Per-organization switches for risky releases (section 10) |
| `billing_name`, `billing_gstin`, `billing_address`, `billing_state_code`, `billing_email` | `text` | Nullable; GSTIN format checked | Invoices |
| `created_by_admin` | `uuid` | Nullable, references `platform_admins` | Who created it |

Access: members can still read their own row (existing policy). The existing guard trigger `enforce_account_identity_columns` is extended so that a browser user cannot change `slug`, `status`, `plan_id`, any lifecycle date, `limit_overrides`, `features` or `created_by_admin`. Billing fields stay editable by the organization's admins.

**New tables**

| Table | Columns (type) | Keys and constraints | Access |
| --- | --- | --- | --- |
| `plans` (077) | `id text`, `name text`, `price_monthly_paise int`, `price_yearly_paise int`, `max_users int`, `max_contacts int`, `max_broadcast_recipients_month int`, `max_active_automations int`, `storage_mb int`, `api_access boolean`, `razorpay_plan_id_monthly text`, `razorpay_plan_id_yearly text`, `is_public boolean`, `sort_order int` | Primary key `id` (`trial`, `starter`, `growth`, `business`). All limits `>= 0`. | Logged-in users may read public plans. Only the server writes. |
| `platform_admins` (081) | `user_id uuid`, `email text`, `role text`, `created_at timestamptz`, `disabled_at timestamptz` | Primary key `user_id`, foreign key to `auth.users`. `role` is `owner` or `support`. | Server only |
| `platform_audit_log` (081) | `id bigint`, `admin_user_id uuid`, `action text`, `account_id uuid`, `details jsonb`, `ip inet`, `user_agent text`, `created_at timestamptz` | Primary key `id`. `account_id` has **no** cascading delete, so the record survives deleting the organization. A trigger rejects every UPDATE and DELETE. | Server only |
| `account_usage` (084) | `account_id uuid`, `contacts_count int`, `members_count int`, `active_automations_count int`, `storage_bytes bigint`, `storage_checked_at timestamptz` | Primary key and foreign key `account_id`, cascade on delete. One row per organization, created with it and filled for existing ones. | Members may read their own row. Only triggers and the server write. |
| `usage_counters` (084) | `account_id uuid`, `metric text`, `period_start date`, `value bigint` | Primary key (`account_id`, `metric`, `period_start`). Metrics: `broadcast_recipients`, `messages_sent`. | Members may read their own rows. Only the server writes. |
| `jobs` (090) | `id bigint`, `account_id uuid` (nullable for platform jobs), `kind text`, `payload jsonb`, `status text`, `run_at timestamptz`, `attempts int`, `max_attempts int`, `locked_by text`, `locked_until timestamptz`, `last_error text`, `dedupe_key text`, `created_at`, `finished_at` | Primary key `id`. `status` is `ready`, `running`, `done` or `dead`. Unique `dedupe_key` where not null. Index on (`status`, `run_at`). | Server only |
| `webhook_inbox` (090) | `id bigint`, `source text`, `signer text`, `payload jsonb`, `status text`, `attempts int`, `received_at timestamptz`, `processed_at timestamptz`, `last_error text` | Primary key `id`. `status` is `received`, `done` or `failed`. Rows older than 7 days are deleted (*estimate*). | Server only |
| `subscriptions` (091) | `id uuid`, `account_id uuid`, `plan_id text`, `provider text`, `billing_interval text`, `razorpay_subscription_id text`, `razorpay_customer_id text`, `status text`, `current_period_start`, `current_period_end`, `cancel_at_period_end boolean`, `created_at`, `updated_at` | `provider` is `razorpay` or `manual`. Unique `razorpay_subscription_id`. At most one row per organization that is not ended (partial unique index). | Organization admins may read their own. Only the server writes. |
| `payments` (091) | `id uuid`, `account_id uuid`, `subscription_id uuid`, `provider text`, `razorpay_payment_id text`, `amount_paise int`, `status text`, `method text`, `reference text`, `period_start`, `period_end`, `paid_at`, `recorded_by uuid`, `notes text` | Unique `razorpay_payment_id` where not null. `recorded_by` is the platform admin for manual payments. `account_id` uses `ON DELETE SET NULL`. | Organization admins may read their own. Only the server writes. |
| `invoices` (091) | `id uuid`, `account_id uuid`, `payment_id uuid`, `invoice_number text`, `issued_on date`, `buyer_name`, `buyer_gstin`, `buyer_address`, `place_of_supply`, `description text`, `sac_code text`, `taxable_paise int`, `cgst_paise int`, `sgst_paise int`, `igst_paise int`, `total_paise int` | Unique `invoice_number`. Buyer details are **copied in**, not looked up, so the invoice never changes. `account_id` uses `ON DELETE SET NULL`: tax records must outlive the organization. A trigger rejects UPDATE and DELETE. | Organization admins may read their own. Only the server writes. |
| `invoice_sequences` (091) | `financial_year text`, `next_number int` | Primary key `financial_year`. Read and increased inside one locked transaction so numbers never repeat or skip. | Server only |
| `billing_events` (091) | `id text`, `event_type text`, `payload jsonb`, `received_at`, `processed_at`, `error text` | Primary key `id` is Razorpay's event ID, so a repeated delivery is ignored. | Server only |
| `data_exports` (092) | `id uuid`, `account_id uuid`, `requested_by uuid`, `status text`, `file_path text`, `expires_at`, `created_at` | Foreign key to `accounts`, cascade | Organization owner may read their own. Only the server writes. |

**Other changed tables**

| Table | Change | Migration |
| --- | --- | --- |
| `contacts` | Add `opted_out_at timestamptz`, `opt_out_source text` (`keyword`, `manual`, `api`). Sending marketing templates to an opted-out contact is refused. | 087 |
| `whatsapp_config` | Add `connection_method text` (`manual` or `embedded_signup`), `business_id text`, `token_checked_at timestamptz`, `token_status text`. All server-only like the other identity columns. | 093 |
| `broadcasts` | Add `quota_reserved int` (how many recipients were counted against the monthly limit). The existing `scheduled` status finally gets a launcher (the worker). | 090 |

### 14.5 Platform admin

**Who is a platform admin.** A row in `platform_admins`. It is never a role inside a customer's organization, and customer roles (`owner`, `admin`) give no access to `/admin`.

**Authentication**

1. You log in with a normal Supabase login, using an email address kept **only** for platform work (not the one you use for your food business organization).
2. **Two-factor is compulsory.** Supabase Auth includes time-based one-time codes (an authenticator app on your phone) at no extra charge. After the code is entered, the login token carries the claim `aal: aal2`.
3. Every `/admin` page and every `/api/admin/*` route calls one new helper, `requirePlatformAdmin()`, which checks in order: there is a session; the session is `aal2`; the user has a row in `platform_admins` with `disabled_at` empty. If the session is only `aal1`, redirect to `/admin/mfa`. If the user is not an admin, answer 404, so the page's existence is not confirmed.
4. The first admin is created once by hand: sign up, then insert the row with SQL. There is deliberately no screen that creates admins from the web at launch.
5. Optional extra: let Caddy allow `/admin*` only from your home or office IP address.

When that user was created, the existing sign-up trigger also made a personal organization for it. Leave it in `pending`; it is harmless.

**Routes and screens**

| Page | Shows | Actions |
| --- | --- | --- |
| `/admin` | Organizations by status, monthly recurring revenue, failed payments, trials ending this week, queue backlog, webhook failures | None |
| `/admin/organizations` | Search by name, slug, owner email; filter by status and plan | Open, create |
| `/admin/organizations/new` | Form: name, slug, owner name and email, plan, trial length | Create |
| `/admin/organizations/[id]` | Status and dates, plan, usage against each limit, member count, WhatsApp connection health (connected, last message time, token status), payments and invoices | Change plan, extend trial, set overrides, activate, suspend, reactivate, cancel, resend setup email, record manual payment, start export, schedule deletion |
| `/admin/plans` | Plans and limits | Edit limits. Prices are edited here but must also be changed in Razorpay. |
| `/admin/payments` | All payments, failed charges, manual payments awaiting renewal | Record manual payment |
| `/admin/system` | Jobs waiting, oldest job age, dead jobs, unprocessed webhook events, events for unknown phone numbers | Retry a dead job |
| `/admin/audit` | The audit log, filter by organization and action | None |
| `/admin/mfa` | Enrol or enter the two-factor code | |

The admin dashboard shows **counts and health, never content**. It has no screen for conversations, messages, contacts, notes or AI knowledge, and `/api/admin/*` never selects from those tables except to count rows.

**APIs** (all `POST`/`PATCH` write an audit row)

| Route | Method | Does |
| --- | --- | --- |
| `/api/admin/overview` | GET | Dashboard numbers |
| `/api/admin/organizations` | GET, POST | List; create (below) |
| `/api/admin/organizations/[id]` | GET, PATCH | Detail; change name, slug, plan, overrides, trial end, billing details |
| `/api/admin/organizations/[id]/status` | POST | `activate`, `suspend`, `reactivate`, `cancel`, with a reason |
| `/api/admin/organizations/[id]/resend-setup` | POST | Send the password-setup email again |
| `/api/admin/organizations/[id]/payments` | POST | Record a manual payment and extend the paid period |
| `/api/admin/organizations/[id]/export` | POST | Queue a data export |
| `/api/admin/organizations/[id]/delete` | POST | Schedule deletion; needs the slug typed in to confirm |
| `/api/admin/plans`, `/api/admin/plans/[id]` | GET, PATCH | Plans |
| `/api/admin/payments`, `/api/admin/audit`, `/api/admin/system` | GET | Lists |

**Creating an organization, step by step** (`POST /api/admin/organizations`)

1. Check the slug is free and the owner email is not already a user. One email can belong to only one organization, so an existing email is refused with a clear message.
2. Call Supabase's admin "invite user by email" with the owner's email and a return address of `/auth/callback?next=/reset-password`. The callback already accepts invite links (`src/lib/auth/callback.ts`). The invite email template in Supabase must use the token-hash link form described in `docs/auth-emails.md`, because the invite is opened in a different browser from the one that sent it.
3. The existing database trigger `handle_new_user` creates the organization and the owner's profile.
4. **Confirm the organization row exists.** The trigger catches its own errors and only logs a warning (checked in `017_account_sharing.sql`), so the user can exist without an organization. If the row is missing, delete the user again and report failure.
5. Set name, slug, plan, `status = 'created'`, `created_by_admin`. Create the `account_usage` row.
6. Write the audit row. Show the admin the result and a "resend email" button.

The organization moves from `created` to `trial` the first time the owner logs in, so the trial clock does not run while the email sits unread.

**Audit log.** One row per admin action: who, what (`org.create`, `org.suspend`, `plan.change`, `payment.record`, …), which organization, before and after values in `details`, IP address, time. The row is written in the same request as the action; if the audit insert fails, the action is reported as failed. Rows cannot be edited or deleted, even by the server.

**Support access.** Not built at launch. If a customer needs you to look at their data, the simplest safe way is for them to invite a support email as a `viewer` from their own Members screen and remove it afterwards. That uses existing code and leaves a visible trace on their side.

### 14.6 Organization lifecycle

```mermaid
stateDiagram-v2
  [*] --> created: You create it in /admin
  [*] --> pending: Someone signs up alone
  created --> trial: Owner sets password and logs in
  pending --> trial: You activate it
  pending --> deleted: Unused for 14 days
  trial --> active: First payment
  trial --> suspended: Trial ended, no payment
  active --> past_due: Payment failed or period ended unpaid
  past_due --> active: Payment received
  past_due --> suspended: Grace period over
  active --> suspended: You suspend for policy breach
  suspended --> active: Payment received or you reactivate
  active --> cancelled: Customer cancels, at period end
  suspended --> cancelled: 30 days suspended
  cancelled --> active: Customer returns and pays
  cancelled --> deleted: 30 days after cancelling
  deleted --> [*]
```

`deleted` is not a stored status: the organization row is gone. A line in the audit log and the invoices remain.

**What works in each state**

| | created | pending | trial | active | past_due | suspended | cancelled |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Log in | Owner, by setup email | Yes | Yes | Yes | Yes | Yes | Owner only |
| What they see | Password screen | "Waiting for activation" page | Dashboard, trial banner | Dashboard | Dashboard, payment banner | Dashboard read-only, "pay to continue" | Export and "reactivate" page only |
| Read existing data | – | – | Yes | Yes | Yes | Yes | By export |
| Create or edit contacts, deals, notes | – | No | Yes | Yes | Yes | No | No |
| Send messages from inbox or API | – | No | Yes | Yes | Yes | No | No |
| Broadcasts | – | No | Yes, 100 recipients in total | Yes, plan limit | Yes | No | No |
| Automations, flows, AI replies run | – | No | Yes | Yes | Yes | No | No |
| Incoming WhatsApp messages | – | – | Stored, processed | Stored, processed | Stored, processed | **Stored, not answered** | Not stored |
| Connect or change WhatsApp number | – | No | Yes | Yes | Yes | No | No |
| Public API | – | No | If plan allows | If plan allows | If plan allows | Refused with 403 | Refused |
| Outgoing webhooks to their systems | – | No | Yes | Yes | Yes | No | No |
| Invite and remove team members | – | No (can accept an invite to another organization) | Yes | Yes | Yes | Remove only | No |
| Pay, see invoices | – | – | Yes | Yes | Yes | Yes | Yes |
| Export data | – | – | Yes | Yes | Yes | Yes | Yes |

**Who moves it and when**

| From → to | Trigger | Done by |
| --- | --- | --- |
| – → `created` | You submit the new-organization form | `/api/admin/organizations` |
| – → `pending` | Someone signs up without being created by you (needed so team invites work, see 4.5) | Database default |
| `created` → `trial` | Owner's first successful login; `trial_ends_at` = now + 14 days | App, on first dashboard load |
| `pending` → `trial` | You press Activate | Admin API |
| `pending` → deleted | Still `pending`, no members joined, 14 days old (*estimate*) | Worker, nightly |
| `trial` → `active` | First payment recorded | Razorpay webhook or manual payment |
| `trial` → `suspended` | `trial_ends_at` passed | Worker, nightly |
| `active` → `past_due` | Razorpay reports a failed charge, **or** a manual customer's `current_period_end` passes. `grace_ends_at` = now + 7 days. | Razorpay webhook; worker, nightly |
| `past_due` → `active` | Payment received | Razorpay webhook or manual payment |
| `past_due` → `suspended` | `grace_ends_at` passed | Worker, nightly |
| any → `suspended` | You suspend for a policy breach (spam) | Admin API, immediate |
| `suspended` → `active` | Payment, or you reactivate | Webhook or admin API |
| `active` → `cancelled` | Customer cancels; takes effect at `current_period_end` | Billing route, then worker |
| `suspended` → `cancelled` | 30 days suspended | Worker, nightly |
| `cancelled` → deleted | `delete_after` (30 days later) passed, or the customer asks for immediate deletion | Worker |

The customer gets an email 3 days before a trial ends, when a payment fails, 2 days before suspension, on suspension, and 7 days before deletion.

**How "read-only" is enforced** (this is the plan's rule 4.4 made concrete)

| Place | Change | File |
| --- | --- | --- |
| Database, all browser writes | `is_account_member(account, role)` is the function every write policy calls with role `agent` or `admin`. Change it so that when the role asked for is above `viewer`, the organization must also be in `trial`, `active` or `past_due`. Reads (role `viewer`) are untouched. One function change makes a suspended organization read-only in the database. | Migration 077 |
| Database, file uploads | Storage policies read `profiles` directly and do not call that function. Add the same status condition to the insert policies for `chat-media` and `flow-media`. | Migration 077 |
| Dashboard server routes | `getCurrentAccount()` also loads `status` and plan. New helper `requireWritableAccount()` is used by every route that sends or changes something. | `src/lib/auth/account.ts` |
| Public API | `requireApiKey()` refuses when the organization is not writable or the plan has no API access. | `src/lib/auth/api-context.ts` |
| Webhook | After storing the incoming message, skip flows, automations, AI and outgoing webhooks if the organization is suspended. If cancelled, drop the event. | `src/app/api/whatsapp/webhook/route.ts` |
| Worker | The claim function only hands out jobs whose organization is writable. Automation waits and broadcasts of a suspended organization simply wait. | Migration 090 |

Before relying on the first row, list every write policy and confirm each one calls `is_account_member` with a role. The CI check in 14.2 does exactly that.

**Deleting an organization**

1. Remove the WhatsApp token and try to unsubscribe the customer's WhatsApp account from the Meta app.
2. Cancel any Razorpay subscription.
3. Delete files under `account-<id>/` in `chat-media` and `flow-media`, and members' avatars.
4. Delete the `accounts` row. Most tables reference it with cascading delete (checked in `017_account_sharing.sql`), so their rows go with it. Invoices and payments stay, with the organization link emptied.
5. Delete the members' login users. This must come **after** step 4, because `accounts.owner_user_id` blocks deleting the owner while the organization exists.
6. Write the audit row. Backups still contain the data until they expire; say so in the privacy policy.

### 14.7 Plans and limits

Prices and limits are those in section 6.3. A `trial` plan row holds the trial's limits (100 broadcast recipients in total).

The effective limit for an organization is `limit_overrides` if it has that key, otherwise the plan's value. One SQL function, `account_limit(account_id, key)`, answers this everywhere.

A **race** is two requests arriving at the same moment, both seeing "one slot left" and both taking it. Counting first and inserting second is not safe. Every limit below uses a single database statement that checks and takes the slot together, or a lock.

| Limit | What is counted | Where it is enforced | How a race is prevented |
| --- | --- | --- | --- |
| Contacts | `account_usage.contacts_count`, kept exact by triggers on `contacts` (add on insert, subtract on delete) | A trigger on `contacts` that fires once per statement, for browser users. Server routes that create contacts (`/api/v1/contacts`, CSV import) call the same check. **The WhatsApp webhook is exempt**: a new person messaging the business is always stored, and the organization sees an "over limit, upgrade" banner instead of losing a customer message. | One statement: `UPDATE account_usage SET contacts_count = contacts_count + n WHERE account_id = … AND contacts_count + n <= limit`. If no row is updated, the insert is rejected. The row lock makes simultaneous inserts wait in line. A 5,000-row import is one check, not 5,000. |
| Users | `account_usage.members_count` = profiles in the organization | A trigger on `profiles` when `account_id` is set or changed. This covers `redeem_invitation` and every other path, because triggers fire inside those functions too. The invite screen also warns early. | Same conditional update on the organization's usage row. |
| Active automations plus flows | `account_usage.active_automations_count` = automations with `is_active` plus flows with status `active` | Triggers on `automations` and `flows` when a row becomes active | Same conditional update. |
| Broadcast recipients per month | `usage_counters` row with metric `broadcast_recipients` for the calendar month in Indian time | New function `reserve_broadcast_quota(account_id, n)`, called by the server when a broadcast is created (dashboard and `/api/v1/broadcasts`). Until broadcasts move to the worker (14.10), it is also called per batch in `/api/whatsapp/broadcast`, because that route sends to any numbers it is given and writes nothing to the database (checked in the route). | One statement: insert the month's row or add `n` to it, `WHERE value + n <= limit`, returning the new value. No row back means refused. Recipients that never reached Meta are given back when the broadcast finishes. |
| Media storage | `account_usage.storage_bytes`, summed nightly by the worker from the storage file list for `account-<id>/` | The storage insert policies and the media upload route refuse new uploads when over the limit. Incoming customer media is still stored. | Not exact: the figure is up to a day old, so a customer can overshoot for a day. Acceptable for storage. |
| API and webhooks | `plans.api_access` | `requireApiKey()` and the key-creation route | Not a counter |
| Trial end, suspension | `accounts.status` | 14.6 | Not a counter |

Rules for a good customer experience:

- A refused action returns a specific error code (`plan_limit_contacts`, `plan_limit_users`, …) so the screen can say "You have reached 2,000 contacts on Starter. Upgrade to add more."
- Show usage bars in Settings → Billing, and warn at 80%.
- **Downgrades never delete data.** If a customer drops to a smaller plan while over its limits, existing rows stay, new ones are refused, and extra automations keep running until switched off. Tell them which limits they exceed.
- Limits are never checked only in the browser. The browser writes straight to the database, so a hidden button stops nobody.

Per-minute rate limits (60 sends per user, 120 API calls per key, and so on) are a different thing. They exist today in `src/lib/rate-limit.ts` and live in the app's memory. That is correct while there is one app container. See 14.11 for when to move them.

### 14.8 Billing

**Recurring payments with Razorpay Subscriptions**

Set-up, once: create one Razorpay plan per price (three plans × monthly and yearly) and store their IDs in `plans`. The amounts in section 6.3 are before GST, so the Razorpay amount is the price plus 18% (for example ₹999 + ₹179.82 = ₹1,178.82). Create a webhook in Razorpay pointing at `/api/billing/razorpay/webhook` and keep its secret in the server environment.

```mermaid
sequenceDiagram
  participant O as Owner browser
  participant A as App
  participant R as Razorpay
  participant D as Database
  O->>A: Choose plan in Settings, Billing
  A->>R: Create subscription with plan and organization ID in notes
  R-->>A: Subscription ID
  A->>D: Save subscription, status created
  A-->>O: Open Razorpay checkout
  O->>R: Approve card or UPI mandate, first payment
  R-->>O: Success screen
  O->>A: Report back, show "confirming"
  R->>A: Webhook subscription.activated and subscription.charged
  A->>A: Check signature on raw body
  A->>D: Insert billing_events row, stop if already there
  A->>R: Fetch the subscription's current state
  A->>D: Update subscription, insert payment and invoice, set organization active
  A-->>R: 200
  Note over R,A: Every month Razorpay charges and calls the webhook again
```

Rules for the webhook route (`src/app/api/billing/razorpay/webhook/route.ts`, new):

- Read the **raw** body and check the `X-Razorpay-Signature` header: it is an HMAC-SHA256 of the body using the webhook secret. Reject otherwise. The WhatsApp webhook already does the same kind of check and can be copied (`src/lib/whatsapp/webhook-signature.ts`, `webhook-body.ts`).
- Razorpay may deliver the same event more than once and sends a unique `x-razorpay-event-id` header. Insert it as the primary key of `billing_events`; if it is already there, answer 200 and stop.
- Razorpay's documentation does not promise the order of events. So do not act on the event's own content. **Fetch the subscription from Razorpay and write what it says now.** Running this twice or out of order gives the same result.
- Never mark an organization paid because the browser said so. Only the webhook, the nightly reconcile job, or a platform admin may.

| Razorpay event | What we do |
| --- | --- |
| `subscription.authenticated` | Save the mandate; nothing else |
| `subscription.activated`, `subscription.charged` | Insert `payments` row and `invoices` row; set `current_period_end`; organization → `active`; clear `grace_ends_at` |
| `subscription.pending` (a charge failed; sent again on each failed retry) | Organization → `past_due`. Set `grace_ends_at` to 7 days ahead **only if it is empty**, so repeats do not extend it. Email the owner a link to update the payment method. |
| `subscription.halted` (Razorpay has stopped retrying) | Keep `past_due` until `grace_ends_at`, then the worker suspends. Email the owner. |
| `subscription.cancelled`, `subscription.completed` | Mark the subscription ended; organization stays `active` until `current_period_end`, then → `cancelled` |
| `subscription.paused`, `subscription.resumed`, `subscription.updated` | Record only |

**Retries.** Razorpay retries failed charges itself; its documentation does not state how many times or for how long, so our grace period does not depend on it: 7 days from the first failure, then suspension. A nightly worker job fetches every non-ended subscription from Razorpay and corrects any difference, which covers a webhook that never arrived.

**Changing plan.** Simplest safe version at launch: an upgrade cancels the old subscription at period end and starts a new one now; you credit the unused days by hand if asked. Automatic proration (charging the exact difference) can come later.

**GST invoices.** *Have an accountant confirm this section before the first invoice.*

- One invoice per successful payment, created by our own code so that the numbering and layout are under your control.
- The number comes from `invoice_sequences`, one series per financial year (April to March), for example `FG/26-27/000123`. It is taken inside a locked transaction so two payments cannot get the same number and none is skipped.
- The invoice stores a copy of: your name, address and GSTIN; the buyer's name, address, state and GSTIN if they gave one; description and the service code your accountant specifies; taxable amount; tax split (CGST plus SGST when the buyer is in your state, IGST otherwise) at 18%; total.
- Invoices are never edited. A mistake is fixed with a credit note and a new invoice.
- Customers download invoices from Settings → Billing as a printable page; no PDF software is needed at first.
- A refund or cancelled invoice needs a credit note. Build that when the first one is needed, and do it by hand with your accountant until then.

**Manual payment (for customers who will not set up autopay)**

1. The customer pays by bank transfer, UPI or a payment link.
2. In `/admin/organizations/[id]` you press "Record payment": amount, date, method, bank reference number, period covered.
3. The server inserts a `payments` row with provider `manual`, creates the invoice exactly as above, sets `current_period_end`, sets the organization `active`, and writes the audit row.
4. The worker emails a reminder 7 days and 1 day before `current_period_end`. On that date the organization becomes `past_due`; 7 days later, `suspended`. Recording the next payment restores it.

Manual payment is chasing work. Recommendation: allow it for **yearly** payment on any plan and for monthly only as an exception you choose.

### 14.9 WhatsApp

**Now: manual connection** (works today, no new code needed for a pilot)

There are two ways, both described in `docs/multi-waba.md`:

| Way | How | Trade-off |
| --- | --- | --- |
| **Your Meta app, customer's WhatsApp account** (recommended for pilots) | The customer's business gives your Meta app access to their WhatsApp account and creates a system-user token. You or they enter Phone Number ID, WhatsApp Business Account ID, token and PIN in Settings → WhatsApp. The app verifies the number, registers it and subscribes the account to your app. | One app secret, one webhook address, nothing to restart. Needs a screen-share with each customer. |
| Customer's own Meta app | The customer creates their own Meta app. You add its secret to `META_APP_SECRET` (comma-separated list) and restart. | You hold customers' app secrets in your server settings and restart for each new customer. Avoid unless the first way is impossible. |

Either way, set `META_API_VERSION` to a current version before the first customer. The code falls back to `v21.0` (`src/lib/whatsapp/meta-version.ts`), which `architecture.md` records as expiring on 21 January 2027.

**Later: Embedded Signup** (after Meta approves you as a Tech Provider, section 5)

The customer clicks "Connect WhatsApp", a Meta window opens, they log in and pick or create their WhatsApp account and number. Meta returns a short-lived code to the page. Then, per Meta's Tech Provider guide:

1. The browser posts the code, WhatsApp account ID and phone number ID to a new route, `/api/whatsapp/embedded-signup/complete` (organization admin only).
2. The server exchanges the code for the customer's **business token** using your app ID and app secret. Do this at once; Meta does not publish how long the code lasts.
3. The server subscribes your app to the customer's WhatsApp account (`POST /<WABA_ID>/subscribed_apps`).
4. The server registers the phone number with a six-digit PIN (`POST /<PHONE_NUMBER_ID>/register`).
5. The server saves the row in `whatsapp_config` with `connection_method = 'embedded_signup'`, token encrypted.
6. The customer must still add a payment method in WhatsApp Manager. Show this as a checklist step, because without it Meta's guide says they are not fully onboarded.

Steps 3 to 5 already exist inside `src/app/api/whatsapp/config/route.ts`; the new route reuses them with a token obtained in step 2 instead of a pasted one.

**Webhook routing**

- One address for everyone. Meta signs each delivery; the app verifies the signature against `META_APP_SECRET`, then finds the organization by `phone_number_id`, which is unique across organizations (migration 013). With several app secrets it also confirms the signing app is the one behind that organization's token (`src/lib/whatsapp/app-binding.ts`). This exists and is sound.
- **Change 1, durability.** Today the app answers Meta, then processes the event in memory (`after()`). A crash at that moment loses the message. New order: verify signature → insert the raw event into `webhook_inbox` → answer 200 → process at once as today → mark the row `done`. The worker retries rows still `received` after one minute (*estimate*). Storing a message twice is already prevented by the unique message ID. One honest limit: if the crash happens after the message was stored but before automations ran, the retry sees the message as already stored and does not run them. The message is safe; the automatic reply for that one message is not sent.
- **Change 2, handshake.** When Meta first checks the webhook address, the app decrypts **every** organization's verify token and accepts a match with any of them (checked in the `GET` handler). With hundreds of organizations that is slow, and it means any customer's token validates your shared address. Add one server setting, `META_WEBHOOK_VERIFY_TOKEN`, checked first; keep the per-organization tokens only for customers on their own Meta app.
- **Change 3, status.** Apply the suspended and cancelled rules from 14.6.
- **Change 4, visibility.** Count events whose phone number matches no organization and show them in `/admin/system`. They usually mean a half-finished connection.

**Token storage**

Already in place and kept as is: tokens are encrypted with AES-256-GCM using `ENCRYPTION_KEY` (`src/lib/whatsapp/encryption.ts`); browsers cannot read the columns (migration 074); keys can be rotated with `npm run secrets:reencrypt` (`docs/encryption-key-rotation.md`).

Add:

- **Back up `ENCRYPTION_KEY` outside the server** (password manager plus a printed copy). If it is lost, every customer's WhatsApp connection, AI key and webhook secret becomes unreadable and all must reconnect.
- A nightly worker job calls Meta with each stored token and records `token_status`. A broken connection then shows in `/admin` and in the customer's dashboard before they notice missing messages. Meta's guide does not say whether business tokens expire, so check rather than assume.

### 14.10 Background work

**Today** (checked in the code)

| Work | How it runs now | Weakness |
| --- | --- | --- |
| Incoming message processing | In the web process after answering Meta (`after()` in the webhook route) | Lost on crash |
| Dashboard broadcast | The **browser** loops over recipients, 10 per call, 1 second apart (`src/hooks/use-broadcast-sending.ts`). A server-side Resume handles up to 1,000 per press. | Stops when the tab closes |
| API broadcast | In the web process after the reply, one by one, at most 1,000 recipients (`src/lib/whatsapp/broadcast-core.ts`) | Lost on restart; no resume from the API |
| Automation waits | An outside scheduler must call `/api/automations/cron`; 50 per call, shared fairly between organizations by `claimable_automation_executions` (migration 071) | Nothing in the repository runs the scheduler |
| Flow timeouts | An outside scheduler must call `/api/flows/cron` | Same |
| Scheduled broadcasts | A `scheduled` status exists; nothing launches it | Not working |
| Outgoing webhooks to customers | Sent once, 5-second timeout, no retry (`src/lib/webhooks/deliver.ts`) | A short outage at the customer loses events |

**Design: a job table in Postgres and one worker**

Why not Redis and a queue library: the expected load is small. Section 7.1 assumes about 10,000 messages per customer per month; at 500 customers that is 5 million a month, about 2 per second on average (*estimate*). A Postgres table handles this easily, it is backed up with everything else, and there is nothing extra to run or pay for.

```mermaid
flowchart LR
  subgraph Producers
    W["Webhook route"]
    B["Create broadcast route"]
    E["Engines: wait steps"]
    T["Worker timers"]
  end
  Q[("jobs table")]
  C["claim_jobs function<br/>one turn per organization"]
  subgraph Worker["Worker container"]
    L["Loop: every 2 seconds"]
    H["Handlers"]
  end
  M["Meta API"]
  W --> Q
  B --> Q
  E --> Q
  T --> Q
  L --> C
  C --> Q
  C --> H
  H --> M
  H -->|done, retry later, or dead| Q
```

- **The worker is the same Docker image** started as a second container with `WORKER=1` and no public port. A new file `src/instrumentation.ts` (Next.js runs its `register()` function once when the server starts) begins the loop only when `WORKER=1`. This way the worker uses exactly the same engine code as the app, with no second build. The web container runs with `WORKER=0`.
- **Claiming work.** The app has no direct Postgres connection, only the Supabase client, so claiming is a database function, `claim_jobs(worker_id, max_jobs)`, in the same style as the existing `claimable_automation_executions`. It picks `ready` jobs whose time has come using `FOR UPDATE SKIP LOCKED` (a Postgres feature that lets two workers pick different rows without waiting for each other), marks them `running` and sets `locked_until` a few minutes ahead.
- **Crash safety.** A job whose `locked_until` has passed is treated as abandoned and becomes `ready` again. Each failure adds to `attempts` and waits longer before the next try (1 minute, 5, 30; *estimate*). After `max_attempts` the job is `dead` and shows in `/admin/system`.
- **Stopping cleanly.** On shutdown the worker stops claiming and finishes the job in hand. Next.js completes in-flight requests and `after()` work when it receives the stop signal, so give both containers a 60-second stop period in Compose.

**Fairness between organizations**

- `claim_jobs` ranks waiting jobs **per organization** and takes each organization's first job before anyone's second (the same ranking trick as migration 071). A customer who queues 100,000 recipients cannot delay another customer's 50.
- At most **one broadcast job per organization runs at a time**. This is also what keeps one WhatsApp number at a steady sending pace.
- A broadcast is not one giant job. It is a small job that sends the next **50 recipients** (*estimate*), then puts itself back in the queue. Between two chunks of a big broadcast, every other organization gets a turn.
- Urgent work goes first: jobs have a priority, and incoming-message retries and automation steps outrank broadcast chunks.
- Only organizations in a writable state are served (14.6).

**Job kinds**

| Kind | Created by | Does | Notes |
| --- | --- | --- | --- |
| `broadcast.chunk` | New server route that creates a broadcast (replacing the browser's direct inserts) and `/api/v1/broadcasts` | Sends the next 50 pending recipients using the existing planner in `src/lib/whatsapp/broadcast-resume.ts`, then re-queues itself or marks the broadcast finished and returns unused quota | Each recipient is marked "sending" before the call to Meta. If the worker dies mid-send, that recipient is **not** resent automatically; it is shown as "unknown, check and retry". A missed marketing message is better than a duplicate the customer pays Meta for twice. |
| `broadcast.start` | The same route when a send time is chosen | Starts the broadcast at that time | Makes the existing `scheduled` status real |
| `webhook_inbox.retry` | Worker timer, every minute | Re-processes events still `received` | |
| `outbound_webhook.deliver` | `src/lib/webhooks/deliver.ts` on first failure | Retries a customer's webhook with growing waits | The existing rule of disabling an endpoint after 15 failures in a row stays |
| Automation waits | Worker timer, every 15 seconds | Calls the same functions `/api/automations/cron` calls today | No new job rows: `automation_pending_executions` already is a queue. The two cron URLs stay for manual use but need no outside scheduler any more. |
| Flow timeouts | Worker timer, every minute | Calls what `/api/flows/cron` calls | |
| `lifecycle.nightly` | Worker timer | Trial endings, grace endings, suspensions, deletions, reminder emails (14.6) | |
| `billing.reconcile` | Worker timer, nightly | Compares subscriptions with Razorpay | |
| `usage.storage_scan` | Worker timer, nightly | Sums file sizes per organization | |
| `whatsapp.token_check` | Worker timer, nightly | Tests each stored token | |
| `media.retention` | Worker timer, nightly | Deletes media older than the plan's retention period | Only after you decide the periods (14.14) |
| `account.export`, `account.delete` | Admin or owner request | Builds the export file; performs deletion | |

### 14.11 Deployment

**Smallest safe setup at launch**

| Part | Choice | Why |
| --- | --- | --- |
| Database, login, files, live updates | One Supabase Cloud project in Mumbai on the Pro plan (the decision in section 13) | You do not operate a database |
| Server | One virtual server, 4 GB memory (section 7.1), running Docker Compose with three containers: `caddy`, `app`, `worker` | One machine to look after |
| Staging | A second, separate Supabase project and the same Compose file on a small server or your own computer, with a test WhatsApp number | A release is never first tried on customers |
| Email | An SMTP service connected in Supabase Auth settings, with your domain's sender records set up | Invite and reset emails must arrive |
| DNS | `app.yourdomain.com` → the server | |

Compose changes (`docker-compose.yml`): add a `caddy` service that owns ports 80 and 443 and forwards to `app:3000`; stop publishing the app's port to the internet; add a `worker` service with the same image and `WORKER=1`; give `app` and `worker` a 60-second stop period; set `TRUSTED_CLIENT_IP_HEADER` so rate limits see the real visitor address behind Caddy.

**Secrets**

| Secret | Where it lives | If lost or leaked |
| --- | --- | --- |
| `SUPABASE_SERVICE_ROLE_KEY` | Server `.env.local` only, file readable by one user | Leak = all customers' data. Rotate in Supabase at once. |
| `ENCRYPTION_KEY` (and `ENCRYPTION_KEYS`) | Server, **plus an offline copy** | Loss = every stored token unreadable. Leak = rotate with the existing script. |
| `META_APP_SECRET`, `META_APP_ID`, `META_WEBHOOK_VERIFY_TOKEN` | Server | Rotate in Meta, using the comma-separated overlap described in `docs/multi-waba.md` |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Server | Rotate in Razorpay |
| `AUTOMATION_CRON_SECRET` | Server | Rotate |
| Supabase database password and dashboard login | Password manager, two-factor on | |

Never put secrets in Docker build arguments (the `Dockerfile` already keeps them out), in git, or in screenshots. Turn on two-factor for Supabase, Meta, Razorpay, the server provider, the DNS provider and GitHub: each of those accounts can reach all customers.

**Backups and restore**

| What | How | How often |
| --- | --- | --- |
| Database | Supabase's own daily backups (check the retention your plan gives), **plus** your own `pg_dump` to off-site storage, encrypted | Daily automatic; your own copy weekly at launch, daily from 20 customers |
| Media files | Copy the three storage buckets to off-site storage. Database backups do not include file contents. | Nightly |
| `.env.local` and `ENCRYPTION_KEY` | Offline copy | On every change |
| Settings that live in dashboards (Supabase Auth addresses and email templates, Meta webhook settings, Razorpay plans and webhook, DNS) | A written page in `docs/` | On every change |

**Restore drill, before the first paying customer and every three months:** create an empty Supabase project, restore the latest dump, point a staging app at it with the real `ENCRYPTION_KEY`, log in as a test organization and confirm that contacts load and the WhatsApp token decrypts. Keep staging's webhook and worker switched off during the drill so nothing is sent to real people. Write down how long it took: that is your real recovery time.

Turn on Supabase's point-in-time recovery (restore to any minute) when losing up to a day of messages would hurt more than its monthly price. *Suggested trigger:* 20 paying customers.

**Monitoring**

| Watch | How | Alert when |
| --- | --- | --- |
| Is it up | Outside uptime monitor on `/api/health` every minute | 2 failures in a row |
| Is the worker alive | Worker writes a heartbeat row each loop; `/api/health` reports it | No heartbeat for 2 minutes |
| Queue | Oldest `ready` job age, count of `dead` jobs, shown in `/admin/system` | Oldest ready job over 5 minutes; any dead job |
| Incoming messages | `webhook_inbox` rows still `received` or `failed` | Any older than 5 minutes |
| Errors | Container logs kept with rotation; a daily count of error lines emailed to you. Add an error-tracking service when reading logs becomes a chore. | Sudden rise |
| Server | Provider's CPU, memory and disk graphs | Disk over 80%, memory over 85% |
| Database | Supabase's usage page: CPU, connections, disk, Realtime connections | Any above 70% of the plan |
| Money | `/admin`: failed payments, trials ending | Daily glance |
| Certificates and domain | Uptime monitor's certificate check; calendar reminder for domain renewal | 14 days before expiry |

Logs can contain phone numbers. Keep them on the server, readable only by you, and delete after 30 days.

**Releases**

Section 10 already gives the order. Additions for this architecture:

- `app` and `worker` are one image and are always released together.
- `docker compose up -d --build` restarts the app, so there are a few seconds of downtime. The webhook code's own comments note that Meta retries deliveries it gets no answer for, and anything accepted before the stop is finished thanks to the stop period. Confirm on staging that a message sent during a restart still arrives. Release outside business hours.
- A migration must work with both the old and the new app (add first, remove later), because the old app is still running while the migration is applied.
- After each release: `/api/health` is green, log in, send one test message, receive one, confirm the worker heartbeat.
- Next.js 16 has renamed `middleware.ts` to `proxy.ts` and marks the old name as deprecated. The app still uses `src/middleware.ts`. Rename it during work package 1 so a future upgrade does not break login redirects.

**Scaling steps and their triggers**

| Step | Do it when | What it involves | Extra cost |
| --- | --- | --- | --- |
| 1. Bigger server | CPU above 70% for long periods, or pages feel slow, on the launch server | Resize; no code change | Next server size |
| 2. Second worker | Oldest ready job is regularly older than 1 minute | Start another `worker` container. Safe by design: `SKIP LOCKED` stops two workers taking the same job. | ₹0 on the same server |
| 3. Bigger database | Supabase shows CPU or memory pressure, or connection limits | Upgrade Supabase compute | See section 7.1 |
| 4. Media retention | Storage cost becomes a visible line in the bill | Switch on `media.retention` | Saves money |
| 5. Second app server | You need releases without downtime, or one server is not enough after step 1 | A load balancer and a second server. **Before this**, move per-minute rate limits out of memory into a Postgres function, because memory is not shared between servers. Move `worker` to its own server. | A second server and a load balancer |
| 6. Redis | A Postgres rate-limit function or the job table becomes a measured bottleneck | Only then | See section 7.1 |
| 7. Dedicated installation | A large customer requires its own server and pays for it | Same code, separate Supabase project and server | Charged to that customer |

No load test has been run. Before 100 customers, simulate a few hundred organizations sending and receiving, and correct these triggers with real numbers.

### 14.12 Security and privacy

Threats that exist **because** many customers share one system, and the control for each.

| # | Threat | Control | Status |
| --- | --- | --- | --- |
| 1 | A user reads or changes another organization's rows through the database API | RLS on every table; the two-organization tests in 14.2 on every pull request | Exists; tests to extend |
| 2 | Server code using the service role forgets the organization filter | One shared client module; a helper that always takes an organization ID; the allow-list test; second review of the files listed in 14.2 | New |
| 3 | A new table is created without RLS and is open to every customer, because of the default permissions in migration 064 | Rule: RLS on and permissions removed in the same migration; CI check fails otherwise | New |
| 4 | A customer changes their own `status` or `plan_id` | Extended guard trigger; test | New |
| 5 | A customer moves themselves into another organization or raises their role | Trigger on `profiles` | Exists (migration 034) |
| 6 | Your platform admin login is stolen | Separate email, compulsory two-factor, `aal2` checked on every request, optional IP restriction, no customer-content screens, audit log that cannot be edited | New |
| 7 | Someone sends fake webhook events or sends another organization's phone number ID | Meta signature on the raw body; unique phone number ID; app-to-token binding with several apps | Exists |
| 8 | Fake "payment succeeded" | Razorpay signature on the raw body; event ID stored once; state fetched from Razorpay; the browser is never trusted | New |
| 9 | One customer's heavy use slows everyone (noisy neighbour) | Per-organization turns in the queue; one broadcast job per organization; per-minute limits; plan limits; database statement time-outs | Partly exists |
| 10 | One customer spams and Meta acts against the number, or against your app if many do | Opt-out handling (STOP keyword, `contacts.opted_out_at`), broadcast limits, a trial cap of 100 recipients, acceptable-use terms, immediate suspend button | New |
| 11 | A script injected into the shared site runs in every customer's session, since all share one address | Enforce the content security policy. Today `next.config.ts` sends it in **report-only** mode, which records problems but blocks nothing. Fix reported problems, then enforce. | To do |
| 12 | A leaked link to a media file | Private buckets; links signed for 15 minutes for people and 24 hours for Meta | Exists |
| 13 | A leaked API key | Keys stored hashed, scoped, revocable, limited per minute; add plan gate and "last used" review | Mostly exists |
| 14 | Customer-supplied addresses (webhook targets, AI provider URL) used to reach your internal network | Private and reserved addresses refused; connection pinned to the checked address | Exists |
| 15 | Invite links pointing to an attacker's site through a fake `Host` header | Set `NEXT_PUBLIC_SITE_URL` and `ALLOWED_INVITE_HOSTS` | Configure |
| 16 | Stolen database copy reveals WhatsApp tokens | Tokens encrypted with a key that is not in the database | Exists |
| 17 | A backup or log leaks every customer at once | Encrypt off-site backups; restrict access to you; 30-day log retention | New |
| 18 | The webhook handshake accepts any customer's verify token | Platform verify token (14.9) | New |
| 19 | A removed team member keeps access through keys or webhooks they made | Cleanup on membership change | Exists (migration 073) |
| 20 | Mass fake sign-ups, since the sign-up call is public | Self-created organizations are `pending` and can write nothing; nightly clean-up; turn on CAPTCHA in Supabase Auth if abused | New |

**Privacy** (a checklist, not legal advice; see section 11)

- You are a **processor** of your customers' contact data: they decide why it is collected, you store and handle it for them. Say this in the terms and the data processing agreement.
- You do not read customer conversations. The admin dashboard cannot show them. Direct database access exists for you as the operator; use it only to fix a reported problem, and note it in the audit log by hand.
- Data location: Supabase Mumbai region. Message content also passes through Meta, and through an AI provider if the customer switches AI on with their own key. List these in the privacy policy.
- Export: an owner can request a full export at any time, including while suspended.
- Deletion: on request or 30 days after cancellation, with the steps in 14.6. Backups expire on their own schedule; state the period.
- Keep invoices and the audit log for the period your accountant specifies, even after deletion.
- Decide a media retention period per plan and publish it (14.14).

### 14.13 Build order

Ordered so that a pilot customer can pay you (by manual payment) after work package 6. Sizes: S is up to 2 days, M is 3 to 6 days, L is 1 to 3 weeks, for one developer (*estimates*).

| # | Work package | Size | Files to change or add | Migration | Tests | Done when |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | **Paperwork** (start today, runs alongside) | – | – | – | – | Company, GST, domain, Meta business verification submitted, privacy policy and terms drafted (section 9, phase 0) |
| 1 | **Safety baseline** | M | Add `src/lib/supabase/admin.ts` (one service-role client) and point the five existing copies at it. Rename `src/middleware.ts` to `src/proxy.ts`. Set `META_API_VERSION`, `NEXT_PUBLIC_SITE_URL`, `ALLOWED_INVITE_HOSTS` in `.env.example` and the server. | None | New `supabase/ci/rls-coverage-checks.sql`; extend `supabase/ci/tenant-write-checks.sql` to every table; new Vitest "service-role allow-list" and two-organization route tests | All isolation tests run in CI and pass; no test, no merge |
| 2 | **Status, plans and read-only mode** | M | `src/lib/auth/account.ts` (load status and plan; `requireWritableAccount`), `src/lib/auth/api-context.ts`, `src/app/api/whatsapp/webhook/route.ts`, every sending route under `src/app/api/whatsapp/` and `src/app/api/v1/`, `src/app/(dashboard)/dashboard-shell.tsx` (banners, waiting page), `src/hooks/use-auth.tsx`, `src/types/index.ts` | `077_account_state.sql`: enum, `plans` with the four rows, new `accounts` columns, existing rows set `active`, guard trigger extended, `is_account_member` write gate, storage insert policies | SQL: owner cannot change status or plan; suspended organization cannot insert a contact or upload a file but can read. Vitest: send and API routes refuse when suspended; webhook stores but does not reply. | Setting an organization to `suspended` in SQL makes it read-only everywhere, and setting it back restores it |
| 3 | **Platform admin** | L | New `src/lib/auth/platform-admin.ts`, `src/lib/admin/audit.ts`, pages under `src/app/admin/`, routes under `src/app/api/admin/`. Add `/admin` handling to the proxy file and its test. | `081_platform_admin.sql`: `platform_admins`, `platform_audit_log` with the no-edit trigger | Non-admin gets 404; admin without two-factor is sent to `/admin/mfa`; creating an organization produces user, organization, profile and audit row; creation is undone if the trigger failed; an existing email is refused | You create a customer, they receive the email, set a password and log in, and you can suspend them, all without opening the database |
| 4 | **Limits** | M | `src/lib/billing/limits.ts` (error codes to messages), contact form and CSV import (`src/components/contacts/`), `src/app/api/v1/contacts/route.ts`, `src/app/api/whatsapp/broadcast/route.ts`, `src/lib/whatsapp/broadcast-core.ts`, `src/app/api/account/invitations/route.ts`, `src/app/api/account/api-keys/route.ts`, new usage panel under `src/components/settings/` | `084_plan_limits.sql`: `account_usage` filled for existing organizations, `usage_counters`, `account_limit()`, the triggers, `reserve_broadcast_quota()` | SQL race test: two sessions each insert the last allowed contact, exactly one succeeds. Same for the last seat and the last broadcast recipients. Vitest: each refusal carries its error code. | Every limit in section 6.3 is refused by the server when exceeded, and the usage panel shows correct numbers |
| 5 | **Production** | M | `docker-compose.yml` (Caddy; app port not public; stop period), new `Caddyfile`, new `docs/runbook.md` (release, restore, secrets, dashboard settings), backup script under `scripts/` | None | Restore drill carried out and timed; uptime alert fires when the app is stopped | A restore has been rehearsed, alerts reach your phone, emails arrive from your domain |
| 6 | **Opt-out and manual payment** | M | `src/app/api/whatsapp/webhook/route.ts` (STOP and START keywords), `src/lib/whatsapp/send-message.ts`, `src/lib/whatsapp/broadcast-core.ts`, `src/lib/broadcast-audience.ts` (skip opted-out), contact screens; `src/app/api/admin/organizations/[id]/payments/route.ts`, `src/lib/billing/invoice.ts`, billing section in Settings with the printable invoice | `087_send_gate.sql`; `091_billing.sql` (all billing tables; Razorpay columns unused for now) | Opted-out contact is left out of a broadcast and a marketing template to them is refused; recording a payment creates one invoice with the next number and extends the period; two payments at once get different numbers | **Pilot can start and pay.** 3 to 5 friendly businesses, manual WhatsApp connection, manual payment |
| 7 | **Worker and queue** | L | New `src/instrumentation.ts`, `src/lib/jobs/` (queue, worker loop, handlers), new `src/app/api/broadcasts/route.ts` (server-side create), rewrite `src/hooks/use-broadcast-sending.ts` to call it and watch progress, `src/app/api/v1/broadcasts/route.ts`, `src/lib/whatsapp/broadcast-resume.ts`, `src/app/api/whatsapp/webhook/route.ts` (save to inbox first; platform verify token), `src/lib/webhooks/deliver.ts` (retries), `src/app/api/health/route.ts` (worker heartbeat), `docker-compose.yml` (worker service), `/admin/system` page | `090_jobs_and_inbox.sql`: both tables, `claim_jobs()`, `broadcasts.quota_reserved` | Two workers never take the same job; a job abandoned mid-run is retried after its lock expires; one organization's 10,000-recipient broadcast does not delay another's 50; closing the browser does not stop a broadcast; killing the app mid-webhook loses no message | A broadcast finishes with every browser closed, automation waits fire with no outside scheduler, and `/admin/system` shows an empty backlog |
| 8 | **Lifecycle automation** | M | `src/lib/jobs/handlers/lifecycle.ts`, email templates under `src/lib/email/`, `src/lib/jobs/handlers/storage-scan.ts`, `token-check.ts` | None (uses 077 and 084) | Time-travel tests: trial ends → suspended; period ends → past due → suspended after 7 days; reminder sent once, not nightly | Nobody has to remember to suspend or remind anyone |
| 9 | **Razorpay** | L | `src/lib/billing/razorpay.ts`, `src/app/api/billing/subscribe/route.ts`, `src/app/api/billing/cancel/route.ts`, `src/app/api/billing/razorpay/webhook/route.ts`, `src/lib/jobs/handlers/billing-reconcile.ts`, billing section in Settings, `.env.example` | None (uses 091) | Bad signature refused; the same event twice changes nothing; events in the wrong order end in the right state; failed charge → past due → recovery; in Razorpay test mode a test customer pays, lapses and recovers | A stranger can subscribe, be charged monthly, fail, and recover without you doing anything |
| 10 | **Export and delete** | M | `src/lib/jobs/handlers/export.ts`, `delete.ts`, owner's export button in Settings, admin buttons | `092_account_deletion.sql` | Export contains only that organization; after deletion no row and no file with that organization ID remains, and invoices do | You can honour an export or deletion request in one click |
| 11 | **Embedded Signup** | L | `src/app/api/whatsapp/embedded-signup/complete/route.ts`, shared helpers pulled out of `src/app/api/whatsapp/config/route.ts`, "Connect WhatsApp" button in `src/components/settings/`, Meta's script allowed in `next.config.ts` | `093_whatsapp_embedded_signup.sql` | Code exchange failure leaves no half-saved row; a number already connected elsewhere is refused | A stranger connects a number without your help (needs Meta's approval from package 0) |
| 12 | **Scale** | L | Rate limits to a Postgres function (`src/lib/rate-limit.ts`), `media.retention` handler, enforce the content security policy in `next.config.ts`, load-test scripts | A new migration, next free number | Load test at three times current volume | Section 9, phase 7 |
| 13 | **Subdomains** (optional, paid extra) | M | `src/proxy.ts`, invite link builder, Caddy wildcard, Supabase redirect list | None (`slug` exists since 077) | A user opening another organization's subdomain is sent to their own | `acme.yourdomain.com` works and `app.yourdomain.com` still does |

Packages 1 to 6 match phases 1 to 4 of section 9 and are enough to earn from pilots. Package 7 should be finished before you sell beyond the pilot group, because until then a broadcast needs its browser tab left open.

### 14.14 Open decisions

Questions only you can answer. Each has a recommendation so that work is not blocked.

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Which domain, and is `app.yourdomain.com` the permanent address? | Yes. Choose it before the first pilot, because customers paste the webhook and API addresses into other systems. |
| 2 | May strangers sign up, or do only you create organizations? | Only you at launch. Hide the sign-up page unless the link carries a team invite. Self-made organizations stay `pending`. |
| 3 | Which plan's features does a trial get? | Growth features for 14 days with 100 broadcast recipients in total, so they can try the API. |
| 4 | How long are the grace period, the suspended period and the wait before deletion? | 7 days, 30 days, 30 days. |
| 5 | Does a suspended customer's number still receive messages? | Yes, stored but not answered, so nothing is lost if they pay within 30 days. Tell customers that their own customers get no reply while suspended. |
| 6 | Manual payment for whom? | Yearly on any plan; monthly only when you choose to allow it. |
| 7 | Prices shown with or without GST? | Show "plus 18% GST" on the price page and charge the GST-inclusive amount in Razorpay. Confirm with your accountant. |
| 8 | Your invoice number format, service code and whether you invoice customers in other states | Ask your accountant before package 6. |
| 9 | Media retention per plan | *Suggestion:* 6 months on Starter, 12 on Growth, 24 on Business, with a warning before deletion. Decide before package 12, publish it from day one. |
| 10 | What happens when a customer goes over the contact limit through incoming messages? | Keep storing and show an upgrade banner; block only manual adding and imports. |
| 11 | Can a customer downgrade while over the smaller plan's limits? | Yes; nothing is deleted, new items are refused until they are under the limit. |
| 12 | Pilot WhatsApp connection: your Meta app or each customer's own? | Your Meta app with access granted by the customer. It avoids storing their app secrets and restarting the server. |
| 13 | Who else is a platform admin? | Only you at first. Add a `support` person later with their own login and two-factor. |
| 14 | Do you ever look inside a customer's data for support? | Only when the customer invites a support login as a viewer themselves. |
| 15 | Is your food business organization number one on the same production system as paying customers? | Yes, but as a normal organization using only the public API (section 12), so it tests exactly what customers get. Use the staging system for experiments. |
| 16 | Supabase Cloud or self-hosted database? | Supabase Cloud, as section 13 says. Revisit only if the bill or a customer's data rules force it. |

### 14.15 Corrections and disagreements with earlier sections

These points were found while checking the earlier sections against the code. The sections above have since been updated to match; the table records why.

| Section | What it says | What the code shows |
| --- | --- | --- |
| 8, "Scheduled automations run at most 50 per call, shared by all customers" | Implies one busy customer can crowd out the rest | The 50-per-call cap is real (`src/lib/automations/due-executions.ts`), but since migration 071 the selection takes one due item per organization in turn. Delay grows with total volume; one customer cannot starve the others. The real gap is that nothing in the repository calls the two scheduler URLs. |
| 8, broadcasts "closing the tab stops the send" | No recovery mentioned | True, and there is already a server-side Resume button that sends up to 1,000 pending recipients per press (`src/app/api/whatsapp/broadcast/[id]/resume/route.ts`). Pilots can live with this. |
| 8 and 9 | Section 8 lists the server-side broadcast queue as needed by "first sale"; section 9 puts the queue in phase 7, after the pilot | These disagree. This section resolves it as: pilots may start without it, general sale may not (14.13). |
| 7.1, Redis line (₹1,000 at 100 customers, ₹3,000 at 500) | Redis is assumed from 100 customers | Not needed in this design. Postgres holds the job queue, and rate limits only need to leave memory when a second app server is added. Section 7.1 now shows this. |
| 4.3, `usage_counters` "contacts, broadcast recipients, storage per month" | All three per month | Only broadcast recipients reset monthly. Contacts and storage are running totals, held here in `account_usage`. |
| 4.3 and 4.4 | "Only the server may write those columns" | Correct, and it needs a specific fix: today an organization admin may update any ordinary column of their `accounts` row (policy `accounts_update`), so the guard trigger must be extended in the same migration that adds the columns. |
| 4.4 | Lists where limits must be enforced | Missing from the list: file uploads (storage policies do not use the shared membership function) and `/api/whatsapp/broadcast`, which sends to any numbers it is given without writing to the database. |
| Repository | `CLAUDE.md` points to `AGENTS.md` | `AGENTS.md` does not exist in the repository. |

### 14.16 Outside facts checked for this section

Read on 31 December 2026. Anything about outside services that is not in this list is marked as an estimate or as something to check.

- Razorpay: [subscription states](https://razorpay.com/docs/payments/subscriptions/states/) (pending, halted and the automatic retries; the number of retries is not published), [subscription webhook events](https://razorpay.com/docs/webhooks/subscriptions/), [webhook validation](https://razorpay.com/docs/webhooks/validate-test/) (`X-Razorpay-Signature`, raw body, `x-razorpay-event-id`).
- Meta: [onboarding customers as a Tech Provider](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider) (code exchange, `subscribed_apps`, `register`, customer payment method).
- Supabase: [multi-factor authentication](https://supabase.com/docs/guides/auth/auth-mfa) and [TOTP](https://supabase.com/docs/guides/auth/auth-mfa/totp) (free on all projects; the `aal` claim).
- Caddy: [automatic HTTPS](https://caddyserver.com/docs/automatic-https) (wildcards need the DNS challenge; on-demand certificates need an "ask" address).
- Next.js 16.4.6, from the copy in `node_modules/next/dist/docs/`: `proxy.ts` replaces `middleware.ts`; `instrumentation.ts` `register()` runs once at server start; `after()` work is completed on a graceful stop when self-hosting.

Not checked, so confirm before relying on them: Razorpay's supported payment methods and fees for subscriptions, the price of Supabase point-in-time recovery, free-tier terms of uptime monitors, GST invoice rules, and how long Meta keeps retrying a webhook.

## Sources

Read on 31 December 2026.

- Meta: [pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing), [Tech Provider](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers), [onboarding customers](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider), [messaging limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits)
- Third party, India rates: [MyOperator](https://myoperator.com/blog/whatsapp-business-api-pricing-india-2026), [Conecxt](https://conecxt.com/resources/whatsapp-cost-from-october-2026/)
- Third party, competitors: [NXT Automations](https://nxtautomations.com/blog/wati-vs-aisensy-vs-interakt-pricing-india), [Pingly](https://pingly.in/blog/whatsapp-api-provider-pricing-india)
- Third party, infrastructure and payments: [Supabase pricing summary](https://www.morningstacks.com/developer-tools/supabase-pricing/), [Hetzner 2026 price changes](https://cloudtally.eu/blog/hetzner-april-2026-price-increase), [Razorpay on recurring billing](https://razorpay.com/blog/cheapest-payment-gateway-for-recurring-billing-e-nach-upi-autopay-and-subscription/)
- DPDP timeline: [Bar & Bench](https://www.barandbench.com/law-firms/view-point/meity-notifies-final-digital-personal-data-protection-rules-2025)
