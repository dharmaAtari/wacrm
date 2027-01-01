# 0005. Managing organizations from /admin

Status: accepted 1 January 2027.

## Context

Tasks 3.6 to 3.8 let a platform admin read and change organizations, plans and settings
(SAAS_ARCHITECTURE.md 6.2, 7.1, 8.1; decision 0004). Some of what the architecture lists
has no data yet, and the design system settles how details are shown.

## Decisions

1. Organization details open in a modal on `/admin/organizations`, not a page
   `/admin/organizations/[id]` (design system: details open in a modal).
2. The owner email in details and "resend setup email" is the login email
   (`auth.admin.getUserById`), never `profiles.email`, which the user can edit.
3. Usage shows counts only: users, contacts, automations, and whether WhatsApp is connected.
   No broadcast, storage or active-automation figure (no table for the first two; the third
   needs a wider guard).
4. Overview shows only what exists: organizations by status, trials ending in 7 days, payment
   due. No revenue, queue or worker figures until phases 6 and 8.
5. The `internal` plan cannot be edited. Prices cannot be edited.
6. Payments, invoices, export, delete, system page: later phases.

## Consequences

- No migration is needed: the functions of migrations 081 and 082 cover every change.
- The owner's email can differ between the list (from `profiles`) and the details (the login).
- Usage cannot show how close an organization is to its active-automation limit.
- The figures and screens left out are added with the phases that create their data.
