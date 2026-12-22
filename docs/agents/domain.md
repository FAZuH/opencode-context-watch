# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`docs/dev/domain-model.md`**, or
- **`CONTEXT-MAP.md`** at the repo root if it exists. It points at one domain model file per context. Read each one relevant to the topic.
- **`docs/decisions/`** — read ADRs that touch the area you're about to work in. (Note: this repo stores ADRs in `docs/decisions/`, not the default `docs/adr/`.) In multi-context repos, also check `src/<context>/docs/adr/` for context-scoped decisions.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

Single-context repo (most repos):

```
/
├── docs/
│   ├── dev/domain-model.md
│   └── decisions/                   ← ADRs for this repo (not docs/adr/)
│   ├── ADR-001-inject-warnings.md
│   ├── ADR-002-self-compact-tool-and-message.md
│   ├── ADR-003-runtime-autodetection.md
│   ├── ADR-004-v2-only-rewrite.md
│   ├── ADR-005-self-compact-tool.md
│   ├── ADR-006-compact-continue-prompt.md
│   └── ADR-007-compact-model-override.md
└── src/
```

Multi-context repo (presence of `CONTEXT-MAP.md` at the root):

```
/
├── CONTEXT-MAP.md
├── docs/adr/                          ← system-wide decisions
└── src/
    ├── ordering/
    │   ├── CONTEXT.md
    │   └── docs/adr/                  ← context-specific decisions
    └── billing/
        ├── CONTEXT.md
        └── docs/adr/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `docs/dev/domain-model.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal — either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-001 (inject warnings) — but worth reopening because…_
