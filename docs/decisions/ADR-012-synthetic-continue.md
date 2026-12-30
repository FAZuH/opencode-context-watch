# ADR-012: Resume compaction with a hidden synthetic continue

## Status

Accepted. Updates the continuation mechanism in
[ADR-006](ADR-006-compact-continue-prompt.md),
[ADR-007](ADR-007-compact-model-override.md),
[ADR-009](ADR-009-compact-subagents.md), and
[ADR-011](ADR-011-window-auto-compact.md).

## Date

2026-12-31

## Context

Every manual `compact_context` and window threshold auto-compaction resumed the
session with `ctx.session.prompt({ text: "continue", delivery: "steer" })`.
That stores a normal user message, so each automatic compaction leaves a visible
`continue` bubble in Rune. A check on OpenCode 2.7.0 (2026-12-30) found
`ctx.session.synthetic` stores a `type: "synthetic"` message that the model
reads as a normal user turn and starts the agent; omitting `description` and
metadata keeps it out of the transcript render, session list preview, and user
bubble. No compaction continue option exists on the host, `prompt` is always
visible, and the idle hook does not fire after compaction.

## Decision

- On OpenCode 2.7.0+ use
  `session.synthetic({ sessionID, text: "continue", resume: true, delivery: "steer" })`
  with no `description` and no notice-producing metadata, for every path that
  posts `continue`: manual `compact_context`, window threshold auto-compaction
  through `compactWithContinue`, and the compact-model restore path on
  `session.compaction.ended`.
- When the host has no `session.synthetic`, fall back to
  `session.prompt({ sessionID, text: "continue", delivery: "steer" })` with the
  same text and steer delivery.
- Capability checks accept either `session.synthetic` or `session.prompt`.
- Keep the `continue` text non-empty and keep compaction ordering: `compact`
  then synthetic, or `compact` then wait for `session.compaction.ended` then
  synthetic. The active-turn tool call steers through `delivery: "steer"`.
- Idle auto-compaction stays silent: it calls `session.compact` only and posts
  no synthetic or prompt continuation.

## Consequences

- Rune shows no visible `continue` user bubble after compaction; the model still
  receives a user turn.
- The synthetic message is durable in session history/API/export even though
  hidden in Rune; other clients may render it differently.
- Older hosts keep the visible prompt fallback.
- Tests and the `control-context-watch` compact, window-compaction, and
  compact-model scenarios assert a hidden synthetic `continue` message, no
  visible user `continue`, and that the model receives `continue` as a user
  turn.
