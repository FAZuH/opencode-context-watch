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
[context-watch] Context is 82% (82,000/100,000 tokens).
Limits set for this session: warning at 77% of the 100,000-token window or 150,000 tokens; automatic compaction at 100,000 tokens.
1. Persist only what your workflow requires: scratch space, memory, or task notes.
2. Call the compact_context tool to compact now and continue. If you do not, the plugin compacts this session itself at the compaction threshold, at the next step boundary or when the turn ends.
```

The warning percent is relative to the model's context window. The agent reads the note, saves anything it needs, and can call `compact_context` early. If it does not, the plugin compacts the session itself once the context reaches its compaction threshold (`windowTokens`, or the model's context window when blank): at the next step boundary while an execution is running, or when the turn ends if no step boundary could decide. It never compacts inside a model request or tool call, and resumes the session with a synthetic `continue` message: the model reads it as a user turn, while Rune renders nothing so no user bubble appears. On hosts without `session.synthetic` it falls back to a visible `continue` prompt.

If a session's last request is followed by the idle wait (`idleCompactMinutes`) with at least `idleCompactMinTokens` tokens of context (default 200,000), the plugin compacts it automatically while its prompt cache is still warm: at the next step boundary if the wait falls due during a running turn, otherwise after the turn ends and it sits idle. It does not post `continue` or any continuation for these. See [Configuration](docs/configuration.md) for the minimum token threshold, wait times, and live-change behavior.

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
