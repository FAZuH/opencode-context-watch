# Domain model

Ubiquitous language for the plugin. These terms name the seams the code is
split along; use them in code, docs and reviews.

| Term | Meaning |
|------|---------|
| **Session** | An OpenCode conversation; the unit the plugin watches. All per-session state (cached usage, rearm values, idle context and timers) is keyed by `sessionID`. |
| **Context window** | The model's token limit, read from `model.limit.context` in the setup-time model list. `windowTokens` overrides it. |
| **Context usage** | How full the window is for warnings: the last completed step's `input + output + reasoning + cache.read + cache.write` (what opencode's context meter shows). Never sum `input` across steps — each step's `input` is the whole context at request time. |
| **Step sample** | The `session.step.ended` usage for a session. Cumulative `session.usage.updated` events are not a sample. No sample yet means no warning. |
| **Threshold band** | One of two crossing conditions, OR'd: the **percent band** (`usage/window >= warnPercent`) needs a known window; the **tokens band** (`usage >= warnTokens`) is window-independent. |
| **Rearm** | Log and notice rule: a band re-logs and posts a notice only after rising `rearmPercent` points or `rearmTokens` tokens since the last one. The rearm NEVER gates the injection. |
| **Warning notice** | The synthetic transcript message pushed into the `experimental.step` hook's `messages` on a rearm rise: `description` is the usage phrase, `text` is the rendered warning, `metadata.source` is `"context-watch"`. OpenCode records it before the step and sends it to the model as a user message; it skips the inbox, so it never wakes the session or adds a model step. Best-effort: a host without the step hook still injects the warning and logs the rearm. |
| **Warning injection** | The transient synthetic user message appended to the current hook call's message list while above a band. Never persisted, so it is appended on EVERY above-threshold request. The default tells the agent to call `compact_context`. |
| **Config problem** | A `{ key, message }` validation failure from `resolveOptions`; console-logged, the key falls back to its default. |
| **Compaction** | Freeing context by summarizing the session. OpenCode performs it; manual `compact_context` admits it and, when a compact model is set, switches to it for the compaction and back before posting `continue`. Idle auto-compaction admits it after an idle timeout without posting `continue`. |
| **Compact model** | Optional OpenCode model ref `{ providerID, id, variant? }` (or `null`, the default) configured as `compactModel`. `null` means no override and no model switch. Applies to manual `compact_context` and idle auto-compaction, never host threshold auto-compaction. |
| **Pending model override** | Per-session record (`original`, `compact`, optional `continue`) kept after a compaction is admitted on the compact model. Cleared and resolved once on `session.compaction.ended`, `session.compaction.failed`, session deletion, or plugin cleanup. `continue: false` marks an idle override that restores without posting `continue`. |
| **Idle context size** | Per-session context size tracked from `session.step.ended` as `input + output + cache.read + cache.write`, excluding reasoning. `session.step.ended` while the session is compacting is ignored. Cleared on compaction start/end/failure and session deletion. |
| **Idle timeout** | Effective minutes an idle session waits before auto-compaction: `idleCompactByModel["providerID/id"]` when present, otherwise `idleCompactMinutes` (default `"auto"`: 90% of the model's `cache.ttl`, else 4 minutes). `0` disables idle auto-compaction. When the per-model map is non-empty and the session model cannot be resolved, scheduling/firing skips instead of assuming the global default; an empty map uses the global timeout independent of model. |
| **Idle compaction threshold** | Setting `idleCompactMinTokens` (default `IDLE_COMPACT_MIN_TOKENS = 200_000`) tokens of idle context size required before a turn end arms a timer or before a firing timer compacts. Read fresh at arm, fire, and live settings change; exposed as `idleStatus.minTokens`. |
| **Cache lifetime** | How long the provider keeps the prompt cache after a request is sent: the model's `cache.ttl`, else the larger of 5 minutes and the idle timeout. A turn ending past both the idle deadline and this arms no timer. |
| **Idle timer** | Per-session in-memory one-shot timer, due one idle timeout after the latest model request was sent. Armed only when a turn ends (`session.execution.succeeded`, `.failed`, or `.interrupted`) with idle context size at or above the threshold and an effective timeout above zero. Cancelled by activity (`session.status` busy/retry, `session.execution.started`, `session.inbox.enqueued`, or a context hook call); never persisted or swept from history. Cleanup drops it. |
| **Idle subagent opt-in** | Boolean setting `idleCompactSubagents` (default `false`) that allows idle timer firing to compact a session whose `parentID` is non-empty; read from live settings at fire time. Separate from `compactSubagents`. |
| **Normal subagent gate** | Boolean setting `compactSubagents` (default `false`) that allows threshold warnings and the `compact_context` tool for subagent sessions (`parentID` non-empty). With `false`, subagents skip assessment/warnings/verbose logs and the tool returns a disabled failure before compacting or prompting. Read fresh per hook/tool call; host threshold auto-compaction is outside plugin control. |
| **Subagent resolver** | Shared cached lookup of `session.get` `parentID` (direct or `{ data }` envelope) per session; missing/failing lookup falls back to root, and `session.deleted`/cleanup clears entries. |
| **Idle auto-compaction** | Compaction triggered after an idle timer fires: skipped for missing, busy/archived, below-threshold, compacting, pending, or in-flight sessions, and for subagent sessions unless the idle opt-in is true; calls `session.compact` only and never `session.prompt`. A failed compaction does not retry until a later turn records a qualifying step. |
| **Session metadata** | Per-session `title`, `directory`, `parentID`, `agent`, and `model` tracked from `session.created`/`session.renamed`, with a cached lazy `ctx.session.get` fallback; cleared on `session.deleted`. |
| **Execution start** | Per-session timestamp recorded on `session.execution.started`, cleared on `session.execution.succeeded/failed/interrupted` and `session.deleted`; drives running-subagent elapsed time and the `busy` state. |
| **Compaction metadata** | Per-session `startedAt` and optional `reason` recorded on `session.compaction.started`, cleared on compaction end/failure and deletion. |
| **Session snapshot** | Per-instance `snapshot` RPC result for tracked sessions: identity, state/outcome, context usage, compaction state, idle snapshot, and running direct-child subagents. `idleStatus` keeps its narrower shape. |
| **Activity change** | Best-effort `activityChanged` event `{ sessionID?, kind? }` emitted on execution start/end, session created/renamed/deleted, and compaction start/end/fail so panels refresh snapshots without polling. |

## Module map

| Module | Responsibility |
|--------|----------------|
| `src/config.ts` | Pure validation of `ctx.options` with per-key fallback; reports problems, including the `compactModel` ref shape and the `idleCompactMinutes` / `idleCompactMinTokens` / `idleCompactByModel` / `idleCompactSubagents` idle settings and `compactSubagents`. |
| `src/subagent.ts` | Cached `parentID` lookup (direct and `{ data }` envelope) shared by the context hook, `compact_context` tool, and idle fire check; forget on deletion, fallback to root on missing/failing `session.get`. |
| `src/compact.ts` | The `compact_context` tool definition and compact-model override lifecycle: session resolution, subagent gate, switch/compact/restore, pending overrides (including no-continue idle overrides), event handlers, error-to-result handling. |
| `src/context.ts` | Pure usage totals, threshold assessment, warning text, warning notice, transient warning message. |
| `src/idle.ts` | Idle-period domain: effective per-model timeouts, effective `idleCompactMinTokens` threshold, step context tracking, execution-end scheduling, fire checks, live threshold re-check, subagent gate, activity cancel, idle compaction with no continuation, idle status/snapshot, tracked sessions, cleanup. |
| `src/snapshot.ts` | Snapshot RPC data shapes and session metadata parsing/merging helpers. |
| `src/rpc.ts` | The `context-watch` RPC contract schemas for methods (`status`, `idleStatus`, `snapshot`, `getSettings`, `setSetting`) and events (`changed`, `idleChanged`, `activityChanged`, `settingsChanged`). |
| `src/types.ts` | Narrow structural types for the V2 context members the plugin calls, including `session.switchModel`, `session.get`, `session.compact`, the `experimental.step` hook event, and `SessionInfo` `parentID`/time/tokens/model. |
| `src/index.ts` | Composition root: model-window map, usage cache, pending override map, session metadata/state/execution/compaction tracking, idle controller, subagent resolver, snapshot builder, context hook, events, cleanup. |
