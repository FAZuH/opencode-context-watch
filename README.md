<div align="center">

# opencode-context-watch

**Warns an OpenCode agent before its context window fills, so it can finish the task or compact in time.**

</div>

<hr>

<div align="center">
● <a href="#installation">Installation</a> ﻿ ● <a href="#usage">Usage</a> ﻿ ● <a href="#docs">Docs</a> ﻿ ● <a href="#license">License</a>
</div>

## Installation

This plugin works with OpenCode 2.x only. On OpenCode 1.x it does nothing.

Add it to `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-context-watch",
      "options": {
        "warnPercent": 0.7
      }
    }
  ]
}
```

`package` also accepts a path to a local clone while you develop. Restart OpenCode after editing `opencode.json`.

## Usage

There is no command to run. When a session's context passes a warning threshold, the plugin adds a note to the agent's next request:

```
[context-watch] Context 78% (102,400/128,000 tokens) is above this session's threshold.
1. Persist only what your workflow requires: scratch space, memory, or task notes. Do not create a git commit unless the task asks for one.
2. Call the compact_context tool to compact and continue.
```

The agent reads the note, saves anything it needs, and calls `compact_context`. OpenCode compacts the session, and the plugin posts `continue` so the agent picks the task back up.

If a session ends a turn with at least `idleCompactMinTokens` tokens of context (default 200,000) and then sits idle, the plugin compacts it automatically while its prompt cache is still warm. It does not post `continue` for these. See [Configuration](docs/configuration.md) for the minimum token threshold, wait times, and live-change behavior.

In the TUI, open the **Context Watch** sidebar section to see how full the context is and when a compaction is due. `/context-watch` shows or hides it.

The plugin's `context-watch` RPC also serves a `snapshot` method for the Auto Compact panel: per tracked session it reports identity, context usage, idle timer state, compaction state, and running child subagents. An `activityChanged` event fires on execution, session, and compaction changes so the panel can refresh without polling.

Two things to know:

- The first request or two in a session cannot warn, because OpenCode has not reported token usage yet. The first request after a compaction cannot warn either.
- You can change thresholds without restarting OpenCode by editing the settings file. See [Configuration](docs/configuration.md).

## Docs

- [Configuration](docs/configuration.md): every setting, the settings file, and per-model idle times
- [Design and Technical Reference](docs/design.md): how the plugin works, for contributors
- [Architecture decisions](docs/decisions/): why the plugin is built the way it is
- [Domain model](docs/dev/domain-model.md): the terms the code and docs use

## License

MIT
