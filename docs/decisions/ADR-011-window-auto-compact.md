# ADR-011: Window threshold auto-compaction at turn end

## Status

Accepted. Extends [ADR-006](ADR-006-compact-continue-prompt.md),
[ADR-007](ADR-007-compact-model-override.md), and
[ADR-009](ADR-009-compact-subagents.md). The continuation is a hidden synthetic
`continue` per [ADR-012](ADR-012-synthetic-continue.md).

## Date

2026-12-30

## Context

A reused subagent received 12 context-watch notices, complied once at 235k, then
ignored the rest and reached 323k. `windowTokens` only set the warning bands
(`warnPercent` and `warnTokens`); `thresholdCompact: true` only warned and
allowed the `compact_context` tool. The plugin never compacted at the window
itself. Idle auto-compaction could not cover the case either: it fires after an
idle timeout, and a reused subagent never sits idle.

The plugin already has a compaction path that admits `session.compact` and posts
a `continue` steer prompt, including the `compactModel` switch, pending override,
and restore lifecycle. The missing piece was an automatic trigger that does not
depend on the model choosing to call the tool.

## Decision

When a session's context reaches its effective window (`windowTokens` when set,
otherwise the model's context window), the plugin compacts the session itself
after the current turn ends.

### Trigger and timing

- The `context` and `experimental.step` hooks and `session.step.ended` only
  observe samples and clear the per-session re-arm latch when usage drops below
  the window. They never compact.
- The compaction runs from the execution terminal event
  (`session.execution.succeeded`, `.failed`, or `.interrupted`), so it never
  runs mid-turn or mid-tool-call.
- It reuses the existing compaction path: `session.compact`, the `continue`
  steer prompt, and the `compactModel` override with its pending override and
  `session.compaction.ended`/`.failed` restore handling.
- It does not start while the session is compacting, holding a pending override,
  or already attempting a compaction.

### Re-arm

One per-session latch allows one compaction per crossing. The latch clears on
`session.compaction.ended`, `session.compaction.failed`, a sample below the
window, or session deletion, so a later crossing can compact again. A failed
admission keeps the latch until one of those clears it, so a failing host does
not loop.

### Settings and overrides

- `thresholdCompact: false` disables window threshold auto-compaction along with
  threshold warnings and `compact_context`.
- For subagent sessions, effective `compactSubagents` gates window
  auto-compaction; `idleCompactSubagents` remains the separate idle gate.
- Per-session overrides apply to the owner session and its subagents through the
  existing owner resolution, read fresh at turn end.
- The warning notice and injection stay at `warnPercent`/`warnTokens`. The
  default message and README state that the plugin compacts automatically when
  the context reaches the window.

## Alternatives Considered

### Rely on the model to call `compact_context`

Rejected: the incident showed a reused subagent ignoring repeated notices.

### Compact immediately on the crossing in a hook or step event

Rejected: a hook or `session.step.ended` can run mid-turn or mid-tool-call;
compaction must wait for the turn to end.

### Reuse the idle timer

Rejected: idle compaction only arms after a turn ends and waits for an idle
timeout. A reused subagent stays active and never sits idle.

### Add a separate setting for window auto-compaction

Rejected: `thresholdCompact` already owns threshold compaction, and
`compactSubagents` already gates the threshold path for subagents.

### Trigger on `session.idle`

Rejected: an idle transition says nothing about the current context size or
that a turn just ended; the execution terminal event is the turn-end signal.

## Consequences

- A session that reaches its window is compacted without depending on the
  model calling `compact_context`, and continues after the summary.
- The compaction waits for turn end, runs at most once per crossing, and
  respects `thresholdCompact`, `compactSubagents`, `compactModel`, and
  per-session owner overrides.
- Idle auto-compaction and its no-`continue` behavior are unchanged.
- The default warning message, README, configuration, design, and domain model
  describe the automatic window compaction.
