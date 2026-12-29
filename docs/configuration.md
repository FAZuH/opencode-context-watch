# Configuration

Settings come from three places, in this order:

1. The settings file (edited at runtime)
2. `options` in `opencode.json` (needs a restart after you change it)
3. Built-in defaults

The settings file is `settings.json` in `$OPENCODE_CONTEXT_WATCH_STATE_HOME` when that variable is set, otherwise `${XDG_STATE_HOME:-~/.local/state}/opencode/context-watch/settings.json`. It is read again on every request, so edits apply without a restart. Reading it never creates the file. The first runtime edit writes it for you.

## Settings

| Key | Default | What it does |
| --- | --- | --- |
| `warnPercent` | `0.77` | Warn when usage reaches this share of the model window. Accepts `77` for `0.77`. `null` turns this check off. |
| `warnTokens` | `150000` | Warn when the session reaches this many tokens. `null` turns this check off. |
| `windowTokens` | none | Overrides the model's context window. |
| `rearmPercent` | `5` | Log the warning again after usage rises this many percentage points. |
| `rearmTokens` | `5000` | Log the warning again after usage rises this many more tokens. |
| `verbose` | `false` | Log every warning to the OpenCode service log. |
| `message` | built-in text | Warning text. Use `{usage}`, `{percent}`, `{tokens}`, and `{window}` as placeholders. |
| `sidebar` | `true` | Show the Context Watch section in the TUI sidebar. |
| `compactModel` | `null` | Model to run compaction with, as `{ providerID, id, variant? }`. `null` compacts with the session's own model. |
| `compactSubagents` | `false` | Let warnings and `compact_context` work in subagent sessions. |
| `thresholdCompact` | `true` | Allow threshold warnings and `compact_context`. `false` turns threshold compaction off and ignores `warnPercent` and `warnTokens`; idle compaction is separate. |
| `idleCompactMinutes` | `"auto"` | Minutes to wait, counted from when the last request was sent, before an idle session at or above `idleCompactMinTokens` compacts itself. `"auto"` waits 90% of the model's `cache.ttl`, or 4 minutes if the model has none. `0` turns idle compaction off. |
| `idleCompactMinTokens` | `200000` | Minimum context tokens a session must end a turn with before idle compaction can arm. Must be a finite number `>= 0`; `0` removes the floor. |
| `idleCompactByModel` | `{}` | Per-model waits, keyed by `"providerID/modelID"`. Overrides `idleCompactMinutes` for that model. `0` turns idle compaction off for that model. |
| `idleCompactSubagents` | `false` | Also idle-compact subagent sessions. |

Either warning check can turn the warning on. Turn one off with `null`. If the model window is unknown, only the token check applies.

`thresholdCompact: false` turns threshold compaction off: no warning is injected, the sidebar reports the warning bands off, and `compact_context` is disabled. `warnPercent` and `warnTokens` keep their values for when it is turned back on. Idle compaction is controlled separately.

`rearmPercent` and `rearmTokens` only control how often the warning is logged. They never stop the warning itself.

## When a value is wrong

A bad value falls back to the next source in the list above. The other settings still apply. The plugin writes one `[context-watch]` line per problem to the OpenCode service log, naming the key and what is wrong. Unknown keys in the settings file are ignored.

Timers are kept in memory only. Restarting OpenCode drops any armed idle timer, and past sessions are never compacted after a restart.

## Idle compaction timing

The wait counts from when the last model request was sent, not from when the turn ended. If a turn runs past the wait but the prompt cache is still alive, the session compacts as soon as the turn ends. If the cache has expired by then, it does not compact. A running background shell or subagent does not delay it. Only activity in the session itself cancels the timer.

The sidebar and `idleStatus` report the effective floor as `minTokens` whether a timer armed or not. Changing `idleCompactMinTokens` at runtime cancels armed timers whose tracked context is below the new floor; timers still at or above it keep their deadline. Lowering the floor does not arm already-ended sessions; the next turn end arms normally.
