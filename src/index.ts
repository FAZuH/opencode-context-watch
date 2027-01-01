import {
	type PendingOverride,
	compactContextTool,
	handleCompactionEnded,
	handleCompactionFailed,
	restorePendingOnCleanup,
} from "./compact";
import { resolveOptions } from "./config";
import {
	type LastWarned,
	assess,
	renderMessage,
	usagePhrase,
	usageTotal,
	warningMessage,
	warningNotice,
} from "./context";
import {
	effectiveIdleMinutes,
	idleNoTimerReason,
	isBusyStatus,
	startIdleAutoCompact,
} from "./idle";
import { Contract } from "./rpc";
import {
	type ContextWatchSettings,
	type SessionOverrides,
	applyOverrides,
	readSessionOverrides,
	readSettings,
	readSettingsState,
	removeSessionOverrides,
	resetAllSessionOverrides,
	resetSessionOverride,
	sessionOverrideSessionIDs,
	setSessionOverride as writeSessionOverride,
	setSetting as writeSetting,
} from "./settings";
import {
	type SessionContextSnapshot,
	type SessionMetadata,
	type SessionSnapshot,
	type SessionState,
	type SnapshotResult,
	type SubagentSnapshot,
	mergeMetadata,
	metadataFrom,
	renamedTitle,
	sessionIDFromData,
	sessionRecordOf,
} from "./snapshot";
import { type ContextStatus, contextStatus } from "./status";
import { type SessionOwner, createSubagentResolver } from "./subagent";
import type {
	ModelRef,
	PluginContext,
	Registration,
	RpcRegistration,
	StepEndedData,
	StepTokens,
} from "./types";
import { compactionThreshold, startWindowAutoCompact } from "./window";

const PREFIX = "[context-watch]";

const windowKey = (providerID: string, modelID: string) =>
	`${providerID}/${modelID}`;

interface SessionInfoResult {
	data?: { model?: { id?: unknown; providerID?: unknown } };
	model?: { id?: unknown; providerID?: unknown };
}

const sessionIDOf = (data: unknown): string | undefined => {
	if (!data || typeof data !== "object") return undefined;
	const id = (data as { sessionID?: unknown }).sessionID;
	return typeof id === "string" && id ? id : undefined;
};

const ACTIVITY_EVENT_TYPES = new Set([
	"session.execution.started",
	"session.inbox.enqueued",
]);

const EXECUTION_END_EVENT_TYPES = new Set([
	"session.execution.succeeded",
	"session.execution.failed",
	"session.execution.interrupted",
]);

export default {
	id: "opencode-context-watch",

	async setup(ctx: PluginContext) {
		const { problems } = resolveOptions(ctx.options);
		for (const problem of problems) {
			console.error(`${PREFIX} ${problem.key}: ${problem.message}`);
		}

		const windows = new Map<string, number>();
		try {
			const list = await ctx.model.list();
			for (const model of list.data ?? []) {
				const size = model.limit?.context;
				if (typeof size === "number" && size > 0) {
					windows.set(windowKey(model.providerID, model.id), size);
				}
			}
		} catch (err) {
			// Without the map the percent band is off; the tokens band still works.
			console.error(
				`${PREFIX} model list unavailable, percent band disabled:`,
				err,
			);
		}

		// Only `session.step.ended` carries one step's own context size.
		// `session.usage.updated` is cumulative consumption for the whole session.
		// The event lands after the next hook call, so the cache trails the
		// request by one step; the first requests of a session have no sample.
		const usage = new Map<string, StepTokens>();
		const lastWarned = new Map<string, LastWarned>();
		const lastWindow = new Map<string, number>();
		const compacting = new Set<string>();
		const pendingOverrides = new Map<string, PendingOverride>();
		const compactAttempting = new Set<string>();
		const sessionMeta = new Map<string, SessionMetadata>();
		const metaFetched = new Set<string>();
		const lastStatus = new Map<string, SessionState>();
		const runningSince = new Map<string, number>();
		const outcomes = new Map<string, string>();
		const compactionMeta = new Map<
			string,
			{ startedAt: number; reason?: string }
		>();
		const lastStepAt = new Map<string, number>();
		let rpc: RpcRegistration | undefined;
		const subagents = createSubagentResolver(ctx.session);
		const idle = await startIdleAutoCompact({
			ctx,
			compacting,
			pending: pendingOverrides,
			compactAttempting,
			getSettings: (sessionID) =>
				sessionID
					? effectiveSettingsSync(sessionID)
					: readSettings(ctx.options),
			onChange: (sessionID, status) => {
				void rpc?.events
					.emit("idleChanged", { sessionID, idle: status })
					.catch((err) => {
						console.error(`${PREFIX} idle event failed:`, err);
					});
			},
		});
		const windowCompact = startWindowAutoCompact({
			ctx,
			compacting,
			pending: pendingOverrides,
			compactAttempting,
			getTokens: (sessionID) => usageTotal(usage.get(sessionID)),
			getCompactionThreshold: (sessionID, settings) =>
				compactionThresholdOf(sessionID, settings),
			getStepCompactionThreshold: (sessionID, settings) =>
				compactionThreshold(settings.windowTokens, lastWindow.get(sessionID)),
			getSettings: (sessionID) => effectiveSettingsFor(sessionID),
			isSubagent: (sessionID) => subagents.isSubagent(sessionID),
		});

		const statusOf = async (sessionID: string) => {
			const settings = await effectiveSettingsFor(sessionID);
			const window = await modelWindowOf(sessionID);
			const compactAt = compactionThreshold(settings.windowTokens, window);
			const bands = settings.thresholdCompact
				? settings
				: { ...settings, warnPercent: null, warnTokens: null };
			return contextStatus(
				sessionID,
				usage.get(sessionID),
				window,
				bands,
				compacting.has(sessionID),
				compactAt,
			);
		};

		const statusTypeOf = (status: unknown): SessionState => {
			const raw =
				typeof status === "string"
					? status
					: status && typeof status === "object"
						? (status as { type?: unknown }).type
						: undefined;
			if (typeof raw !== "string") return "unknown";
			const type = raw.trim().toLowerCase();
			if (type === "busy" || type === "retry" || type === "idle") return type;
			return "unknown";
		};

		const stateOf = (sessionID: string): SessionState => {
			if (compacting.has(sessionID)) return "compacting";
			const status = lastStatus.get(sessionID);
			if (status === "retry") return "retry";
			if (status === "busy" || runningSince.has(sessionID)) return "busy";
			if (status === "idle") return "idle";
			return "unknown";
		};

		const contextSnapshotOf = (
			status: ContextStatus,
			stepAt: number | undefined,
		): SessionContextSnapshot => ({
			...(status.tokens !== undefined ? { tokens: status.tokens } : {}),
			...(status.window !== undefined ? { window: status.window } : {}),
			...(status.percent !== undefined ? { percent: status.percent } : {}),
			...(status.compactAt !== undefined
				? { compactAt: status.compactAt }
				: {}),
			warnPercent: status.warnPercent,
			warnTokens: status.warnTokens,
			over: status.over,
			...(stepAt !== undefined ? { lastStepAt: stepAt } : {}),
		});

		const metadataFor = async (sessionID: string): Promise<SessionMetadata> => {
			const existing = sessionMeta.get(sessionID);
			if (metaFetched.has(sessionID)) return existing ?? {};
			if (typeof ctx.session.get !== "function") return existing ?? {};
			metaFetched.add(sessionID);
			try {
				const result = await ctx.session.get({ sessionID });
				const record = sessionRecordOf(result);
				if (!record) return existing ?? {};
				const merged = mergeMetadata(existing ?? {}, metadataFrom(record));
				sessionMeta.set(sessionID, merged);
				return merged;
			} catch {
				return existing ?? {};
			}
		};

		interface ResolvedSession {
			ownerID: string;
			isSubagent: boolean;
			ownerTitle?: string;
		}
		const resolvedSessions = new Map<string, ResolvedSession>();

		const resolveSession = async (
			sessionID: string,
		): Promise<ResolvedSession> => {
			const cached = resolvedSessions.get(sessionID);
			if (cached) return cached;
			let owner: SessionOwner = {
				ownerID: sessionID,
				isSubagent: false,
				complete: false,
			};
			try {
				owner = await subagents.ownerOf(sessionID);
			} catch {}
			const info = await subagents.info(sessionID);
			const ownerInfo =
				owner.ownerID === sessionID
					? info
					: await subagents.info(owner.ownerID);
			const ownerTitle =
				ownerInfo?.title ?? sessionMeta.get(owner.ownerID)?.title;
			const resolved: ResolvedSession = {
				ownerID: owner.ownerID,
				isSubagent: owner.isSubagent,
				...(ownerTitle !== undefined ? { ownerTitle } : {}),
			};
			// Only a confirmed root walk is stable enough to cache.
			if (owner.complete) resolvedSessions.set(sessionID, resolved);
			return resolved;
		};

		const modelOf = (sessionID: string): ModelRef | undefined =>
			sessionMeta.get(sessionID)?.model;

		const freshModelOf = async (
			sessionID: string,
		): Promise<ModelRef | undefined> => {
			if (typeof ctx.session.get === "function") {
				try {
					const metadata = metadataFrom(await ctx.session.get({ sessionID }));
					if (metadata.model !== undefined) return metadata.model;
				} catch {}
			}
			return modelOf(sessionID);
		};

		const globalForModel = (
			global: ContextWatchSettings,
			model: ModelRef | undefined,
		): ContextWatchSettings => {
			if (Object.keys(global.idleCompactByModel).length === 0) return global;
			const minutes = effectiveIdleMinutes(global, model);
			return minutes === global.idleCompactMinutes
				? global
				: { ...global, idleCompactMinutes: minutes };
		};

		/** Overrides beat global; a session's idleCompactMinutes beats by-model. */
		const applySessionOverrides = (
			global: ContextWatchSettings,
			overrides: SessionOverrides,
		): ContextWatchSettings => {
			const effective = applyOverrides(global, overrides);
			return Object.hasOwn(overrides, "idleCompactMinutes")
				? { ...effective, idleCompactByModel: {} }
				: effective;
		};

		const effectiveSettingsSync = (sessionID: string): ContextWatchSettings => {
			const state = readSettingsState(ctx.options);
			if (Object.keys(state.overrides).length === 0) return state.global;
			const resolved = resolvedSessions.get(sessionID);
			const ownerID = resolved?.ownerID ?? sessionID;
			return applySessionOverrides(
				state.global,
				state.overrides[ownerID] ?? {},
			);
		};

		const effectiveSettingsFor = async (
			sessionID: string,
		): Promise<ContextWatchSettings> => {
			const state = readSettingsState(ctx.options);
			if (Object.keys(state.overrides).length === 0) return state.global;
			const resolved = await resolveSession(sessionID);
			return applySessionOverrides(
				state.global,
				state.overrides[resolved.ownerID] ?? {},
			);
		};

		const resolveOwnerIfNeeded = async (sessionID: string): Promise<void> => {
			if (Object.keys(readSettingsState(ctx.options).overrides).length === 0) {
				return;
			}
			await resolveSession(sessionID);
		};

		const resolveTrackedSessions = async (): Promise<void> => {
			if (Object.keys(readSettingsState(ctx.options).overrides).length === 0) {
				return;
			}
			for (const id of idle.trackedSessions()) await resolveSession(id);
		};

		const trackedSessionIDs = (): string[] => {
			const ids = new Set<string>([
				...sessionMeta.keys(),
				...usage.keys(),
				...lastStepAt.keys(),
				...idle.trackedSessions(),
				...runningSince.keys(),
				...lastStatus.keys(),
				...outcomes.keys(),
				...compacting,
				...compactAttempting,
				...pendingOverrides.keys(),
				...compactionMeta.keys(),
				...sessionOverrideSessionIDs(),
			]);
			return [...ids];
		};

		const compareIDs = (a: string, b: string): number =>
			a < b ? -1 : a > b ? 1 : 0;

		const buildSnapshot = async (): Promise<SnapshotResult> => {
			const now = Date.now();
			const ids = trackedSessionIDs().sort(compareIDs);
			const metadata = new Map<string, SessionMetadata>();
			const resolvedMap = new Map<string, ResolvedSession>();
			const snapshotState = readSettingsState(ctx.options);
			const hasOverrides = Object.keys(snapshotState.overrides).length > 0;
			for (const sessionID of ids) {
				try {
					metadata.set(sessionID, await metadataFor(sessionID));
				} catch {
					metadata.set(sessionID, {});
				}
				if (hasOverrides) {
					try {
						resolvedMap.set(sessionID, await resolveSession(sessionID));
					} catch {}
				}
			}
			const idleSnapshotFor = (sessionID: string, isSubagent: boolean) => {
				const base = idle.snapshot(sessionID);
				if (base.armed) return base;
				const resolved = resolvedMap.get(sessionID);
				const ownerID = resolved?.ownerID ?? sessionID;
				const settings = applySessionOverrides(
					snapshotState.global,
					snapshotState.overrides[ownerID] ?? {},
				);
				const meta = metadata.get(sessionID) ?? {};
				const stateName = stateOf(sessionID);
				return {
					...base,
					reason: idleNoTimerReason({
						settings,
						model: meta.model ?? modelOf(sessionID),
						isSubagent,
						busy:
							stateName === "busy" ||
							stateName === "retry" ||
							stateName === "compacting",
						contextTokens: idle.contextTokens(sessionID),
					}),
				};
			};
			const sessions: SessionSnapshot[] = [];
			for (const sessionID of ids) {
				try {
					const meta = metadata.get(sessionID) ?? {};
					const parentID = meta.parentID;
					const isSubagent =
						typeof parentID === "string" && parentID.trim().length > 0;
					const childIDs = ids
						.filter((id) => {
							if (id === sessionID) return false;
							const child = metadata.get(id);
							return child?.parentID === sessionID;
						})
						.sort(compareIDs);
					const subagents: SubagentSnapshot[] = [];
					for (const childID of childIDs) {
						const startedAt = runningSince.get(childID);
						if (startedAt === undefined) continue;
						const child = metadata.get(childID) ?? {};
						subagents.push({
							sessionID: childID,
							...(child.title !== undefined ? { title: child.title } : {}),
							...(child.agent !== undefined ? { agent: child.agent } : {}),
							startedAt,
							elapsedMs: Math.max(0, now - startedAt),
							idle: idleSnapshotFor(childID, true),
						});
					}
					const compMeta = compactionMeta.get(sessionID);
					const pending = pendingOverrides.get(sessionID);
					const outcome = outcomes.get(sessionID);
					const context = contextSnapshotOf(
						await statusOf(sessionID),
						lastStepAt.get(sessionID),
					);
					const resolved = resolvedMap.get(sessionID);
					const ownerID = resolved?.ownerID ?? sessionID;
					const overrideCount = Object.keys(
						readSessionOverrides(ownerID),
					).length;
					const effectiveSettings = applySessionOverrides(
						snapshotState.global,
						snapshotState.overrides[ownerID] ?? {},
					);
					sessions.push({
						sessionID,
						...(meta.title !== undefined ? { title: meta.title } : {}),
						...(meta.directory !== undefined
							? { directory: meta.directory }
							: {}),
						...(parentID !== undefined ? { parentID } : {}),
						isSubagent,
						...(meta.agent !== undefined ? { agent: meta.agent } : {}),
						...(meta.model !== undefined ? { model: meta.model } : {}),
						state: stateOf(sessionID),
						...(outcome !== undefined ? { outcome } : {}),
						context,
						compaction: {
							active: compacting.has(sessionID),
							...(compMeta?.startedAt !== undefined
								? { startedAt: compMeta.startedAt }
								: {}),
							...(compMeta?.reason !== undefined
								? { reason: compMeta.reason }
								: {}),
							attemptPending: compactAttempting.has(sessionID),
							...(pending
								? {
										pendingModel: {
											original: { ...pending.original },
											compact: { ...pending.compact },
										},
									}
								: {}),
						},
						idle: idleSnapshotFor(sessionID, isSubagent),
						overrideCount,
						thresholdCompact: effectiveSettings.thresholdCompact,
						compactSubagents: effectiveSettings.compactSubagents,
						subagents,
					});
				} catch (err) {
					console.error(`${PREFIX} snapshot failed for ${sessionID}:`, err);
				}
			}
			return { ok: true, generatedAt: now, sessions };
		};

		/**
		 * The model context window for a session, never `windowTokens`. The hook
		 * is the cheap source, but a service can answer the RPC from another
		 * project instance, so fall back to the session's own model record.
		 */
		const modelWindowOf = async (
			sessionID: string,
		): Promise<number | undefined> => {
			const remembered = lastWindow.get(sessionID);
			if (remembered !== undefined) return remembered;
			if (typeof ctx.session.get !== "function") return undefined;
			try {
				const result = (await ctx.session.get({ sessionID })) as
					| SessionInfoResult
					| undefined;
				const session = result?.data ?? result;
				const model = session?.model;
				if (
					typeof model?.providerID !== "string" ||
					typeof model?.id !== "string"
				)
					return undefined;
				return windows.get(windowKey(model.providerID, model.id));
			} catch {
				return undefined;
			}
		};

		const compactionThresholdOf = async (
			sessionID: string,
			settings: ContextWatchSettings,
		): Promise<number | undefined> => {
			if (
				typeof settings.windowTokens === "number" &&
				settings.windowTokens > 0
			) {
				return settings.windowTokens;
			}
			return compactionThreshold(
				settings.windowTokens,
				await modelWindowOf(sessionID),
			);
		};

		const emitOverridesChanged = async (sessionID: string) => {
			if (!rpc) return;
			const overrides = readSessionOverrides(sessionID);
			try {
				await rpc.events.emit("overridesChanged", {
					sessionID,
					overrides,
					count: Object.keys(overrides).length,
				});
			} catch (err) {
				console.error(`${PREFIX} overrides event failed:`, err);
			}
		};

		if (typeof ctx.rpc?.register === "function") {
			try {
				rpc = await ctx.rpc.register(Contract, {
					status: async (input: unknown) => {
						const sessionID = String(
							(input as { sessionID?: unknown } | undefined)?.sessionID ?? "",
						);
						if (!sessionID) return { ok: false };
						return { ok: true, status: await statusOf(sessionID) };
					},
					idleStatus: async (input: unknown) => {
						const sessionID = String(
							(input as { sessionID?: unknown } | undefined)?.sessionID ?? "",
						);
						if (!sessionID) return { ok: false };
						await resolveOwnerIfNeeded(sessionID);
						return { ok: true, idle: idle.status(sessionID) };
					},
					snapshot: async () => buildSnapshot(),
					getSettings: async () => readSettings(ctx.options),
					setSetting: async (input: unknown) => {
						const raw = input as { key?: unknown; value?: unknown } | undefined;
						const result = writeSetting(raw?.key, raw?.value);
						if (result.ok) {
							await resolveTrackedSessions();
							await idle.onSettingsChanged();
						}
						if (result.ok && rpc) {
							try {
								await rpc.events.emit("settingsChanged", {
									settings: readSettings(ctx.options),
								});
							} catch (err) {
								console.error(`${PREFIX} settings event failed:`, err);
							}
						}
						return result;
					},
					getSessionSettings: async (input: unknown) => {
						const raw = input as { sessionID?: unknown } | undefined;
						const sessionID =
							typeof raw?.sessionID === "string" ? raw.sessionID : "";
						if (!sessionID) {
							return {
								ok: false,
								error: "sessionID must be a non-empty string",
							};
						}
						const resolved = await resolveSession(sessionID);
						const state = readSettingsState(ctx.options);
						const overrides = state.overrides[resolved.ownerID] ?? {};
						const model =
							Object.keys(state.global.idleCompactByModel).length > 0
								? await freshModelOf(sessionID)
								: modelOf(sessionID);
						const ownerTitle =
							sessionMeta.get(resolved.ownerID)?.title ?? resolved.ownerTitle;
						const resolvedGlobal = globalForModel(state.global, model);
						return {
							ok: true,
							sessionID,
							ownerSessionID: resolved.ownerID,
							...(ownerTitle !== undefined ? { ownerTitle } : {}),
							isSubagent: resolved.isSubagent,
							overrides,
							overrideCount: Object.keys(overrides).length,
							global: resolvedGlobal,
							effective: applySessionOverrides(resolvedGlobal, overrides),
						};
					},
					setSessionOverride: async (input: unknown) => {
						const raw = input as
							| { sessionID?: unknown; key?: unknown; value?: unknown }
							| undefined;
						const sessionID =
							typeof raw?.sessionID === "string" ? raw.sessionID : "";
						if (!sessionID) {
							return {
								ok: false,
								error: "sessionID must be a non-empty string",
							};
						}
						const resolved = await resolveSession(sessionID);
						const result = writeSessionOverride(
							resolved.ownerID,
							raw?.key,
							raw?.value,
						);
						if (result.ok) {
							await resolveTrackedSessions();
							await idle.onSettingsChanged();
							await emitOverridesChanged(resolved.ownerID);
						}
						return result;
					},
					resetSessionOverride: async (input: unknown) => {
						const raw = input as
							| { sessionID?: unknown; key?: unknown }
							| undefined;
						const sessionID =
							typeof raw?.sessionID === "string" ? raw.sessionID : "";
						if (!sessionID) {
							return {
								ok: false,
								error: "sessionID must be a non-empty string",
							};
						}
						const resolved = await resolveSession(sessionID);
						const result = resetSessionOverride(resolved.ownerID, raw?.key);
						if (result.ok) {
							await resolveTrackedSessions();
							await idle.onSettingsChanged();
							await emitOverridesChanged(resolved.ownerID);
						}
						return result;
					},
					resetSessionAllOverrides: async (input: unknown) => {
						const raw = input as { sessionID?: unknown } | undefined;
						const sessionID =
							typeof raw?.sessionID === "string" ? raw.sessionID : "";
						if (!sessionID) {
							return {
								ok: false,
								error: "sessionID must be a non-empty string",
							};
						}
						const resolved = await resolveSession(sessionID);
						const result = resetAllSessionOverrides(resolved.ownerID);
						if (result.ok) {
							await resolveTrackedSessions();
							await idle.onSettingsChanged();
							await emitOverridesChanged(resolved.ownerID);
						}
						return result;
					},
				});
			} catch (err) {
				// The sidebar is a read-only view; losing it must not stop warnings.
				console.error(`${PREFIX} RPC registration failed:`, err);
			}
		}

		const publish = async (sessionID: string) => {
			if (!rpc) return;
			try {
				await rpc.events.emit("changed", {
					sessionID,
					status: await statusOf(sessionID),
				});
			} catch (err) {
				console.error(`${PREFIX} status event failed:`, err);
			}
		};

		const emitActivity = async (
			sessionID: string | undefined,
			kind: string,
		) => {
			if (!rpc) return;
			try {
				await rpc.events.emit("activityChanged", {
					...(sessionID ? { sessionID } : {}),
					kind,
				});
			} catch (err) {
				console.error(`${PREFIX} activity event failed:`, err);
			}
		};

		const cancel = new AbortController();
		void (async () => {
			try {
				for await (const event of await ctx.event.subscribe({
					signal: cancel.signal,
				})) {
					const sessionID = sessionIDOf(event.data);
					if (event.type === "session.status") {
						if (sessionID) {
							const data = event.data as { status?: unknown } | undefined;
							lastStatus.set(sessionID, statusTypeOf(data?.status));
							if (isBusyStatus(data?.status)) idle.onActivity(sessionID);
						}
						continue;
					}
					if (event.type === "session.created") {
						const createdID = sessionIDFromData(event.data);
						if (createdID) {
							const merged = mergeMetadata(
								sessionMeta.get(createdID) ?? {},
								metadataFrom(event.data),
							);
							sessionMeta.set(createdID, merged);
							metaFetched.add(createdID);
							await emitActivity(createdID, event.type);
						}
						continue;
					}
					if (event.type === "session.renamed") {
						if (sessionID) {
							const title = renamedTitle(event.data);
							if (title !== undefined) {
								sessionMeta.set(
									sessionID,
									mergeMetadata(sessionMeta.get(sessionID) ?? {}, {
										title,
									}),
								);
							}
							await emitActivity(sessionID, event.type);
						}
						continue;
					}
					if (sessionID && ACTIVITY_EVENT_TYPES.has(event.type)) {
						idle.onActivity(sessionID);
					}
					if (event.type === "session.execution.started") {
						if (sessionID) {
							runningSince.set(sessionID, Date.now());
							outcomes.delete(sessionID);
							await emitActivity(sessionID, event.type);
						}
						continue;
					}
					if (event.type === "session.compaction.started") {
						if (sessionID) {
							compacting.add(sessionID);
							const data = event.data as { reason?: unknown } | undefined;
							compactionMeta.set(sessionID, {
								startedAt: Date.now(),
								...(typeof data?.reason === "string"
									? { reason: data.reason }
									: {}),
							});
							idle.onCompactionStarted(sessionID);
							await publish(sessionID);
							await emitActivity(sessionID, event.type);
						}
						continue;
					}
					if (
						event.type === "session.compaction.ended" ||
						event.type === "session.compaction.failed"
					) {
						// The pre-compaction sample describes a context that no longer
						// exists. Drop it and wait for the next completed step.
						if (sessionID) {
							compacting.delete(sessionID);
							compactionMeta.delete(sessionID);
							usage.delete(sessionID);
							lastWarned.delete(sessionID);
							lastStepAt.delete(sessionID);
							idle.onCompactionEnded(sessionID);
							windowCompact.onCompactionEnded(sessionID);
							if (event.type === "session.compaction.ended") {
								await handleCompactionEnded(
									ctx.session,
									sessionID,
									pendingOverrides,
								);
							} else {
								await handleCompactionFailed(
									ctx.session,
									sessionID,
									pendingOverrides,
								);
							}
							await publish(sessionID);
							await emitActivity(sessionID, event.type);
						}
						continue;
					}
					if (event.type === "session.deleted") {
						if (sessionID) {
							usage.delete(sessionID);
							lastWarned.delete(sessionID);
							lastWindow.delete(sessionID);
							compacting.delete(sessionID);
							pendingOverrides.delete(sessionID);
							compactAttempting.delete(sessionID);
							compactionMeta.delete(sessionID);
							lastStepAt.delete(sessionID);
							sessionMeta.delete(sessionID);
							metaFetched.delete(sessionID);
							lastStatus.delete(sessionID);
							runningSince.delete(sessionID);
							outcomes.delete(sessionID);
							subagents.forget(sessionID);
							for (const [id, resolved] of [...resolvedSessions]) {
								if (id === sessionID || resolved.ownerID === sessionID) {
									resolvedSessions.delete(id);
								}
							}
							idle.onDeleted(sessionID);
							windowCompact.onDeleted(sessionID);
							const removedOverrides = removeSessionOverrides(sessionID);
							if (removedOverrides) {
								await emitOverridesChanged(sessionID);
							}
							await emitActivity(sessionID, event.type);
						}
						continue;
					}
					if (sessionID && EXECUTION_END_EVENT_TYPES.has(event.type)) {
						runningSince.delete(sessionID);
						outcomes.set(
							sessionID,
							event.type.slice(event.type.lastIndexOf(".") + 1),
						);
						await resolveOwnerIfNeeded(sessionID);
						await idle.onExecutionEnded(sessionID);
						await windowCompact.onExecutionEnded(sessionID);
						await emitActivity(sessionID, event.type);
						continue;
					}
					if (event.type !== "session.step.ended") continue;
					// A malformed payload must not throw out of the loop: that would
					// kill the only usage source for the rest of the session.
					const step = event.data as Partial<StepEndedData> | undefined;
					if (!step || typeof step.sessionID !== "string") continue;
					idle.onStepEnded(step.sessionID, step.tokens, event.created);
					if (!step.tokens) continue;
					usage.set(step.sessionID, step.tokens);
					lastStepAt.set(step.sessionID, Date.now());
					const windowAdmitted = await windowCompact.onStepEnded(
						step.sessionID,
					);
					if (!windowAdmitted && !windowCompact.hasTriggered(step.sessionID)) {
						await idle.onStepBoundary(step.sessionID);
					}
					await publish(step.sessionID);
				}
			} catch (err) {
				if (!cancel.signal.aborted)
					console.error(`${PREFIX} event stream failed:`, err);
			}
		})();

		let toolRegistration: Registration | undefined;
		if (typeof ctx.tool?.transform === "function") {
			try {
				toolRegistration = await ctx.tool.transform((editor) => {
					editor.add(
						compactContextTool(ctx.session, {
							getSettings: (sessionID) =>
								sessionID
									? effectiveSettingsFor(sessionID)
									: readSettings(ctx.options),
							pending: pendingOverrides,
							attempting: compactAttempting,
							isSubagent: (sessionID) => subagents.isSubagent(sessionID),
						}),
					);
				});
			} catch (err) {
				// The warning must still work on hosts that cannot register tools.
				console.error(`${PREFIX} tool registration failed:`, err);
			}
		}

		let stepRegistration: Registration | undefined;
		try {
			stepRegistration = await ctx.session.hook(
				"experimental.step",
				async (event) => {
					try {
						if (compacting.has(event.sessionID)) return;
						const settings = await effectiveSettingsFor(event.sessionID);
						const tokens = usageTotal(usage.get(event.sessionID));
						if (tokens === undefined) return;
						if (!settings.compactSubagents) {
							const subagent = await subagents.isSubagent(event.sessionID);
							if (compacting.has(event.sessionID)) return;
							if (subagent) return;
						}
						const window = await modelWindowOf(event.sessionID);
						const compactAt = compactionThreshold(
							settings.windowTokens,
							window,
						);
						windowCompact.noteSample(event.sessionID, tokens, compactAt);
						const result = assess(
							settings,
							tokens,
							window,
							lastWarned.get(event.sessionID),
						);
						if (!result.shouldNotify) return;
						const notice = warningNotice(
							settings.message,
							result.pct,
							tokens,
							window,
							settings.warnPercent,
							settings.warnTokens,
							compactAt,
						);
						event.messages.push({
							text: notice.text,
							description: notice.description,
							metadata: { source: "context-watch" },
						});
					} catch (err) {
						console.error(`${PREFIX} notice failed:`, err);
					}
				},
			);
		} catch (err) {
			// Hosts without the step hook still inject the transient warning.
			console.error(
				`${PREFIX} step hook unavailable, session notices disabled:`,
				err,
			);
		}

		const registration = await ctx.session
			.hook("context", async (event) => {
				idle.onRequest(event.sessionID);
				if (compacting.has(event.sessionID)) return;
				const settings = await effectiveSettingsFor(event.sessionID);
				const modelWindow = windows.get(
					windowKey(event.model.providerID, event.model.id),
				);
				const compactAt = compactionThreshold(
					settings.windowTokens,
					modelWindow,
				);
				if (modelWindow !== undefined && modelWindow > 0) {
					lastWindow.set(event.sessionID, modelWindow);
				}
				const tokens = usageTotal(usage.get(event.sessionID));
				if (tokens === undefined) return;
				windowCompact.noteSample(event.sessionID, tokens, compactAt);
				if (!settings.thresholdCompact) return;
				if (!settings.compactSubagents) {
					const subagent = await subagents.isSubagent(event.sessionID);
					if (compacting.has(event.sessionID)) return;
					if (subagent) return;
				}
				const result = assess(
					settings,
					tokens,
					modelWindow,
					lastWarned.get(event.sessionID),
				);
				if (!result.shouldInject) return;
				if (result.shouldNotify) {
					lastWarned.set(event.sessionID, result.next);
					if (settings.verbose) {
						console.log(
							`${PREFIX} ${event.sessionID} at ${usagePhrase(result.pct, tokens, modelWindow)}`,
						);
					}
				}
				// The appended message is never persisted, so the rearm must not gate
				// it: every above-threshold request needs its own copy.
				event.messages.push(
					warningMessage(
						renderMessage(
							settings.message,
							result.pct,
							tokens,
							modelWindow,
							settings.warnPercent,
							settings.warnTokens,
							compactAt,
						),
					),
				);
			})
			.catch(async (err: unknown) => {
				// A rejected registration must not leave the event stream or the
				// tool registration running with nothing to dispose them.
				cancel.abort();
				toolRegistration?.dispose();
				stepRegistration?.dispose();
				subagents.clear();
				resolvedSessions.clear();
				windowCompact.cleanup();
				await idle.cleanup();
				throw err;
			});

		return async () => {
			cancel.abort();
			toolRegistration?.dispose();
			stepRegistration?.dispose();
			registration.dispose();
			subagents.clear();
			resolvedSessions.clear();
			windowCompact.cleanup();
			await idle.cleanup();
			await restorePendingOnCleanup(ctx.session, pendingOverrides);
		};
	},
};
