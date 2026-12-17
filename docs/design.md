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
and session-model rows come from the 2.3.0 promise API.

| Member | Shape | Used for |
|--------|-------|----------|
| `ctx.options` | the object from `plugins[].options`, absent when unset | configuration |
| `await ctx.model.list()` | `{ location, data: Model.Info[] }` — not a bare array | the model-window map |
| `ctx.session.hook("context", cb)` | resolves `{ dispose() }`; event has `sessionID`, `model: { id, providerID, variant }`, `messages` | the per-request warning |
| `event.messages` | mutable array; appending `{ role: "user", content: [{ type: "text", text }] }` is accepted | carrying the warning to the model |
| `ctx.event.subscribe({ signal })` | async iterable of `{ type, data }`; `session.step.ended` data has `sessionID` and `tokens` | the usage cache |
| `session.compaction.started/ended/failed` | event stream entries carrying `data.sessionID` | suppress warnings and reset the pre-compaction sample |
| `session.deleted` | event stream entry carrying `data.sessionID` | prune per-session state |
| `ctx.rpc.register(contract, handlers)` | resolves `{ events: { emit(type, data) } }`; optional on hosts without RPC | the sidebar's `status`, `getSettings`, and `setSetting` methods; `changed` and `settingsChanged` events |
| `await ctx.tool.transform(cb)` | resolves `{ dispose() }`; `cb(editor)` is synchronous and `editor.add(definition)` registers a tool | the `compact_context` tool |
| tool `execute(input, context)` | `context.sessionID` is the calling session; returns `{ content: string }` | session resolution and the result |
| `await ctx.session.compact({ sessionID })` | admits a compaction and wakes the runner; rejects with `CompactionConflictError` | start the compaction |
| `await ctx.session.switchModel({ sessionID, model })` | `model: { providerID, id, variant? }`; applies from the next model call | switch to the compact model and restore the original |
| `ctx.session.get({ sessionID })` | resolves the session record (wrapped as `{ data }` by the service client); its `model` is `{ id, providerID, variant }` | read the original model before switching; window/status fallback |
| `await ctx.session.prompt({ sessionID, text, delivery: "steer" })` | admits a user message; rejects with `PromptConflictError` | post `continue` after the summary |

`session.usage.updated` also arrives on that stream. It is cumulative
consumption for the whole session, not the current context size, so the plugin
ignores it.

The tool's `input` is an empty raw JSON Schema object with no properties or
required fields. No `output` schema is registered. `ctx.tool` and the
session commands are optional in the structural types: a host without them
still loads the plugin, and the tool reports a short failure result when called
or falls back to the no-override flow without switching models.

## Architecture

```
setup ──► resolveOptions(ctx.options)          → log option problems once
      ──► ctx.model.list().data                 → "providerID/modelID" → context window
      ──► ctx.event.subscribe({ signal })       → sessionID → last step usage
      ──► ctx.session.hook("context", cb)       → readSettings(ctx.options) → assess → append warning
      ──► ctx.tool.transform(cb)               → compact_context tool (live settings, pending overrides)
      ──► ctx.rpc.register(contract, handlers)  → status / getSettings / setSetting + events
      └─► returns cleanup: abort stream, dispose both registrations, best-effort model restore
```

`readSettings(ctx.options)` runs fresh on each hook and RPC call, so stored
settings apply without a restart; the model-window map is built once at setup.

```
model request ──► session.step.ended ──► usage cache (per session)
                                │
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

- **Percent band** — `usage / window >= warnPercent`. Needs a known window
  (`windowTokens`, else the setup-time model list, keyed `providerID/modelID`).
  Unknown window disables this band. `warnPercent: null` disables it explicitly.
- **Tokens band** — `usage >= warnTokens`. Absolute, window-independent.
  `warnTokens: null` disables it explicitly.

## Rearm band and the transient injection

`lastWarned` maps `sessionID → { pct, tokens }` to the value each band last
logged at. A band re-logs only after rising `rearmPercent` points or
`rearmTokens` tokens. **The rearm never gates the injection.**

The appended message exists only in the current hook call's array — opencode
never persists it, and the session loop re-reads messages from the store each
step. So it is appended on **every** above-threshold request. Injecting only on
the first one would show the warning in that step and lose it on the next
(tool-calling follow-ups, multi-step loops).

## Compaction and session state

The `compact_context` tool is the plugin's one compaction trigger. It takes no
input; it reads `sessionID` from the tool context, reads the effective settings
fresh at execution time, admits the compaction with `ctx.session.compact`, then
posts `continue` with `ctx.session.prompt({ delivery: "steer" })`. Both calls
are admit-and-wake and return before the work finishes. The inbox runs the
compaction first and keeps the steer text verbatim after the checkpoint.
Conflicts and other failures return a short `{ content }` result instead of
throwing into the session loop.

### Compact model override

`compactModel` is `{ providerID, id, variant? } | null` (default `null`). When
it is `null` or absent, `compact_context` keeps the behavior above and makes no
`session.switchModel` calls.

When a compact model is set, the tool is manual-`compact_context` only:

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
After a successful (or skipped) restore the tool posts the same `continue` steer
prompt. A restore failure is logged and skips the continuation; a prompt failure
is logged. On `session.compaction.failed` the pending override is cleared, the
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

## Sidebar status and settings RPC

The plugin registers `src/rpc.ts` when `ctx.rpc.register` exists. `status({
sessionID })` returns `{ ok, status }`, where `status` carries the sample
(`tokens`, `window`, `percent`), both bands, `over`, and `compacting`.
`changed` fires with the same status after every completed step, when
compaction starts, and when it ends or fails. The model window is remembered
from the first `context` hook of the session, because `session.step.ended`
does not name a model. When no hook has run in the instance answering the
call, `status` falls back to the session's own model record from
`ctx.session.get({ sessionID })`. Registration failure is logged and ignored:
the warning path must work on a host with no RPC.

`getSettings()` returns the flat effective settings object (`sidebar`,
`warnPercent`, `warnTokens`, `windowTokens`, `rearmPercent`, `rearmTokens`,
`verbose`, `message`, `compactModel`). `setSetting({ key, value })` validates
one key, writes it atomically to the settings file, returns `{ ok, error? }`,
and on success emits `settingsChanged` with `{ settings }` before returning.
The settings schema and `settingsChanged` payload include `compactModel`;
invalid keys and values return an error without writing. `compactModel` is
carried as an object or `null`, and the UI lists enabled models from the host's
own `Models.List()` / `GET /api/model`; the plugin adds no model-list RPC.
The existing `status` method and `changed` event schemas are unchanged.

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

## Configuration

Settings layer in precedence order: stored settings file value, then
`ctx.options`, then the default. The file is `settings.json` under
`$OPENCODE_CONTEXT_WATCH_STATE_HOME` when that variable is non-empty,
otherwise `${XDG_STATE_HOME:-~/.local/state}/opencode/context-watch`. Both
`readSettings` and validation reuse `resolveOptions` from `src/config.ts`.

The file is read fresh on every context hook, `status`, and `getSettings`
call, so edits apply without an opencode restart; `ctx.options` changes still
need a restart, and option problems are logged once at setup. Reading never
creates the file or directory. The first `setSetting` edit creates the root
with `mkdir -p`, writes a sibling temp file with mode `0600`, and renames it
over `settings.json`, preserving other stored keys. Canonical resolved values
are persisted (`warnPercent` as a normalized fraction).

A missing file is silent. A malformed file logs `[context-watch]` and falls
back; an invalid stored key logs and falls back to its `ctx.options` value then
the default. Unknown keys in the file are ignored. `setSetting` accepts
strict types: numbers (and `null` where allowed) for numeric config keys,
booleans for booleans, a non-empty string for `message`, a `compactModel` ref
object (`providerID`/`id` non-empty strings, optional non-empty `variant`, no
extra keys; stored fields are trimmed) or `null`, and returns a stable error
without writing for an invalid key or value.

| Key | Default | Description |
|-----|---------|-------------|
| `warnPercent` | `0.77` | 0..1, or percent (`77`) if > 1. Values > 1 are divided by 100. `null` disables the band. |
| `warnTokens` | `150000` | Warn when the session reaches this many tokens. `null` disables the band. |
| `windowTokens` | `null` | Override the model's context window. |
| `rearmPercent` | `5` | Re-log after this many percentage-point rise. |
| `rearmTokens` | `5000` | Re-log after this many more tokens. |
| `verbose` | `false` | Log every context warning to the service log. |
| `message` | default template | Injection template; placeholders `{usage}` `{percent}` `{tokens}` `{window}`. |
| `sidebar` | `true` | Show the TUI sidebar section. |
| `compactModel` | `null` | Model ref `{ providerID, id, variant? }` for manual `compact_context` compaction; `null` disables model switching. |

A rejected value is written to the OpenCode service log with `console.error`
as `[context-watch] <key>: <message>`; unknown option keys and a non-object
root are reported the same way. The plugin keeps running with the good keys.
Headless `opencode2 run --print-logs` does not print plugin console output, so
these lines are only visible in a service log or terminal run.

## Error handling

- A failed `ctx.model.list()` logs once and disables the percent band.
- A `session.step.ended` with missing or malformed `data` is skipped; it must
  never throw out of the drain loop, which would kill the only usage source.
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
appended to `event.messages`, what gets logged, and what cleanup does. A
two-turn live run should echo a unique marker from a `message` template with
`warnPercent` set low enough to always fire.
