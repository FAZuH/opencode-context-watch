# ADR-008: Idle auto-compaction

## Status

Accepted. Extends [ADR-005](ADR-005-self-compact-tool.md) and reuses the
compact-model override from [ADR-007](ADR-007-compact-model-override.md).
Amended 2026-12-18 to replace sweeps/watermarks with memory-only timers after
the mass historical compaction incident. The timer's start and default are
amended by [ADR-010](ADR-010-idle-timer-follows-warming.md). Amended 2026-12-29
to check the subagent gate before arming and to re-arm deferred subagents when a
live settings or per-session override change turns the gate on. Amended
2027-01-01: idle compaction no longer waits for a turn to end; a timeout that
falls due during a running execution compacts at the next safe step boundary,
and a busy session is no longer skipped at fire time.

## Date

2026-12-18

## Context

A session that crosses a context threshold warns the model to wrap up, but a
session left idle can stay uncompacted indefinitely. An earlier version swept
`session.list()` at startup and every 60 seconds, reconstructed timers from
historical `time.idle` records, persisted watermarks in `ctx.storage`, and
scheduled every historical session with any cumulative tokens, including
subagents. With `idleCompactMinutes: 0` and one per-model override, a reload
queued compaction for hundreds of historical sessions and subagents.

The authoritative reference is `opencode-idle-compaction` from
`vimtor/opencode-plugins`:

- Timers live in memory only. Restart, reload, or disposal drops them; there is
  no `session.list` sweep, no persisted watermarks/storage, and no historical
  session scheduled.
- Per-session context size comes from `session.step.ended` tokens
  `input + output + cache.read + cache.write` (reasoning excluded), ignoring
  steps while the session is compacting.
- A timer is armed only when a turn ends (`session.execution.succeeded`,
  `.failed`, or `.interrupted`) and the context is at least
  `IDLE_COMPACT_MIN_TOKENS = 200_000`; `session.execution.started` and
  `session.inbox.enqueued` cancel it.
- Compaction start/end/failure and `session.deleted` clear context/timer; a
  failed compaction does not retry until the next turn.
- On fire the session is re-read with `session.get`; subagent sessions
  (`parentID` non-empty) are skipped by default.

On OpenCode 2.x the visible surfaces relevant here are:

- `session.get` exposes a session record with optional `parentID`, `model`,
  cumulative `tokens`, and `time.idle` / `time.busy` / `time.archived`.
  A live read-only probe of `GET /api/session` on 2026-12-18 confirmed the
  top-level `{ data, cursor: { previous, next } }` list envelope, `time.idle`
  and `time.busy` as numeric epoch milliseconds (higher one wins: `busy >
  idle` is busy, `idle > busy` is idle, a newly busy session has `busy` and
  no `idle`), `archived` absent from the returned rows, and `model` with a
  slash-capable `id` and optional `variant`.
- The event stream carries `session.step.ended` (with `tokens`),
  `session.execution.succeeded/failed/interrupted/started`,
  `session.inbox.enqueued`, `session.status`, `session.compaction.*`, and
  `session.deleted`.
- `session.compact({ sessionID })` admits a compaction; the plugin does not
  post a `continue` for auto-compaction.
- `experimental.idle` and `session.idle` are not used as idle-compaction
  triggers; idle transition alone says nothing about current context size.

## Decision

### Settings

Add two settings with the other context-watch settings:

- `idleCompactMinutes`: number, default `5`, `0` disables idle
  auto-compaction.
- `idleCompactByModel`: object mapping `"providerID/id"` to minutes. A
  matching key overrides `idleCompactMinutes` for that model; a value of
  `0` disables the model; an absent key falls back to the default. Keys are
  trimmed and split on the first `/`; provider and model id must be non-empty.
  Both fields require finite values `>= 0`; non-objects and arrays are
  rejected.
- `idleCompactSubagents`: boolean, default `false`. When `true`, a
  subagent session (`parentID` non-empty, top-level or `{ data }` envelope)
  is eligible for idle auto-compaction; when `false` a subagent turn end is
  not armed and is remembered as deferred, and the gate is also re-checked at
  timer fire. This is separate from the normal threshold setting
  `compactSubagents` ([ADR-009](ADR-009-compact-subagents.md)).

Settings layer stored values over `ctx.options` over defaults like every other
key, appear in `getSettings` / `setSetting` / `settingsChanged`, and are
validated by `resolveOptions` and `validateSetting` with stable errors.

### Context tracking and scheduling

The tracker keeps one in-memory `context` value per session, updated from
`session.step.ended` as `input + output + cache.read + cache.write` (missing
or malformed buckets are zero; reasoning is excluded). A step while that session
is compacting is ignored.

On `session.execution.succeeded`, `.failed`, or `.interrupted`, the plugin
cancels any existing timer, bumps a per-session epoch, and checks the context is
at least `200_000`. When `idleCompactByModel` is non-empty it resolves the
session model with `session.get` and the effective timeout (a matching key wins
even at `0`, an absent key falls back to the global default): if the lookup is
missing, fails, or yields no resolvable model, it skips scheduling rather than
silently assuming the global timeout. When `idleCompactByModel` is empty the
global `idleCompactMinutes` applies independent of model and no model lookup is
needed. A positive effective timeout arms one `unref()`'d timer for that
timeout; below-threshold sessions, timeout `0`, and sessions already compacting
do not get a timer. The subagent gate is checked before arming: a subagent with
`idleCompactSubagents` false is not armed and is added to `deferredSubagents`
instead, so it never shows a countdown that would end in nothing.

While an execution is running, the same due is checked at each safe step
boundary (`session.step.ended`): the plugin anchors the check to the request
that produced the step (using the event's host `created` time to choose it when
the next request has already reset the latest request time), and when at least
the effective timeout has passed since that request and the prompt cache
lifetime has not expired, it admits the idle compaction at the step boundary
even though the execution is still active. The host queues the admission and
runs the compaction between model steps; no continuation is posted. A step
before the due time does not arm a timer or compact.

On any live settings or session-override change the plugin re-evaluates armed
timers against each session's effective settings (cancelling timers whose
timeout became `0` or whose subagent gate turned off, and moving deadlines when
the timeout changed) and checks `deferredSubagents`. When the gate is now on,
the effective timeout is positive, and the prompt cache is still alive, the
subagent is armed from its original request time. A zero timeout or a
transiently unavailable session lookup keeps the deferred mark so a later
timeout change can still arm it. Lowering `idleCompactMinTokens` never arms
already-ended sessions; only the next turn end arms those.

Activity cancels a pending timer and bumps the epoch:
`session.status` with busy or retry, `session.execution.started`,
`session.inbox.enqueued`, and a `context` hook call. `session.step.ended`
updates context without cancelling; late step events are handled by the
fire-time context re-check. The mid-turn step-boundary check ignores the
activity epoch bump from the next request so a due compaction is not cancelled
by a request that arrives while the check is in flight.

### Fire-time checks and compaction

When the timer fires, the plugin verifies the context is still at least
`200_000` and re-reads the session with `session.get` for a fresh lookup and
effective timeout. A missing, throwing, or empty session lookup skips without
compacting; when `idleCompactByModel` is non-empty and the fresh record has no
resolvable model, it also skips rather than assuming the global default, so a
transient lookup failure cannot fire earlier than a configured per-model
timeout. It skips archived sessions, skips subagent sessions when `parentID` is
non-empty and `idleCompactSubagents` is `false` (read from live settings), and
skips sessions already compacting or holding a pending/in-flight compaction
override. A busy session is not skipped: the host queues an admitted
compaction to the next safe boundary. `archived` true or a nonzero timestamp
skips, using the numeric epoch-ms semantics.

Idle auto-compaction calls `ctx.session.compact({ sessionID })` only. It never
calls `session.synthetic` or `session.prompt`, so it never posts a `continue`
message. The tracked
context is cleared before admission. When `compactModel` is set and differs
from the session model, it switches with `session.switchModel` before
admission and stores a pending override with `continue: false`; the existing
`session.compaction.ended` / `.failed` handlers restore the original model
without continuing. A switch or admission failure is logged, restores the
original model immediately if needed, and does not retry until a later turn
records a qualifying step. A failed mid-turn compaction is blocked for the rest
of that execution (until the turn ends), so a failing host does not loop.

`session.compaction.started`, `.ended`, `.failed`, and `session.deleted`
clear the timer, tracked context, and epoch. A failed compaction therefore does
not retry until a later turn records at least `200_000` context tokens at a
step boundary while the idle wait is due or at the turn end. Manual
`compact_context` behavior is unchanged and still
posts `continue`. Busy sessions are not skipped at fire time: the host queues
an admitted compaction to the next safe boundary.

### Memory-only timers

Timers, context sizes, epochs, and firing state are local to one plugin setup
instance and exist only in memory. There is no startup/reload sweep, no
`session.list` call, no watermark map, no `ctx.storage` use, and no runtime
shared through `globalThis`. Replacing or removing the plugin drops the state;
cleanup marks the member stopped, clears all timers/context/firing/attempting
state, and in-flight work aborts on the stopped/epoch checks. A later setup
starts empty and schedules only from future turn-end and step-boundary events.

## Alternatives Considered

### Post `continue` after idle auto-compaction

Rejected: the session was idle and should stay quiet; an unsolicited prompt
would start a new run. Manual `compact_context` keeps its continuation.

### Persist watermarks and sweep history on reload

Rejected: reconstructing timers from historical `time.idle` sessions compacts
hundreds of old sessions and subagents after a reload, and turns a plugin
restart into mass spend. Memory-only timers mirror the reference plugin;
reload/cleanup simply drops pending work.

### Trigger from `experimental.idle` / `session.idle`

Rejected: an idle transition does not prove the current context size or that a
turn just ended, and keeping watermarks to avoid repeats caused the historical
sweep bug. The reference arms from execution terminal events with the latest
step context.

### Compaction on every idle session regardless of context size

Rejected: tiny or already-idle historical sessions were compacted for no gain.
The 200,000-token threshold limits compaction to sessions with real context to
reclaim.

### Compact subagents by default on idle

Rejected: subagent sessions are not resumed directly, so refreshing their cache
is wasted spend. Opt in with `idleCompactSubagents: true` instead.

### Only a global default timeout

Rejected: a fast model and a large model can warrant different idle windows;
the per-model map keeps the default simple while allowing overrides.

## Consequences

- A session whose last request is followed by the idle timeout with at least
  200,000 context tokens compacts once, including when a long step in a running
  turn outlasts the timeout (at that step boundary), without a continuation; a
  reload does not sweep or schedule historical sessions.
- The plugin does not read or write idle watermarks, so removing
  `ctx.storage` loses no idle state and no storage warning path remains.
- `idleCompactSubagents` defaults to skipping subagents while allowing an
  explicit opt-in; subagent timers are not armed while it is off, and turning
  it on through a global setting or per-session override arms an already-idle
  subagent if its prompt cache is still alive. The normal threshold path uses
  `compactSubagents` separately.
- `compactModel` applies to both manual `compact_context` and idle
  auto-compaction; host threshold auto-compaction remains unoverridden and
  outside plugin control.
- The plugin mirrors `opencode-idle-compaction` from
  `vimtor/opencode-plugins` for timer lifetime, context computation,
  turn-end scheduling, compaction-step ignoring, and subagent gating, plus the
  mid-turn step-boundary check.
