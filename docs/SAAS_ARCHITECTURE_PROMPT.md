# Prompt: design the SaaS architecture for Fgito WACRM

## Your role

You are a principal software architect who has taken single-installation products to multi-tenant SaaS with a very small team. Design an architecture that this team can actually build and run.

## Goal

Add a complete, detailed **SaaS architecture** section to `docs/SAAS_PLAN.md`, grounded in the code in this repository.

## The business

- The owner runs a small operation and will maintain the platform themselves at first, adding features when customers ask.
- It is sold as a hosted service for a low service fee. The market is price sensitive, and keeping running costs and operating work low matters more than high margins.
- Customers are businesses in India. Each pays Meta's message fees directly.
- The owner creates organizations from their own admin dashboard. Customers then log in and run everything themselves.
- The owner's own food platform (backend, customer app, admin panel, chef app, delivery partner app) will be organization number one. See `docs/FEATURE_LIST.md`.

## Read first

1. `AGENTS.md`, then the relevant guides in `node_modules/next/dist/docs/`. This Next.js version differs from what you may know.
2. `docs/SAAS_PLAN.md`: the plan you are extending.
3. `supabase/migrations/`, especially 017, 047, 067 and 074.
4. `src/lib/auth/`, `src/lib/whatsapp/`, `src/lib/automations/`, `src/lib/flows/`, `src/lib/api-keys/`, `src/app/api/`, `src/hooks/use-broadcast-sending.ts`.
5. `Dockerfile`, `docker-compose.yml`, `.env.example`, `docs/multi-waba.md`, `docs/public-api.md`.

Verify every statement about current behaviour against the code. Where the plan is wrong, correct it and say so in your report.

## What the section must cover

1. **Overview**: a system diagram of all components and how requests and messages move between them. Mark what exists today and what is new.
2. **Tenancy model**: how data is separated, where it is enforced, service-role code paths that bypass row-level security (name the files), and how to test that one organization cannot reach another's data.
3. **Organization URLs**: compare one shared address, a path per organization, a subdomain per organization and a customer's own domain. Show example URLs for login, password setup, team invite, dashboard, platform admin, webhook and public API. Recommend one for launch and state what a later move would require. Use `yourdomain.com` as the placeholder.
4. **Data model**: new tables and columns with types, keys, constraints and access rules, plus an entity relationship diagram.
5. **Platform admin**: authentication, two-factor, routes, screens, APIs and audit logging.
6. **Organization lifecycle**: created, pending, trial, active, past due, suspended, cancelled, deleted. Give a state diagram and exactly what works in each state.
7. **Plans and limits**: how each limit is counted and enforced on the server, including races between simultaneous requests.
8. **Billing**: Razorpay subscription flow, webhooks, retries, GST invoices, and a manual payment option for customers who will not set up autopay.
9. **WhatsApp**: manual connection now and Embedded Signup later, webhook routing, token storage.
10. **Background work**: queue and worker design for broadcasts, automations, flows and inbound processing, with fairness between organizations.
11. **Deployment**: the smallest setup that is safe at launch and the triggers for each scaling step. Include backups, restore, monitoring, secrets and releases.
12. **Security and privacy**: threats specific to multi-tenancy and the control for each.
13. **Build order**: numbered work packages with the files to change, new migrations, tests and a clear "done when" for each. Order them so paying pilot customers are possible as early as possible.
14. **Open decisions**: questions only the owner can answer, each with your recommendation.

## Rules

- Prefer the simplest design that works. For every added service, say why the existing Postgres and app cannot do the job, and what it costs per month.
- Use Mermaid for diagrams and check that they render with `npx --yes @mermaid-js/mermaid-cli@11`, writing output to a temporary folder.
- Plain English. Explain a technical term the first time you use it.
- Edit only `docs/SAAS_PLAN.md`. Add the architecture as a new section before "Sources". Do not change prices or other sections; report disagreements instead.
- Do not change code, run migrations, stop or restart containers, commit or push.
- Do not state outside facts (prices, Meta rules) that you have not checked. Mark estimates as estimates.

## Report back

In under 300 words: what you added, the recommended URL scheme, anything in the existing plan that is wrong, and the decisions the owner must make.
