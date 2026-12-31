# Code review, 31 December 2026

Three independent reviewers read the code. Nothing was changed. Details, with file and line for every finding:

| Report | Critical | High | Medium | Low |
| --- | --- | --- | --- | --- |
| [Backend and reliability](backend.md) | 2 | 6 | 18 | 10 |
| [Security and tenant isolation](security.md) | 0 | 0 | 5 | 10 |
| [Screens, tests and delivery](frontend-and-delivery.md) | 0 | 2 | 15 | 18 |

Some findings appear in two reports (CSV injection, browser-driven broadcasts, rate limits, opt-out).

**Checks:** typecheck clean; lint 0 errors, 39 warnings; 2,039 of 2,041 tests pass at the default timeout (the two failures pass with a longer one); production dependencies have no known advisories; no dependency licence found that blocks selling.

**Limits:** nothing was reproduced against a live database, Meta or a browser, and there was no live two-account test.

## Fix now, before any real customer

These are not solved by the SaaS phases.

| Finding | Where |
| --- | --- |
| Text or a file typed for one customer can be sent to the next one selected | frontend H1 |
| "Delete pipeline" says deals are archived; they are permanently deleted | frontend H2 |
| A contact note can be saved on the wrong contact; one chat's messages can appear in another | frontend M1, M2 |
| Clicking into the embeddings key field deletes the stored key on save | frontend M9 |
| Deleting a contact deletes the whole chat history without saying so | frontend M10 |
| CSV export can run a formula in Excel from a customer's profile name | security M1 |
| One bad item drops the rest of a webhook batch; most Meta calls have no timeout | backend H2, H6 |
| Out-of-office can be 5.5 hours off; deals in different currencies are added together | backend M9, M16 |
| Nothing calls the scheduled jobs, so wait steps never resume | backend M13 |

## Solved by a planned phase (check them when you build it)

| Finding | Phase in [phase.md](../phase.md) |
| --- | --- |
| Incoming messages lost on restart or database error (backend C1) | 6 |
| Broadcasts sent twice, stopping part way, or depending on the browser tab (backend C2, H1, H5; frontend M6) | 6 |
| Admins can edit any column of their account row (security M5) | 2 |
| No marketing opt-out (frontend M13) | 5 |
| Shared rate limits (backend M18; security M4) | 12, consider earlier |

**Broadcast warning:** until phase 6 is done, do not press Resume on a broadcast that was started through the API.
