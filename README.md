# Fgito WACRM

WhatsApp CRM built on the official WhatsApp Business Cloud API: shared inbox,
contacts, sales pipelines, broadcasts, automations, flows and AI-assisted replies.

## Stack

Next.js, React, TypeScript, Tailwind CSS and Supabase (Postgres, Auth, Storage).

## Local setup

```bash
npm install
cp .env.example .env.local   # fill in Supabase and Meta values
npx supabase start           # local database; applies all migrations
npm run dev -- -p 5600
```

Open <http://localhost:5600>. `npx supabase status` prints the local URL and keys.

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
