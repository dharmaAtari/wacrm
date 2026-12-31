# 0001. Agentic workflow

Status: accepted, 31 December 2026

## Context
Work is done largely with AI coding tools. They need one set of rules, narrow roles and independent review.

## Decision
`AGENTS.md` holds the rules and `CLAUDE.md` imports it. Superpowers brainstorms, plans and builds;
gstack reviews plans and branches, tests in the browser and ships. Project agents in `.claude/agents/`
replace general-purpose subagents. Fable checks architecture, Opus plans and reviews, Sonnet builds.

## Consequences
- Change a rule in `AGENTS.md` only. The list of security-reviewed code lives only there.
- Reviewers report and do not edit.
