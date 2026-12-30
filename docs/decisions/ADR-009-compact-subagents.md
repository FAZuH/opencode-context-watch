# ADR-009: Subagent gate for threshold warnings and compact_context

## Status

Accepted. Updated by [ADR-012](ADR-012-synthetic-continue.md): the continuation
is a hidden synthetic `continue`, with the visible prompt as fallback on older
hosts.

## Date

2026-12-18

## Context

Every session, including subagents, previously received threshold warnings and
could call the plugin's `compact_context` tool. Subagents are spawned to do a
bounded task and are not resumed directly after a summary, so warning them and
letting them compact the parent's context is usually wasted spend. The plugin
does not trigger host OpenCode threshold auto-compaction; its normal threshold
path is the `context` hook warning injection plus the globally registered
`compact_context` tool (`session.compact` then a `continue` steer continuation:
hidden synthetic, or `session.prompt` fallback per ADR-012).

OpenCode's `Session.Info` has optional `parentID`. The `context` hook event
carries an `agent` name, which is not proof of a subagent; `session.get({
sessionID })` returns the session record directly or wrapped as `{ data }`.
A subagent is a session whose `parentID` is a non-empty string.

Idle auto-compaction has its own separate opt-in
(`idleCompactSubagents`, default `false`, [ADR-008](ADR-008-idle-auto-compact.md)).
This ADR covers only the normal threshold path.

## Decision

### Setting

Add `compactSubagents`: boolean, default `false`, layered stored over
`ctx.options` over defaults like every other setting, validated by
`resolveOptions` and `validateSetting` with stable errors, returned by
`getSettings` / `setSetting`, required by the RPC settings schema, and
emitted in `settingsChanged`. Keep `idleCompactSubagents` unchanged and
separate: idle uses that setting, normal threshold uses `compactSubagents`.

### Detection and caching

One shared resolver (`src/subagent.ts`) checks `session.get({ sessionID })`
for a non-empty `parentID` in either the direct record or the `{ data }`
envelope. Only a definitive record result (including an obtained record with no
`parentID`, which is cached as root) is cached per session ID; an unresolved
lookup (`undefined` or `{ data: undefined }`) or thrown/missing
`session.get` resolves to root for that call without poisoning the cache, so a
later call retries. `session.deleted` forgets the entry, cleanup clears the
cache, and a forget/clear while a lookup is in flight prevents that stale lookup
from populating the cache afterward. A missing or failing `session.get`
resolves to root/unknown so root sessions keep warning and compacting.

### Behavior

- Context hook: for a subagent session with effective
  `compactSubagents: false`, skip threshold assessment, warning injection,
  `lastWarned` updates, and verbose notification. Usage/window tracking and
  compaction suppression still run so the sidebar status stays accurate; the
  skip is per session, not global. With `true`, subagent sessions warn like
  root sessions.
- `compact_context` tool: when the calling session is a subagent and effective
  `compactSubagents` is `false`, return a short failure
  `compact_context is disabled for subagent sessions.` before calling
  `session.compact` or a continuation. With `true`, the subagent follows
  the same compact + continue flow (including the `compactModel` override,
  pending override, and conflict handling) as a root session.
- The setting is read fresh on each hook call and tool execution, so a live
  `setSetting` toggle applies without restart.
- Root sessions are unchanged by default. Host OpenCode threshold auto-compaction
  is not triggered or controlled by the plugin and remains outside this gate.

## Alternatives Considered

### Suppress warnings globally when any subagent is present

Rejected: root sessions must keep warning; the gate is per session.

### Detect subagents from the context hook `agent` name

Rejected: an agent name is not proof of a spawned subagent; `parentID` is the
session relationship.

### Block subagents unconditionally

Rejected: an operator can explicitly opt in with `compactSubagents: true`
when a subagent workflow benefits from warnings or manual compaction.

### Reuse `idleCompactSubagents` for both paths

Rejected: idle auto-compaction and threshold warning/tool are different
behaviors with different risk; one toggle would couple them. Keep
`idleCompactSubagents` and `compactSubagents` independent.

### Cache lookup failures as subagent/root permanently

Rejected: a transient `session.get` failure should not lock a session into the
wrong category; failures fall back to root for that call without caching, and
the next call can resolve normally.

## Consequences

- `compactSubagents` defaults to `false`, so subagent sessions receive no
  threshold warnings or compact_context execution until enabled.
- Root sessions and manual `compact_context` behavior (compact + continue,
  compactModel override, conflicts) are unchanged.
- The cached parentID lookup avoids repeated `session.get` calls per request
  and is cleared on `session.deleted` and cleanup.
- README, CONTEXT, design, and RPC settings schema carry the new key alongside
  `idleCompactSubagents`.
