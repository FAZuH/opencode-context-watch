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
} from "./context";
import { isBusyStatus, startIdleAutoCompact } from "./idle";
import { Contract } from "./rpc";
import {
	type ContextWatchSettings,
	readSettings,
	setSetting as writeSetting,
} from "./settings";
import { contextStatus } from "./status";
import { createSubagentResolver } from "./subagent";
import type {
	PluginContext,
	Registration,
	RpcRegistration,
	StepEndedData,
	StepTokens,
} from "./types";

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
		let rpc: RpcRegistration | undefined;
		const idle = await startIdleAutoCompact({
			ctx,
			compacting,
			pending: pendingOverrides,
			compactAttempting,
			getSettings: () => readSettings(ctx.options),
			onChange: (sessionID, status) => {
				void rpc?.events
					.emit("idleChanged", { sessionID, idle: status })
					.catch((err) => {
						console.error(`${PREFIX} idle event failed:`, err);
					});
			},
		});
		const subagents = createSubagentResolver(ctx.session);

		const statusOf = async (sessionID: string) => {
			const settings = readSettings(ctx.options);
			const window = await windowOf(sessionID, settings);
			return contextStatus(
				sessionID,
				usage.get(sessionID),
				window,
				settings,
				compacting.has(sessionID),
			);
		};

		/**
		 * The model window for a session. The hook is the cheap source, but a
		 * service can answer the RPC from another project instance, so fall
		 * back to the session's own model record.
		 */
		const windowOf = async (
			sessionID: string,
			settings: ContextWatchSettings,
		) => {
			if (
				typeof settings.windowTokens === "number" &&
				settings.windowTokens > 0
			) {
				return settings.windowTokens;
			}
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
						return { ok: true, idle: idle.status(sessionID) };
					},
					getSettings: async () => readSettings(ctx.options),
					setSetting: async (input: unknown) => {
						const raw = input as { key?: unknown; value?: unknown } | undefined;
						const result = writeSetting(raw?.key, raw?.value);
						if (result.ok) await idle.onSettingsChanged();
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
							if (isBusyStatus(data?.status)) idle.onActivity(sessionID);
						}
						continue;
					}
					if (sessionID && ACTIVITY_EVENT_TYPES.has(event.type)) {
						idle.onActivity(sessionID);
					}
					if (event.type === "session.compaction.started") {
						if (sessionID) {
							compacting.add(sessionID);
							idle.onCompactionStarted(sessionID);
							await publish(sessionID);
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
							usage.delete(sessionID);
							lastWarned.delete(sessionID);
							idle.onCompactionEnded(sessionID);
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
							subagents.forget(sessionID);
							idle.onDeleted(sessionID);
						}
						continue;
					}
					if (sessionID && EXECUTION_END_EVENT_TYPES.has(event.type)) {
						await idle.onExecutionEnded(sessionID);
						continue;
					}
					if (event.type !== "session.step.ended") continue;
					// A malformed payload must not throw out of the loop: that would
					// kill the only usage source for the rest of the session.
					const step = event.data as Partial<StepEndedData> | undefined;
					if (!step || typeof step.sessionID !== "string") continue;
					idle.onStepEnded(step.sessionID, step.tokens);
					if (!step.tokens) continue;
					usage.set(step.sessionID, step.tokens);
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
							getSettings: () => readSettings(ctx.options),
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

		const registration = await ctx.session
			.hook("context", async (event) => {
				idle.onActivity(event.sessionID);
				if (compacting.has(event.sessionID)) return;
				const settings = readSettings(ctx.options);
				const modelWindow = windows.get(
					windowKey(event.model.providerID, event.model.id),
				);
				const window = settings.windowTokens ?? modelWindow;
				if (modelWindow !== undefined && modelWindow > 0) {
					lastWindow.set(event.sessionID, modelWindow);
				}
				const tokens = usageTotal(usage.get(event.sessionID));
				if (tokens === undefined) return;
				if (!settings.compactSubagents) {
					const subagent = await subagents.isSubagent(event.sessionID);
					if (compacting.has(event.sessionID)) return;
					if (subagent) return;
				}
				const result = assess(
					settings,
					tokens,
					window,
					lastWarned.get(event.sessionID),
				);
				if (!result.shouldInject) return;
				if (result.shouldNotify) {
					lastWarned.set(event.sessionID, result.next);
					if (settings.verbose) {
						console.log(
							`${PREFIX} ${event.sessionID} at ${usagePhrase(result.pct, tokens, window)}`,
						);
					}
				}
				// The appended message is never persisted, so the rearm must not gate
				// it: every above-threshold request needs its own copy.
				event.messages.push(
					warningMessage(
						renderMessage(settings.message, result.pct, tokens, window),
					),
				);
			})
			.catch(async (err: unknown) => {
				// A rejected registration must not leave the event stream or the
				// tool registration running with nothing to dispose them.
				cancel.abort();
				toolRegistration?.dispose();
				subagents.clear();
				await idle.cleanup();
				throw err;
			});

		return async () => {
			cancel.abort();
			toolRegistration?.dispose();
			registration.dispose();
			subagents.clear();
			await idle.cleanup();
			await restorePendingOnCleanup(ctx.session, pendingOverrides);
		};
	},
};
