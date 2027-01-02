# Fgito WACRM architecture and operations

Release **0.8.2** · Source snapshot `f39a63900f5e6e740ac824a76cc8d2cb9bb4863e` · Reviewed 29–30 December 2026

Fgito WACRM is a shared WhatsApp CRM. A Next.js application serves the web interface, handles WhatsApp webhooks and executes business logic. Supabase holds the accounts, sessions, CRM data, files and durable workflow state. Meta's WhatsApp Cloud API delivers messages. The application includes a rule engine, a branching conversation engine and an optional AI assistant. They share an inbox and have different rules for when they run.

**Yes, the production app can use a hosted Supabase project.** [Compose](docker-compose.yml) starts exactly one service, `app`. The [Dockerfile](Dockerfile) packages Next.js. Neither provisions Supabase, migrates a database or schedules a job. You can also run the Supabase stack separately on your own infrastructure, including on the same machine if you provision and operate it yourself. The project URL must work from the browser as well as the Next.js server. WhatsApp must also be able to fetch any signed media links you send.

**What is actually running here?** This checkout had an empty `.env.local`, no Supabase values in the inspected shell and no linked production configuration. [supabase/config.toml](supabase/config.toml) explicitly describes a disposable CI database. The name `Fgito WACRM`, port 54322 and PostgreSQL 17 in that file identify local test settings. None of these identifies a live server, database, deployment trigger or scheduler for this installation. This is a source and documentation review. No live CRM, database, Meta or AI account was queried or changed.

**Two release decisions need attention.** Existing deployments through 070 must follow the [0.8.2 upgrade order](#upgrading-to-082) before applying the new SQL. The Graph client defaults to `v25.0`, which [Meta lists as available until 29 July 2028](https://developers.facebook.com/docs/graph-api/changelog/versions). It has not yet been tested against a real number. A server that sets `META_API_VERSION` keeps that value, and `v21.0` expires on 21 January 2027.

## Guide

- [Runtime and source map](#runtime-and-source-map)
- [Supabase hosting and data model](#supabase-hosting-and-data-model)
- [Prerequisites and configuration](#prerequisites-and-configuration)
- [Installation and deployment](#installation-and-deployment)
- [Features and account access](#features-and-account-access)
- [WhatsApp integration](#whatsapp-integration)
- [Automations and Flows](#automations-and-flows)
- [AI assistant](#ai-assistant)
- [Broadcasts](#broadcasts)
- [REST integrations and MCP](#rest-integrations-and-mcp)
- [HTTP route inventory](#http-route-inventory)
- [Verification and operations](#verification-and-operations)

## Runtime and source map

```mermaid
flowchart LR
    B["Agent browser"] -->|"Pages and session APIs"| N["Next.js on Node.js"]
    B -->|"Auth, REST, RPC and uploads"| S["Supabase gateway"]
    S -->|"Realtime over WSS"| B
    N -->|"User session or privileged client"| S
    S --> P[("PostgreSQL, RLS and functions")]
    S --> F["Auth, Storage and Realtime"]
    W["Meta WhatsApp Cloud API"] -->|"Webhook GET and POST"| N
    N -->|"Graph API"| W
    W -->|"Fetch signed media"| S
    J["External scheduler"] -->|"Two protected GETs"| N
    C["External client or MCP process"] -->|"Scoped REST key"| N
    N -->|"Optional"| A["AI and embeddings providers"]
    N -->|"Events or automation POST"| H["External webhook receiver"]
```

There are two normal data paths. Editing a contact in the UI can go straight from the browser to Supabase under the user's session. Sending a WhatsApp message goes through a Next.js handler because the server must check permissions, decrypt a token and call Meta. An outage on the public Supabase endpoint can therefore break a browser even if the Next.js server is reachable. A missing server secret can break sending while contacts still load.

| Layer | What to inspect | Responsibility |
| --- | --- | --- |
| Application | [package.json](package.json), [lockfile](package-lock.json), [Next config](next.config.ts), [TypeScript config](tsconfig.json) | Next.js 16.4.6 App Router, React 19.2.4, strict TypeScript, Tailwind 4, standalone server output. `@/*` resolves to `src/*`. |
| UI | [app](src/app), [components](src/components), [hooks](src/hooks), [types](src/types/index.ts) | Route groups separate auth from dashboard views. Client components coordinate forms, optimistic inbox state, subscriptions and direct Supabase operations. React Flow and Dagre power the flow editor, dnd-kit supports dragging, Recharts draws charts and [Opus](public/opus/encoderWorker.min.js) supports voice notes. |
| Language and presentation | [root layout](src/app/layout.tsx), [i18n](src/i18n), [catalogues](messages), [themes](src/lib/themes.ts) | next-intl, build-selected catalogue, browser theme and mode preferences. The build uses Inter from `next/font/google`. Allow build network access for dependencies and font retrieval. |
| Authentication | [proxy](src/proxy.ts), [auth helpers](src/lib/auth), [auth hook](src/hooks/use-auth.tsx) | Refresh cookies, redirect unauthenticated page requests, resolve the user's account and apply role or API-key checks. |
| Server | [route handlers](src/app/api), [domain libraries](src/lib) | Dashboard APIs, public REST, media, webhook processing, AI, automations, flows and cron. The engines execute inside the web process. No separate worker service or message broker is defined. |
| Persistence | [migrations](supabase/migrations), [SQL checks](supabase/ci) | PostgreSQL tables, functions, constraints, triggers, grants, row-level security (RLS), Storage policies and Realtime publication. SQL is the schema history. |
| Integration and maintenance | [MCP package](mcp-server), [scripts](scripts), [workflows](.github/workflows) | Optional standalone MCP client bridge, stored-secret rotation, CI and database regression checks. |

## Supabase hosting and data model

### Choosing a deployment

| Scenario | What to provision | What to watch |
| --- | --- | --- |
| New production install | A dedicated hosted Supabase project and a reachable Node or Docker deployment. This is the simplest fit for the shipped Compose file. | Use the same project's URL and keys throughout one deployment. Configure Auth, migrations, Storage, Realtime, email and backups separately from the web host. |
| New web server for an existing Fgito WACRM production database | Reuse that project's API URL, public key and privileged key. Restore the original encryption keyring, Meta configuration and required runtime settings. | Check migration history and release order first. Update public URLs, redirects, callback and scheduler when moving domains. Coordinate cutover so the old deployment cannot keep processing jobs. Reusing the project immediately shares real data and side effects. |
| Existing production Supabase project used by a different app | Prefer a dedicated project. Review the complete SQL and test against an isolated copy before considering shared infrastructure. | The schema uses `public`, modifies `auth.users` signup behavior, manages shared roles and buckets, and [064](supabase/migrations/064_explicit_api_grants.sql) grants privileges on **all** public tables and changes default privileges. A new schema name alone is insufficient isolation. |
| Self-hosted Supabase | Operate a separate [Supabase Docker stack](https://supabase.com/docs/guides/self-hosting/docker) with an API gateway, TLS, Auth, Postgres, REST, Realtime and Storage. Provide persistent volumes and compatible roles, extensions and schema permissions. | Supabase lists a minimum of 2 CPU cores, 4 GB RAM and 40 GB SSD for its stack. Budget separately for Next.js builds, runtime, media growth and backups. The repository specifies no production sizing for the CRM. |
| Development or staging | Use a separate hosted project or the [local Supabase CLI stack](https://supabase.com/docs/guides/local-development/cli/getting-started) with Docker. Use test Meta assets and controlled recipients. | A dev build pointed at production can write customers, run automations, send messages or consume queued jobs. Template dry-run does not isolate the environment. |

**How to identify the live target without exposing secrets.** Check the deployed build's `NEXT_PUBLIC_SUPABASE_URL` and compare the hostname with the browser's Auth, REST, Storage and Realtime requests. Match it to the project URL in the Supabase dashboard or to the gateway and infrastructure you operate. A custom domain may front either arrangement. Verify the server uses the same project by inspecting its secret references and checking `/api/health`. The health response alone cannot identify the target. Check the host's release log, migration history, Meta webhook configuration and scheduler independently. Never paste secret values into logs or screenshots.

### What Supabase must provide

- [Browser client](src/lib/supabase/client.ts) and [server session client](src/lib/supabase/server.ts) use `@supabase/ssr` with the public URL and key. The browser reuses a singleton. The server reads and writes request cookies. User-scoped queries are subject to grants and [RLS](https://supabase.com/docs/guides/database/postgres/row-level-security).
- [Privileged client](src/lib/flows/admin-client.ts), [automation client](src/lib/automations/admin-client.ts), [AI client](src/lib/ai/admin-client.ts) and specific WhatsApp handlers use `@supabase/supabase-js` with the elevated key. This bypasses RLS. Server checks, verified event identity and explicit account filters are critical whenever these clients are used.
- Enable the Data API with the application's `public` tables and RPCs available under their grants. The Supabase client uses the [API gateway](https://supabase.com/docs/guides/self-hosting/docker) paths `/auth/v1` for Auth, `/rest/v1` for tables and RPCs, `/storage/v1` for files and `/realtime/v1` for live updates. Set the project origin once and let the SDK construct service paths. It expects Supabase's `auth.users`, `auth.uid()`, `storage.buckets`, `storage.objects`, roles and publication. A plain PostgreSQL connection string cannot satisfy these clients. There is no application `DATABASE_URL`, Prisma migration step or Supabase Edge Function deployment here.
- [001](supabase/migrations/001_initial_schema.sql) requests `uuid-ossp`. [030](supabase/migrations/030_ai_knowledge.sql) requests `vector` and defines vector columns and search functions. The full migration chain requires [pgvector support](https://supabase.com/docs/guides/database/extensions/pgvector) even when the operator never enables semantic search.
- Verify the [Postgres Changes publication](https://supabase.com/docs/guides/realtime/postgres-changes) named `supabase_realtime` includes `messages`, `conversations`, `message_reactions`, `flow_runs`, `member_presence` and `notifications`. The migrations add these six. Publication membership does not mean every screen subscribes to every table. See the [shared listener](src/hooks/use-realtime.ts).
- Make the gateway URL resolvable from the app and users' browsers. Use HTTPS and WSS in production. Route Auth, REST, Storage and Realtime, including WebSocket upgrades. `localhost` inside the app container means that container. A Compose service name normally has no meaning to a remote browser. For signed WhatsApp delivery the Storage URL also needs to work from Meta's network. Private-only URLs can additionally fail the template sample fetcher's public-address checks.

### The 37 application tables

Rows usually carry `account_id` directly or inherit scope from a parent. A `user_id` often records the creator. In particular, the account is the shared business boundary even when the creator leaves. The following lists tables created by the migrations, excluding Supabase-managed schemas.

| Domain | Tables | Relationship and important behavior |
| --- | --- | --- |
| Membership | `accounts`, `profiles`, `account_invitations`, `member_presence`, `notifications` | An Auth user has a profile with one current account and role. Invites reference the destination. Presence records heartbeats. Notifications target individual members. |
| Address book | `contacts`, `tags`, `contact_tags`, `custom_fields`, `contact_custom_values`, `contact_notes` | Many-to-many tags, per-contact field values and notes. Normalized phone matching, WhatsApp identifiers and first referral attribution support inbound lookup. |
| Inbox | `conversations`, `messages`, `message_reactions`, `pending_message_statuses` | A contact's conversation owns messages. Quotes reference another message in that thread. Reactions reference messages. Early Meta delivery updates are stored by account, WhatsApp message ID and status. |
| Channel and content | `whatsapp_config`, `message_templates`, `quick_replies` | One channel configuration per account and a unique phone number ID. Meta template identity includes account, name and language. Quick replies are local text or interactive presets. |
| Sales | `pipelines`, `pipeline_stages`, `deals` | Pipeline-owned stages, deal amounts, currency, state, dates, contact, conversation and assignee links. Deal assignee references a profile ID. Conversation assignment uses an Auth user ID. |
| Campaigns | `broadcasts`, `broadcast_recipients` | One row per campaign and its recipient rows with snapshotted parameters, WhatsApp IDs, timestamps, failure details and status. Triggers maintain aggregate counts. |
| Rule engine | `automations`, `automation_steps`, `automation_logs`, `automation_pending_executions` | Header, ordered tree, execution history and resumable continuations. |
| Conversation engine | `flows`, `flow_nodes`, `flow_runs`, `flow_run_events` | Header, graph, contact-specific state and event history. Node configuration holds edges. |
| AI | `ai_configs`, `ai_knowledge_documents`, `ai_knowledge_chunks`, `ai_usage_log` | Account provider settings, original content, searchable chunks and token usage. Per-thread AI flags and counters live on conversations. |
| Integrations | `api_keys`, `webhook_endpoints` | Hashed bearer credentials, scopes, revocation, outbound destinations, encrypted signing secrets and failure counters. |

**Deletion deserves care.** [Migration 072](supabase/migrations/072_same_account_row_links.sql) defines the composite conversation-to-contact foreign key with cascading deletion. Deleting a contact can remove its conversations and messages. Inspect current foreign keys and take a backup before bulk cleanup. Do not infer final behavior from an early migration filename.

### Private files

[008](supabase/migrations/008_profile_avatars_storage.sql), [016](supabase/migrations/016_flow_media.sql), [023](supabase/migrations/023_chat_media.sql) and [039](supabase/migrations/039_inbound_media_mirror.sql) provision or update buckets. [069](supabase/migrations/069_private_storage_buckets.sql) makes all three private and normalizes earlier public URLs. Keep these settings in restored and self-hosted projects.

| Bucket | Bucket limit | Purpose |
| --- | ---: | --- |
| `avatars` | 2 MiB | Profile images |
| `flow-media` | 16 MiB | Media used by conversation flows |
| `chat-media` | 16 MiB | Inbox uploads and mirrored inbound attachments |

The [media handler](src/app/api/media/%5Bbucket%5D/%5B...path%5D/route.ts) validates a session or a key with `messages:read`, parses the owner prefix, checks account ownership and returns a 302 redirect to a signed URL valid for 15 minutes. [Outbound link resolution](src/lib/storage/media-access.ts) signs owned files for 24 hours for Meta. A signed link grants access until expiry. Treat it as sensitive.

[Inbound mirroring](src/lib/whatsapp/mirror-inbound-media.ts) normally copies eligible media to `chat-media`. Turning it off, exceeding the limit or failing to copy can leave only a Meta media relay reference. These attachments depend on continued upstream availability. [The relay](src/lib/whatsapp/meta-media-url.ts) restricts download hosts to HTTPS subdomains of `fbsbx.com`, `fbcdn.net` and `whatsapp.net`. Monitor Storage usage independently of database size.

## Prerequisites and configuration

| Capability | Requirements |
| --- | --- |
| Run from source | Git checkout, Node.js **22.12.0 or newer** and npm. [package.json](package.json) declares npm 10.9.9. CI and Docker use Node 22. Use the root lockfile with `npm ci`. |
| Run with Compose | Docker Engine or Desktop with the Compose plugin, build access to the base image, npm and fonts, and a filled `.env.local` on the deployment host. The Docker build supplies Node. |
| Provision data | Supabase project, migration privileges and CLI or SQL Editor access. Linking a hosted project needs administrative credentials separate from the app keys. The CLI version pinned for migration CI is 2.113.0. |
| Access CRM and receive email | Browser, reachable Supabase services, email/password Auth enabled, correct Site URL and redirects, and a working email provider. For real users set up [custom SMTP in Supabase Auth](https://supabase.com/docs/guides/auth/auth-smtp). The hosted default sender is restricted. |
| Use WhatsApp | Meta business assets, an app with WhatsApp configured, WhatsApp Business Account (WABA), connected phone number, token and permissions, app secret, webhook verification token and a public HTTPS callback. See [WhatsApp integration](#whatsapp-integration). |
| Resume delayed work | An external HTTP scheduler with protected secret storage, access to both cron URLs and monitoring of response codes and pending work. |
| Optional integrations | Per-account AI provider credentials, optional OpenAI embeddings key, a scoped Fgito WACRM API key for external integrations, or an MCP client and separate MCP process. |

### Environment reference

Start from [.env.example](.env.example). For this checkout fill the existing empty `.env.local`. Copy the template only when doing so will not overwrite credentials. The template groups five values as required. Some checks are lazy, so a successful compilation or homepage response does not establish that every feature is configured.

| Variable | Where and when | Meaning |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Public build value, required | Supabase project API origin, such as `https://PROJECT_REF.supabase.co`, or the self-hosted gateway. Use the API URL, never a Studio URL or database DSN. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public build value, required | Browser-safe project key. The same key is used by SSR session clients. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server runtime, required | Elevated key for webhooks, credential access, engines, public-key lookup, signing media and the database probe. Never expose this to browsers or pass it as a build argument. |
| `ENCRYPTION_KEY` | Server runtime, required for initial setup | 32 random bytes represented by 64 hex characters. Key ID 1. Preserve this across restarts, replicas, upgrades and restores. |
| `ENCRYPTION_KEYS` | Server runtime, optional | Comma-separated `id:64-hex-characters` entries for rotation. Highest ID encrypts. Keep every key still needed for decryption. |
| `META_APP_SECRET` | Server runtime, required for inbound POST | App secret from Meta. Accepts a comma-separated list for multiple Meta apps. Without a matching signature the webhook returns 401. |
| `NEXT_PUBLIC_SITE_URL` | Public build value, recommended | Canonical CRM origin with scheme and no trailing slash. Pins invitation links. Auth email callbacks separately use the browser origin. |
| `NEXT_PUBLIC_APP_LOCALE` | Public build value | `en` by default, or `pt`, `es`, `ko`. Unknown values fall back to English. Rebuild to change languages. |
| `ALLOWED_INVITE_HOSTS` | Server runtime | Optional comma-separated hostnames for request-derived invitation links. If no safe origin resolves, the [invitation route](src/app/api/account/invitations/route.ts) falls back to `https://fgito.example`. Set the canonical URL explicitly. |
| `TRUSTED_CLIENT_IP_HEADER` | Server runtime | Choose a header overwritten at your trusted proxy, such as `x-real-ip`, `x-forwarded-for` or `cf-connecting-ip`. Without it, the limiter tries X-Real-IP then the rightmost X-Forwarded-For hop. |
| `ALLOWED_DEV_ORIGINS` | Next dev configuration | Additional comma-separated host patterns for dev assets and HMR. [Next config](next.config.ts) already includes common tunnel domains. |
| `AUTOMATION_CRON_SECRET` | Server runtime and scheduler | One long random shared secret for both cron handlers. Pass in `x-cron-secret`. |
| `META_APP_ID` | Server runtime | One app ID for resumable template sample uploads and the configuration diagnostic's app-ID comparison. Required to turn a media sample URL into a handle. |
| `META_API_VERSION` | Server runtime | Graph API version in `vNN.N` form. [Version helper](src/lib/whatsapp/meta-version.ts) falls back to `v25.0` if missing or malformed. Restart the server after changing it. |
| `WHATSAPP_TEMPLATES_DRY_RUN` | Server runtime | `true` or `1` suppresses Meta calls in template submission, edit and deletion paths. Submission uses a synthetic ID. Sync, actual sends, webhooks and broadcasts can still contact live services. Leave disabled in production. |
| `AI_REQUEST_TIMEOUT_MS` | Server runtime | Provider timeout, default 30000 ms. |
| `AI_CONTEXT_MESSAGE_LIMIT` | Server runtime | Recent text messages considered, default 20. |
| `AI_PROVIDER_ALLOWED_PRIVATE_HOSTS` | Server runtime | Optional exact hostnames or IPs for intentionally private OpenAI-compatible services. Keep under operator control. This also permits HTTP for listed targets. |
| `HOST_PORT` / `PORT` | Compose host / process | The published host port defaults to 3000. Compose fixes the container's `PORT` at 3000. A managed Node host may set its own listening port. |

For example, a hosted deployment might use these placeholders in `.env.local` or equivalent host settings. The public CRM origin and the Supabase project origin serve different purposes. Keep actual secrets out of source control.

```dotenv
NEXT_PUBLIC_SITE_URL=https://crm.example.com
NEXT_PUBLIC_SUPABASE_URL=https://PROJECT_REF.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<public-key-for-PROJECT_REF>
SUPABASE_SERVICE_ROLE_KEY=<server-key-for-the-same-project>
ENCRYPTION_KEY=<persistent-64-hex-character-key>
META_APP_SECRET=<app-secret-from-meta>
AUTOMATION_CRON_SECRET=<separate-random-value-shared-with-the-scheduler>
```

**Project key formats.** The variable names above match the code and the example's legacy `anon` and `service_role` terminology. Supabase now recommends a publishable key (`sb_publishable_…`) in the public slot and a secret key (`sb_secret_…`) in the server slot. Keep the application's variable names. The factories pass the strings to the SDK. Confirm gateway support, sign-in, REST, Realtime, Storage and privileged operations in staging before retiring any legacy key. See [Supabase key types](https://supabase.com/docs/guides/getting-started/api-keys) and the [key migration guide](https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys).

**Credential boundaries.** The Supabase key authenticates an application to Supabase. The signed-in user's session identifies a person. A Fgito WACRM `fgito_live_…` key authorizes an external client to one CRM account. The Meta access token authorizes Graph calls. The webhook verify token handles the GET challenge. The Meta app secret verifies POST signatures. The cron secret authenticates the scheduler. These credentials are independent. No global WhatsApp access token, AI provider key or SMTP password is read from the Next.js environment.

For a fresh installation, generate each deployment secret independently in a trusted environment. Save the output directly to the secret store. Never replace an existing encryption key just to fill in a new server's environment.

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Installation and deployment

### Fresh hosted project

1. Provision a dedicated Supabase project. Record its project reference and API origin. Keep database credentials for migration operations separate from runtime keys.
2. From the repository root, use a terminal with the Supabase CLI. The commands below pin the same CLI release as CI. Replace `PROJECT_REF` with the intended project reference. Inspect the linked target and migration list before applying anything.

```bash
npx supabase@2.113.0 login
npx supabase@2.113.0 link --project-ref PROJECT_REF
npx supabase@2.113.0 migration list
npx supabase@2.113.0 db push --dry-run
```

3. For a **new, empty target**, apply all **78 files** in [supabase/migrations](supabase/migrations) in numeric order from 001 through 080. **050 and 056 are absent by design.** The CLI tracks applications. The following command writes to the linked database.

```bash
npx supabase@2.113.0 db push
npx supabase@2.113.0 migration list
```

4. If using SQL Editor, execute each existing migration once in order and keep an application record. Reconcile manually applied SQL with CLI history before switching methods. Do not run [supabase/ci](supabase/ci) as migrations. For a separately operated Supabase stack, use a suitably privileged migration connection and the CLI's `--db-url` mode or SQL tooling. Verify access to the Supabase-managed objects and roles first. See the [Supabase CLI reference](https://supabase.com/docs/reference/cli/supabase-db-push).
5. Configure Auth, verify the buckets and publication, and fill the environment values. Build and start the app, then sign up the initial owner. Confirm a profile and account were created before inviting teammates.
6. Configure WhatsApp, the two scheduler calls and any optional integrations. Run the [acceptance checks](#acceptance-checks) with controlled accounts and recipients.

### Auth and local development

Set the Supabase Auth **Site URL** to the canonical CRM origin. Allow redirects to `/auth/callback` with the appropriate `next` query for confirmation, invitation returns and recovery. The [local email guide](docs/auth-emails.md) gives `https://crm.example.com/**` and `http://localhost:3000/**` as patterns. Limit production redirects to trusted destinations and keep development origins in the development project. See [Supabase redirect rules](https://supabase.com/docs/guides/auth/redirect-urls).

For self-hosted Supabase set `SITE_URL` and `ADDITIONAL_REDIRECT_URLS` in the **Supabase stack's** configuration and restart its Auth service. The CLI equivalent uses `[auth]`, `site_url` and `additional_redirect_urls` in the local configuration. This repository's CI-only TOML omits these settings.

For a local backend, start Docker and run `npx supabase@2.113.0 start` from the project root. Inspect `npx supabase@2.113.0 status` privately for the local API address and keys. Use the full stack for app development. The CI command `supabase db start` only exercises the database layer. For live webhook tests expose the CRM callback over a trusted HTTPS tunnel, and use isolated credentials and media that Meta can reach.

```bash
npm ci
npm run dev
```

Visit `http://localhost:3000`. The root redirects to `/dashboard`, and unauthenticated users are redirected to `/login`. A local development server still calls whatever Supabase and Meta targets you configure.

### Production runtime options

**Docker Compose** uses [three stages](Dockerfile) based on Node 22 Alpine. Dependencies are installed with `npm ci`, the builder runs `npm run build`, and a non-root runner copies the standalone server, static chunks and public assets. It runs `node server.js` on `0.0.0.0:3000`. [The build context](.dockerignore) excludes secret env files, the Supabase directory and MCP package.

```bash
docker compose --env-file .env.local up --build -d
docker compose --env-file .env.local ps
docker compose --env-file .env.local logs --tail 100 app
```

The command's `--env-file` supplies [Compose interpolation](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/) for the build arguments and host port. The service's `env_file` supplies runtime environment variables. [Next.js inlines public values at build time](https://nextjs.org/docs/app/guides/environment-variables). Rebuild when changing the four `NEXT_PUBLIC_*` values. For server-only changes recreate the container with `docker compose --env-file .env.local up -d --force-recreate app`. A plain [Compose restart](https://docs.docker.com/reference/cli/docker/compose/restart/) keeps its old environment.

**Managed Node or VPS** uses the root package's `npm ci`, `npm run build` and `npm start` with both build and runtime configuration. Alternatively run the standalone output with static and public assets arranged as in the Dockerfile. Use a [reverse proxy](https://nextjs.org/docs/app/guides/self-hosting) or managed TLS endpoint. Preserve callback query strings, request bodies, signature headers and cookies. Restrict direct origin access when trusting proxy IP headers. Respect private/no-store caching for HTML and APIs and leave hashed assets to Next.js. A static site host cannot run these routes.

**Managed Node hosting** is one option. Importing a repository, setting variables, attaching a domain and enabling redeploy on pushes are host-side actions. The two checked-in GitHub workflows do not configure that integration. If a host deploys on push, coordinate the release and migration sequence explicitly.

### Upgrading to 0.8.2

The [release notes](CHANGELOG.md) override the generic migration advice for this release. First back up the database, Storage objects and encryption keys. Confirm which SQL files actually ran. Earlier installs may report the same version despite different schema history.

| Current state | Order for this release |
| --- | --- |
| Brand new project | Apply the complete chain before bringing traffic online. |
| Any existing installation (current through 070, 074 or 076, or missing earlier files) | Stop the app and pause scheduled traffic. Apply every pending migration in number order through 080. Then start the new code. Reconcile history if applied versions have gaps. |

This one order is safe from every starting point: the new code needs the account state that 077 and 078 add, and older code still reads columns that 074 revokes. Existing accounts become `active` on the `internal` plan and new sign-ups start `pending`. 078 stops, changing nothing, if a contact note or a deal points to another account's contact or conversation. Afterwards run `supabase/ci/rls-coverage-checks.sql` and `supabase/ci/function-grants-checks.sql` (both read-only).

- [071](supabase/migrations/071_guard_automation_loops.sql) guards parent cycles and distributes due work across accounts. [072](supabase/migrations/072_same_account_row_links.sql) can halt on existing cross-account conversation links. Inspect the reported rows, correct their ownership and rerun that migration.
- [073](supabase/migrations/073_former_admin_access.sql) removes invalid open invitations and disables certain former members' webhooks. Review warnings about **pre-existing** keys from former admins. Some stay active until revoked. Future membership changes trigger cleanup.
- [074](supabase/migrations/074_hide_stored_secrets.sql) restricts credential columns. Rolling only the web image back to older code can break sending, templates and AI. Use a tested compatible schema and app restore plan. Restoring old secret access has security consequences.

### What CI actually runs

| Workflow | Trigger | Steps and limits |
| --- | --- | --- |
| [CI](.github/workflows/ci.yml) | Pull requests targeting `main` and pushes to `main` | Ubuntu, Node 22, npm cache, `npm ci`, lint, root typecheck, separate `mcp-server` install and typecheck, Vitest, Next build. Uses dummy values. The root [tsconfig](tsconfig.json) excludes MCP. |
| [Migrations](.github/workflows/migrations.yml) | Pull requests on any branch and pushes to `main`, only for changes in `supabase/**` or the workflow file itself. | Ubuntu, Supabase CLI 2.113.0, disposable local PostgreSQL 17, `supabase db start` and `supabase db reset --local --no-seed`. Checks cycles, resulting schema, row-level security coverage and browser table privileges, function and write grants, cross-account links, grants without default privileges, former admins, tenant writes, secret columns, the account write gate, account columns, and new accounts, status changes and trials, and that migrations 077 to 080 can run a second time. |

Both cancel superseded runs for a ref. Neither deploys the CRM, pushes a production database, publishes an image, runs production cron or proves that live Meta credentials work. **Never use a database reset as a production upgrade.** A practical release sequence is to review CI and the SQL delta, test on staging, back up, follow the relevant upgrade order, verify the release and then verify scheduler activity and real delivery.

## Features and account access

### User journey and authorization

1. On `/signup`, `/login` and `/forgot-password`, the [auth pages](src/app/%28auth%29) call Supabase Auth. [Migration 017](supabase/migrations/017_account_sharing.sql) installs `on_auth_user_created` on `auth.users`. It creates a personal account and an owner profile. Its exception handler logs a warning and returns the Auth row, so a successful login alone does not prove that bootstrap succeeded.
2. [GET /auth/callback](src/app/auth/callback/route.ts) handles a PKCE code or an email token hash plus type. It validates the return path and issues a relative redirect. Confirmation leads to the dashboard or an outstanding invitation. Recovery leads to `/reset-password`. With PKCE use the browser that requested the link so its verifier is available.
3. The [dashboard shell](src/app/%28dashboard%29/dashboard-shell.tsx) mounts the auth provider, navigation, presence heartbeat and browser-notification listener. [getCurrentAccount](src/lib/auth/account.ts) checks the session, looks up `profiles.account_id` and `account_role`, and resolves the account. A page guard alone cannot authorize a service-role query.
4. Owner or admin creates a link to `/join/[token]`. The [invite helper](src/lib/auth/invitations.ts) hashes a random token with SHA-256, defaults to seven days and caps expiry at 365 days. The public peek route calls `peek_invitation`. Redeeming requires sign-in. [The redemption RPC](supabase/migrations/047_account_membership_integrity.sql) checks eligibility, moves the profile, records acceptance and removes the empty personal account. It rejects a move that would strand existing business data or other members. An invitation is a shareable link, separate from Supabase confirmation emails.
5. [Leaving or being removed](supabase/migrations/061_leave_account.sql) gives a non-owner a fresh personal account, clears old conversation, deal and AI handoff assignments and removes old notifications. Transfer ownership before the owner leaves. A user has one current workspace in this model.

| Role | Typical authority in this version |
| --- | --- |
| Viewer | Read account-visible CRM data, manage personal settings and read own notifications. Some reads expose reduced data, such as the member directory. |
| Agent | Viewer capabilities plus messaging, contacts, deals, quick replies, broadcasts, rule and flow editing, AI drafts and takeovers. |
| Admin | Agent capabilities plus members and invitations, account settings, pipeline definitions, tags and field definitions, WhatsApp and templates, AI setup and usage, API-key issue and revocation. |
| Owner | Admin capabilities plus ownership transfer. An owner cannot be removed by a teammate. |

[Role helpers](src/lib/auth/roles.ts) establish rank. Route checks and SQL policies determine actual permissions. [066](supabase/migrations/066_messages_agent_insert_only.sql) limits authenticated message inserts to the caller's agent messages and revokes direct updates and deletes. [067](supabase/migrations/067_whatsapp_config_identity_server_only.sql) restricts browser updates to the media mirroring preference. [074](supabase/migrations/074_hide_stored_secrets.sql) grants only selected readable columns on three credential-bearing tables. The database still stores business content such as messages, notes and knowledge text in queryable form.

### Dashboard modules

| Page family | Features and data path |
| --- | --- |
| [Dashboard](src/app/%28dashboard%29/dashboard/page.tsx) | `/dashboard` uses the `dashboard_overview` RPC with browser time zone and 1, 7, 30 or 90 days, default 7. Shows setup, reply queue, attention items, message volume, team, pipeline, campaigns and channel health. The [activity feed queries](src/lib/dashboard/queries.ts) combine multiple modules. A 60-second poll complements debounced Realtime refresh. |
| [Inbox](src/app/%28dashboard%29/inbox/page.tsx) | `/inbox` supports shared conversations, search, unread, waiting, unassigned, expiring, open, pending and closed filters, member assignment, history, quote replies, reactions, attachments, voice notes, templates, interactive buttons and lists, local quick replies, AI and a customer sidebar. [Message thread](src/components/inbox/message-thread.tsx) loads pages of 200 and reconciles optimistic sends. |
| [Contacts](src/app/%28dashboard%29/contacts/page.tsx) | `/contacts` supports phone and profile details, notes, tags, custom values, related deals, first referral source, CSV import and deduplication. Search, tag and phone-country filtering use direct queries and `filter_contacts_by_tags`. [CSV fields](src/lib/contacts/parse-contact-csv.ts) include phone, name, email, company and optional tags. |
| [Pipelines](src/app/%28dashboard%29/pipelines/page.tsx) | `/pipelines` uses a draggable board, pipeline and stage settings, deal links, value, assignee, status and analytics. [068](supabase/migrations/068_deals_same_account_pipeline.sql) checks the pipeline's account and updates dashboard aggregation. |
| [Broadcasts](src/app/%28dashboard%29/broadcasts) | `/broadcasts`, `/broadcasts/new` and `/broadcasts/[id]` cover audience selection, personalization, drafts, sending, progress, individual results and resumption. |
| [Automations](src/app/%28dashboard%29/automations) | `/automations`, `/automations/new`, `/automations/[id]/edit` and `/automations/[id]/logs` manage event rules, branches, delays, activation, duplication and execution logs. |
| [Flows](src/app/%28dashboard%29/flows) | `/flows`, `/flows/[id]` and `/flows/[id]/runs` provide a conversation graph editor, starter templates, validation and run history. The sidebar labels it beta. There is no current opt-in gate. |
| [AI agents](src/app/%28dashboard%29/agents/page.tsx) | `/agents` contains the playground, setup, knowledge management and admin usage views. Start here for AI setup even where older text refers to Settings. |
| [Notifications](src/app/%28dashboard%29/notifications/page.tsx) | `/notifications` displays assignment events and read state. A SQL trigger creates notifications. [Browser notices](src/hooks/use-browser-notifications.ts) listen for new messages with browser permission. [Presence](src/lib/presence.ts) uses a 30-second heartbeat, 75-second offline threshold and five-minute idle threshold. |
| [Settings](src/components/settings/settings-sections.ts) | `/settings` covers profile, avatar, login/security, sessions, appearance, WhatsApp, templates, quick replies, reply target, fields, tags, default currency, members and API keys. The configured reply target is 1–1440 minutes. |

## WhatsApp integration

### Connecting a number

1. Set up a Meta app with WhatsApp, a WABA, a phone number and the right business asset assignments. Obtain a production system-user access token with `whatsapp_business_messaging` and `whatsapp_business_management`. Check [Meta's Cloud API collection](https://www.postman.com/meta/whatsapp-business-platform/documentation/wlk6lh4/whatsapp-cloud-api?entity=request-13382743-f4211a46-9301-4735-a23c-7359f1a7f849).
2. Set the app secret in the server environment. In **Settings → WhatsApp** enter the numeric Phone Number ID, WABA ID, access token, a verification string you choose and the six-digit two-step PIN when registration is required. The ID differs from the displayed telephone number. Blank verify-token input on an edit retains the previous value.
3. The [config handler](src/app/api/whatsapp/config/route.ts) requires the number ID and access token. It rejects a number already linked elsewhere with 409, checks Meta number metadata, validates the pairing when a WABA ID is supplied and encrypts the tokens. A PIN can initiate registration. The PIN goes to Meta and is absent from the saved configuration row. A supplied WABA ID enables subscription and is needed for template management.
4. Read the response body. A registration failure can still return HTTP 200 with `saved: true`, `registered: false` and an error. Missing PIN can yield `registration_skipped`. Subscription failure stops the save. A verified inbound message can [backfill registration](src/lib/whatsapp/registration-from-inbound.ts).
5. In Meta configure `https://crm.example.com/api/whatsapp/webhook` and the same verification string. Subscribe to `messages` for messages and delivery receipts. Add the three template fields listed below. Check both the webhook field subscriptions and the WABA subscription to the app.
6. Run **Verify with Meta** and test inbound and outbound delivery. [Verify registration](src/app/api/whatsapp/config/verify-registration/route.ts) combines number metadata, presence of a subscribed app and a local registration marker. Inspect the app-ID comparison from `GET /api/whatsapp/config` when several apps are possible. See [connection diagnostics](docs/whatsapp-connection-troubleshooting.md).

**Multiple numbers.** Each Fgito WACRM account holds one configuration. A deployment can host multiple accounts with different WABAs. For a single Meta app they share one secret. For separate Meta apps list the secrets, route their callbacks to the same endpoint and use tokens issued by the correct app. With multiple secrets, [app binding](src/lib/whatsapp/app-binding.ts) verifies ownership via Graph and remembers a binding in `whatsapp_config.app_secret_binding`. A mismatched or unverifiable delivery can be acknowledged and then ignored. The one deployment-level `META_APP_ID` can restrict media sample uploads for other apps. See [multi-WABA setups](docs/multi-waba.md).

### APIs called on Meta

The [Graph client](src/lib/whatsapp/meta-api.ts) builds requests under `https://graph.facebook.com/{version}`. International numbers are normalized for sending. The web server holds the access token for authenticated requests.

| Request relative to the Graph base | Use |
| --- | --- |
| `GET /{phone_number_id}` and `GET /{waba_id}/phone_numbers` | Verify number, pairing, display details, quality rating and messaging limit where available. |
| `POST /{phone_number_id}/register` | Register with the supplied PIN. |
| `GET` and `POST /{waba_id}/subscribed_apps` | Check and establish the app subscription. |
| `GET /app` and `GET /debug_token` | Verify which app issued an account token for multiple signing secrets. |
| `POST /{phone_number_id}/messages` | Text, media links, templates, replies, interactive messages, reactions and read/typing signals. |
| `GET /{media_id}` then an authenticated download from the returned Meta URL | Retrieve attachment metadata and content. |
| `GET`, `POST`, `DELETE /{waba_id}/message_templates` and `POST /{meta_template_id}` | List and synchronize, submit, delete and edit templates. |
| `POST /{app_id}/uploads` then `POST /{upload_session_id}` | Resumable upload of a template header example to obtain a handle. |

### From webhook to inbox

```mermaid
sequenceDiagram
    participant M as Meta
    participant N as Next.js webhook
    participant D as Supabase
    participant E as In-process engines
    participant B as Agent browser
    M->>N: POST signed event
    N->>N: Check size, signature and JSON
    N-->>M: 200 received
    Note over N,E: Remaining work runs in after()
    N->>D: Resolve account and upsert contact and conversation
    N->>D: Insert message if new
    D-->>B: Realtime change
    alt New inbound message
        N->>D: Claim first inbound and update unread state
        N->>E: Flow then waiting rule then applicable triggers
        N->>E: Check AI eligibility
        E->>M: Optional replies
        N->>N: Dispatch subscribed outbound event
    else Duplicate message
        N->>N: Skip repeated message side effects
    end
```

The [webhook route](src/app/api/whatsapp/webhook/route.ts) handles several independent event types.

- **Verification GET** requires `hub.mode=subscribe`, a challenge and a verify token. It compares against decrypted saved tokens and echoes the challenge on a match. Missing parameters return 400 and a mismatch returns 403.
- **Delivery POST** reads at most 4 MiB, checks `X-Hub-Signature-256` over the raw body with HMAC-SHA256, then parses JSON. Oversize, invalid signature and bad JSON yield 413, 401 and 400 respectively. A 200 means the handler accepted the event. [Next.js after](https://nextjs.org/docs/app/api-reference/functions/after) continues in the request process with a declared 60-second route budget where supported. A process exit or timeout can lose work after acknowledgment.
- **Messages** resolve the account using the unique `metadata.phone_number_id`. [Identity resolution](src/lib/whatsapp/wa-identity.ts) supports a phone number or a WhatsApp business-scoped user ID. Contact resolution uses normalized phone variants and WhatsApp identifiers. It stores an initial referral if available, then finds or creates the account's conversation. A new conversation can dispatch `conversation.created`.
- **Reactions and quotes** resolve the parent Meta ID within the conversation. Reactions update or remove a separate reaction row and return early. Other inbound types include text, images, video, documents, audio, stickers, location, interactive replies and template buttons. Unsupported types retain a placeholder and available error details.
- **Idempotency** uses an insert/upsert keyed by `(conversation_id, message_id)` with duplicates ignored. Only new message rows proceed to [claim first inbound](src/lib/conversations/first-inbound.ts), `bump_conversation_on_inbound`, reopen a closed thread, attribute a broadcast reply, run the engines and emit `message.received`. Contact lookup and media processing can already have occurred.
- **Delivery statuses** resolve the account and WhatsApp message ID (WAMID). [Status rules](src/lib/whatsapp/message-status.ts) advance the success path from sending to sent, delivered and read. Failure can replace sending or sent. [Early status handling](src/lib/whatsapp/message-status-sync.ts) stores unmatched updates, retries matching and prunes entries older than 24 hours when parking more. Broadcast recipients are updated separately. The webhook emits `message.status_updated` for message rows advanced by that handler.
- **Templates** route by WABA and template identity. [The template webhook](src/lib/whatsapp/template-webhook.ts) applies `message_template_status_update`, `message_template_quality_update` and `template_category_update`. For `message_template_components_update` it logs a notice. Use **Sync from Meta** to pull changed components.

### Sending and templates

[Inbox sends](src/app/api/whatsapp/send/route.ts) accept a conversation or contact ID. [REST sends](src/app/api/v1/messages/route.ts) accept a phone number and can create both records. Both enter [sendMessageToConversation](src/lib/whatsapp/send-message.ts). It resolves the account and recipient, decrypts the channel token, checks any quote against the same thread, sends to Meta, stores the agent message and WAMID, applies pending statuses, updates the preview and pauses active flow runs for that contact. Bot paths use [engine send helpers](src/lib/whatsapp/engine-send.ts) and record `sender_type=bot`.

The inbox composer disables free-form inputs when its 24-hour customer session has expired. Plan approved templates for business-initiated or delayed follow-up outside that window. The shared server validation checks payloads and delegates actual delivery to Meta. A database failure after Meta accepts a send can return 500 despite real delivery. Reconcile the conversation and upstream result before retrying.

- Text, image, video, document, audio, template and interactive payloads are supported. [Interactive validation](src/lib/whatsapp/interactive.ts) uses up to three reply buttons or ten list rows in total. Quick replies are reusable local content and do not undergo template approval.
- Template submission validates components and handles existing drafts. The [submit route](src/app/api/whatsapp/templates/submit/route.ts) rejects the Authentication category and can preserve a draft on Meta failure. The [sync handler](src/app/api/whatsapp/templates/sync/route.ts) requests up to 20 pages of 100 templates per sync. [Media sample handling](src/lib/whatsapp/template-header-handle.ts) covers image, video **and document** headers. [Sample limits](src/lib/whatsapp/media-header-types.ts) are 5, 16 and 100 MiB respectively. The smaller bucket or UI limit still applies when using a CRM upload.

## Automations and Flows

### Which engine gets an inbound message?

This ordering comes from [processMessage](src/app/api/whatsapp/webhook/route.ts), [dispatchInboundToFlows](src/lib/flows/engine.ts), [resumeAwaitingReply](src/lib/automations/engine.ts) and [the AI auto-reply guard](src/lib/ai/auto-reply.ts).

1. **Flows get first choice.** Try the contact's active run or find an entry flow. A flow can consume the message, including by reprompting. An ignore fallback can leave it available.
2. **A waiting automation gets next choice** if a flow did not consume it. The latest unexpired reply wait for that account and contact can resume. This happens before fresh rules are dispatched so the message that creates a wait cannot satisfy that same wait.
3. **First inbound and newly created contact events still run** when their conditions hold, even if the content was consumed. If both apply, first inbound is dispatched first.
4. **Content rules** run only on unconsumed messages, in order of `new_message_received`, `keyword_match` and, when there is a reply ID, `interactive_reply`. Each dispatch can run multiple matching rules. There is no first-match stop across automations.
5. **AI is considered** for unconsumed, non-interactive input with nonblank parsed text. Further account and thread checks apply. Finally the handler dispatches the public `message.received` event.

For example, a new customer sends “pricing” and a keyword Flow takes the message. That Flow can display buttons. A separate first-inbound welcome rule can also send a greeting. A keyword automation for “pricing” will be skipped for this message. Test such overlaps before enabling all three engines.

### Rule engine

[The builder](src/components/automations/automation-builder.tsx) edits a trigger and an ordered step tree. [Starter rules](src/lib/automations/templates.ts) include welcome, out-of-office, lead qualification and follow-up. Set workspace-specific IDs such as a tag before activation. [Validation](src/lib/automations/validate.ts) checks trigger configuration and walks the branches for active saves. [Tree persistence](src/lib/automations/steps-tree.ts) flattens the tree into stable IDs, parent IDs, branch and position. Replacing steps involves multiple writes. If a save fails, reload and verify the persisted rule.

| Trigger in the builder | What actually starts it |
| --- | --- |
| `first_inbound_message` | A conditional update sets a previously empty conversation `first_inbound_at`. An imported contact or a thread opened by an outbound message can still qualify. |
| `new_contact_created` | Inbound processing actually creates the contact. Creating a contact by CSV, form or REST alone does not call this dispatcher. |
| `new_message_received` | Each qualifying unconsumed inbound message. |
| `keyword_match` | Parsed message text matches a configured keyword by exact, contains or Unicode whole-word mode with optional case sensitivity. |
| `interactive_reply` | A button, list or template quick reply's resolved ID is in `reply_ids`. |
| `tag_added` | An actual new tag link through [the tagged-contact writer](src/lib/contacts/tag-events.ts), Flow, public contact writes or an automation step. Duplicates do not fire. Chaining is limited to depth 3. [Bulk CSV tag assignment](src/lib/contacts/resolve-import-tags.ts) writes directly and bypasses this dispatcher. |
| `conversation_assigned` | Present in the builder and types. Assignment creates an inbox notification through SQL. No automatic call to the rule engine for this trigger was found. |
| `time_based` | The builder accepts a schedule string. Neither cron handler evaluates schedules or starts recurring rules. No automatic schedule producer was found. |

The session-authenticated [engine route](src/app/api/automations/engine/route.ts) lets an agent submit a `trigger_type`, optional `contact_id` and `context`. It dispatches by trigger across active rules in the caller's account. It can cause real side effects. Its `ok` response does not report individual step success. It has no counterpart under `/api/v1`.

**Execution.** [The engine](src/lib/automations/engine.ts) checks account ownership of supplied contacts and conversations, loads active rules of the requested type, filters configuration and starts an `automation_logs` row. It runs steps in position order, records detail, updates the log and increments the execution counter. A thrown step error stops the branch. Inspect step results and actual target rows when diagnosing an outcome.

| Step types | Behavior and constraints |
| --- | --- |
| `send_message`, `send_template`, `send_buttons`, `send_list` | Send through Meta and persist bot history. These need a contact and a resolvable conversation. Adding a tag to a contact with no conversation can trigger a rule whose send then fails. Buttons and lists support `wait_for_reply`. |
| `condition` | Choose yes or no on tag presence, contact field equality, message substring or [time window](src/lib/automations/time-of-day.ts). Overnight windows work. Older rules without a time zone use UTC. Continue the parent sequence after the branch finishes. |
| `wait` | Persist a due time in minutes, hours or days and suspend. A newer pending wait at the same automation, contact and step supersedes the earlier one. |
| `add_tag`, `remove_tag`, `update_contact_field` | Add or remove links, update name, email or company, or upsert a validated `custom:<field-id>` value. |
| `assign_conversation`, `close_conversation` | Update that contact's account-scoped conversation. The mode named `round_robin` currently selects one profile using `limit(1)`. It maintains no rotation cursor or load balancing. |
| `create_deal` | Requires pipeline and stage. Uses account default currency with USD fallback and starts the deal open. |
| `send_webhook` | POST a custom body or serialized context to a checked destination with configured headers. A 10-second timeout, pinned address and manual redirects apply. A non-2xx result fails the step. This is separate from the signed subscription API. |

The rule interpolator supports `{{message.text}}` and `{{vars.key}}` in fields that call it. Unknown placeholders resolve to empty text. Campaign variables and Flow variables have separate implementations.

### Waits and scheduler

A wait records the contact, account, rule, log, context, branch and resume position in `automation_pending_executions`. The parent log becomes `partial`. A timed wait has status `pending`. A button/list reply wait has status `awaiting_reply` for 24 hours and supersedes the contact's previous reply wait in that account. The next available inbound message can resume it, including typed text. The new context carries the reply text and optional ID. Expiry records an error and does not run the next steps.

Resumption uses the current saved step ID and position, then climbs out of nested branches. Pausing a rule or removing a parked step can expire its continuation. A timed claim marks the row `running` with `claimed_at`. Cron can requeue a claim older than 15 minutes. The reply-claim path sets `running` without that timestamp, so do not assume that every interrupted reply is recovered by this sweep. A completed queue row records handling of the continuation. Check the log for actual step failures or further suspension.

Configure **two independent recurring GET requests**, with the same secret in the header. A one-minute interval is a useful starting point. Choose a frequency that fits your delay tolerance and workload. There is no installed scheduler in the repository. Use a host scheduler, managed HTTP job or equivalent. Each call can release real work.

```bash
curl --fail --silent --show-error -H "x-cron-secret: $AUTOMATION_CRON_SECRET" "$CRM_ORIGIN/api/automations/cron"
curl --fail --silent --show-error -H "x-cron-secret: $AUTOMATION_CRON_SECRET" "$CRM_ORIGIN/api/flows/cron"
```

`CRM_ORIGIN` is a shell placeholder for the deployment origin. Inject secrets into the scheduler securely. A job does not automatically inherit the web process environment. Avoid secret-bearing query strings and request-header logging.

| Handler | Work per invocation | Response fields |
| --- | --- | --- |
| [Automation cron](src/app/api/automations/cron/route.ts) | Expires reply waits, requeues stalled timed claims, then selects up to 50 due waits. [Due selection](src/lib/automations/due-executions.ts) uses `claimable_automation_executions` to interleave accounts, falling back to simple due-time ordering if the RPC is missing. Claims are conditional and resumes sequential. | `processed`, `expired`, `requeued` |
| [Flow cron](src/app/api/flows/cron/route.ts) | Calls `list_timed_out_flow_runs`, checks each run's policy and marks stale runs timed out. Up to 20 pages of 500 candidates. | `swept` |

Both return 503 when `AUTOMATION_CRON_SECRET` is unset and 401 for an absent or incorrect header when configured. A 200 with zero processed is normal when idle. Alert on failed requests, sustained backlog or increasing age of the oldest due row. Neither job launches scheduled broadcasts.

### Conversation Flows

[Flows](src/lib/flows) are stateful chatbot graphs built inside Fgito WACRM. [The editor](src/components/flows) stores a header and nodes with stable `node_key` values, positions, typed configuration and outgoing keys. [Starter graphs](src/lib/flows/templates.ts) cover a welcome menu, FAQs and lead capture.

- **Save and activate.** Graph saves use `replace_flow_graph` for a transactional graph replacement. [Validation](src/lib/flows/validate.ts) checks node configuration, entry, links and unsafe automatic chains. The API accepts `draft`, `active` and `archived`. Moving away from active via the activation handler cancels active runs.
- **Start.** A partial unique index permits one active run per account and contact. With no usable current run, [the engine](src/lib/flows/engine.ts) scans active flows oldest first and starts the first matching keyword or first inbound flow. Keyword matching uses exact or contains, including a tapped reply's title and ID. A `manual` trigger exists in the types but inbound messages ignore it. No dedicated manual-run HTTP handler was found.
- **Advance.** `start`, `send_message`, `send_media`, `condition` and `set_tag` can advance immediately. `send_buttons`, `send_list` and `collect_input` suspend for a response. Branches can examine a variable, tag or contact field. A valid reply advances by ID or captures trimmed nonempty text in `flow_runs.vars`. The reserved email, phone and regex input validation options are not enforced by this runner. The runtime bounds one advance to 25 nodes.
- **Finish or recover.** `handoff` makes the conversation pending with optional assignment. `end` completes the run. Agent sends can mark it `paused_by_agent`. The [default fallback](src/lib/flows/types.ts) reprompts twice, then hands off. Policies can ignore, hand off or end, with a default 24-hour inactivity timeout checked on inbound and by cron. Conditional transitions and stored events help avoid duplicate advancement. The runs API returns the latest 50 runs and their events.

## AI assistant

[The AI module](src/lib/ai) is optional. An admin saves an account-specific provider, model, API key, business prompt, activation flags, optional handoff user and optional embeddings key. The server tests changed credentials and encrypts saved keys. [GET configuration](src/app/api/ai/config/route.ts) reports key presence without returning plaintext. The configured model must be available to the supplied provider account.

| Provider path | Request made by the repository |
| --- | --- |
| [OpenAI](src/lib/ai/providers/openai.ts) | `POST https://api.openai.com/v1/chat/completions` |
| [Anthropic](src/lib/ai/providers/anthropic.ts) | `POST https://api.anthropic.com/v1/messages` |
| [Compatible provider](src/lib/ai/providers/openai-compatible.ts) | An account-supplied base URL ending in or extended with `/chat/completions`, using a bearer key. Public HTTPS by default, with an operator-controlled private-host exception. |
| [Embeddings](src/lib/ai/embeddings.ts) | Optional `POST https://api.openai.com/v1/embeddings` using `text-embedding-3-small`, 1536 dimensions. This is a separate OpenAI credential even if the reply provider differs. |

- **Draft** reads recent text messages for the authorized thread, restores chronological order, retrieves knowledge and returns a proposed reply for the agent to review. **Playground** tests up to 20 turns, including before activation, without sending to WhatsApp. These calls can still incur provider usage.
- **Knowledge** stores document text and chunks of roughly 1,200 characters. [Retrieval](src/lib/ai/knowledge.ts) tries semantic matching with a configured embeddings key, then fills remaining slots with Postgres full-text results, deduplicating up to five chunks by default. Reindex after enabling embeddings or resolving indexing warnings. Documents are readable to account members.
- **Auto-reply** requires active configuration, auto-reply enabled, an unassigned thread, no per-thread pause and a remaining reply allowance. The cap defaults to 3 and is clamped to 1–20 on save. **Any active rule for `new_message_received` or `keyword_match` suppresses AI auto-reply across that account**, even when its keyword did not match. This guard does not cover every trigger type.
- **Concurrency and handoff** are handled in [auto-reply](src/lib/ai/auto-reply.ts). The engine can send a typing/read signal, checks for a newer inbound after generation, and uses [claim_ai_reply_slot](supabase/migrations/053_ai_reply_integrity.sql) before sending. A failed send can still consume a claimed slot. A `[[HANDOFF]]` result or empty parsed reply disables the bot, stores a summary and can assign a human. Explicitly resuming AI clears assignment, counter and handoff summary.
- **Data leaving the installation** can include recent conversation text, business prompts and selected knowledge excerpts. Embeddings can send document chunks and search text to OpenAI. [Usage records](src/lib/ai/usage.ts) capture provider, model, mode and token counts when reported. The usage API defaults to 30 days, allows up to 90 and reads at most 10,000 records. Use the provider’s own records to reconcile charges.

## Broadcasts

The two creation paths have different owners. In both paths, inspect recipient rows for the outcome. A campaign marked sent can include failed recipients.

| Phase | Dashboard wizard | Public REST |
| --- | --- | --- |
| Prepare | Choose a template, all contacts, tags, a custom-field filter or CSV audience, map variables and review reach. The UI offers Save draft and Send now. | Submit `template_name`, optional language and name, and up to 1,000 `{to, params}` entries. The server rejects invalid numbers from the plan, resolves or creates contacts and deduplicates them. |
| Persist | [Browser hook](src/hooks/use-broadcast-sending.ts) creates the campaign and recipients in batches of 200, storing resolved template parameters. | [Broadcast core](src/lib/whatsapp/broadcast-core.ts) calls `create_broadcast_with_recipients` for atomic campaign and recipient creation. |
| Deliver | The browser acquires and renews a [delivery lease](src/lib/whatsapp/broadcast-delivery-lease.ts), posts batches of ten to `/api/whatsapp/broadcast`, waits one second between batches, and writes each returned result. [429 retry](src/lib/broadcast-retry.ts) allows up to four attempts. Keep the sending tab open. | The [POST handler](src/app/api/v1/broadcasts/route.ts) returns 202 with ID, accepted, rejected and duplicate counts. `after()` runs sequential delivery in the web process with `maxDuration=60`. Poll the campaign GET route. |
| Recover | Closing the tab, losing the lease or interrupting the web server can leave pending rows. | A 202 confirms acceptance of the plan. Process lifetime and host duration can interrupt delivery. No public resume endpoint is defined. |

[Resume](src/app/api/whatsapp/broadcast/%5Bid%5D/resume/route.ts) is a session-based agent operation. It uses an exclusive claim, checks the wizard lease and rejects a conflicting claim with 409. The wizard lease lasts five minutes and the resume lock becomes stale after 30 minutes. Choose `pending` (default), `failed` or `all` (pending plus failed only). [The planner](src/lib/whatsapp/broadcast-resume.ts) uses stored parameters and current contact phones, flags unsendable rows and caps each pass at 1,000. The response includes remaining work. The handler declares a 300-second budget. Recheck progress before another pass.

Meta receipts update recipients by WAMID. [Reply attribution](src/lib/whatsapp/broadcast-recipient-webhook.ts) considers the contact's most recently created recipient row and a seven-day interval from send. A reply may have been prompted by a different campaign. A `scheduled` status exists in the model. No delayed broadcast launcher is present in the wizard or either cron handler.

## REST integrations and MCP

### External clients

Create a scoped API key in **Settings → API keys**. Store the plaintext immediately. [Key generation](src/lib/api-keys/keys.ts) uses a `fgito_live_` prefix, a random body, a stored SHA-256 digest and a display prefix. [Authentication](src/lib/auth/api-context.ts) checks the active key, rate limit and [required scope](src/lib/api-keys/scopes.ts), then establishes the account context. The application uses a privileged Supabase client for these requests. Never distribute Supabase service credentials as CRM API keys.

To check connectivity without modifying CRM records, set `FGITO_BASE_URL` to the CRM origin and `FGITO_API_KEY` to a scoped key in the calling shell, then request the key identity.

```bash
curl --fail --silent --show-error -H "Authorization: Bearer $FGITO_API_KEY" "$FGITO_BASE_URL/api/v1/me"
```

Expect `data.account` and `data.key.scopes`. Send JSON with `Content-Type: application/json`. [Responses](src/lib/api/v1/respond.ts) wrap results in `data` and failures in `error.code` and `error.message`. Check 401 for key validity, 403 for scope, 404 for inaccessible records and 429 for throttling. The default public API allowance is 120 requests per minute per key per running process. Honor `Retry-After`.

- [Pagination](src/lib/api/v1/pagination.ts) uses newest-first creation time and ID. Contact, conversation and message lists accept `limit` (default 50, maximum 100) and opaque `cursor`. Continue with `meta.next_cursor` until null.
- [Public phone inputs](src/lib/whatsapp/phone-utils.ts) require a leading `+` and country code. After formatting characters are removed, the app accepts 8–15 digits with a nonzero first digit. Contact POST finds or creates by phone, adding submitted tags to existing contacts. PATCH updates supplied fields and replaces the tag set if included.
- A message request uses `to` and `type` with `text`, `media_url`, a `template` object or `interactive_payload` as appropriate. The default type is text. A successful 201 returns internal and WhatsApp IDs. The shared [send target helper](src/lib/whatsapp/wa-identity.ts) can fall back to an existing WhatsApp business-scoped ID for a customer without a usable phone number. The public send-by-phone route still requires `to` in international phone format. It can create records before an upstream send fails. See [the public API guide](docs/public-api.md) for payload examples and [the actual handlers](src/app/api/v1) for accepted fields.

### Outbound webhook subscriptions

Register an HTTPS URL and one or more [event names](src/lib/webhooks/events.ts) with `webhooks:manage`. Keep the `whsec_…` signing secret returned once at creation. The three events are `conversation.created`, `message.received` and `message.status_updated`. These are emitted at explicit application call sites. A direct row write does not trigger a general-purpose change feed.

[Delivery](src/lib/webhooks/deliver.ts) POSTs `id`, `event`, `occurred_at`, `account_id` and `data`. It sets `X-Fgito-Event`, `X-Fgito-Webhook-Id` (endpoint ID) and `X-Fgito-Signature` in `t=<seconds>,v1=<hex>` format. [Signature verification](src/lib/webhooks/sign.ts) uses HMAC-SHA256 over the timestamp, a dot and the exact raw request body, with a default five-minute tolerance. Verify before parsing and deduplicate using the payload event ID.

Destination checks reject private and reserved addresses. [Pinned fetch](src/lib/webhooks/pinned-fetch.ts) binds the connection to the checked address. Delivery uses manual redirects, a five-second timeout and no durable retry queue. Success resets failures. The endpoint is disabled after 15 consecutive failures. Correct the receiver and PATCH `is_active` to true to clear the failure count.

### Optional MCP bridge

[mcp-server](mcp-server/README.md) is an independent Node package (`fgito-wacrm-mcp` 0.1.1, Node 22+). From that directory, run `npm ci` and `npm run build`. Configure the MCP client to run `node` with the absolute path to `mcp-server/dist/index.js` and inject the variables below. It communicates over standard input/output and calls the CRM's REST API. It does not open a database connection or listen on the app port.

| MCP process setting | Behavior |
| --- | --- |
| `FGITO_BASE_URL` | CRM origin, without `/api/v1`. The [client](mcp-server/src/client.ts) appends the API prefix. |
| `FGITO_API_KEY` | Dedicated scoped Fgito WACRM key. The underlying REST scopes still apply. |
| `FGITO_ENABLE_WRITES` | Off by default. Enables `create_contact`, `update_contact` and `send_message`. |
| `FGITO_ENABLE_BROADCASTS` | Requires writes enabled as well. Adds `send_broadcast` with an explicit `confirm: true` argument. |

Default [read tools](mcp-server/src/tools/read.ts) are `whoami`, `list_contacts`, `get_contact`, `list_conversations`, `get_conversation`, `list_messages` and `get_broadcast`. Even reading a broadcast requires the REST scope `broadcasts:send`. Choose scopes accordingly. See [MCP setup](docs/mcp.md).

## HTTP route inventory

The snapshot contains **59 API route files and one Auth callback**, with **87 explicitly exported method handlers**. Each path links to its implementation. Replace bracketed segments with actual values. Where permissions differ, the access column follows the method order. “Member” uses a signed-in account context or session and RLS. Agent and admin include higher roles. Only the last group uses Fgito WACRM bearer keys by default. The shared media route can also take a scoped key.

### Public entry points and protected service calls

| Path | Method | Access | Purpose |
| --- | --- | --- | --- |
| [`/api/health`](src/app/api/health/route.ts) | GET | Public | Version and database probe. |
| [`/auth/callback`](src/app/auth/callback/route.ts) | GET | Email link | Exchange code or verify token hash, then redirect. |
| [`/api/invitations/[token]/peek`](src/app/api/invitations/%5Btoken%5D/peek/route.ts) | GET | Public with token | Preview invitation status via token hash. |
| [`/api/invitations/[token]/redeem`](src/app/api/invitations/%5Btoken%5D/redeem/route.ts) | POST | Signed in with token | Redeem invitation into the destination account. |
| [`/api/media/[bucket]/[...path]`](src/app/api/media/%5Bbucket%5D/%5B...path%5D/route.ts) | GET | Member or `messages:read` | Authorize a private Storage object and issue a signed redirect. |
| [`/api/whatsapp/webhook`](src/app/api/whatsapp/webhook/route.ts) | GET, POST | Meta challenge / signature | Echo verification challenge or receive signed deliveries. |
| [`/api/automations/cron`](src/app/api/automations/cron/route.ts) | GET | Cron header | Resume time waits and expire reply waits. |
| [`/api/flows/cron`](src/app/api/flows/cron/route.ts) | GET | Cron header | Sweep inactive runs that exceeded the timeout. |

### Accounts and team

| Path | Method | Access | Purpose |
| --- | --- | --- | --- |
| [`/api/account`](src/app/api/account/route.ts) | GET, PATCH | Member / admin | Read workspace and role, or rename with `name`. |
| [`/api/account/members`](src/app/api/account/members/route.ts) | GET | Member | List the roster. Only admin and owner see email via this route. |
| [`/api/account/members/[userId]`](src/app/api/account/members/%5BuserId%5D/route.ts) | PATCH, DELETE | Admin | Set a non-owner `role` or remove the member. RPC restrictions apply. |
| [`/api/account/invitations`](src/app/api/account/invitations/route.ts) | GET, POST | Admin | List open invitations or create one with `role`, optional `label` and `expiresInDays`. |
| [`/api/account/invitations/[id]`](src/app/api/account/invitations/%5Bid%5D/route.ts) | DELETE | Admin | Revoke invitation. |
| [`/api/account/transfer-ownership`](src/app/api/account/transfer-ownership/route.ts) | POST | Owner | Transfer to `newOwnerUserId`. |
| [`/api/account/leave`](src/app/api/account/leave/route.ts) | POST | Non-owner member | Leave for a new personal account. |
| [`/api/account/api-keys`](src/app/api/account/api-keys/route.ts) | GET, POST | Member / admin | List key metadata or issue with `name`, `scopes`, optional `expiresInDays` up to 365. Plaintext returned once. |
| [`/api/account/api-keys/[id]`](src/app/api/account/api-keys/%5Bid%5D/route.ts) | DELETE | Admin | Revoke a key. |

### Inbox and WhatsApp

| Path | Method | Access | Purpose |
| --- | --- | --- | --- |
| [`/api/contacts/[id]/tags`](src/app/api/contacts/%5Bid%5D/tags/route.ts) | POST, DELETE | Agent | Add or remove a `tag_id` for the contact. |
| [`/api/quick-replies`](src/app/api/quick-replies/route.ts) | GET, POST | Member / agent | List or create a title and text or interactive content. |
| [`/api/quick-replies/[id]`](src/app/api/quick-replies/%5Bid%5D/route.ts) | PATCH, DELETE | Agent | Edit or delete a saved quick reply. |
| [`/api/whatsapp/config`](src/app/api/whatsapp/config/route.ts) | GET, POST, DELETE | Member / admin / admin | Inspect connection, save credentials or remove the local configuration. |
| [`/api/whatsapp/config/verify-registration`](src/app/api/whatsapp/config/verify-registration/route.ts) | GET | Member | Check token, number, subscription and registration marker. |
| [`/api/whatsapp/health`](src/app/api/whatsapp/health/route.ts) | GET | Member | Check channel state, quality and messaging limit. |
| [`/api/whatsapp/media/[mediaId]`](src/app/api/whatsapp/media/%5BmediaId%5D/route.ts) | GET | Member | Relay media by numeric Meta ID. |
| [`/api/whatsapp/send`](src/app/api/whatsapp/send/route.ts) | POST | Agent | Send by `conversation_id` or `contact_id` and `message_type`. |
| [`/api/whatsapp/react`](src/app/api/whatsapp/react/route.ts) | POST | Agent | Submit internal `message_id` and `emoji`. Empty emoji removes reaction. |
| [`/api/whatsapp/templates/submit`](src/app/api/whatsapp/templates/submit/route.ts) | POST | Admin | Submit a validated template for review. |
| [`/api/whatsapp/templates/[id]`](src/app/api/whatsapp/templates/%5Bid%5D/route.ts) | PATCH, DELETE | Admin | Edit or delete a template by local ID. |
| [`/api/whatsapp/templates/sync`](src/app/api/whatsapp/templates/sync/route.ts) | POST | Admin | Synchronize WABA templates from Meta. |
| [`/api/whatsapp/broadcast`](src/app/api/whatsapp/broadcast/route.ts) | POST | Agent | Send one template batch and return per-number results. |
| [`/api/whatsapp/broadcast/[id]/resume`](src/app/api/whatsapp/broadcast/%5Bid%5D/resume/route.ts) | POST | Agent | Claim a campaign and queue a bounded delivery pass with `scope`. |

### Automation and AI

| Path | Method | Access | Purpose |
| --- | --- | --- | --- |
| [`/api/automations`](src/app/api/automations/route.ts) | GET, POST | Member / agent | List or create from trigger, steps or starter `template`. |
| [`/api/automations/[id]`](src/app/api/automations/%5Bid%5D/route.ts) | GET, PATCH, DELETE | Member / agent / agent | Read tree, edit or toggle `is_active`, or delete. |
| [`/api/automations/[id]/duplicate`](src/app/api/automations/%5Bid%5D/duplicate/route.ts) | POST | Agent | Copy rule and steps into an inactive rule. |
| [`/api/automations/engine`](src/app/api/automations/engine/route.ts) | POST | Agent | Dispatch matching rules using `trigger_type`, `contact_id` and `context`. |
| [`/api/flows`](src/app/api/flows/route.ts) | GET, POST | Member / agent | List flows or create a draft, optionally from `template_slug`. |
| [`/api/flows/[id]`](src/app/api/flows/%5Bid%5D/route.ts) | GET, PUT, DELETE | Member / agent / agent | Read, save graph and metadata, or delete. |
| [`/api/flows/[id]/activate`](src/app/api/flows/%5Bid%5D/activate/route.ts) | POST | Agent | Set `status` to draft, active or archived. Validation blockers return 422. |
| [`/api/flows/[id]/runs`](src/app/api/flows/%5Bid%5D/runs/route.ts) | GET | Member | Read recent runs and their events. |
| [`/api/flows/templates`](src/app/api/flows/templates/route.ts) | GET | Signed in | List the starter flow catalogue. |
| [`/api/ai/config`](src/app/api/ai/config/route.ts) | GET, POST, DELETE | Member / admin / admin | Get redacted configuration, save or disconnect. |
| [`/api/ai/test`](src/app/api/ai/test/route.ts) | POST | Admin | Test provider, model and credentials. |
| [`/api/ai/playground`](src/app/api/ai/playground/route.ts) | POST | Agent | Test a sequence of messages. Returns reply and handoff flag. |
| [`/api/ai/draft`](src/app/api/ai/draft/route.ts) | POST | Agent | Provide `conversation_id` to generate a draft. |
| [`/api/ai/autoreply/[conversationId]`](src/app/api/ai/autoreply/%5BconversationId%5D/route.ts) | POST | Agent | Set `paused`, optionally `assign_to_me`. Resume resets AI state. |
| [`/api/ai/knowledge`](src/app/api/ai/knowledge/route.ts) | GET, POST | Member / admin | List documents or add `title` and `content`. |
| [`/api/ai/knowledge/[id]`](src/app/api/ai/knowledge/%5Bid%5D/route.ts) | GET, PATCH, DELETE | Member / admin / admin | Read document, edit and reindex, or delete. |
| [`/api/ai/knowledge/reindex`](src/app/api/ai/knowledge/reindex/route.ts) | POST | Admin | Rebuild the account knowledge index. |
| [`/api/ai/usage`](src/app/api/ai/usage/route.ts) | GET | Admin | Token reporting with optional `days` and `tz`. |

### Public REST API

| Path | Method | Access | Purpose |
| --- | --- | --- | --- |
| [`/api/v1/me`](src/app/api/v1/me/route.ts) | GET | Valid Fgito WACRM key | Inspect account, key ID and scopes. |
| [`/api/v1/contacts`](src/app/api/v1/contacts/route.ts) | GET, POST | `contacts:read` / `contacts:write` | Filter by `search` or `tag` UUID, or find/create by `phone`. |
| [`/api/v1/contacts/[id]`](src/app/api/v1/contacts/%5Bid%5D/route.ts) | GET, PATCH | `contacts:read` / `contacts:write` | Get or change `name`, `email`, `company` and `tags`. |
| [`/api/v1/conversations`](src/app/api/v1/conversations/route.ts) | GET | `conversations:read` | Filter by `status` and `contact_id`. |
| [`/api/v1/conversations/[id]`](src/app/api/v1/conversations/%5Bid%5D/route.ts) | GET | `conversations:read` | Get one thread. |
| [`/api/v1/conversations/[id]/messages`](src/app/api/v1/conversations/%5Bid%5D/messages/route.ts) | GET | `messages:read` | Page through thread messages and statuses. |
| [`/api/v1/messages`](src/app/api/v1/messages/route.ts) | POST | `messages:send` | Send by international phone number. |
| [`/api/v1/broadcasts`](src/app/api/v1/broadcasts/route.ts) | POST | `broadcasts:send` | Submit campaign and recipient parameters. Returns 202. |
| [`/api/v1/broadcasts/[id]`](src/app/api/v1/broadcasts/%5Bid%5D/route.ts) | GET | `broadcasts:send` | Poll status and recipient counters. |
| [`/api/v1/webhooks`](src/app/api/v1/webhooks/route.ts) | GET, POST | `webhooks:manage` | List or register a destination with `url` and `events`. |
| [`/api/v1/webhooks/[id]`](src/app/api/v1/webhooks/%5Bid%5D/route.ts) | GET, PATCH, DELETE | `webhooks:manage` | Read, update URL, events or activation, or delete. |

## Verification and operations

### Database calls to check after a migration

These are the RPCs referenced by the application, grouped by the behavior a maintainer can test. They are defined in [the SQL history](supabase/migrations). The final definition and grants matter when a function appears in several files.

| Feature | Functions | What a successful test shows |
| --- | --- | --- |
| Team | `peek_invitation`, `redeem_invitation`, `set_member_role`, `remove_account_member`, `leave_account`, `transfer_account_ownership` | Invitations and role transitions affect only the intended account and preserve an owner. |
| Inbox and contacts | `touch_presence`, `filter_contacts_by_tags`, `bump_conversation_on_inbound` | Presence refreshes, filtered pages preserve their count, and concurrent arrivals update unread counts. |
| Dashboard | `dashboard_overview` | Range and timezone changes return account-scoped results. |
| Automations | `increment_automation_execution_count`, `claimable_automation_executions` | Rule counters advance and due rows are selected across accounts. |
| Flows | `replace_flow_graph`, `increment_flow_execution_count`, `list_timed_out_flow_runs` | Graph saves, execution counts and timeout selection agree with run history. |
| Campaigns | `create_broadcast_with_recipients`, `acquire_broadcast_delivery_lease`, `renew_broadcast_delivery_lease`, `broadcast_delivery_in_flight` | Campaign creation, wizard progress and interruption detection agree. |
| AI | `match_ai_knowledge_fts`, `match_ai_knowledge_semantic`, `claim_ai_reply_slot` | Search respects account boundaries and reply slots enforce assignment and cap checks. |
| Integrations | `record_webhook_failure` | A failed delivery increments its own endpoint's failure count. |

These read-only SQL checks can be used in an authorized project SQL console. They inspect configuration and counts without selecting credentials, message bodies or customer details. They assume the complete schema is installed.

```sql
select extname, extversion
from pg_extension
where extname in ('uuid-ossp', 'vector');

select id, public, file_size_limit
from storage.buckets
where id in ('avatars', 'flow-media', 'chat-media')
order by id;

select tablename
from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public'
order by tablename;

select count(*) as due_now, min(run_at) as oldest_due
from public.automation_pending_executions
where status = 'pending' and run_at <= now();

select status, count(*) as executions
from public.automation_pending_executions
where status in ('pending', 'running', 'awaiting_reply')
group by status;
```

Look for both extensions, three private buckets, the six expected publication members and no growing overdue backlog. These checks do not verify RLS behavior or authenticate to Meta.

### Acceptance checks

Run these checks with isolated test accounts, controlled recipients and a staging callback. Several steps send messages or change stored data.

1. **Build and schema.** Run `npm ci`, `npm run lint`, `npm run typecheck`, `npm test` and `npm run build` with the intended test configuration. Run `npm ci` and `npm run typecheck` separately in `mcp-server`. Compare with [CI](.github/workflows/ci.yml). The snapshot includes 183 Vitest test files under [src](src) and eight [SQL check files](supabase/ci). The SQL workflow uses a disposable database. The root [Vitest configuration](vitest.config.ts) uses Node and dummy secrets.
2. **Health.** Request `GET /api/health`. [The probe](src/lib/health/report.ts) sends a privileged HEAD query to `accounts` with a two-second timeout and caches the result for five seconds per process. Expect 200, `status=ok`, the package version and `checks.database=ok`. A failure returns 503, `degraded` and `unreachable`. Compose checks every 30 seconds with a five-second timeout, three retries and a 15-second start period. The restart policy is `unless-stopped`. An unhealthy flag alone does not restart the container.
3. **Users.** Confirm owner signup, callback, password reset, invite redemption, role restrictions and removal. Test a separate account with its own contact data. Check that the intended account can retrieve its file and a different account cannot.
4. **Data and live updates.** Create a test contact, add a tag and custom field, create a deal and move it across stages. Open two agent sessions, assign a thread, check notification and presence updates, and confirm the dashboard changes without a full page reload.
5. **WhatsApp.** Verify the GET challenge, receive a signed message, reply and inspect the stored WAMID and delivery status. Check that an inbound replay creates no second message. Test one mirrored attachment, one signed outbound attachment and an approved template in the staging account.
6. **Rules and Flows.** Test a keyword, a branch, a one-minute wait and an interactive reply wait. Compare log and pending rows with the two cron responses. Test a Flow with an invalid reply, a valid reply, a human handoff and a timeout. Verify content consumption against the ordering above.
7. **Optional integrations.** Check API identity and scope refusal, then a signed event against a controlled receiver. Test AI draft before auto-reply and confirm takeover stops it. Send a tiny controlled campaign, inspect its recipients and verify the recovery path before scaling.

### Common failures

| Observation | First checks |
| --- | --- |
| App loads but login, history or live updates fail | Check the browser's built-in Supabase origin, key, network path, Auth callbacks, RLS and Realtime publication. Compare with the project's deployed API URL. A 200 health result checks only a single privileged database query. |
| Auth user exists but account is missing | Check the bootstrap trigger, profile row, account and database warnings from `handle_new_user`. A login retry will not recreate the signup trigger event. |
| Email links point to localhost or recovery fails | Verify Supabase Site URL, redirect allow-list, SMTP and PKCE browser. Request a fresh link after changing configuration. |
| Webhook 403 on GET or 401 on POST | Check stored verification string and original encryption key for GET. Check the signing app secret, signature header and unchanged raw body for POST. |
| Webhook 200 but inbox remains empty | Inspect server logs after acknowledgment, phone ID routing, WABA/app binding, token decryption, message uniqueness, database grants and runtime timeouts. Test a fresh inbound before concluding that Realtime is broken. |
| Media unavailable | Check object existence, owner prefix, private bucket policies, signed URL expiry, public reachability and mirroring. A Meta relay reference alone cannot recover deleted upstream media. |
| A rule never resumes | Check `run_at`, active state, parked step, same-contact supersession, both cron responses and scheduler logs. Inspect `automation_logs` for partial and failed steps. |
| AI stays silent | Check active message or keyword rules, Flow consumption, interactive replies, assignment, pause, cap, account rate limit and provider connectivity. |
| Broadcast remains in sending | Check tab or server interruption, pending recipients, locks and per-recipient failures. Wait for any live sender to finish before using the appropriate resume scope. |
| A release breaks sending or AI | Compare app revision and migration history, especially 074. Verify server-only credentials, original keyring, token access, template status and Graph version. |

### Production safeguards

- **Encryption and recovery.** [The encryption module](src/lib/whatsapp/encryption.ts) uses AES-256-GCM for new encrypted values. [Rotation](src/lib/whatsapp/secret-rotation.ts) covers WhatsApp access and verification tokens, AI and embeddings keys, and webhook signing secrets. Preserve all necessary keys outside the database. Add a higher numbered key on every instance while retaining older keys. From a matching source checkout, run `npm run secrets:reencrypt -- --dry-run`, review the target and counts, then `npm run secrets:reencrypt` during planned maintenance. Resolve failures and conflicts and repeat until no stale rows remain before retiring old runtime keys. Keep recovery keys for historical backups. See [rotation instructions](docs/encryption-key-rotation.md).
- **Backup scope.** Back up database and Storage files separately. [Supabase database backups](https://supabase.com/docs/guides/platform/backups) contain object metadata but omit file contents. Record Auth settings, redirects, email templates, secrets, scheduler jobs, Meta subscriptions, domain configuration and the deployed revision. Rehearse a restore with outbound traffic isolated.
- **Rate limits.** [The implementation](src/lib/rate-limit.ts) uses process memory. A restart resets counters and replicas do not share them. Per-minute examples include 60 user sends, 60 broadcast batch requests, 120 reactions, 30 manual rule dispatches, 20 AI drafts per user and 60 per account, and 30 AI auto-replies per account. Invitation peek and redemption allow 30 and 10 requests per minute per client IP, respectively. Use edge controls if a deployment needs shared limits.
- **Browser policy.** [Security headers](next.config.ts) include HSTS, frame denial, MIME sniffing protection and restricted permissions. CSP is **report-only**. The media and connection directives mention `*.supabase.co`. Review custom HTTPS and WSS origins before enforcing that policy with a self-hosted or custom-domain Supabase gateway.
- **Observability.** Track endpoint latency, failed sends, delivery status progression, job backlog, stale Flow runs, provider errors, storage growth and disabled outbound subscriptions. Protect application logs because operational errors can include phone numbers, IDs or provider details. The repository does not configure a centralized logging service, automatic backup policy or a durable retry worker for post-response tasks.

### Evidence and limits

The review inspected the tracked source tree, dependency manifests and lockfiles, dashboard and integration code, tests, migrations, SQL assertions, deployment files, release notes and project guides. The route inventory follows exported handlers. The table and RPC inventories follow SQL definitions and application call sites. Linked provider documentation supports the external configuration guidance. Where the README or UI suggests additional scheduling behavior, this guide describes the executable paths found at this revision.

The checkout had no installed project dependencies or configured backend. The application build, Vitest suite, migration replay, callbacks and delivery tests were not run during this documentation review. Actual hosting, project identity, data, deployed versions, API permissions, scheduler cadence, backups and CI outcomes require evidence from the environments concerned.
