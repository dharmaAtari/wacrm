---
paths:
  - "src/app/**/*.tsx"
  - "src/components/**"
  - "src/app/globals.css"
  - "messages/**"
---

# Interface rules

- Follow `docs/DESIGN_SYSTEM.md`. Use tokens, never raw colors, radius or sizes.
- Modals for forms and details; page header and command bar on list pages.
- Icons come from `@/components/icons`.
- Every text comes from `messages/`, with the same key and placeholders in en, es, pt and ko.
- Loading, empty and error states; light, dark and phone width.
- Status is never shown by color alone.
