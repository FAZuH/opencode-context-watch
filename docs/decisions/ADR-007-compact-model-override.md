# ADR-007: Compact model override for manual compact_context

## Status

Accepted. Extends [ADR-005](ADR-005-self-compact-tool.md) and
[ADR-006](ADR-006-compact-continue-prompt.md). Updated by
[ADR-012](ADR-012-synthetic-continue.md): the continuation is a hidden synthetic
`continue`, with the visible prompt as fallback on older hosts.

## Date

2026-12-18

## Context

Manual `compact_context` admits a compaction with `session.compact` and then
posts a `continue` steer continuation on the session's current model. Some sessions
benefit from summarizing with a different enabled model without changing the
session's normal model.

On OpenCode 2.3.0:

- `GET /api/model` lists enabled chat models; the plugin's `ctx.model.list()`
  wraps the same endpoint. The Rune settings page uses its own `Models.List()`
  service, so no upstream model-list RPC is needed.
- `POST /api/session/:sessionID/model` with `{ model: { id, providerID,
  variant? } }` is exposed as `ctx.session.switchModel({ sessionID, model })`
  and applies from the next model call. `ctx.session.get({ sessionID })` exposes
  the session's current `model`.
- `session.compact` returns after admission; the summary runs at the next
  runner boundary. Restoring immediately after `session.compact` returns would
  make the summary use the original model. Restore must wait for
  `session.compaction.ended` or `session.compaction.failed`, which the plugin
  already subscribes to.
- Host threshold auto-compaction resolves its model before publishing
  `session.compaction.started`, so a plugin cannot reliably switch its model.
- `experimental.model.resolve` rejects cross-provider overrides, so the same
  hook cannot cover any enabled model.

## Decision

Add a `compactModel` setting: `{ providerID: string, id: string, variant?:
string } | null`, default `null`. Validation requires non-empty `providerID`
and `id`, optional non-empty `variant`, no extra keys; `null` clears the
override. It lives with the other settings in the options, settings store,
settings RPC schema, and `settingsChanged` payload.

When `compactModel` is `null`, `compact_context` keeps the ADR-006 behavior
exactly and makes no model-switch calls. When set:

1. Read the effective setting at execution time and read the original model via
   `session.get`. A host without `switchModel` or `get`, or a session model
   that cannot be read, logs and falls back to the no-override flow without
   switching.
2. If the original model already equals the compact model (provider, id, and
   variant), use the no-override flow. No pending override is stored.
3. Switch to the compact model before `session.compact`. A switch failure skips
   compaction and returns a short failure result.
4. If compaction admission fails or conflicts, restore the original model
   immediately, log a restore failure if any, and return the existing
   conflict/failure result.
5. On admission success, store a pending override `{ original, compact }` for
   the session and return without restoring or posting the continuation.
6. On `session.compaction.ended`, clear the pending override, restore the
   original model when the session is still on the compact model (or its model
   cannot be checked), then post the `continue` steer continuation (hidden
   synthetic, or prompt fallback per ADR-012). If the user switched the model
   in the meantime, skip the restore and continue on that model. A restore
   failure is logged and skips the continuation; a continuation failure is
   logged.
7. On `session.compaction.failed`, clear the pending override and restore the
   original model under the same check; never post the continuation.
8. On `session.deleted`, clear the pending override without restoring. On plugin
   cleanup, clear pending overrides and attempt a best-effort restore, logging
   failures without rejecting.
9. A pending or in-flight override for a session returns the existing
   `Compaction already pending; retry.` result without touching the model,
   even when `compactModel` has since been cleared to `null`.

Scope is the manual `compact_context` flow only. Host auto-compaction is not
overridden.

## Alternatives Considered

### Restore immediately after session.compact returns

Rejected: admission is not completion, so the summary would run on the original
model.

### Override every session model switch through experimental.model.resolve

Rejected: the hook rejects cross-provider overrides, and auto-compaction resolves
its model before the event the plugin can observe.

### Store only the compact model and infer the original on ended

Rejected: the session model is already the compact model by then; the original
must be read before switching and kept per session.

## Consequences

- `compactModel: null` keeps existing behavior; hosts without `switchModel` or
  `get` also keep it after a warning.
- A successful manual compaction restores the original model before continuing,
  including on admission conflicts and failed compactions.
- `session.compaction.ended` continuation now waits for restore; an ended
  compaction on a session with a pending override does not post the continuation
  if restore fails.
- The setting RPC carries the structured ref; no upstream model-list RPC is
  added. The Rune settings page lists enabled models from its own `Models.List()`.
- Host auto-compaction is unchanged and remains documented as a limitation.
