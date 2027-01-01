# opencode-context-watch: Design & Technical Reference

An [OpenCode](https://opencode.ai) **V2** plugin that warns the agent when a
session's context window usage crosses a threshold, so it can wrap up the current
step or prepare for compaction before the window fills.

V1 support is gone: see [ADR-004](decisions/ADR-004-v2-only-rewrite.md) for the
decision and the supersession of ADR-001, ADR-002, and ADR-003.

## Runtime contracts

The base context rows were probed on OpenCode 2.0.16 (2026-09-25). The tool
rows were probed on 2.3.0 (2026-11-20; see
[the API findings](research/2026-11-20-compact-tool-api.md)); the model-switch
and session-model rows come from the 2.3.0 promise API; the
`experimental.step` hook row was live-probed on 2.6.7 (2026-12-29); the
`session.synthetic` row was live-probed on 2.7.0 (2026-12-30); mid-turn
compaction from the `session.step.ended` handler was harness-probed on 2.7.0
(2027-01-01).

| Member | Shape | Used for |
|--------|-------|----------|
| `ctx.options` | the object from `plugins[].options`, absent when unset | configuration |
| `await ctx.model.list()` | `{ location, data: Model.Info[] }` — not a bare array | the model-window map |
| `ctx.session.hook("context", cb)` | resolves `{ dispose() }`; event has `sessionID`, `model: { id, providerID, variant }`, `messages` | the per-request warning |
| `event.messages` | mutable array; appending `{ role: "user", content: [{ type: "text", text }] }` is accepted | carrying the warning to the model |
| `ctx.session.hook("experimental.step", cb)` | live-probed on 2.6.7 (2026-12-29); runs before the `context` hook of each step; event has `sessionID`, `first`, and a mutable `messages` array; pushing `{ text, description?, metadata? }` records a synthetic transcript entry and sends it to the model as a user message without enqueuing in the inbox, waking the session, or counting as a prompt | the warning session notice on a rearm rise |
| `ctx.event.subscribe({ signal })` | async iterable of `{ type, data, created?, id?, durable?, location? }` (live-probed on 2.7.0: `created` is host epoch ms, used to anchor a step to its request); `session.step.ended` data has `sessionID` and `tokens` | the usage cache, idle context and step-boundary check, window step-boundary compaction check, and latch re-arm |
| `session.execution.succeeded/failed/interrupted` | event stream entries carrying `data.sessionID` | arm the idle timer when a turn ends above the token threshold, and run the window threshold compaction fallback when the step boundary could not decide |
| `session.status`, `session.execution.started`, `session.inbox.enqueued` | event stream entries carrying `data.sessionID`; `session.status` carries `status.type` `busy`, `retry`, or `idle` | cancel a pending idle timer; track session state (`session.status`) and execution start time (`session.execution.started`) |
| `session.created`, `session.renamed` | event stream entries carrying session metadata (`sessionID`, `title`, `parentID`, `agent`, `model`, `location.directory`) and renamed `title` | track session metadata for snapshots |
| `session.compaction.started/ended/failed` | event stream entries carrying `data.sessionID`; started may carry a string `reason` | suppress warnings, reset the pre-compaction sample, clear idle timer/context, re-arm the window latch on end/failure, track compaction metadata |
| `session.deleted` | event stream entry carrying `data.sessionID` | prune per-session state, timers, idle context, metadata, execution/compaction state, the subagent/owner caches, and stored session overrides |
| `ctx.rpc.register(contract, handlers)` | resolves `{ events: { emit(type, data) } }`; optional on hosts without RPC | the sidebar's `status`, `idleStatus`, `snapshot`, `getSettings`, `setSetting`, `getSessionSettings`, `setSessionOverride`, `resetSessionOverride`, and `resetSessionAllOverrides` methods; `changed`, `idleChanged`, `activityChanged`, `settingsChanged`, and `overridesChanged` events |
| `await ctx.tool.transform(cb)` | resolves `{ dispose() }`; `cb(editor)` is synchronous and `editor.add(definition)` registers a tool | the `compact_context` tool |
| tool `execute(input, context)` | `context.sessionID` is the calling session; returns `{ content: string }` | session resolution and the result |
| `await ctx.session.compact({ sessionID })` | admits a compaction and wakes the runner; rejects with `CompactionConflictError`; from a `session.step.ended` handler during an execution it queues in the inbox and runs at the next step boundary, keeping the execution active | start the compaction |
| `await ctx.session.switchModel({ sessionID, model })` | `model: { providerID, id, variant? }`; applies from the next model call | switch to the compact model and restore the original |
| `ctx.session.get({ sessionID })` | resolves the session record (wrapped as `{ data }` by the service client); its `model` is `{ id, providerID, variant }` (`id` may contain slashes, `variant` optional), optional `parentID` is a non-empty string for subagent sessions, `tokens` is cumulative, and `time` carries numeric epoch-ms `idle`/`busy` (busy > idle means busy; idle > busy means idle; a newly busy session has `busy` and no `idle`; boolean compatibility is kept) and `archived` | original model, window/status fallback, subagent detection, idle fire-time checks |
| `await ctx.session.synthetic({ sessionID, text, resume: true, delivery: "steer" })` | live-probed on 2.7.0 (2026-12-30); stores a `type: "synthetic"` message that the model reads as a user turn and starts the agent unless `resume` is false; omitting `description` and `metadata` keeps it hidden in Rune (no transcript line or user bubble) | post the hidden `continue` after compaction |
| `await ctx.session.prompt({ sessionID, text, delivery: "steer" })` | admits a visible user message; rejects with `PromptConflictError` | fallback `continue` on hosts without `session.synthetic` |

A live read-only probe of `GET /api/session` on 2026-12-18 confirmed the
session list envelope, epoch-ms `time.idle`/`time.busy` values (with no `busy`
on idle sessions, and `archived` absent from the 50 returned rows), and the
session model shape. The plugin does not call `session.list` or `ctx.storage`
for idle behavior. `parentID` and the execution/compaction event payloads are
structural assumptions from the OpenCode V2 plugin/client types; live-probe
them before treating them as verified runtime facts.

`session.usage.updated` also arrives on that stream. It is cumulative
consumption for the whole session, not the current context size, so the plugin
ignores it.

The tool's `input` is an empty raw JSON Schema object with no properties or
required fields. No `output` schema is registered. `ctx.tool` and the
session commands are optional in the structural types: a host without them
still loads the plugin, and the tool reports a short failure result when called
or falls back to the no-override flow without switching models.

The plugin has no runtime dependency on `@opencode/*` or `@opencode-ai/*`.
The V2 context members above are declared structurally in `src/types.ts`;
widen them only from a live probe, never from a package type.

## Architecture

```
setup ──► resolveOptions(ctx.options)          → log option problems once
      ──► ctx.model.list().data                 → "providerID/modelID" → context window
      ──► idle controller + window controller + subagent resolver → in-memory timers, window latch, cached parentID lookups
      ──► ctx.event.subscribe({ signal })       → usage, idle context/turn/activity/compaction events
      ──► ctx.session.hook("experimental.step", cb) → effective settings → subagent gate → assess → push notice on rearm, note window sample
      ──► ctx.session.hook("context", cb)       → effective settings → subagent gate → assess → append warning, cancel idle timer, note window sample
      ──► ctx.tool.transform(cb)               → compact_context tool (live session settings, pending overrides, subagent gate)
      ──► ctx.rpc.register(contract, handlers)  → status / idleStatus / snapshot / settings / session overrides + events
      └─► returns cleanup: abort stream, dispose registrations, clear idle timers/context/cache, best-effort model restore
```

`readSettingsState(ctx.options)` runs fresh on each hook, idle attempt, and RPC
call and returns the global settings plus every session override, so stored
settings and overrides apply without a restart; the model-window map is built
once at setup.

```
model request ──► session.step.ended ──► usage cache (per session)
                                │
step starts ──► "experimental.step" hook ──► usageTotal + model window ──► assess
                                                                    │
                                        rearm rise ─────────────────┤
                                                                    ▼
                                        push notice to step messages (persisted, no inbox)

model request ──► "context" hook ──► usageTotal + model window ──► assess
                                                                    │
                                        above a band ───────────────┤
                                                                    ▼
                                        append transient warning to event.messages
```

## Context-size ground truth

`usageTotal()` (`src/context.ts`) adds one completed step's buckets:

```
input + output + reasoning + cache.read + cache.write
```

This is the number opencode's context meter shows. Two rules follow:

- **Never sum `input` across steps.** Each step's `input` is the whole context at
  request time, so a sum overcounts badly.
- A step with no `input` is not a sample; `usageTotal` returns `undefined` and
  the request is skipped.

## Event-drain ordering: the cache is one request behind

`session.step.ended` is the only per-step context-size signal on V2 (the
`context` hook's messages carry no tokens, and `ctx.session.get().tokens` is the
cumulative session total). A live 2.0.16 run shows the event is published
*after* the next request has been assembled:

```
context hook (3 messages)  cached: null
session.tool.success
session.step.ended         tokens 5522/18/8/cr3456
context hook (5 messages)  cached: 5522/…     <- usable from here on
```

So the cache trails by one model request: the first one or two requests of a
session have no sample and cannot warn; every above-threshold request after that
is injected. That is the right trade for a "wrap up soon" hint, and it is why the
plugin does not call `ctx.session.context` per hook to re-read the transcript
and serialize the whole thing on every request.

Two other measured details: `session.usage.updated` and
`ctx.session.get({ sessionID }).tokens` are the same cumulative figure, and
plugin `console.log` does not reach `opencode2 run --print-logs`, so the verbose
line is only visible in a real service log.

## Threshold model: dual band, OR semantics

- **Percent band** — `usage / window >= warnPercent`. The window is the model's
  context window (`limit.context` in the setup-time model list, keyed
  `providerID/modelID`), never `windowTokens`. Unknown window disables this
  band. `warnPercent: null` disables it explicitly.
- **Tokens band** — `usage >= warnTokens`. Absolute, window-independent.
  `warnTokens: null` disables it explicitly.

`thresholdCompact: false` turns threshold compaction off: the context hook skips
assessment and injection, status reports both bands as `null` with `over: false`,
`compact_context` returns a disabled result before touching the session, and the
window threshold auto-compaction does not run. `warnPercent` and `warnTokens`
keep their values for when it is turned back on. Idle compaction is controlled
separately.

## Rearm band and the transient injection

`lastWarned` maps `sessionID → { pct, tokens }` to the value each band last
logged at. A band re-logs only after rising `rearmPercent` points or
`rearmTokens` tokens. **The rearm never gates the injection.**

The same rearm rise posts one session notice by pushing a message into the
`experimental.step` hook's `messages` array: `description` is the usage phrase
(`Context 82% (82,000/100,000 tokens)`), `text` is the rendered warning, and
`metadata.source` is `"context-watch"`. OpenCode records it in the transcript
before the step and sends it to the model as a user message; it skips the
inbox, so it never wakes the session or starts an extra model step. The step
hook runs before the `context` hook, so the notice appears with the warning on
the first request after the crossing. The `context` hook still owns the rearm
update and verbose log, so a host without the step hook still injects the
warning and logs the rearm without a notice.

The notice is persisted in history, so the model sees its text on later
requests as well as the transient warning injected on every above-threshold
request.

The appended message exists only in the current hook call's array — opencode
never persists it, and the session loop re-reads messages from the store each
step. So it is appended on **every** above-threshold request. Injecting only on
the first one would show the warning in that step and lose it on the next
(tool-calling follow-ups, multi-step loops).

## Compaction and session state

The `compact_context` tool is the plugin's manual compaction trigger; idle
auto-compaction and window threshold auto-compaction are the automatic ones. The
tool takes no input; it reads `sessionID` from the tool context, reads the
effective settings fresh at execution time, admits the compaction with
`ctx.session.compact`, then posts `continue` with
`ctx.session.synthetic({ text: "continue", resume: true, delivery: "steer" })`.
The synthetic message has no `description` or notice metadata, so the model
reads it as a user turn while Rune renders nothing. Hosts without
`session.synthetic` fall back to
`ctx.session.prompt({ text: "continue", delivery: "steer" })`, which is visible.
Both calls are admit-and-wake and return before the work finishes. The inbox
runs the compaction first and keeps the steer text verbatim after the
checkpoint. Conflicts and other failures return a short `{ content }` result
instead of throwing into the session loop.

### Window threshold auto-compaction

When a session's context reaches its compaction threshold (`windowTokens` when
set, otherwise the model's context window), the plugin compacts the session itself
instead of relying on the model to call `compact_context`. The `context` and
`experimental.step` hooks only feed the sample and clear the re-arm latch when
usage drops below the compaction threshold; they never compact. The
`session.step.ended` event feeds the sample and then checks the threshold: at or
above it the plugin admits the compaction through `compactWithContinue`. The
host queues the admission and runs the compaction at the next step boundary
between model steps, so the execution stays active and the hidden `continue`
resumes it. The step check uses `windowTokens` when set, otherwise the model
window cached from the latest request hook (`lastWindow`); the execution
terminal event (`session.execution.succeeded`, `.failed`, or `.interrupted`)
remains the fallback when the step boundary could not decide, and may read the
session model through `session.get`.

It reuses `compactWithContinue` from `src/compact.ts`: `session.compact`, the
hidden `continue` steer continuation, and the `compactModel`
switch/pending-override/restore lifecycle, including the `continue` queued on
`session.compaction.ended`. It
does not start while the session is compacting, holding a pending override, or
already attempting a compaction. One per-session latch allows one compaction
per crossing; it is a process-wide claim shared by every loaded plugin instance
(keyed by session ID and the plugin settings file), because each location's
instance receives the same step and execution-end events. The same claim guards
the `continue` enqueue, and `compactWithContinue` also holds a short process-wide
admission claim across `compact` + continuation so concurrent callers cannot both
admit. The crossing claim re-arms on `session.compaction.ended`,
`session.compaction.failed`, when a sample drops below the compaction threshold,
or on session
deletion. A failed admission keeps the latch until one of those clears it, so a
failing host does not loop.

It is gated by effective `thresholdCompact`; for a subagent session it also
follows effective `compactSubagents` (not `idleCompactSubagents`, which gates
idle auto-compaction only). Per-session overrides on the owner session apply to
the session and its subagents through the existing owner resolution, read fresh
at the step boundary and turn end. The warning notice and injection still fire
at `warnPercent` and `warnTokens` as before; the default message and README
state that the plugin compacts automatically at the compaction threshold.

### Subagent threshold gate (`compactSubagents`)

A subagent session is one whose `session.get({ sessionID })` record has a
non-empty string `parentID` (top-level or under `{ data }`). The plugin caches
that lookup per session in a shared resolver; `session.deleted` forgets the
entry, cleanup clears the cache, and a missing or failing `session.get` falls
back to root/unknown so root sessions keep working.

`compactSubagents` (boolean, default `false`) gates the normal threshold path,
including window threshold auto-compaction, separately from
`idleCompactSubagents` which gates idle auto-compaction:

- With `false`, the `context` and `experimental.step` hooks skip threshold
  assessment, warning injection, session notices, `lastWarned` updates, and
  verbose logs for a subagent session (usage/window tracking and compaction
  suppression still run, so sidebar status stays accurate), the window
  threshold auto-compaction skips the subagent at the step boundary and turn
  end, and `compact_context` returns
  `compact_context is disabled for subagent sessions.` before calling
  `session.compact` or the continuation.
- With `true`, subagent sessions warn and compact exactly like root sessions,
  including window threshold auto-compaction.
- The effective value is read fresh on each hook call and tool execution, so a
  live `setSetting` toggle applies without restart.

Host OpenCode threshold auto-compaction is not triggered or controlled by the
plugin: only the injected warning, `compact_context`, and observed
`session.compaction.*` events are in scope, so host auto-compaction behavior
for subagents is outside this setting.

### Compact model override

`compactModel` is `{ providerID, id, variant? } | null` (default `null`). When
it is `null` or absent, `compact_context`, window threshold auto-compaction, and
idle auto-compaction keep the behavior above and make no `session.switchModel`
calls.

When a compact model is set, the manual tool follows the same resolution that
window threshold auto-compaction reuses (the idle flow stores a pending override
with `continue: false`, so it restores the model without continuing):

1. It reads the original model with `session.get`. If the host lacks
   `session.switchModel` or `session.get` (a warning is logged once), or the
   session model cannot be read, it falls back to the no-override flow without
   switching.
2. If the original model already equals the compact model (`providerID`, `id`,
   and `variant`), it uses the no-override flow and stores no pending override.
3. It switches to the compact model with `session.switchModel` before
   `session.compact`. A switch failure skips compaction and returns a short
   failure result.
4. If `session.compact` rejects (conflict or any failure), it restores the
   original model immediately with `session.switchModel`, logs a restore
   failure if any, and returns the existing conflict/failure result.
5. On admission success it stores a pending override `{ original, compact }`
   for the session and returns without restoring or posting `continue`.

A pending or in-flight override for the same session blocks any later
`compact_context` call even if `compactModel` has since been cleared to
`null`, returning `Compaction already pending; retry.` without touching the
model, so a later call cannot clobber the earlier pending state.

On `session.compaction.ended` the pending override is cleared once, the current
session model is read with `session.get` when available, and the original model
is restored if the session is still on the compact model (or the model cannot be
checked). If the current model differs, the user switched it manually, so the
restore is skipped to avoid clobbering it and the continuation still queues.
After a successful (or skipped) restore the tool posts the same hidden
`continue` continuation (or the prompt fallback) unless the pending override
is a `continue: false` idle override. A restore failure is logged and skips the
continuation; a continuation failure is logged. On `session.compaction.failed` the pending override is cleared, the
same checked restore runs, and no continuation is queued. On `session.deleted`
the pending override is cleared without a restore. On plugin cleanup, pending
overrides are cleared and each original model is restored best-effort; failures
are logged and cleanup never rejects.

Host threshold auto-compaction is not overridden: it resolves its model before
publishing `session.compaction.started`, so a plugin cannot switch it reliably.

`session.compaction.started` marks the session as compacting. The context hook
returns without injecting until `session.compaction.ended` or
`session.compaction.failed` clears the mark. Both end events also drop the
session's `usage` and `lastWarned` entries: the pre-compaction sample describes a
context that no longer exists, so the first post-compaction request waits for a
fresh `session.step.ended`. `session.deleted` drops the same entries plus the
compacting mark and any pending override.

## Per-session settings overrides

Any `ContextWatchSettings` key can be overridden for one session ID. An
override belongs to one session ID and applies to that session and its
subagents, including nested subagents; sessions without an override keep the
global behavior, and global settings are never modified by a session override.

Storage is a top-level `sessionOverrides` object in `settings.json`:

```json
{
  "sessionOverrides": {
    "ses_parent": { "idleCompactMinutes": 2, "warnTokens": null }
  }
}
```

`readSettingsState` validates each stored override with `validateSetting` and
drops invalid keys with a `[context-watch]` log, like global keys. `setSetting`
and the override writers read the raw stored object, update one entry, and
write the whole file through the same atomic 0600 temp-file rename, so globals
and overrides survive each other's edits. Resetting the last key of a session
removes the session entry; resetting the last session removes the
`sessionOverrides` root. `null` is a stored value for `warnTokens`,
`warnPercent`, and `compactModel`; resets are separate explicit calls.

Ownership is resolved through `SubagentResolver.ownerOf`: it walks `parentID`
with cached `session.get` lookups (bounded to avoid cycles) to the top-level
ancestor, which owns the overrides. `ownerOf` reports `complete: true` only when
the walk reached a confirmed root record; a missing or failing lookup, depth
limit, or cycle returns `{ ownerID: sessionID, complete: false }` and is not
cached, so the next resolution retries. `resolveSession` in `src/index.ts`
caches `{ ownerID, isSubagent, ownerTitle }` per session only for a completed
walk; `session.deleted` clears entries for the session and its children. A
missing or failing lookup falls back to the session itself as root.

Effective settings for a session are `{ ...resolvedGlobal, ...ownerOverrides }`.
`resolvedGlobal` resolves `idleCompactMinutes` by model: the session's model
entry from `idleCompactByModel` when present, else the general
`idleCompactMinutes`. When an override sets `idleCompactMinutes`, the effective
`idleCompactByModel` is cleared so the override beats both by-model and general
values. `effectiveSettingsFor` resolves the owner before reading settings at
entry points (context hook, `compact_context`, `status`, snapshot, RPC), while
`effectiveSettingsSync` uses the cached owner for the synchronous idle
`getSettings(sessionID)` contract. On a settings or override change,
`resolveTrackedSessions` refreshes the owner cache for every tracked session
before `idle.onSettingsChanged` runs. The resolved cache does not store the
session model; `getSessionSettings` reads the current model with a fresh
`session.get` whenever `idleCompactByModel` is non-empty, so its by-model
`global` view follows a model switch. `sidebar` is read only as a global
setting by the TUI; a stored per-session `sidebar` override is reported but has
no per-session effect.

RPC surface:

- `getSessionSettings({ sessionID })` returns `{ ok, error?, sessionID,
  ownerSessionID, ownerTitle?, isSubagent, overrides, overrideCount, global,
  effective }`. It works with or without a snapshot. `global` is the resolved
  by-model view and `effective` applies the owner's overrides on top.
- `setSessionOverride({ sessionID, key, value })` validates and stores one
  key under the resolved owner session ID.
- `resetSessionOverride({ sessionID, key })` removes one key.
- `resetSessionAllOverrides({ sessionID })` removes all keys for the session.
- Successful writes and deletion cleanup emit `overridesChanged` with
  `{ sessionID, overrides, count }`; deletion of a session with no overrides
  emits nothing.

## Idle auto-compaction

`idleCompactMinutes` (default `5`, `0` disables) and `idleCompactByModel`
(default `{}`, mapping `"providerID/id"` to minutes) set how long an idle
session waits before the plugin compacts it. A map entry overrides the default
for that model; `0` disables that model; an absent entry falls back to the
default. Keys are trimmed and split on the first `/`; both sides must be
non-empty and values are finite `>= 0`. `idleCompactMinTokens` (default
`200000`) is the context-size floor required to arm or compact, a finite number
`>= 0`; `0` removes the floor. `idleCompactSubagents` (default `false`)
controls whether subagent sessions (`parentID` non-empty) are eligible; it is
separate from the normal threshold gate `compactSubagents`.

Timers are memory-only. No startup/reload sweep, no `session.list` call, no
persisted watermarks or `ctx.storage` use, and no historical session is
scheduled: restart/reload/cleanup drops timers, and only a later turn end arms
a timer again. The plugin keeps a per-session idle context size from
`session.step.ended` as `input + output + cache.read + cache.write` (reasoning
excluded; missing or malformed buckets read as zero) and ignores
`session.step.ended` while that session is compacting. `session.idle` and
`experimental.idle` are not idle triggers.

A turn end — `session.execution.succeeded`, `.failed`, or `.interrupted` —
cancels any existing timer, re-checks the context threshold
`settings.idleCompactMinTokens`, resolves the effective timeout, and, when
it is above zero, arms one `unref()`'d timer for that timeout. The subagent
gate is checked before arming: a session with a non-empty `parentID` and
`idleCompactSubagents` false is not armed and is recorded in
`deferredSubagents` instead, so it never shows a countdown that would end in
nothing. With a non-empty `idleCompactByModel`, the session model must resolve
from `session.get`; a missing/failing lookup or no resolvable model skips
scheduling instead of assuming the global timeout. An empty map uses
`idleCompactMinutes` independent of model. Sessions below
`idleCompactMinTokens`, disabled models, and sessions already compacting do not
get a timer. Activity cancels a pending timer: `session.status` with
busy/retry, `session.execution.started`, `session.inbox.enqueued`, and a
`context` hook call; activity and deletion also drop a deferred subagent.
Activity, deletion, compaction clear events, and a new schedule bump a
per-session epoch so an in-flight timer-fire attempt aborts.

While an execution is running, each `session.step.ended` also checks the idle
due at that safe boundary: it anchors the check to the request that produced the
step (using the event's host `created` time when a later request already reset
the latest request time), and when at least the effective timeout has passed
since that request and the cache lifetime has not expired, it admits the idle
compaction at the step boundary even though the execution is still active. The
step-boundary attempt ignores the activity epoch bump from the next request and
does not arm a timer or retry a failure. A step before the due time leaves the
post-turn timer to handle it.

When the timer fires it re-reads live settings, verifies the context is still
at or above `settings.idleCompactMinTokens`, re-reads the session with
`session.get` for a fresh lookup and
effective timeout (it must exist), checks archived, and skips subagent
sessions (`parentID` non-empty, direct or `{ data }` envelope) unless
`idleCompactSubagents` is `true` at fire time. With a non-empty
`idleCompactByModel`, a fresh record without a resolvable model skips rather
than falling back to the global timeout, so a transient miss cannot fire earlier
than the per-model timeout.
A busy session is not skipped: the host queues an admitted compaction to the
next safe boundary. Archived (`archived` true or nonzero, with the live numeric
semantics kept for compatibility) skips. It also skips sessions compacting or
holding a pending/in-flight compaction override. Before admission it clears the
session's tracked context,
then calls `session.compact({ sessionID })` only and never `session.synthetic`
or `session.prompt`, so idle auto-compaction never posts a `continue` message. A
failed compaction does not retry until a later turn records a qualifying step.

A mid-turn admission that fails is blocked for the rest of that execution (until
the turn ends), so a failing host does not retry on every step.

On a live settings or session-override change, `onSettingsChanged`
re-evaluates every armed timer against that session's effective settings:
timers whose tracked context is below the new `idleCompactMinTokens` or whose
effective timeout became zero are cancelled at once; timers still eligible keep
their deadline unless the timeout changed and re-armed them; a subagent timer
whose gate turned off is cancelled and deferred. It then checks
`deferredSubagents`: when the gate is now on, the effective timeout is
positive, and the prompt cache is still alive, the subagent is armed from its
original request time. A zero timeout or a transiently failing session lookup
keeps the deferred mark so a later timeout change or retry can still arm it.
This is what makes turning on `idleCompactSubagents` through a global setting
or a parent session override start a timer for a subagent that was already
idle. Lowering the floor never arms already-ended or historical sessions; only
the next turn end arms.
`idleStatus.minTokens` reports the effective `idleCompactMinTokens` whether a
timer is armed or not, read from live settings on every status call.

`idleNoTimerReason` computes the snapshot-only `reason` for an unarmed session
in precedence order: `Idle Compact is off` when the effective minutes are zero,
`Off for subagents` when the session is a subagent and the gate is off, `Below
the <n> minimum` when its tracked context is under the effective floor, `Session
is busy` when its state is busy/retry/compacting, else `No timer. The next turn
can start one.`

`session.compaction.started`, `.ended`, `.failed`, and `session.deleted`
clear the timer, tracked context, and epoch. When `compactModel` is set and
differs from the session model, it switches before admission, records
`{ original, compact, continue: false }` as the pending override before
awaiting `session.compact`, and the existing `session.compaction.ended` /
`.failed` handlers restore the original model without continuing. An ended
event racing ahead of admission still restores; a switch or admission failure
is logged, restores immediately if still compact, and does not retry until the
next turn. Cleanup during an in-flight switch restores the model and stops;
during admission it leaves the pending override to cleanup or ended/failed
handling. Cleanup clears all timers and state.

## Sidebar status and settings RPC

The plugin registers `src/rpc.ts` when `ctx.rpc.register` exists. `status({
sessionID })` returns `{ ok, status }`, where `status` carries the sample
(`tokens`, `window`, `percent`), the compaction threshold (`compactAt`), both
bands, `over`, and `compacting`. `window` is the model's context window and
`percent` is relative to it; `compactAt` is `windowTokens` when set, otherwise
the model's context window.
`changed` fires with the same status after every completed step, when
compaction starts, and when it ends or fails. The model window is remembered
from the first `context` hook of the session, because `session.step.ended`
does not name a model. When no hook has run in the instance answering the
call, `status` falls back to the session's own model record from
`ctx.session.get({ sessionID })`. Registration failure is logged and ignored:
the warning path must work on a host with no RPC.

`getSettings()` returns the flat effective settings object (`sidebar`,
`warnPercent`, `warnTokens`, `windowTokens`, `rearmPercent`, `rearmTokens`,
`verbose`, `message`, `compactModel`, `idleCompactMinutes`,
`idleCompactMinTokens`, `idleCompactByModel`, `idleCompactSubagents`,
`compactSubagents`, `thresholdCompact`).
`setSetting({ key, value })` validates
one key, writes it atomically to the settings file, returns `{ ok, error? }`,
and on success emits `settingsChanged` with `{ settings }` before returning.
The settings schema and `settingsChanged` payload include `compactModel`,
`idleCompactMinutes`, `idleCompactMinTokens`, `idleCompactByModel`,
`idleCompactSubagents`, `compactSubagents`, and `thresholdCompact`; invalid keys and values return
an error without writing. `compactModel` is
carried as an object or `null`, and the UI lists enabled models from the host's
own `Models.List()` / `GET /api/model`; the plugin adds no model-list RPC.
The existing `status` method and `changed` event schemas are unchanged.
`getSettings` still returns only the global settings. The per-session override
methods and `overridesChanged` event are described under [Per-session settings
overrides](#per-session-settings-overrides); `getSessionSettings` adds the
owner ID/title and the resolved global and effective views, and its `global`
`idleCompactMinutes` is already the by-model value for the session's model.

The report plugin's TUI sidebar consumes this contract. It keeps its own copy
of the schema, subscribes to `changed` and `settingsChanged`, asks for
`status` on session switch, and polls `status` every 5 seconds as a fallback
for a missed event; a missing plugin or method leaves its Context Watch section
hidden. Sidebar visibility is the server-owned `sidebar` setting (default
`true`). On first run the TUI migrates the legacy host storage key
`context-watch-view-v1` once: a legacy `shown: false` writes server
`sidebar: false` and marks the legacy entry consumed (`shown: true`), so a
hidden sidebar is kept and a later page toggle is never overridden. A missing
value leaves the default shown. `/context-watch` toggles the server setting
through `setSetting` instead of writing only host storage, and also marks the
legacy entry consumed (`shown: true`) so it cannot reapply.

### Snapshot RPC and activity events

`snapshot({})` returns `{ ok, generatedAt, sessions }` for every session this
plugin instance tracks: the union of metadata, usage/step, idle timer/context,
execution, status, compaction, pending override state, and session IDs with
stored overrides (so a forgotten override on an idle or unknown session still
appears), sorted by `sessionID`. Each `SessionSnapshot` carries:

- identity/state: `sessionID`, optional `title`, `directory`, `parentID`,
  `agent`, `model` (`{ providerID, id, variant? }`), `isSubagent` (`parentID`
  non-empty), `state` (`idle | busy | retry | compacting | unknown`), and
  optional `outcome` (`succeeded | failed | interrupted` from the last
  execution end; cleared on execution start).
- `context`: `tokens`, `window`, `percent`, `compactAt`, `warnPercent`,
  `warnTokens`, `over`, and `lastStepAt` — the same computation as `status`,
  plus the step-end timestamp. `window` and `percent` use the model context
  window; `compactAt` is the live compaction threshold.
- `compaction`: `active` (compacting set), `startedAt`/`reason` recorded on
  `session.compaction.started`, `attemptPending` (in-flight override/attempt),
  and `pendingModel` (`{ original, compact }` from the pending override map).
- `idle`: the existing `IdleStatus` fields plus `armedAt` (timer armed time),
  `lastRequestAt` (last `context` hook request time when known), and `reason`
  (why no timer is armed, when unarmed). `minTokens` is always the live
  effective floor; unarmed entries omit timer fields. The reason comes from the
  session's effective settings and owner resolution.
- `overrideCount`: number of stored overrides for the session's owner (a
  subagent reports its parent's count).
- `subagents`: direct running children (`parentID === sessionID`, execution
  started and not ended), each with `sessionID`, optional `title`/`agent`,
  `startedAt`, `elapsedMs`, and its own `idle` snapshot.

Session metadata comes from `session.created`/`session.renamed`, with a lazy
`ctx.session.get` fallback cached per session (cleared on `session.deleted`);
a failing or missing lookup leaves the session in the snapshot without
metadata. A session's state is `compacting` when compacting, else `retry`/`busy`
from the last `session.status` or a running execution, else `idle` when the
last status was idle, else `unknown`. Per-session errors are logged and skipped
without failing the whole snapshot. `idleStatus` keeps its existing output shape
unchanged.

`activityChanged` (`{ sessionID?, kind? }`) fires best-effort on
`session.execution.started/succeeded/failed/interrupted`, `session.created`,
`session.renamed`, `session.deleted`, and
`session.compaction.started/ended/failed`, with `kind` set to the event type.
`idleChanged`, `changed`, and `settingsChanged` keep their existing payloads;
`overridesChanged` fires on override writes and on deletion of a session that
had stored overrides.

## Configuration

Settings layer in precedence order: stored settings file value, then
`ctx.options`, then the default. The file is `settings.json` under
`$OPENCODE_CONTEXT_WATCH_STATE_HOME` when that variable is non-empty,
otherwise `${XDG_STATE_HOME:-~/.local/state}/opencode/context-watch`. Both
`readSettings` and validation reuse `resolveOptions` from `src/config.ts`.

The file is read fresh on every context hook, `status`, `getSettings`,
`getSessionSettings`, and session-override call, so edits apply without an
opencode restart; `ctx.options` changes still need a restart, and option
problems are logged once at setup. Reading never creates the file or directory.
The first `setSetting` or override write creates the root with `mkdir -p`,
writes a sibling temp file with mode `0600`, and renames it over `settings.json`,
preserving other stored keys (including the top-level `sessionOverrides`
object). Canonical resolved values are persisted (`warnPercent` as a normalized
fraction). Stored overrides are validated with `validateSetting` and invalid
entries are logged and ignored without affecting globals or other sessions.

A missing file is silent. A malformed file logs `[context-watch]` and falls
back; an invalid stored key logs and falls back to its `ctx.options` value then
the default. Unknown keys in the file are ignored. `setSetting` accepts
strict types: numbers (and `null` where allowed) for numeric config keys,
booleans for booleans (including `idleCompactSubagents` and
`compactSubagents`), a non-empty string for `message`, a `compactModel` ref
object (`providerID`/`id` non-empty strings, optional non-empty `variant`, no
extra keys; stored fields are trimmed) or `null`, `idleCompactMinutes` as a
finite number `>= 0`, `idleCompactMinTokens` as a finite number `>= 0`, and
`idleCompactByModel` as an object mapping
`"providerID/id"` to finite numbers `>= 0` (non-objects and arrays rejected;
keys canonicalized by trimming and splitting on the first `/`), and returns a
stable error without writing for an invalid key or value. Session overrides use
the same validation, keyed by a non-empty session ID under
`sessionOverrides`; reset calls accept only a known setting key (or the whole
session ID) and never treat `null` as reset.

| Key | Default | Description |
|-----|---------|-------------|
| `warnPercent` | `0.77` | 0..1, or percent (`77`) if > 1, relative to the model context window. Values > 1 are divided by 100. `null` disables the band. |
| `warnTokens` | `150000` | Warn when the session reaches this many tokens. `null` disables the band. |
| `windowTokens` | `null` | Auto-compaction threshold in tokens; overrides the model context window for window auto-compaction only (`null` uses the model window). Does not change `warnPercent` or the status percentage. |
| `rearmPercent` | `5` | Re-log after this many percentage-point rise. |
| `rearmTokens` | `5000` | Re-log after this many more tokens. |
| `verbose` | `false` | Log every context warning to the service log. |
| `message` | default template | Injection template; placeholders `{usage}` `{percent}` `{tokens}` `{window}` `{compactAt}` `{warnPercent}` `{warnTokens}`. `{window}` is the model context window; `{compactAt}` is the compaction threshold. |
| `sidebar` | `true` | Show the TUI sidebar section. |
| `compactModel` | `null` | Model ref `{ providerID, id, variant? }` for manual `compact_context` and idle auto-compaction; `null` disables model switching. |
| `idleCompactMinutes` | `"auto"` | Minutes from the last request before idle auto-compaction; `"auto"` is 90% of the model `cache.ttl`, else 4 minutes; `0` disables. |
| `idleCompactMinTokens` | `200000` | Minimum context tokens required at turn end, at a step boundary, and at fire; `0` removes the floor. |
| `idleCompactByModel` | `{}` | Map `"providerID/id"` to minutes overriding the default; `0` disables that model. Keys are trimmed and split on the first `/`. |
| `idleCompactSubagents` | `false` | Allow idle auto-compaction of subagent sessions (`parentID` non-empty). |
| `compactSubagents` | `false` | Allow threshold warnings, `compact_context`, and window auto-compaction for subagent sessions; separate from idle auto-compaction. Host auto-compaction is outside plugin control. |
| `thresholdCompact` | `true` | Allow threshold warnings, `compact_context`, and window auto-compaction; `false` ignores `warnPercent` and `warnTokens` for warnings/status, disables the tool, and skips window auto-compaction. Idle compaction is separate. |

A rejected value is written to the OpenCode service log with `console.error`
as `[context-watch] <key>: <message>`; unknown option keys and a non-object
root are reported the same way. The plugin keeps running with the good keys.
Headless `opencode2 run --print-logs` does not print plugin console output, so
these lines are only visible in a service log or terminal run.

## Error handling

- A failed `ctx.model.list()` logs once and disables the percent band.
- A failing or missing `session.get` during snapshot metadata lookup is
  tolerated; the session is still reported with whatever state is known. A
  per-session snapshot error is logged and skipped without failing the whole
  snapshot, and activity event emit failures are logged without throwing.
- A `session.step.ended` with missing or malformed `data` is skipped; it must
  never throw out of the drain loop, which would kill the only usage source.
- Idle auto-compaction logs and drops a failed switch or compaction admission,
  restores the compact-model override immediately when needed, and does not
  retry until a later turn records a qualifying step. A failed mid-turn attempt
  is blocked for the rest of that execution (until the turn ends).
- Window threshold auto-compaction logs a failed admission or switch and keeps
  its per-session latch until a compaction event, a below-window sample, or
  session deletion clears it, so a failing host does not loop. A host without
  `session.compact` and no continuation (`session.synthetic`/`session.prompt`) logs once and skips.
- Idle scheduling skips sessions below `idleCompactMinTokens` context tokens; at fire it skips
  missing, archived, below-threshold, compacting, pending, and (by default)
  subagent sessions without retrying on later timers. A busy session is not
  skipped; the host queues the admitted compaction to the next safe boundary.
- A missing or failing `session.get` during subagent detection falls back to
  root/unknown so root warning and `compact_context` behavior keeps working;
  the cached lookup is cleared on `session.deleted` and cleanup.
- A rejected `ctx.session.hook()` registration aborts the event stream before
  setup rethrows, so a failed setup cannot orphan a live iterator.
- The event loop is wrapped; it logs only on a non-abort failure and exits
  quietly when the abort signal fires. It must never reject into the session.
- The context hook body cannot throw: every input is validated (`usageTotal`
  returns `undefined` without a sample, `assess` ignores a missing window).
- The `compact_context` tool returns a short `{ content }` result for a missing
  calling session, a host without session compaction, a switch failure, a
  pending override, and a conflict or failure from either session call. It never
  throws into the session loop.
- With a compact model set, a host without `switchModel`/`get`, a model read
  failure, or a missing session model logs a `[context-watch]` line and falls
  back to the no-override flow without switching. A switch failure skips
  compaction; a failed or conflicting admission restores the original model
  immediately. A restore failure on `session.compaction.ended`/`.failed` is
  logged and the continuation is not queued. Cleanup restore failures are logged
  and never reject.

## Verification

```sh
bun test
npx tsc --noEmit
npx tsc -p tsconfig.test.json --noEmit
bunx biome check .
bun build src/index.ts --outdir dist
```

`tests/plugin.test.ts` drives the real plugin against a fake V2 context (model
list, event stream, context hook) and asserts the public behavior: what gets
appended to `event.messages`, what gets logged, and what cleanup does.
`tests/idle.test.ts` uses Bun fake timers and a fake session context to pin
idle timers, execution-end scheduling at the `idleCompactMinTokens` threshold, reasoning
exclusion, compaction-step ignoring, memory-only cleanup/no sweep/no storage,
activity cancellation, per-model and zero timeouts, subagent gate and live
toggle, failed-compaction no-retry, and the no-continue compact-model path.
`tests/plugin.test.ts` also covers window threshold auto-compaction: crossing
the window compacts once at the step boundary (mid-turn), with the
execution-end fallback when no cached model window exists, no second compaction
across several above-threshold steps, re-arm after a compaction or a below-window
sample, `thresholdCompact` and `compactSubagents` gating, owner override
inheritance, and the compact-model override path. `tests/idle.test.ts` covers
the idle step-boundary mid-turn check, its request-time anchoring through the
event `created` time, cache-expiry skip, subagent gate, compact-model override,
mid-turn failure block, and busy compaction without a continuation.

`dev.sh` is synced from `~/Projects/project-ops` (the `typescript` module).
Never hand-edit or delete it here. Change it centrally and run
`./sync.sh push typescript opencode-context-watch`.

`tests/subagent.test.ts` covers parentID detection, owner walking (nested
chains, failing parents, cycles), and lookup caching; `tests/settings.test.ts`
covers session-override storage, validation, null values, resets, and deletion
cleanup; `tests/plugin.test.ts` covers
`compactSubagents` warning and tool gates, live toggling, fallback, cache
clearing on deletion, session-override RPCs (set/read/reset, per-session
isolation, nested subagent inheritance, by-model global resolution, change
events, deletion cleanup), and the `snapshot` RPC (metadata, context, state,
compaction, pending override, `overrideCount`, no-timer reason, activity
events), plus window threshold auto-compaction. `tests/idle.test.ts` also covers snapshot idle timers, unarmed request
times, running subagents with child idle state, in-flight compaction attempt
snapshots, pre-arm subagent gating, and timer re-evaluation when a global
setting or session override changes. `tests/rpc.test.ts` pins the snapshot,
override, and activityChanged schemas and the unchanged `idleStatus` output
shape. A two-turn live run should
echo a unique marker from a `message` template with `warnPercent` set low
enough to always fire.
