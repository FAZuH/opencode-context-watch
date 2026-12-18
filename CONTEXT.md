# CONTEXT.md — opencode-context-watch domain model

Ubiquitous language for the plugin. These terms name the seams the code is
split along; use them in code, docs and reviews.

| Term | Meaning |
|------|---------|
| **Session** | An OpenCode conversation; the unit the plugin watches. All per-session state (cached usage, rearm values, idle timers) is keyed by `sessionID`. |
| **Context window** | The model's token limit, read from `model.limit.context` in the setup-time model list. `windowTokens` overrides it. |
| **Context usage** | How full the window is: the last completed step's `input + output + reasoning + cache.read + cache.write` (what opencode's context meter shows). Never sum `input` across steps — each step's `input` is the whole context at request time. |
| **Step sample** | The `session.step.ended` usage for a session. Cumulative `session.usage.updated` events are not a sample. No sample yet means no warning. |
| **Threshold band** | One of two crossing conditions, OR'd: the **percent band** (`usage/window >= warnPercent`) needs a known window; the **tokens band** (`usage >= warnTokens`) is window-independent. |
| **Rearm** | Log rule: a band re-logs only after rising `rearmPercent` points or `rearmTokens` tokens since the last log. The rearm NEVER gates the injection. |
| **Warning injection** | The transient synthetic user message appended to the current hook call's message list while above a band. Never persisted, so it is appended on EVERY above-threshold request. The default tells the agent to call `compact_context`. |
| **Config problem** | A `{ key, message }` validation failure from `resolveOptions`; console-logged, the key falls back to its default. |
| **Compaction** | Freeing context by summarizing the session. OpenCode performs it; manual `compact_context` admits it and, when a compact model is set, switches to it for the compaction and back before posting `continue`. Idle auto-compaction admits it after an idle timeout without posting `continue`. |
| **Compact model** | Optional OpenCode model ref `{ providerID, id, variant? }` (or `null`, the default) configured as `compactModel`. `null` means no override and no model switch. Applies to manual `compact_context` and idle auto-compaction, never host threshold auto-compaction. |
| **Pending model override** | Per-session record (`original`, `compact`, optional `continue`) kept after a compaction is admitted on the compact model. Cleared and resolved once on `session.compaction.ended`, `session.compaction.failed`, session deletion, or plugin cleanup. `continue: false` marks an idle override that restores without posting `continue`. |
| **Idle timestamp** | `session.time.idle` for a session; identifies one idle period. Compaction does not advance it, so the plugin stores that timestamp as a watermark instead. |
| **Idle timeout** | Effective minutes an idle session waits before auto-compaction: `idleCompactByModel["providerID/id"]` when present, otherwise `idleCompactMinutes` (default 5). `0` disables idle auto-compaction. |
| **Idle timer** | Per-session one-shot timer armed by the `experimental.idle` hook or `session.idle` event, cancelled by activity, and checked against `session.get` when it fires. Shared across plugin instances in one process. |
| **Watermark** | Persisted `{ [sessionID]: idleTimestamp }` map recording which idle period has already been handled, stored under `ctx.storage` key `context-watch.idle-compact.watermarks.v1`; prevents duplicate compaction across reloads and is pruned on session deletion. |
| **Idle auto-compaction** | Compaction triggered after an idle timeout: skipped for busy/archived, empty (token sum <= 0 or missing tokens), compacting, pending, or in-flight sessions; calls `session.compact` only and never `session.prompt`. |

## Module map

| Module | Responsibility |
|--------|----------------|
| `src/config.ts` | Pure validation of `ctx.options` with per-key fallback; reports problems, including the `compactModel` ref shape and the `idleCompactMinutes` / `idleCompactByModel` idle settings. |
| `src/compact.ts` | The `compact_context` tool definition and compact-model override lifecycle: session resolution, switch/compact/restore, pending overrides (including no-continue idle overrides), event handlers, error-to-result handling. |
| `src/context.ts` | Pure usage totals, threshold assessment, warning text, synthetic message. |
| `src/idle.ts` | Idle-period domain: effective per-model timeouts, empty-session check, shared idle runtime/timers, watermark storage, idle hook/event arm path, activity cancel, reload/leader sweep, idle compaction with no continuation, cleanup. |
| `src/types.ts` | Narrow structural types for the V2 context members the plugin calls, including `session.switchModel`, `session.get`, `session.list`, `session.compact`, `experimental.idle`, `ctx.storage`, and `SessionInfo` time/tokens/model. |
| `src/index.ts` | Composition root: model-window map, usage cache, pending override map, idle controller, context/idle hooks, events, cleanup. |
