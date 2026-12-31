@AGENTS.md

# Claude Code in this repository

Everything in `AGENTS.md` applies. This file adds only how Claude Code works here.

## Design system (mandatory for all UI work)

Before creating or changing any page, component, modal or style, read `docs/DESIGN_SYSTEM.md` and follow it exactly. It applies to new features too, including admin and billing screens.

- Modals for forms and details. No side panels or drawers (except phone navigation).
- One left sidebar, one menu level.
- Colors, radius (4px; 8px modals), spacing and type come from the tokens. No raw values in components.
- Source Sans 3, Fluent System Icons (regular). Never Segoe, Office or Fabric icons, or Microsoft/Azure names and logos.
- Every screen works in light and dark and at phone width, with loading, empty and error states.
- Reference screens: the design canvas linked in `docs/DESIGN_SYSTEM.md`.

If a screen needs something the design system does not cover, say so and add it to `docs/DESIGN_SYSTEM.md` in the same change.

## Pipeline (one owner per stage)

| Stage | Owner | Model |
|---|---|---|
| 1. Brainstorm into a spec | Superpowers brainstorming, main session | Opus |
| 2. Plan review | gstack `/gstack-autoplan` (or `/gstack-plan-eng-review`), main session | Opus |
| 3. Architecture check | `architect` agent | Fable |
| 4. Task plan | Superpowers writing-plans, main session | Opus |
| 5. Build | Superpowers subagent-driven-development, dispatching `implementer` / `ui-implementer` | Sonnet |
| 6. Per-task review | `task-reviewer` agent | Opus |
| 7. Branch review | gstack `/gstack-review`, plus `security-reviewer` when needed | Opus |
| 8. Test | `qa-tester` agent, and gstack `/gstack-qa` in the browser | Sonnet |
| 9. Ship | gstack `/gstack-ship` | Opus |

Do **not** use gstack's planning skills and Superpowers' writing-plans for the same step.
Diagram and daily commands: `docs/workflow.md`.

## Writing task plans (this overrides Superpowers writing-plans)

A plan is detailed and has **no code**: no function bodies, no test code, no code blocks except commands to run.
The builder (Sonnet) writes all the code, tests included. Each task states, in plain words:

- **Files** to create or change.
- **Interfaces**: each new or changed function, route or table, with its exact name, what goes in and what comes out.
- **Test cases**: numbered, each with a name, the starting situation, the action and the exact expected result.
  Security-reviewed code (`AGENTS.md` section 6) has at least one case that must be refused.
- **Rules that apply**: the hard rules, design system points and translation keys for this task.
- **Done when**: the commands to run and what they must show.

Name every decision. If the builder could reasonably write two different things, the plan is not detailed enough.

## Agent routing (this overrides Superpowers defaults)

When a Superpowers skill says to dispatch a `general-purpose` subagent:

- implementation task: use `implementer`; if it is mainly screens or components, use `ui-implementer`
- task review: use `task-reviewer`
- anything touching security-reviewed code (`AGENTS.md` section 6): also run `security-reviewer` before the task is marked done
- before a task that uses a WhatsApp or Meta API in a new way: run `meta-researcher` and pass its findings in the task
- always state the model on dispatch; never let a subagent inherit the session model by accident

## Model policy

- **Fable**: architecture and plan checks (`architect`).
- **Opus**: workflow planning, reviews, the main session (`task-reviewer`, `security-reviewer`).
- **Sonnet**: building, tests, research (`implementer`, `ui-implementer`, `qa-tester`, `meta-researcher`).
- If `fable` is not available, use `opus` and say so.
