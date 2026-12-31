---
paths:
  - "src/app/api/**"
  - "src/lib/{auth,supabase,api,api-keys,whatsapp,webhooks,storage,ai,flows,automations}/**"
  - "src/middleware.ts"
  - "mcp-server/**"
---

# Server code rules

- Start a route with `requireRole(...)` or, under `api/v1`, `requireApiKey(request, scope)`.
- Turn errors into responses with `toErrorResponse` / `toApiErrorResponse`. Never return `err.message` for an unknown error.
- With `supabaseAdmin()`, add `.eq('account_id', accountId)` to every query, and check that ids from the request belong to that account.
- Never take `account_id`, a role or a user id from the request body.
- Verify a webhook signature before parsing what it says.
- Fetch a user-supplied address only through the SSRF guards in `src/lib/webhooks/`.
- The rate limiter is in memory, so it does not limit across several server copies.
- A test covers the refused case, not only the allowed one.
- After the change, `security-reviewer` must return SAFE.
