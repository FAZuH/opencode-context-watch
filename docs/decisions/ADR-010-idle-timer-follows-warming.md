# ADR-010: The idle timer follows session warming

## Status

Accepted. Amends [ADR-008](ADR-008-idle-auto-compact.md). Amended 2027-01-01:
a turn still running at the deadline compacts at the next safe step boundary
instead of waiting for the turn to end; the timer is still armed at turn end
(see [ADR-008](ADR-008-idle-auto-compact.md)).

## Date

2026-12-22

## Context

Idle compaction is cheapest while the prompt cache is warm. The timer started
at the turn end, but the cache lifetime starts when the request is sent, and
the 5 minute default equalled the common 5 minute lifetime. Compaction
therefore ran at or after expiry.

OpenCode's session warming (`packages/core/src/plugin/warming.ts`, v2.6.4)
solves the same timing problem.

## Decision

Take warming's timing rules:

- Count from the latest request's `context` hook. An instance that saw no
  request arms nothing: every location's instance receives the session's events,
  but only one runs the hook.
- `idleCompactMinutes` accepts `"auto"`, the new default: 90% of the model's
  `cache.ttl`, else 4 minutes. A number wins over it.
- The cache lifetime is `cache.ttl`, else the larger of 5 minutes and the
  interval.
- A turn still running at the deadline is compacted at the next safe step
  boundary, unless the cache lifetime has passed.

Compaction is admitted at a safe step boundary, not inside a model request or
tool call, so the timer is still armed at the turn end with the time left,
rather than armed at the request and held behind a per-request guard as warming
does. While a turn runs, each `session.step.ended` checks the same due.

Not taken: warming's `duration` window and its cache-miss stop, which limit
repeated pings. Compaction runs once.

Child sessions and background shells do not defer compaction. Warming keys its
state by the hooked session alone; OpenCode's background-work guard belongs to
its own summary precompute, which this plugin does not use.

## Consequences

- A turn that outlasts the cache lifetime is not compacted when idle.
- Models without `cache.ttl` compact 4 minutes after the last request.
- A stored `idleCompactMinutes` number keeps applying; set `"auto"` to follow
  the cache.
