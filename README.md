<div align="center">

# opencode-context-watch

**Warn an OpenCode agent before its context window fills, so it can wrap up or compact in time.**

[![npm](https://img.shields.io/npm/v/opencode-context-watch)](https://www.npmjs.com/package/opencode-context-watch)
[![Release](https://img.shields.io/github/v/release/FAZuH/opencode-context-watch)](https://github.com/FAZuH/opencode-context-watch/releases)
[![License](https://img.shields.io/github/license/FAZuH/opencode-context-watch)](https://github.com/FAZuH/opencode-context-watch/blob/main/LICENSE)

</div>

<hr>

<div align="center">
● <a href="#installation">Installation</a> ﻿ ● <a href="#usage">Usage</a> ﻿ ● <a href="#options">Options</a><br>
● <a href="#how-it-works">How it works</a> ﻿ ● <a href="#docs">Docs</a> ﻿ ● <a href="#license">License</a>
</div>

> [!warning]
> This plugin targets **OpenCode 2.x only**. On OpenCode 1.x it is a silent no-op:
> there is no V1 support and no fallback path. See
> [ADR-004](docs/decisions/ADR-004-v2-only-rewrite.md) for the V2-only statement;
> the compaction tool API is verified on OpenCode 2.3.0 and defined by
> [ADR-005](docs/decisions/ADR-005-self-compact-tool.md),
> [ADR-006](docs/decisions/ADR-006-compact-continue-prompt.md),
> [ADR-007](docs/decisions/ADR-007-compact-model-override.md),
> [ADR-008](docs/decisions/ADR-008-idle-auto-compact.md),
> [ADR-009](docs/decisions/ADR-009-compact-subagents.md), and
> [ADR-010](docs/decisions/ADR-010-idle-timer-follows-warming.md).

## Installation

Add the package to `opencode.json`. Opencode hands the `options` object to the
plugin, so this one edit is the whole install:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-context-watch",
      "options": {
        "warnPercent": 0.7
      }
    }
  ]
}
```

`package` takes the published package name, or a path to a clone or symlink of
this repository while you develop it. `options` seeds the defaults; runtime
edits live in the settings file below. Restart opencode after editing
`opencode.json`. Nothing loads on OpenCode 1.x.

## Usage

There is no command to run. Once loaded, the plugin watches every session and on
each model request whose context usage is over a threshold it adds a warning to
the conversation:

```
[context-watch] Context 78% (102,400/128,000 tokens) is above this session's threshold.
1. Persist only what your workflow requires: scratch space, memory, or task notes. Do not create a git commit unless the task asks for one.
2. Call the compact_context tool to compact and continue.
```

The agent reads that as part of the conversation, saves any required notes, then
calls the plugin's `compact_context` tool. The tool compacts that session and
posts `continue` as a steer prompt after the summary. Set `options` in
`opencode.json` (restart opencode after editing it), or edit the settings file
for live changes.

A session whose latest turn ended with at least 200,000 tokens of context
(`input + output + cache.read + cache.write`) and then stays idle is compacted
automatically, while its prompt cache is still warm. The wait counts from when
the last model request was sent, like OpenCode's
[session warming](https://opencode.ai/docs/warming/). `idleCompactMinutes`
defaults to `"auto"`: 90% of the model's
[`cache.ttl`](https://opencode.ai/docs/models#cache-lifetime), or 4 minutes when
it has none. A number sets the wait in minutes, and `idleCompactByModel`
overrides it per model. A turn still running when the wait is over compacts as
soon as it ends, unless the cache has expired by then. Timers live in memory only:
a restart or reload drops them, and historical sessions are never swept or
compacted. Idle auto-compaction calls compaction only and never posts
`continue`; it skips busy/archived sessions and skips subagent sessions unless
`idleCompactSubagents` is `true`.

### Sidebar

In the TUI the plugin adds a **Context Watch** section to the sidebar for the
session on screen: usage against the model window, the band that will warn, and
whether a compaction is running. The title turns yellow over the band. It reads
its own `context-watch.status` RPC and follows the plugin's `changed` event, so
it needs no other plugin installed.

`/context-watch` toggles the section. Visibility is the server-owned `sidebar`
setting (default `true`), stored in the settings file, so every client sees the
same state. The TUI reads it with `getSettings` and follows the
`settingsChanged` event. On first run it migrates the legacy host TUI storage
key `context-watch-view-v1` once, preserving a hidden sidebar and never
overriding a later toggle.

## Options

Settings come from the settings file, then `options` in `opencode.json`, then
defaults. The file is `settings.json` under
`$OPENCODE_CONTEXT_WATCH_STATE_HOME` when that variable is non-empty,
otherwise `${XDG_STATE_HOME:-~/.local/state}/opencode/context-watch`. It is
read fresh on every context/status call, so file edits take effect without an
opencode restart. Reading never creates the file; the first `setSetting` edit
writes it atomically through a sibling temp file and rename, mode `0600`.

| Key | Default | Description |
|-----|---------|-------------|
| `warnPercent` | `0.77` | 0..1, or percent (e.g. `77`) if > 1. Warn when usage reaches this fraction of the model window. `null` disables this band. Stored normalized as a fraction |
| `warnTokens` | `150000` | Warn when the session reaches this many tokens. `null` disables this band |
| `windowTokens` | — | Override the model's context window, or `null` |
| `rearmPercent` | `5` | Log again after this many percentage-point rise |
| `rearmTokens` | `5000` | Log again after this many more tokens |
| `verbose` | `false` | Log every context warning to the service log |
| `message` | — | Template with the placeholders `{usage}`, `{percent}`, `{tokens}`, `{window}`; the default tells the agent to call `compact_context` |
| `sidebar` | `true` | Show the TUI sidebar section |
| `compactModel` | `null` | Model ref `{ providerID, id, variant? }` to use for `compact_context` and idle auto-compaction, or `null` for no override; stored as an object or `null` |
| `compactSubagents` | `false` | Allow threshold warnings and `compact_context` for subagent sessions (`parentID` non-empty); separate from `idleCompactSubagents`. Host threshold auto-compaction is outside plugin control |
| `idleCompactMinutes` | `"auto"` | Minutes from the last model request to idle auto-compaction; `"auto"` follows the model's `cache.ttl`; `0` disables it |
| `idleCompactByModel` | `{}` | Map `"providerID/modelID"` to minutes overriding the default for that model; `0` disables it there. Keys are trimmed and split on the first `/` |
| `idleCompactSubagents` | `false` | Also compact subagent sessions (`parentID` non-empty) on idle when `true` |

Either band can fire first, and either can be disabled with `null`. The percent
band needs a known window; without one only the token band applies and `{usage}`
renders the token count alone. `{percent}` and `{window}` still render as `0` and
`unknown` when the window is unavailable.

A bad value falls back to the next source (stored value to `options`, then the
default) and the other keys still apply. A malformed settings file logs
`[context-watch]` and falls back; unknown keys in the file are ignored. Each
problem is written to the OpenCode service log as
`[context-watch] <key>: <what is wrong>`. Headless `opencode2 run --print-logs`
does not print plugin console output, so those lines only show up in a service
log or a terminal run.

## How it works

- On load the plugin reads the model list and remembers each model's context
  window.
- It listens for `session.step.ended` and keeps the token usage of the last
  completed step per session. That sample — `input + output + reasoning +
  cache.read + cache.write` — is the number opencode's own context meter shows.
  Cumulative `session.usage.updated` events are ignored on purpose.
- On every model request over a threshold it appends a synthetic user message to
  that request. The message is never stored, which is why it is added on every
  above-threshold request rather than only the first. A subagent session
  (`parentID` non-empty from `session.get`, either top-level or `{ data }`
  envelope) skips assessment, warning injection, and verbose logging unless
  `compactSubagents` is `true`. The parentID lookup is cached per session and
  cleared on `session.deleted`; a missing or failing `session.get` falls back
  to root behavior.
- It registers a `compact_context` tool when the host supports tool registration.
  The tool takes no input; it reads the calling session from the tool context,
  admits a compaction with `session.compact`, then posts `continue` as a steer
  prompt with `session.prompt`. Conflicts return a short failure result. When
  the calling session is a subagent and `compactSubagents` is `false`, it
  returns `compact_context is disabled for subagent sessions.` before calling
  `session.compact` or `session.prompt`. Host OpenCode threshold
  auto-compaction is not triggered by the plugin and remains outside its
  control.
- With a `compactModel` set, the tool reads the session's current model, switches
  to the compact model with `session.switchModel` before admitting the
  compaction, and remembers the original model as a pending override. On
  `session.compaction.ended` it restores the original model (unless the user
  already switched it again), then posts the same `continue` steer prompt; on
  `session.compaction.failed` it restores the original model without continuing.
  A failed or conflicting admission restores the original model immediately
  before returning the existing error result. A host without `switchModel` or
  `get`, or a session whose model cannot be read, keeps the no-override flow.
  `compactModel: null` (the default) makes no model-switch calls. A pending
  override still blocks a second `compact_context` call after the setting is
  cleared to `null`.
- It tracks each session's latest completed-step context size from
  `session.step.ended` as `input + output + cache.read + cache.write` (reasoning
  excluded) and ignores steps while that session is compacting. When a turn
  ends (`session.execution.succeeded`, `.failed`, or `.interrupted`) with at
  least 200,000 tokens and an effective idle timeout above zero, it arms one
  in-memory timer using `idleCompactByModel` for the session model or
  `idleCompactMinutes`. The deadline is the latest context hook's time plus
  that interval, and an instance whose hook saw no request arms nothing (other
  locations' instances receive the same events); `"auto"` is 90% of the model's
  `cache.ttl` from `ctx.model.list()`, else 4 minutes. If the turn ends past
  the deadline and past the cache lifetime (`cache.ttl`, else the larger of 5
  minutes and the interval), no timer is armed. A running child session or
  background shell does not defer it. If `idleCompactByModel` has overrides and the session
  model cannot be resolved (missing/failing `session.get` or no model), it
  skips scheduling/firing instead of assuming the global timeout; an empty map
  uses the global timeout independent of model. Timers are never persisted and no `session.list` sweep
  or historical-session reconstruction runs; reload or cleanup drops them.
  Activity (`session.status` busy/retry, `session.execution.started`,
  `session.inbox.enqueued`, or a context hook call) cancels the timer. On fire
  it re-checks the context threshold, `session.get`, busy/archived state, and
  skips subagent sessions (`parentID`) unless `idleCompactSubagents` is
  `true`. It calls `session.compact` only and never posts `continue`.
  Compaction start/end/failure and session deletion clear the timer and tracked
  context; a failed compaction does not retry until a later turn records a
  qualifying step. With `compactModel` set it switches and restores the original
  model on `session.compaction.ended`/`.failed` without continuing, reusing the
  pending override; a switch or admission failure restores immediately and does
  not retry.
- It listens for `session.compaction.started`, `session.compaction.ended`, and
  `session.compaction.failed`. Warnings are suppressed while compaction runs,
  and the pre-compaction sample and rearm state are dropped when it ends or
  fails, so the first post-compaction request waits for a fresh sample. Idle
  timers and tracked idle context clear on started, ended, and failed.
- It drops the per-session sample, rearm state, compacting mark, and idle
  timer/context on `session.deleted`.
- It registers a `context-watch` RPC when the host has `ctx.rpc.register`:
  `status({ sessionID })` returns the sample, the model window, the active
  bands, and the compacting flag, and `changed` fires on every completed step
  and compaction transition. `getSettings` returns the flat effective settings
  object; `setSetting({ key, value })` validates and persists one key and
  emits `settingsChanged` with a `{ settings }` snapshot. The window comes from
  the session's model record when the instance answering never ran the context
  hook. The report plugin's sidebar reads these; hosts without RPC registration
  keep the warning path unchanged.
- The same RPC exposes the idle timer for countdown views:
  `idleStatus({ sessionID })` returns `{ armed, minTokens }` plus, while armed,
  `minutes`, `deadline` (epoch ms) and `remainingMs`; `idleChanged`
  `{ sessionID, idle }` fires when a timer is armed, cancelled or fired.
  Saving an idle timeout of `0` drops the affected armed timers.
- `rearmPercent` and `rearmTokens` only limit how often the service log repeats
  the warning, never the warning itself.

Three limits worth knowing:

- The first one or two model requests of a session cannot warn. OpenCode
  publishes a step's token usage after the next request has already been
  assembled, so a cold start has no sample yet. After that every
  above-threshold request is warned. The first request after a compaction also
  cannot warn, because the pre-compaction sample is dropped. That is fine for a
  "wrap up soon" hint, and it is why the plugin does not ask OpenCode to
  re-serialize the transcript on every request.
- OpenCode performs the compaction; the plugin only admits it. The `continue`
  prompt is a durable steer message after the checkpoint, unlike the transient
  warning.
- `compactModel` applies to manual `compact_context` and plugin idle
  auto-compaction. Host threshold auto-compaction resolves its model before the
  `session.compaction.started` event and cannot be switched reliably
  plugin-only, so host threshold auto-compaction keeps the session's normal
  model.

## Docs

- [Design and Technical Reference](docs/design.md) — runtime contracts, event ordering, the threshold model, and error handling
- [Architecture decisions](docs/decisions/) — the ADR series, including why the plugin is V2-only
- [Agent and development guide](AGENTS.md) — build commands, `./dev.sh all`, and the verified OpenCode runtime facts
- [Commit and changelog conventions](docs/dev/commit-changelog.md) — how commits turn into release notes

## License

MIT
