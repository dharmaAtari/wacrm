# 0002. Where tests that write may run

Status: accepted, 31 December 2026

## Context
Phase 1 adds SQL checks and integration tests that create logins, accounts and rows.
The local database holds the owner's real data. CI has a throwaway database.

## Decision
- SQL checks that write run only as one psql session with ON_ERROR_STOP, inside BEGIN and ROLLBACK.
  Deliberate breakage uses new objects created in that transaction.
- Integration tests run only against a local Supabase address. They remove what they made by exact id,
  account before login.
- They never call the cron routes, the automation engine or the webhook. Routes that reach Meta are
  tested for refusal only until a Meta stub exists.
- A database reset appears only in workflow files.

## Consequences
- A leftover test login fails the next run instead of being swept up.
- A fault that needs a migration is raised with the owner first, because the architecture reserves 075 onwards.
