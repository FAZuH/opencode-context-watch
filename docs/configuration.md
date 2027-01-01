# Configuration

Settings come from three places, in this order:

1. The settings file (edited at runtime)
2. `options` in `opencode.json` (needs a restart after you change it)
3. Built-in defaults

The settings file is `settings.json` in `$OPENCODE_CONTEXT_WATCH_STATE_HOME` when that variable is set, otherwise `${XDG_STATE_HOME:-~/.local/state}/opencode/context-watch/settings.json`. It is read again on every request, so edits apply without a restart. Reading it never creates the file. The first runtime edit writes it for you.

## Settings

| Key | Default | What it does |
| --- | --- | --- |
| `warnPercent` | `0.77` | Warn when usage reaches this share of the model's context window. Accepts `77` for `0.77`. `null` turns this check off. The warning is separate from the window auto-compaction and is not computed against `windowTokens`. |
| `warnTokens` | `150000` | Warn when the session reaches this many tokens. `null` turns this check off. |
| `windowTokens` | none | Auto-compaction threshold in tokens. Overrides the model's context window only for window auto-compaction; blank uses the model's context window. It does not change the window used for `warnPercent` or the status percentage. |
| `rearmPercent` | `5` | Log the warning again after usage rises this many percentage points. |
| `rearmTokens` | `5000` | Log the warning again after usage rises this many more tokens. |
| `verbose` | `false` | Log every warning to the OpenCode service log. |
| `message` | built-in text | Warning text. Use `{usage}`, `{percent}`, `{tokens}`, `{window}`, `{compactAt}`, `{warnPercent}`, and `{warnTokens}` as placeholders. `{window}` is the model's context window; `{compactAt}` is the auto-compaction threshold (`windowTokens` when set, otherwise the model's context window). |
| `sidebar` | `true` | Show the Context Watch section in the TUI sidebar. |
| `compactModel` | `null` | Model to run compaction with, as `{ providerID, id, variant? }`. `null` compacts with the session's own model. |
| `compactSubagents` | `false` | Let threshold warnings, `compact_context`, and window auto-compaction work in subagent sessions. |
| `thresholdCompact` | `true` | Allow threshold warnings, `compact_context`, and window auto-compaction. `false` turns threshold compaction off and ignores `warnPercent` and `warnTokens`; idle compaction is separate. |
| `idleCompactMinutes` | `"auto"` | Minutes to wait, counted from when the last request was sent, before an idle session at or above `idleCompactMinTokens` compacts itself. `"auto"` waits 90% of the model's `cache.ttl`, or 4 minutes if the model has none. `0` turns idle compaction off. |
| `idleCompactMinTokens` | `200000` | Minimum context tokens a session must end a turn with before idle compaction can arm. Must be a finite number `>= 0`; `0` removes the floor. |
| `idleCompactByModel` | `{}` | Per-model waits, keyed by `"providerID/modelID"`. Overrides `idleCompactMinutes` for that model. `0` turns idle compaction off for that model. |
| `idleCompactSubagents` | `false` | Also idle-compact subagent sessions. |

Either warning check can turn the warning on. Turn one off with `null`. If the model window is unknown, only the token check applies.

`thresholdCompact: false` turns threshold compaction off: no warning is injected, the sidebar reports the warning bands off, `compact_context` is disabled, and the plugin does not auto-compact a session at its compaction threshold. `warnPercent` and `warnTokens` keep their values for when it is turned back on. Idle compaction is controlled separately.

`rearmPercent` and `rearmTokens` only control how often the warning is logged. They never stop the warning itself.

## Window auto-compaction

The warning stays at `warnPercent`/`warnTokens` so the agent can wrap up early. `warnPercent` and the status percentage are relative to the model's context window (`model.limit.context`). Separately, when a session's context reaches its compaction threshold (`windowTokens` when set, otherwise the model's context window), the plugin compacts the session itself instead of waiting for the agent to call `compact_context`.

The crossing is observed from the step samples, and the plugin checks it at the `session.step.ended` boundary: at or above the threshold it admits the compaction, and the host runs it at the next step boundary between model steps, so a long multi-step execution compacts without waiting for the turn to end. The execution terminal event (`session.execution.succeeded`, `.failed`, or `.interrupted`) is the fallback when the step boundary could not decide. It never runs inside a model request or tool call. It reuses the `compact_context` path: `session.compact`, then the hidden synthetic `continue` steer (with a visible `prompt` fallback on older hosts), including the `compactModel` switch and restore lifecycle.

It compacts once per crossing and does not start a second compaction while one is compacting, pending, or in flight. The latch re-arms after a compaction ends or fails, or when the session's sample drops below the compaction threshold. It is gated by `thresholdCompact`; for subagent sessions it also follows `compactSubagents` (separately from `idleCompactSubagents`, which gates idle auto-compaction). Per-session overrides on the owner session apply to the session and its subagents as usual, read fresh at the step boundary and turn end.

## Per-session overrides

Any setting in the table can be overridden for one session ID. The override
applies to that session and all of its subagents, including nested subagents;
every other session keeps the global values. Subagents do not have overrides of
their own: reads resolve to the top-level ancestor session and report its ID,
title, and override count.

Overrides live under a top-level `sessionOverrides` object in the same
`settings.json`:

```json
{
  "sessionOverrides": {
    "ses_abc123": {
      "idleCompactMinutes": 2,
      "idleCompactSubagents": true,
      "warnTokens": null
    }
  }
}
```

Values are validated with the same rules as global settings. `null` is a real
stored value for `warnTokens`, `warnPercent`, and `compactModel` (it turns that
check or model switch off); it is not a reset. Use the reset calls below to
remove an override. Editing the file directly works because it is read fresh on
every request.

Any setting key may be stored. The panel edits only the eight session-relevant
keys; `sidebar` is read only as a global setting by the TUI, so a per-session
`sidebar` override is stored and reported in the override count but has no
per-session effect.

The `context-watch` RPC exposes the same operations:

| Method | Input | What it does |
| --- | --- | --- |
| `getSessionSettings` | `{ sessionID }` | Returns `overrides`, `overrideCount`, the session's `global` settings after by-model resolution (`idleCompactMinutes` is the by-model value when the session's model has one, else the general minutes), `effective` values, and for a subagent the `ownerSessionID`, `ownerTitle`, and `isSubagent`. Works without a snapshot. |
| `setSessionOverride` | `{ sessionID, key, value }` | Validates and stores one override key for that session ID. |
| `resetSessionOverride` | `{ sessionID, key }` | Removes one override key. |
| `resetSessionAllOverrides` | `{ sessionID }` | Removes every override for that session ID. |

Setting an override through a running OpenCode 2 server (the port and password
are in the server's `service.json`):

```sh
curl -X POST "$OPENCODE_URL/api/rpc/context-watch/setSessionOverride?location[directory]=$PWD" \
  -u "opencode:$OPENCODE_PASSWORD" \
  -H 'content-type: application/json' \
  -d '{"input":{"sessionID":"ses_abc123","key":"idleCompactSubagents","value":true}}'
```

Successful changes emit `overridesChanged` with
`{ sessionID, overrides, count }`. Deleting a session removes its stored
overrides and emits the same event with empty overrides and count `0`.

## When a value is wrong

A bad value falls back to the next source in the list above. The other settings still apply. The plugin writes one `[context-watch]` line per problem to the OpenCode service log, naming the key and what is wrong. Unknown keys in the settings file are ignored.

Timers are kept in memory only. Restarting OpenCode drops any armed idle timer, and past sessions are never compacted after a restart.

## Idle compaction timing

The wait counts from when the last model request was sent, not from when the turn ended. If the wait falls due while a turn is still running (for example a long step or tool call), the session compacts at the next step boundary while the execution stays active; if the turn ends first, it compacts at turn end. If the cache has expired by then, it does not compact. A running background shell or subagent does not delay it. Only activity in the session itself resets the request time.

The wait is deliberately shorter than the prompt-cache lifetime. Resuming a session after its cache has expired re-sends the whole context as uncached input, which is expensive on a large old context, including when a subagent is resumed. Compacting while the cache is warm avoids that bill, so `"auto"` waits 90% of the model's `cache.ttl` (or 4 minutes when the model has none), and a timer whose cache has already expired is not armed or re-armed.

A subagent timer is never armed while `idleCompactSubagents` is off. A subagent that ended a turn above the floor while the gate was off is remembered as deferred; when a global setting or a session override turns the gate on, it is armed at once if its prompt cache is still alive. A parent session's `idleCompactSubagents` override therefore works for subagents that were already idle. Changing a timeout or override re-evaluates armed timers: a zero timeout cancels the timer, a new timeout moves the deadline from the original request, and a per-model change applies only to matching sessions. Lowering `idleCompactMinTokens` does not arm already-ended sessions; the next turn end arms normally.

The sidebar and `idleStatus` report the effective floor as `minTokens` whether a timer armed or not. Snapshot `idle` entries also carry a `reason` when unarmed: `Idle Compact is off`, `Off for subagents`, `Below the 200k minimum`, `Session is busy`, or `No timer. The next turn can start one.`
