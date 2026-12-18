# ADR-008: Idle auto-compaction

## Status

Accepted. Extends [ADR-005](ADR-005-self-compact-tool.md) and reuses the
compact-model override from [ADR-007](ADR-007-compact-model-override.md).

## Date

2026-12-18

## Context

A session that crosses a context threshold warns the model to wrap up, but a
session left idle can stay uncompacted indefinitely. OpenCode does not advance
`session.time.idle` when a compaction runs, so watching only for a new idle
timestamp would re-compact the same idle period after a reload.

On OpenCode 2.x the visible surfaces are:

- `ctx.session.hook("experimental.idle", cb)` runs before a session goes idle;
  the event carries `sessionID` and any background work. The event stream's
  `session.idle` entry is the fallback when the hook is unavailable.
- `session.get` and `session.list` expose a session record with `model`,
  cumulative `tokens`, and `time.idle` / `time.busy` / `time.archived`;
  `list` is paginated with `cursor.next`. A live read-only probe of
  `GET /api/session` on 2026-12-18 confirmed the top-level `{ data, cursor:
  { previous, next } }` envelope (page size 50, base64 `next`), `time.idle`
  and `time.busy` as numeric epoch milliseconds (the higher one wins:
  `busy > idle` is busy, `idle > busy` is idle, a newly busy session has
  `busy` and no `idle`), `archived` absent from the returned 50 sessions
  (the list likely excludes archived), and `model` with a slash-capable `id`
  and optional `variant`.
- `session.compact({ sessionID })` admits a compaction; the service does not
  accept a plugin-side "continue" for auto-compaction.
- `ctx.storage` stores optional JSON state (key-value get/set/remove).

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

Settings layer stored values over `ctx.options` over defaults like every other
key, appear in `getSettings` / `setSetting` / `settingsChanged`, and are
validated by `resolveOptions` and `validateSetting` with stable errors.

### Idle period and timer

Each session has one idle timer, armed only when a session goes idle through
either `experimental.idle` or the `session.idle` event. Both call the same
idempotent arm path; an existing timer for that session is not reset. A live
idle transition arms the effective timeout from the session's `model`
(`providerID/id`) starting now, ignoring a stale `time.idle` or a matching old
watermark so a stale marker cannot fire early or suppress the new period.

Activity cancels the pending timer: `session.status` with busy or retry,
`session.execution.started`, `session.inbox.enqueued`/delivered,
`session.step.started`/ended, and a `context` hook call for the session.
Activity and deletion also bump a shared per-session epoch; an attempt in
flight rechecks the epoch, member disposal, and (after the watermark write)
re-reads the session before compacting. Busy uses the live numeric semantics
(`busy > idle` or busy with no idle is busy; `idle > busy` is idle; boolean
compatibility is kept), and archived true/nonzero also skips. A sweep-armed
timer rejects a vanished `time.idle` marker. It skips empty sessions (the sum
of `tokens.input + output + reasoning + cache.read + cache.write` is `<= 0`
or `tokens` is missing), writes their watermark so sweeps do not retry, and
skips sessions already compacting or with a pending/in-flight override.

### One compaction per idle period

Persist `{ [sessionID]: idleTimestamp }` watermarks in optional
`ctx.storage` under `context-watch.idle-compact.watermarks.v1`; when
`time.idle` is absent, use a stable negative marker derived from the activity
epoch so a duplicate idle event after a timer-fired compaction cannot re-arm.
The watermark is written before a compaction is attempted, so a failed attempt
waits for the next idle period, and is also written for empty idle periods and
when a pending timer is preempted by a `session.compaction.started` event or a
compaction already in progress. A matching watermark suppresses duplicate
compaction on reload, even though compaction does not advance
`session.time.idle`. `session.deleted` clears the timer and prunes the
watermark. Storage availability is per member so a member without working
storage does not disable persistence for another member; missing or failing
storage falls back to in-memory watermarks and logs once, and cleanup awaits
the shared write chain.

### Reload and sweeping

Idle state lives in a process-wide runtime under
`globalThis[Symbol.for("fazuh.context-watch.idle.v1")]`: a member set with a
ready flag, a timer map keyed by `sessionID`, and the watermark map. The first
ready member is the leader. On setup the leader pages through
`ctx.session.list()` (handling `data` and `cursor.next`): a session with
`time.idle` and no matching watermark is compacted immediately if elapsed
`time.idle` is at least its timeout, otherwise its timer is armed for the
remaining delay. Busy or disabled sessions have any pending timer cleared. The
leader also runs a 60-second reconcile sweep as a backup. Timers are
`unref()`'d; cleanup removes the member and clears its timers, and the last
member drops the runtime and clears the timers. When a leader departs, its
timers are cleared and there is no immediate handoff: the next ready member's
60-second reconcile sweep re-arms sessions from `time.idle`.

### Compaction call and compact model

Idle auto-compaction calls `ctx.session.compact({ sessionID })` only. It never
calls `session.prompt`, so it never posts a `continue` message. When
`compactModel` is set and differs from the session model, it switches with
`session.switchModel` before admission and stores a pending override with
`continue: false`; the existing `session.compaction.ended` / `.failed`
handlers restore the original model without continuing. A switch or admission
failure is logged, restores the original model immediately if needed, and does
not retry in the same idle period. Manual `compact_context` behavior is
unchanged and still posts `continue`.

### Cache/TTL rationale

Timers are an in-memory cache, not durable state: `session.time.idle` is the
source of truth, and the startup sweep recomputes the remaining delay (the
effective TTL) on reload. Watermarks have no time-based expiry because the idle
timestamp itself is the epoch: a new activity produces a new idle timestamp
that supersedes the old watermark, while the old value is harmless and is
pruned with the session. Keeping the watermark keyed by idle timestamp, rather
than clearing it after a fixed TTL, is what prevents duplicate compaction when
compaction leaves `time.idle` unchanged.

## Alternatives Considered

### Post `continue` after idle auto-compaction

Rejected: the session was idle and should stay quiet; an unsolicited prompt
would start a new run. Manual `compact_context` keeps its continuation.

### Persist timers in storage

Rejected: timers carry absolute wall-clock deadlines that need migration and
stale-clock handling. Reconstructing them from `time.idle` at startup is
simpler and survives restarts.

### Advance `time.idle` after compaction

Rejected: `time.idle` belongs to OpenCode and compaction does not change it.
The plugin persists its own watermark instead.

### Only a global default timeout

Rejected: a fast model and a large model can warrant different idle windows;
the per-model map keeps the default simple while allowing overrides.

## Consequences

- Idle sessions compact once after their effective timeout, without stopping
  the session with a continuation prompt.
- Reloads reuse the idle timestamp and watermark, avoiding duplicate
  compactions and resuming the remaining delay; a departing leader's timers are
  cleared and the next 60-second sweep re-arms from `time.idle` (no immediate
  handoff).
- `compactModel` now applies to both manual `compact_context` and idle
  auto-compaction; host threshold auto-compaction remains unoverridden.
- Hosts without `ctx.storage` keep working in memory and log once when
  persistence is first attempted.
- The live probe confirmed `session.list` pagination and the numeric
  epoch-ms `time.idle`/`time.busy` semantics on the target runtime. The
  remaining structural members (`experimental.idle`, the `session.idle` and
  activity event payloads, and `ctx.storage`) still need a live probe.
