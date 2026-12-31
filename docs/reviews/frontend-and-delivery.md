# Independent review: frontend and delivery

Scope: pages, components, hooks, i18n, accessibility, client data loading and realtime, dependencies and licences, Docker, CI, README and env example, test gaps. Report only; no code was changed.

"Verified" means confirmed by reading the code (not by running the app in a browser). "Suspected" depends on configuration, data volume or server behaviour that I did not reproduce. Line numbers are approximate to within a few lines.

## Check results

| Check | Result |
|---|---|
| `npm run typecheck` | Clean, no errors |
| `npm run lint` | 0 errors, 39 warnings (unused imports, hook dependency warnings, `<img>`, `window.location.href`) |
| `npm test` | 183 files: 181 passed, 2 failed. 2041 tests: 2039 passed, 2 failed. Both failures were 5 s timeouts (`src/i18n/icu-safety.test.ts`, `src/app/api/ai/usage/route.test.ts`) |
| The 2 failed files rerun with `--testTimeout=60000` | 5/5 passed. They are slow under load, not broken, and may be flaky in CI |
| `npm audit` | 3 (1 high `js-yaml`, 2 moderate `minimatch` and `@isaacs/nonrecursive-glob-match`), all development tooling |
| `npm audit --omit=dev` | 0 |
| `npm audit` in `mcp-server` | 0 |
| Message catalogues | `es`, `ko`, `pt` each have exactly the 2569 keys of `en` |

## Counts

Critical 0, High 2, Medium 15, Low 18.

## High

### H1. Unsent text and attachments follow the agent into another customer's chat
- `src/components/inbox/message-thread.tsx:1299`, `message-composer.tsx:147`. Verified.
- `MessageComposer` has no `key`, so its draft text, staged media, AI draft and interactive builder survive a conversation switch. Only the reply-to is reset.
- Scenario: an agent types a quote or attaches an invoice for customer A, clicks customer B, presses Enter. B receives A's content.
- Fix: `key={conversation.id}` on the composer, or a per-conversation draft store. Check the unmount cleanup of staged uploads when doing so.

### H2. "Delete pipeline" says deals are archived, but they are permanently deleted
- `messages/en.json:876` (`deletePipelineDesc`), `src/components/pipelines/pipeline-settings.tsx:206-252`, `supabase/migrations/001_initial_schema.sql:270` (`ON DELETE CASCADE`). Verified; no later migration changes the constraint.
- Scenario: an admin deletes an old pipeline after reading "This will archive all deals". Every deal in it is gone. The `es`, `ko` and `pt` texts say the same.
- Fix: correct the text in all four locales and require typing the pipeline name, or implement real archiving.

## Medium

### M1. Contact notes can be saved on the wrong contact
- `src/components/inbox/contact-sidebar.tsx:56-162`; same pattern for `newNote` in `contacts/contact-detail-view.tsx`. Verified.
- The note draft is not cleared when the contact changes, and sidebar fetches are not cancelled, so a slow response for A can render under B.
- Fix: key the panel by contact id and ignore stale responses.

### M2. Older messages from one thread can appear in another
- `src/app/(dashboard)/inbox/page.tsx:565`, `src/components/inbox/message-thread.tsx:398-431`, `src/lib/inbox/optimistic-messages.ts:108`. Verified.
- Scenario: click "load older", switch chats before it returns. A's messages are prepended to B.
- Fix: filter by `conversation_id` in `prependOlderMessages`, or drop the result if the conversation changed.

### M3. Reading history is interrupted by scroll jumps
- `src/components/inbox/message-thread.tsx:564`. Verified.
- Any change to `messages`, including a delivery tick, scrolls to the bottom.
- Fix: auto-scroll only when already near the bottom or a new last message arrives.

### M4. Enter sends half-composed Korean or other IME text
- `src/components/inbox/message-composer.tsx:256` and `:906`. Verified (no `isComposing` check anywhere in `src`). Korean is a shipped locale. `components/agents/ai-playground.tsx` has the same handler.
- Fix: return early when `e.nativeEvent.isComposing`.

### M5. Lists and totals are silently cut at the Supabase row cap
- `conversation-list.tsx:115`, `pipelines/page.tsx:103` (and `pipeline-analytics.tsx:62`). Suspected: depends on `max_rows`, 1000 by default.
- Scenario: an account with more than 1000 conversations cannot find the older ones, even by search; pipeline value is understated. Deal load errors are also swallowed and show an empty board.
- Fix: paginate, search and aggregate on the server.

### M6. Broadcasts are driven by the browser tab and can resend to customers
- `src/hooks/use-broadcast-sending.ts:462-575`. Loop behaviour verified; duplicate delivery suspected.
- Closing the tab stops the campaign part-way. If the server sends a batch but the response is lost or is not JSON (proxy 502; `res.json()` runs before `res.ok`), the whole batch is marked `failed`, and "Retry failed" sends it again. Recipient status updates ignore errors.
- Fix: move sending to a server-side queue with per-recipient idempotency. This is needed for SaaS anyway.

### M7. CSV export allows spreadsheet formula injection
- `src/app/(dashboard)/broadcasts/[id]/page.tsx:133`. Verified.
- Contact names come from WhatsApp profile names, which strangers control. A name starting `=` runs as a formula when an admin opens the export.
- Fix: prefix cells starting `= + - @`, tab or CR with `'` (keep phone numbers readable).

### M8. CSV import corrupts names and breaks on multi-line cells
- `src/lib/contacts/parse-contact-csv.ts:95-112`. Verified.
- All quote characters are removed from values, so `O'Brien` becomes `OBrien`. The file is split on newlines before quotes are parsed, so a quoted line break shifts rows. The broadcast CSV upload uses the same parser.
- Fix: use a proper CSV parser.

### M9. Focusing the embeddings key field deletes the stored key on save
- `src/components/settings/ai-config.tsx:400`. Verified against `api/ai/config/route.ts`.
- Focus clears the masked value and marks it edited; an empty edited value is sent as `null`, which clears the key.
- Scenario: an admin tabs through the form to change the prompt and saves. Semantic search stops working.
- Fix: clear only on actual typing, or restore the mask on blur.

### M10. Deleting a contact deletes the whole chat history without saying so
- `messages/en.json:599,603`, `001_initial_schema.sql:143` (conversations cascade from contacts, messages from conversations). Verified; migration 072 redefines the key and keeps the cascade.
- Fix: say that conversations and messages are deleted, or soft-delete.

### M11. Realtime subscriptions will not scale for a multi-tenant SaaS
- `src/hooks/use-realtime.ts:50-62`, `use-total-unread.ts:51`, `use-browser-notifications.ts:126`. Subscriptions verified unfiltered; load impact suspected.
- Every tab subscribes several times to all `messages`/`conversations` changes, with row security evaluated per subscriber.
- Fix: filter by account, share one subscription, or use broadcast channels.

### M12. Saved broadcast drafts are a dead end
- `src/app/(dashboard)/broadcasts/new/page.tsx:79`. Verified.
- A draft cannot be reopened, edited or sent, and it does not keep the CSV list or some audience settings.
- Fix: add resume/edit, or remove "Save draft".

### M13. No opt-out handling for marketing broadcasts
- `src/lib/broadcast-audience.ts`, broadcast wizard. Verified by search: no opt-out, unsubscribe or consent field.
- Scenario: a recipient replies STOP and keeps receiving campaigns, which risks WhatsApp quality rating, number restrictions and legal complaints against customers of the SaaS.
- Fix: store opt-out, set it from keywords, exclude it on the server.

### M14. The automation builder discards unsaved work without warning
- `src/components/automations/automation-builder.tsx:750`. Verified: no dirty flag or `beforeunload`.
- The flow editor warns only on reload or close; its back button and sidebar links also discard silently (`flows/header.tsx`).
- Fix: a shared unsaved-changes guard.

### M15. No component, hook or end-to-end tests
- `vitest.config.ts` uses the Node environment; there is no jsdom or browser testing. Verified.
- Inbox, composer, broadcast send loop, auth hook and realtime hooks are untested, which is where H1, M1-M3 and M6 sit. `mcp-server` has no tests. CI runs no dependency audit and no Docker build.
- Fix: add component tests for those areas, a few end-to-end smoke tests, `npm audit --omit=dev` and an image build in CI.

## Low

| # | Where | Problem and fix | Status |
|---|---|---|---|
| L1 | `message-thread.tsx:752` | Status change ignores the update error and shows success. Check the error. | Verified |
| L2 | `layout/header.tsx:21` | `/flows` and `/agents` are titled "Dashboard". Add them. | Verified |
| L3 | `message-composer.tsx` send button, `contact-sidebar.tsx` add note, contacts row menu and pagination, broadcast back button | Icon-only buttons with no accessible name. Add `aria-label`. | Verified |
| L4 | Broadcast step 2/4, deal form, contact detail, builders | Labels not linked to inputs or selects. Use `htmlFor`/`id`. | Verified |
| L5 | `layout/sidebar.tsx:181` | Closed mobile drawer is only moved off screen, so its links stay focusable. Use `inert`. Conversation status is shown by colour only. | Verified |
| L6 | `contacts/page.tsx:701-721` | Viewers see Edit/Delete row actions; a delete blocked by row security returns no error and would toast success. Gate with `useCan`. | Suspected |
| L7 | `pipeline-analytics.tsx:62`, `pipeline-board.tsx:109` | Deals in different currencies are added together and shown in the default one. | Verified |
| L8 | `deal-form.tsx:331` | "Open conversation" goes to `/inbox`, not that conversation. Use `/inbox?c=<id>`. | Verified |
| L9 | `api-keys-settings.tsx:249`, `ai-knowledge.tsx:229`, `ai-config.tsx:538` | Revoke key, delete document and remove AI config happen on one click. Confirm first. | Verified |
| L10 | `message-thread.tsx:296` | The 24-hour window timer only recalculates when messages change, so the composer can stay enabled after expiry. | Verified |
| L11 | `flows/flow-editor-state.tsx:376` | Edits made while a save is in flight are marked as saved. | Verified |
| L12 | signup `:58`, reset password `:67` | Minimum 6 characters; settings requires 8. Use one rule, at least 8, also in Supabase. | Verified |
| L13 | `broadcasts/page.tsx:77`, `broadcasts/[id]/page.tsx:187` | Unpaginated, unvirtualised lists; the detail page does not refresh while sending. | Verified |
| L14 | `.env.example:98` | Points to `docs/automations-and-cron.md`, which does not exist. Cron setup is only in `docs/docker.md`; README omits it, so Wait steps and flow timeouts silently never run after a README install. | Verified |
| L15 | `CLAUDE.md:1`, `next.config.ts:84` | Both refer to `AGENTS.md`, which was deleted. Restore it or remove the references. | Verified |
| L16 | `README.md:23` | Contains a personal/organisation GitHub clone URL; replace before giving the docs to customers. `docker-compose.yml:7-10` comment implies `.env.local` fills build args; it needs `--env-file .env.local` (documented in `docs/docker.md`). | Verified |
| L17 | `Dockerfile`, `public/opus/encoderWorker.min.js` | No third-party notices; the Opus worker carries no copyright line although it embeds BSD-licensed code. Ship a notices file. | Verified |
| L18 | `next.config.ts` | CSP is report-only with `unsafe-inline`/`unsafe-eval`, and `connect-src` allows only `*.supabase.co`, which would block a self-hosted Supabase once enforced. | Verified |

## Licences and selling

- Nothing found that blocks selling this as SaaS. No GPL, AGPL, SSPL or unknown licences in `package-lock.json`: mostly MIT, Apache-2.0, ISC, BSD, plus MPL-2.0 (development tools), CC-BY-4.0 (`caniuse-lite`) and LGPL-3.0 (`sharp` native libraries used by Next image handling).
- LGPL, BSD and attribution duties matter mainly if you hand out the Docker image; see L17.
- The project is MIT. `LICENSE` keeps the original author's copyright line next to Fgito's. Keep both in the repository and in any copy of the code you distribute.
- This is an engineering reading, not legal advice.

## Not covered

- Nothing was run in a browser: no visual, contrast, screen-reader, mobile or realtime testing. No `next build`, no containers.
- Read with styling lines filtered out, so layout and colour issues were not reviewed there: most settings components, automation builder, flow editor, agents and notifications.
- Skimmed or read only in part: `components/tremor/*`, `components/ui/*` other than dialog and gated button, `interactive-preview`, the markup of the WhatsApp config, template manager and API key dialogs, broadcast step 1, `flows/shared.tsx`, validation panel, import modal markup.
- Not reviewed: `mcp-server` source, `scripts/`, `globals.css`, `CONTRIBUTING.md`, translation quality, design-system conformance.
- API routes, database policies and server libraries are outside this area and were only consulted where a UI finding depended on them.
