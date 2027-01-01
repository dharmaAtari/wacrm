# Fgito WACRM

WhatsApp CRM built on the official WhatsApp Business Cloud API: shared inbox,
contacts, sales pipelines, broadcasts, automations, flows and AI-assisted replies.

## Stack

Next.js, React, TypeScript, Tailwind CSS and Supabase (Postgres, Auth, Storage).

## Local setup

Follow these steps in order on a new machine.

### Step 1: Install the tools

- [Git](https://git-scm.com/)
- [Docker Desktop](https://www.docker.com/products/docker-desktop/), and start it
- [Node.js](https://nodejs.org/) 22.12 or newer

### Step 2: Get the code

```bash
git clone https://github.com/dharmaAtari/wacrm.git
cd wacrm
git switch rebrand/fgito-wacrm   # skip once this branch is merged into main
npm install
```

### Step 3: Start the database

```bash
npx --yes supabase@2.113.0 start -x "vector,logflare"
```

Run the Supabase CLI on your own machine like this, not through the Docker
launcher (`docker-compose.supabase.yml`): the launcher likely cannot mount the
password email template (found by reading the code, not by running it).

This starts Supabase and applies all migrations. The first run can take 15
minutes or more. If it ends with `container is not ready: unhealthy`, run the
command again.

### Step 4: Create the settings file

```bash
cp .env.example .env.local
```

### Step 5: Get the database keys

```bash
npx --yes supabase@2.113.0 status
```

### Step 6: Create an encryption key

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Step 7: Fill in `.env.local`

| Setting | Value |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | `http://127.0.0.1:45321` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `anon key` from step 5 |
| `SUPABASE_SERVICE_ROLE_KEY` | `service_role key` from step 5 |
| `ENCRYPTION_KEY` | output of step 6 |
| `NEXT_PUBLIC_SITE_URL` | `http://localhost:5600` |
| `META_APP_SECRET` | your Meta app secret; needed to receive WhatsApp messages |

Never commit or share `.env.local`. Keep `ENCRYPTION_KEY` unchanged once
WhatsApp settings are saved, or they cannot be read.

### Step 8: Run the app

```bash
npm run dev -- -p 5600
```

### Step 9: Create your account

Open <http://localhost:5600/signup> and sign up. A new machine starts with an
empty database.

## Daily use

Start:

```bash
npx --yes supabase@2.113.0 start -x "vector,logflare"
npm run dev -- -p 5600
```

Stop the database (data is kept). Press Ctrl+C to stop the app.

```bash
npx --yes supabase@2.113.0 stop
```

Never add `--no-backup`: it erases your data.

After pulling new code:

```bash
git pull
npm install
npx --yes supabase@2.113.0 migration up
```

Set `NEXT_PUBLIC_APP_LOCALE` to `en`, `ko`, `pt` or `es` to choose the UI language.

## Documentation

- [Docker](./docs/docker.md)
- [Auth emails](./docs/auth-emails.md)
- [Public API](./docs/public-api.md)
- [MCP server](./docs/mcp.md)
- [Several WhatsApp Business Accounts](./docs/multi-waba.md)
- [WhatsApp connection troubleshooting](./docs/whatsapp-connection-troubleshooting.md)
- [Encryption key rotation](./docs/encryption-key-rotation.md)

## License

See [LICENSE](./LICENSE).
