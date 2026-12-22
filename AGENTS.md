# AGENTS.md

Read first relevant docs at docs/

## Commands

```bash
./dev.sh all                                # test, typecheck, lint, build
bun test
npx tsc --noEmit                            # src
npx tsc -p tsconfig.test.json --noEmit      # tests
bunx biome check .
bun build src/index.ts --outdir dist
```

## Rules

- The idle token floor is the setting `idleCompactMinTokens` (default `200_000`); read it from effective settings instead of hardcoding it.
- The warning is transient. Append it on every above-threshold `context` hook call. The rearm band gates the log only, never the injection.
- Never sum `input` across steps. One step's `input` is the whole context at request time.
- The usage cache trails by one request. Do not fix that with a per-hook `ctx.session.context` call. It re-serializes the transcript on every request.
- No runtime dependency on `@opencode/*` or `@opencode-ai/*`. Widen `src/types.ts` only from a live probe, never from a package type.
- The event loop must never reject into the session. Cleanup aborts the stream and disposes registrations.
- `snapshot` RPC is per plugin instance and additive; the existing `idleStatus` output shape stays unchanged. `activityChanged` signals execution, session, and compaction changes.
- `CHANGELOG.md` is generated. Never hand-edit it.
- Commits: Conventional Commits. Scopes: [Commit scopes](docs/dev/commit-scopes.md). Changelog key: [Commit and changelog conventions](docs/dev/commit-changelog.md).
- Comments only for non-obvious behavior. No narration.
