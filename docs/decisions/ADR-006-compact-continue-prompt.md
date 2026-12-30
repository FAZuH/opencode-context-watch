# ADR-006: compact_context takes no input and posts a continue prompt

## Status

Accepted. Supersedes the `message` input and model-supplied continuation text
in [ADR-005](ADR-005-self-compact-tool.md). The continuation mechanism is updated
by [ADR-012](ADR-012-synthetic-continue.md): a hidden synthetic `continue`,
with the visible `prompt` as fallback on older hosts.

## Date

2026-12-17

## Context

ADR-005 added `compact_context` with a required `message` input and posted that
text as the steer prompt after compaction. The continuation was model-supplied,
so every call needed a custom resume instruction and could diverge from the
standard continuation. The plugin only needs to admit compaction and resume the
session.

## Decision

Give `compact_context` an empty input schema (`properties: {}`, no `required`)
and remove the non-empty `message` validation and its error. During `execute`:

1. read `sessionID` from `context.sessionID`;
2. check that the host provides `session.compact` and `session.prompt`;
3. call `session.compact({ sessionID })`;
4. call `session.prompt({ sessionID, text: "continue", delivery: "steer" })`.

Keep the `errorTag` conflict and error mapping and the short success result.
Update the default warning's second step to tell the agent to call
`compact_context` directly. The warning-template `message` setting stays; it is
the injection text, not a continuation input.

## Consequences

- The agent calls `compact_context` with no arguments.
- Every compaction posts exactly one `continue` steer prompt after the summary.
- The warning `message` setting still customizes only the injected warning.
- Compaction and the steer prompt remain asynchronous and return before the
  work finishes; the tool result stays a short acknowledgement.
