# AGENTS.md - opencode-context-watch

## Overview

An OpenCode **V2** plugin that warns when a session's context window usage crosses
a configurable threshold, injecting a synthetic user message so the model can
prepare for compaction, and auto-compacts sessions idle longer than a
configurable per-model timeout. V1 support is removed (see
`docs/decisions/ADR-004-v2-only-rewrite.md`).

## Build Commands

```bash
# Install (bun.lock is the only lockfile)
bun install

# Tests (bun:test, tests/ dir)
bun test

# Typecheck (src only)
npx tsc --noEmit

# Test typecheck (tests typechecked separately)
npx tsc -p tsconfig.test.json --noEmit

# Format (biome, auto-fix)
bunx biome format --write .

# Lint + format check (auto-fix with --write)
bunx biome check --write .

# Bundle check
bun build src/index.ts --outdir dist

# Everything above through the shared helper
./dev.sh all
```

`dev.sh` is synced from `~/Projects/project-ops` (the `typescript` module). Never
hand-edit or delete it here; change it centrally and run
`./sync.sh push typescript opencode-context-watch`.

## Verified V2 runtime facts (OpenCode 2.0.16 probed 2026-09-25; 2.3.0 probed 2026-11-20)

- A plain object default export `{ id, setup(ctx) }` with no runtime OpenCode
  package import loads under `.opencode/plugins/<name>/index.ts` and from the
  `plugins: [{ package, options }]` config form. `setup` may be async; the value
  it returns is called on cleanup.
- `ctx.options` is the object from `plugins[].options`; absent when the config
  form carries no `options`.
- `await ctx.model.list()` resolves `{ location, data: Model.Info[] }`, NOT a
  bare array. `Model.Info` has `id`, `providerID`, and `limit.context`.
- `ctx.session.hook("context", cb)` resolves a registration with `dispose()`.
  The event carries `sessionID`, `model: { id, providerID, variant }`,
  `messages`, `system`, `tools`, `options`, `agent`.
- Appending `{ role: "user", content: [{ type: "text", text }] }` to
  `event.messages` is accepted and the model sees it.
- `ctx.event.subscribe({ signal })` yields `{ type, data }` events.
  `session.step.ended` data has `sessionID` and
  `tokens: { input, output, reasoning, cache: { read, write } }` for the latest
  step. `session.usage.updated` is cumulative session consumption, NOT the
  current context size — ignore it.
- On 2.0.16 `ctx.session.compact` was absent and `ctx.session.command`
  required `{ name }` with no compact command. On 2.3.0
  `ctx.session.compact({ sessionID })` exists (verified 2026-11-20); this
  plugin registers `compact_context`.
- `ctx.rpc.register(contract, handlers)` resolves
  `{ events: { emit(type, data) } }`. The report plugin calls it from its TUI
  as `ctx.client.rpc(contract).status(...)` and listens on the same client's
  `events.on`. Registration is optional; skip it when `ctx.rpc` is absent.
- `ctx.session.get({ sessionID })` resolves the session record (wrapped as
  `{ data }` by the service client); its `model` is `{ id, providerID,
  variant }`. `session.step.ended` carries no model, so this is the fallback
  window source for a status call answered by another project instance.
- On 2.3.0 `ctx.session.switchModel({ sessionID, model: { providerID, id,
  variant? } })` exists (`POST /api/session/:sessionID/model`, applied from the
  next model call), and `ctx.model.list()` wraps `GET /api/model` (enabled
  models). The compact-model override reads the original model from
  `session.get` before switching and restores it from compaction events; those
  members are structural optional fields in `src/types.ts`, not package types.
- `ctx.tool.transform` registers the `compact_context` tool with an empty input schema; it reads `context.sessionID`, then compacts and posts a `continue` steer prompt, returning `{ content }`. With `compactModel` set, it switches before compaction, restores on `session.compaction.ended`/`.failed`/admission failure, queues `continue` only after restore on ended, and never overrides host auto-compaction. A pending or in-flight override blocks a later `compact_context` call even after `compactModel` is cleared to `null`. A subagent session (`parentID` non-empty) is rejected with `compact_context is disabled for subagent sessions.` before compacting/prompting unless `compactSubagents` is `true`; the shared cached `session.get` lookup is cleared on `session.deleted` and falls back to root on failure.
- Idle auto-compaction additions (added 2026-12-18; live read-only
  `GET /api/session` probe 2026-12-18 confirmed the list envelope
  `{ data, cursor: { previous, next } }` (page size 50, base64 `next`),
  numeric epoch-ms `time.idle`/`time.busy` (higher wins: busy > idle is busy,
  idle > busy is idle, newly busy has busy but no idle), `archived` absent from
  the 50 returned rows, and `model` with slash-capable `id` and optional
  `variant`): `session.get` records may carry optional `parentID`;
  `session.step.ended` carries `tokens`; execution events
  `session.execution.succeeded/failed/interrupted/started` and
  `session.inbox.enqueued` arrive on the event stream. The plugin does not use
  `experimental.idle`, `session.idle`, `session.list`, or `ctx.storage` for
  idle behavior. Idle compaction calls `ctx.session.compact({ sessionID })`
  only, never `session.prompt`.

## Critical Implementation Notes

- The injected warning is TRANSIENT — it is appended to the current hook call's
  in-memory messages array and is never persisted. The session loop re-reads
  messages from the store each step, so the warning must be appended on EVERY
  above-threshold `context` hook call. The rearm band (`lastWarned`) gates only
  the verbose log, NOT the injection.
- Token ground truth is the most recent completed step's
  `input + output + reasoning + cache.read + cache.write` (matches the context
  meter). Do not sum `input` across steps — each step's `input` is the whole
  context at request time and would overcount.
- The usage cache is ONE model request behind: verified live on 2.0.16,
  `session.step.ended` can be published after the next `context` hook has
  already run, so the first one or two requests of a session have no sample and
  cannot warn. Do not "fix" this with a per-hook `ctx.session.context` call — it
  re-serializes the whole transcript on every request.
- `session.compaction.started` suppresses the warning. `ended` and `failed` drop
  the session's `usage` and `lastWarned` entries, so a pre-compaction sample
  cannot leak into the first post-compaction request. A pending compact-model
  override is cleared once on `ended`/`failed`; `ended` restores the original
  model only if the session is still on the compact model (skipping a user's
  later switch), then queues `continue` only if restore succeeds and the
  override is not an idle no-continue override; `failed` restores without
  continuing. `session.deleted` prunes the same state plus the compacting mark
  and pending override; cleanup clears pending overrides and best-effort
  restores.
- Idle auto-compaction lives in `src/idle.ts` with memory-only state local to
  one plugin setup (no `globalThis` runtime, no `session.list`, no storage, no
  watermarks): restart/reload/cleanup drops timers and no historical sessions
  are scheduled. Per-session context size is tracked from `session.step.ended`
  as `input + output + cache.read + cache.write` excluding reasoning (missing
  or malformed buckets are zero) and ignored while that session is compacting.
  Only `session.execution.succeeded/failed/interrupted` schedule: cancelling
  any old timer, bumping a per-session epoch, requiring context
  `>= IDLE_COMPACT_MIN_TOKENS = 200_000` and effective timeout > 0
  (`idleCompactByModel["providerID/id"]` winning even at 0 else
  `idleCompactMinutes`, default 5; 0 disables), with a non-empty per-model map
  requiring a resolvable `session.get` model (missing/failing/unresolvable
  model skips scheduling and fire instead of assuming the global timeout; an
  empty map uses the global timeout regardless of model), then arming one
  `unref()`'d timer. `session.execution.started`, `session.inbox.enqueued`, busy/retry
  `session.status`, and a `context` hook call cancel a pending timer.
  `experimental.idle`/`session.idle` are not triggers. At fire, verify context
  still `>= 200_000`, re-read the session with `session.get` (must exist),
  skip busy/archived, skip subagent sessions (`parentID` non-empty direct or
  `{ data }` envelope) unless `idleCompactSubagents` is true (default
  false), and skip compacting/pending/in-flight sessions. Before admission clear
  the tracked context, then call `session.compact` only, never
  `session.prompt`. `session.compaction.started/ended/failed` and
  `session.deleted` clear timer/context/epoch, so a failed compaction does not
  retry until a later turn records a qualifying step. `compactModel` switches
  before admission and stores pending `{ original, compact, continue: false }`
  so a racing `ended` still restores; ended/failed restore without continuing,
  and a switch/admission failure restores immediately without retry. Cleanup
  clears all timers/context/in-flight state; an in-flight switch restores the
  model and aborts. Manual `compact_context` behavior and its `continue`
  prompt are unchanged.
- `compactSubagents` (default `false`) is the separate normal-threshold gate:
  a shared `src/subagent.ts` resolver caches `session.get` `parentID` checks
  (direct or `{ data }` envelope; cleared on `session.deleted` and cleanup;
  missing/failing lookup falls back to root). With `false`, the `context`
  hook skips assess/warnings/lastWarned/verbose logs for subagents while keeping
  usage/window tracking and compaction suppression, and `compact_context`
  returns its disabled failure before compact/prompt. With `true`, subagents
  behave like root sessions. Host threshold auto-compaction remains outside
  plugin control. Distinct from `idleCompactSubagents`.
- `ctx.session.get({ sessionID }).tokens` is the CUMULATIVE session total (it
  equals `session.usage.updated`), not the per-step context size. It is not a
  usable sample.
- Plugin `console.log`/`console.error` do not reach `opencode2 run --print-logs`
  output; the `verbose` line is only visible in a real service log.
- Settings layer stored values over `ctx.options` over defaults. The file is
  `settings.json` under `$OPENCODE_CONTEXT_WATCH_STATE_HOME` when non-empty,
  otherwise `${XDG_STATE_HOME:-~/.local/state}/opencode/context-watch`. It is
  read fresh on every context hook, status, and `getSettings` call, so file
  edits apply live; `ctx.options` changes still need an opencode restart.
- Reading never creates the file. `setSetting` writes atomically (mkdir -p,
  sibling temp file, chmod 0600, rename) and preserves other stored keys;
  missing files are silent, malformed files and invalid stored keys log
  `[context-watch]` and fall back to `ctx.options` then the default, and
  unknown stored keys are ignored.
- `ctx.options` validation runs once at setup and logs each problem; fresh
  settings reads do not repeat those logs. `resolveOptions` also normalizes
  stored values, and `warnPercent` is persisted as a fraction.
- `getSettings` returns the flat effective settings object, including `sidebar`
  (default `true`), `compactModel` (default `null`), `idleCompactMinutes`
  (default `5`), `idleCompactByModel` (default `{}`),
  `idleCompactSubagents` (default `false`), and `compactSubagents` (default
  `false`); `setSetting` accepts
  strict types, returns `{ ok, error? }`, and emits `settingsChanged`
  `{ settings }` on success. `warnPercent`, `warnTokens`, and `windowTokens`
  accept `null` (disabling the band where applicable); `message` must be a
  non-empty string; `compactModel` is `null` or `{ providerID, id, variant? }`
  with non-empty providerID/id and optional non-empty variant, no extra keys;
  stored fields are trimmed. A stored `compactModel: null` clears an `options`
  override. `idleCompactMinutes` is a finite number `>= 0`; `idleCompactByModel`
  is an object map of trimmed `"providerID/id"` keys (split on the first `/`,
  both sides non-empty) to finite numbers `>= 0`, rejecting non-objects and
  arrays. `idleCompactSubagents` and `compactSubagents` are booleans
  (default `false`).
- Sidebar visibility is the server `sidebar` setting. The TUI migrates legacy
  host storage `context-watch-view-v1` once (a hidden sidebar stays hidden) and
  marks it consumed (`shown = true`) after migration. `/context-watch` writes
  `setSetting` instead of host storage and also marks the legacy entry consumed
  so it cannot reapply later.
- The model-window map is built once at setup from `ctx.model.list().data`. A
  failed list is tolerated: the percent band is disabled and the tokens band
  still fires. Windows are keyed `providerID/modelID` from `event.model`.
- The plugin has no runtime dependency on `@opencode/*` or `@opencode-ai/*`. The
  V2 context members it calls are declared structurally in `src/types.ts`;
  widen them only from a live probe, never from a package type.
- The event loop must never reject into the session: it is wrapped, and it exits
  quietly when the abort signal fires. Setup's cleanup aborts the stream and
  disposes the hook registration.

## Code Style

- TypeScript, strict mode, `tsconfig.json` at repo root (lib es2022 + dom, types
  node). Biome formats with tabs.
- No comments unless they explain non-obvious behavior (transient injection,
  step.ended vs usage.updated); keep those, drop narration.
- Conventional Commits with `changelog:` body key per `docs/dev/commit-changelog.md`
  conventions; scopes per `docs/dev/commit-scopes.md`.
- `CHANGELOG.md` is autogenerated from commit metadata. Never hand-edit it.

## License

MIT
