# AGENTS.md

The single source of rules for anyone, human or AI, working in this repository.
`CLAUDE.md` imports this file and adds only Claude-specific workflow.

<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## 1. What this is

Fgito WACRM: a WhatsApp CRM on the official WhatsApp Business Cloud API, with a shared inbox,
contacts, sales pipelines, broadcasts, automations, flows and AI-assisted replies.
Next.js, React, TypeScript, Tailwind CSS and Supabase (Postgres, Auth, Storage).
It is being turned into a SaaS product that is sold to many separate businesses.

## 2. Where things are

| What | Where |
|---|---|
| Screens and API routes | `src/app/` |
| Server logic | `src/lib/` |
| Database schema and row-level security | `supabase/migrations/` |
| Database checks that CI runs | `supabase/ci/` |
| Translations (en, es, pt, ko) | `messages/` |
| MCP server (its own package) | `mcp-server/` |
| Design system (mandatory for UI) | `docs/DESIGN_SYSTEM.md` |
| SaaS plan, architecture and tasks | `docs/SAAS_PLAN.md`, `docs/SAAS_ARCHITECTURE.md`, `docs/phase.md` |
| Open code review findings | `docs/reviews/README.md` |
| Decisions | `docs/decisions/` |
| How we work, the pipeline | `docs/workflow.md` |
| Specs and plans | `docs/superpowers/specs/`, `docs/superpowers/plans/` |

## 3. Commands

```bash
npm install
npm run dev           # a server may already be running; do not stop one you did not start
npm test              # vitest
npm run typecheck
npm run lint          # 0 errors expected
npm run build
```

- The local database runs in Docker: see the `local-stack` skill.
- Do **not** run `npm run format`. The repository is not Prettier-clean, so it rewrites hundreds of files.
- Some slow tests can pass the default time limit on Windows. Rerun a timeout with
  `npx vitest run <file> --testTimeout=30000` before calling it a failure.

## 4. Hard rules

**Security is the top priority.** It comes before speed, features, deadlines and a tidy plan.

- When security and anything else conflict, security wins. Say what it costs.
- A security fault you notice is reported to the owner at once, in plain words, even if it is outside your task.
  Do not work around it, hide it in an approved list, or weaken a check to make it pass.
- Work is not done while a known security fault in it is open.
- New tables, functions, routes and files start with no access. Grant only what is needed, to the role that needs it,
  and revoke the defaults the database or framework adds on its own.

1. **One business never sees another's data.** Every table with business data has `account_id` and
   row-level security. Links between rows stay inside one account.
2. **The service-role client skips row-level security.** Every query made with it (`supabaseAdmin()`)
   filters by an `account_id` that came from a checked session, API key or webhook, never from the request body.
3. **Roles are checked on the server.** Use `requireRole` or `requireApiKey`, and the predicates in
   `src/lib/auth/roles.ts`. Hiding a button is not a permission check.
4. **Every incoming webhook is verified** by its signature before anything is read from it.
5. **Stored secrets stay encrypted** with `src/lib/whatsapp/encryption.ts`, and the browser can never
   select those columns.
6. **Requests to an address a user typed** go through the guards in `src/lib/webhooks/ssrf.ts` and `pinned-fetch.ts`.
7. **No secrets, tokens or message text in logs or error responses.** Unknown errors become a generic 500.
8. **Migrations are add-only.** A new numbered file for every schema change; never edit a deployed one.
9. **Unclear means refuse.** A missing account, role or signature never counts as allowed.
10. **All text a user sees comes from `messages/`**, in all four languages.
11. **UI follows `docs/DESIGN_SYSTEM.md`.**

## 5. How we work

- Test first. Write the failing test, then the code.
- One task per commit. The message says what and why.
- A choice that changes the SaaS architecture gets a record in `docs/decisions/`.
- Do not add dependencies without a reason in the commit message.
- Never reset or wipe a database, and never push, unless the owner asks.

## 6. Security-reviewed code

A change to any of these needs a SAFE from `security-reviewer`. This is the only copy of the list.

| Path or code | Why |
|---|---|
| `src/app/api/`, `src/proxy.ts`, `next.config.ts` | What the outside world can reach |
| `src/lib/auth/`, `supabase/`, `api/`, `api-keys/` | Who the caller is and what they may do |
| `src/lib/whatsapp/`, `webhooks/`, `storage/` | Tokens, signatures, outgoing requests, files |
| `src/lib/ai/`, `flows/`, `automations/` | Run with the service role and send messages |
| `src/lib/rate-limit.ts` | Abuse limits |
| `supabase/migrations/`, `supabase/ci/` | Row-level security and grants |
| `mcp-server/` | Acts with an API key |
| `src/guards/` | Weakening these tests weakens hard rules 2 and 3 |
| Any other code that reads a secret, uses the service role or sends data out | Same rules, wherever it is |

## 7. Definition of done

- [ ] `npm test`, `npm run typecheck` and `npm run lint` pass
- [ ] `task-reviewer` approved
- [ ] `security-reviewer` approved, if any security-reviewed code changed (section 6)
- [ ] A screen change was looked at in light, dark and phone width
- [ ] A schema change applies to the local database and has a check in `supabase/ci/`
