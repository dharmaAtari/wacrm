# Running with Docker

The repo ships a multi-stage `Dockerfile` (Next.js standalone output,
runs as a non-root user) and a `docker-compose.yml` with an `app`
service and a `ticker` service for the scheduled jobs. Supabase is external — point the app at your hosted
(or self-hosted) Supabase project via env vars; no database container
is included.

## Quick start

1. Copy the env template and fill it in:

   ```bash
   cp .env.example .env.local
   ```

2. Build and start (the `--env-file` flag is required — Compose only
   reads `.env` by default for `${VAR}` substitution, and this project
   keeps its config in `.env.local`):

   ```bash
   docker compose --env-file .env.local up --build -d
   ```

3. The app is served on [http://localhost:3000](http://localhost:3000)
   (publish it elsewhere with `HOST_PORT=8080` in `.env.local`).

> Use `HOST_PORT`, not `PORT`, to move the published port. `PORT` is
> what the server listens on _inside_ the container, and `env_file`
> would inject it there — leaving the app on a port the mapping and
> the healthcheck don't target. Compose pins it to 3000 for that
> reason.

## Health check

`GET /api/health` needs no sign-in and is never cached. It answers:

```json
{ "status": "ok", "version": "0.8.2", "checks": { "database": "ok" } }
```

- `version` is the release from `package.json`.
- **200** when the app can reach Supabase, **503** with
  `"status": "degraded"` and `"database": "unreachable"` when it
  can't. The response never includes error details.
- The database check is a single `HEAD` query with a 2-second timeout,
  and its result is reused for 5 seconds, so frequent polling costs
  at most one query every 5 seconds per container.
- The Compose healthcheck uses it, so `docker compose ps` shows the
  container as `unhealthy` while Supabase is unreachable. Compose does
  not restart an unhealthy container on its own.
- Point a reverse proxy health check (for example Caddy's
  `health_uri /api/health`) or an uptime monitor at the same path.

## Build-time vs runtime variables

- `NEXT_PUBLIC_*` variables are **inlined into the client bundle at
  build time**. They are passed as Docker build args by
  `docker-compose.yml`. If you change any of them, rebuild:
  `docker compose --env-file .env.local up --build -d`. This includes
  `NEXT_PUBLIC_APP_LOCALE` (`en | ko | pt | es`), so the UI language is
  fixed per image.
- Everything else (`SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`,
  `META_APP_SECRET`, …) is read at **runtime** from `.env.local` via
  `env_file` and is never baked into the image — safe to change with
  just a container restart.

## Plain Docker (no Compose)

```bash
docker build \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key \
  -t Fgito WACRM .

docker run -d --env-file .env.local -e PORT=3000 -p 3000:3000 Fgito WACRM
```

## Client IP behind a reverse proxy

Per-IP rate limits (for example on invitation links) need the caller's
real IP. A Next.js route handler can't see the socket address, so the
app reads it from a header your proxy sets. Choose that header with
`TRUSTED_CLIENT_IP_HEADER` in `.env.local`:

| Your setup | Setting |
|---|---|
| Behind Cloudflare (proxied DNS) | `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip` |
| nginx or Caddy that overwrites `X-Real-IP` | `TRUSTED_CLIENT_IP_HEADER=x-real-ip` |
| A proxy that appends to `X-Forwarded-For` | `TRUSTED_CLIENT_IP_HEADER=x-forwarded-for` |

- When it is set, only that header is read. If a request arrives
  without it, every such request shares one `unknown` bucket rather
  than trusting another header.
- For `x-forwarded-for` the right-most entry is used: the one your
  proxy appended. Entries to its left come from the client and can be
  forged.
- Only trust a header that your proxy always overwrites, and only when
  the app can't be reached except through that proxy. With Cloudflare,
  that means the origin accepts traffic from Cloudflare's IP ranges
  only; otherwise anyone can send their own `CF-Connecting-IP`.
- When it is unset, the app keeps the older behaviour: `X-Real-IP`,
  then the right-most `X-Forwarded-For` entry. That works behind a
  proxy that sets either header, but a client that reaches the app
  directly can set them itself and dodge the limit. Set the variable
  on any public deployment.

## Notes

- Database migrations under `supabase/` are **not** run by the
  container — apply them with the Supabase CLI as described in the
  README.
- Received attachments are copied into the `chat-media` Supabase
  Storage bucket, because Meta deletes media roughly 30 days after it
  arrives and the copy is the only thing that outlives that. It grows
  with inbound volume, so it's worth watching your project's storage
  quota. Turn it off per account under Settings → WhatsApp →
  Attachment Storage; attachments received while it's off become
  unviewable once Meta drops them. Files over 16 MB (the bucket's
  limit) are never copied.
- The `avatars`, `flow-media` and `chat-media` buckets are private
  (migration 069). The app serves their files through
  `GET /api/media/<bucket>/<path>`, which checks that the signed-in user
  belongs to the account that owns the file and redirects to a signed
  URL valid for 15 minutes. Media sent to WhatsApp gets a signed URL
  valid for 24 hours, created when the message is sent, so
  `SUPABASE_SERVICE_ROLE_KEY` must be set. Don't switch these buckets
  back to public in the Supabase dashboard: anyone with a link could
  then read every customer attachment.

## Scheduled jobs

Automation Wait steps and flow timeouts only move when
`GET /api/automations/cron` and `GET /api/flows/cron` are called. The
`ticker` service (`scripts/ticker.mjs`) calls both every minute.

- Set `AUTOMATION_CRON_SECRET` in `.env.local` to a long random value
  (`openssl rand -hex 32`). The app checks it and the ticker sends it in
  the `x-cron-secret` header.
- Without it the ticker exits at once, and Compose keeps restarting it.
  The same happens if you leave out `--env-file .env.local`.
- `docker compose logs ticker` shows failed calls: the route and the
  status code or error name. Nothing is logged when a call succeeds.
- A call is given up after 5 minutes, and a route is not called again
  until its last call has ended.
- It calls `http://app:3000`. To call another address, set
  `CRON_BASE_URL`. Use `https` for anything outside the Compose network,
  because the secret travels in a header. Redirects are not followed.
- `CRON_BASE_URL` is a host and port only; one with a path is refused.
  The ticker warns at start about plain `http` to any host other than
  `app`, `localhost` or `127.0.0.1`.
- Run one ticker per deployment.

### Before you start the ticker for the first time

Waits that fell due while nothing called the routes run at once, and can
message customers long after the fact. Count them first, in the Supabase
SQL editor:

```sql
select count(*), min(run_at)
from automation_pending_executions
where status = 'pending' and run_at < now();
```

Decide which to drop, and expire those before you start the ticker (put
your own cut-off time in place of the example):

```sql
update automation_pending_executions
set status = 'expired'
where status = 'pending' and run_at < '2027-01-01T00:00:00Z';
```

Then start one ticker, and only one.

Without Compose, run `node scripts/ticker.mjs` with those two variables,
or point an external scheduler at the two routes. Both answer 503 until
`AUTOMATION_CRON_SECRET` is set.

## Local Supabase with Docker only

> **Start and stop with the CLI on your machine for now.** The launcher below
> likely cannot mount the password email template (found by reading the code,
> not by running it), so the "forgot password" and setup emails would carry no
> usable link. With Docker and Node.js:
>
> ```bash
> npx --yes supabase@2.113.0 stop
> npx --yes supabase@2.113.0 start -x "vector,logflare"
> ```
>
> `status` and `migration up` work the same way. Never add `--no-backup` to
> `stop`: it erases your data.

For development. Needs Docker; no Node.js or Supabase CLI on your machine.

```bash
# Start the database, login and storage, and apply all migrations
docker compose -f docker-compose.supabase.yml run --rm --build supabase

# Show the URL and keys to put in .env.local
docker compose -f docker-compose.supabase.yml run --rm supabase status

# Apply new migrations after pulling changes
docker compose -f docker-compose.supabase.yml run --rm supabase migration up

# Stop (data is kept)
docker compose -f docker-compose.supabase.yml run --rm supabase stop
```

**Upgrading to the send gate (migrations 087 to 090):** apply 087 to 090
together, before you run the new code (`migration up` applies all four), or
every send fails and deliveries that hold a STOP are answered 500. Until the
new code runs, the old code cannot submit, sync or edit templates. After the upgrade, every
account presses "Sync from Meta" once; until then its templates count as
Marketing.

The first run downloads several gigabytes and can take 15 minutes or more on
Windows. If it ends with `container is not ready: unhealthy`, run the start
command again; a slow first-time setup can exceed the health check. From `status`, copy `API URL`,
`anon key` and `service_role key` into `NEXT_PUBLIC_SUPABASE_URL`,
`NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`.
Ignore the host name in the printed URLs and use `127.0.0.1`.

The app container cannot reach Supabase at `127.0.0.1`. Run the app with
`npm run dev -- -p 5600` alongside this local stack.

This setup uses local default keys. Do not use it in production.
