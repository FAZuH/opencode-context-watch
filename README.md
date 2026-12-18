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
> [ADR-007](docs/decisions/ADR-007-compact-model-override.md), and
> [ADR-008](docs/decisions/ADR-008-idle-auto-compact.md).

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

A session left idle longer than `idleCompactMinutes` (default 5; override per
model with `idleCompactByModel`) is compacted automatically once per idle
period. Idle auto-compaction calls compaction only and never posts `continue`;
it skips empty sessions, busy/archived sessions, and sessions already
compacting.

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
| `idleCompactMinutes` | `5` | Minutes a session may be idle before auto-compaction; `0` disables it |
| `idleCompactByModel` | `{}` | Map `"providerID/modelID"` to minutes overriding the default for that model; `0` disables it there. Keys are trimmed and split on the first `/` |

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
  above-threshold request rather than only the first.
- It registers a `compact_context` tool when the host supports tool registration.
  The tool takes no input; it reads the calling session from the tool context,
  admits a compaction with `session.compact`, then posts `continue` as a steer
  prompt with `session.prompt`. Conflicts return a short failure result.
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
- It arms one idle timer per session from `experimental.idle` or the fallback
  `session.idle` event, using `idleCompactByModel` when the session model
  matches or `idleCompactMinutes` otherwise. Activity (`session.status`
  busy/retry, execution started, inbox enqueued/delivered, step started/ended,
  or a context hook call) cancels it. On fire it re-checks the session with
  `session.get`; it compacts only a still-idle, non-archived, non-empty session
  that is not already compacting. It calls `session.compact` only and never
  posts `continue`. A failure is logged and waits for the next idle period.
  With `compactModel` set it switches and restores the original model on
  `session.compaction.ended`/`.failed` without continuing, reusing the pending
  override; a switch or admission failure restores immediately and does not
  retry.
- Idle watermarks (`{ sessionID: idleTimestamp }`) are stored under
  `ctx.storage` key `context-watch.idle-compact.watermarks.v1` so a reload
  does not duplicate a compaction for the same idle timestamp (compaction does
  not advance `time.idle`). A leader startup sweep pages through
  `session.list()` to resume remaining delays or compact already-elapsed idle
  sessions, and every 60 seconds as a backup. Timers live in a shared runtime
  and cleanup clears them; a missing storage keeps watermarks in memory and
  logs once.
- It listens for `session.compaction.started`, `session.compaction.ended`, and
  `session.compaction.failed`. Warnings are suppressed while compaction runs,
  and the pre-compaction sample and rearm state are dropped when it ends or
  fails, so the first post-compaction request waits for a fresh sample.
- It drops the per-session sample, rearm state, and compacting mark on
  `session.deleted`.
- It registers a `context-watch` RPC when the host has `ctx.rpc.register`:
  `status({ sessionID })` returns the sample, the model window, the active
  bands, and the compacting flag, and `changed` fires on every completed step
  and compaction transition. `getSettings` returns the flat effective settings
  object; `setSetting({ key, value })` validates and persists one key and
  emits `settingsChanged` with a `{ settings }` snapshot. The window comes from
  the session's model record when the instance answering never ran the context
  hook. The report plugin's sidebar reads these; hosts without RPC registration
  keep the warning path unchanged.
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
