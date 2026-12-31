# How we work

The rules are in `AGENTS.md`. Claude-specific routing and models are in `CLAUDE.md`.

```mermaid
flowchart TD
    A[Task from docs/phase.md or a new idea] --> B["1. Brainstorm into a spec"]
    B --> C["2. Plan review"]
    C --> D{"3. architect"}
    D -- CHANGES_NEEDED --> B
    D -- APPROVED --> E["4. Task plan"]
    E --> F["5. Build one task<br/>implementer or ui-implementer"]
    R[meta-researcher] -.-> F
    F --> G{"6. task-reviewer"}
    G -- CHANGES_NEEDED --> F
    G -- APPROVED --> H{"Security-reviewed code?<br/>AGENTS.md section 6"}
    H -- yes --> S{"security-reviewer"}
    S -- UNSAFE --> F
    S -- SAFE --> I{More tasks?}
    H -- no --> I
    I -- yes --> F
    I -- no --> J["7. Branch review"]
    J --> K["8. Test<br/>qa-tester"]
    K -- FAIL --> F
    K -- PASS --> L["9. Ship"]
```

## In Claude Code

| To | Type |
|---|---|
| Start new work | "Let's brainstorm <idea>" |
| Review a spec | `/gstack-autoplan` |
| Check the architecture | "Ask the architect agent to check docs/superpowers/specs/<file>" |
| Write the task plan | "Write the plan" |
| Build | "Execute the plan with subagent-driven development" |
| Review the branch | `/gstack-review` |
| Test | "Ask qa-tester to test this" |
| Ship | `/gstack-ship` |

Superpowers and gstack must be installed for the skills above.
