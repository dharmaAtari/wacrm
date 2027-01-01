---
name: local-stack
description: How to run Fgito WACRM locally - Supabase in Docker, migrations, the dev server - and what to check when it misbehaves. Use when starting the app, applying migrations locally, testing against the local database, or diagnosing connection or upstream errors.
---

# Local stack

Full first-time steps are in `README.md` ("Local setup") and `docs/docker.md`.

```bash
npx --yes supabase@2.113.0 start -x "vector,logflare"   # start
npx --yes supabase@2.113.0 status                       # addresses and keys
npx --yes supabase@2.113.0 migration up                 # apply new migrations
npx --yes supabase@2.113.0 stop                         # stop
npm run dev
```

- Use the CLI on the host, as above (needs Docker and Node.js). The
  `docker compose -f docker-compose.supabase.yml` launcher likely cannot mount the recovery email
  template (found by reading the code, not by running it), which would break the password email.
- Never add `--no-backup` to `stop`: it erases the data.

- `status` prints secret keys. Do not copy them into a file, a log or a reply.
- A dev server may already be running. Use it; do not stop one you did not start.
- "An invalid response was received from the upstream server" comes from the Supabase gateway:
  check the containers ending in `_fgito-wacrm` with `docker ps` and `docker logs`.
- Never reset the database or remove volumes without asking.
- Real WhatsApp sending and receiving needs a connected number and a public address for webhooks.
