import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULTS } from "../src/config";
import { renderMessage } from "../src/context";
import plugin from "../src/index";
import {
	DEFAULT_SETTINGS,
	type readSettings,
	readSettingsState,
	settingsFile,
	setSetting as writeSetting,
} from "../src/settings";
import type { SnapshotResult } from "../src/snapshot";
import type {
	ContextEvent,
	ContextMessage,
	ModelInfo,
	ModelRef,
	PluginContext,
	PluginEvent,
	StepEvent,
	StepMessage,
	StepTokens,
	ToolDefinition,
} from "../src/types";

const MODELS: ModelInfo[] = [
	{ id: "big", providerID: "acme", limit: { context: 100_000 } },
	{ id: "tiny", providerID: "acme" },
];

let stateDir: string | undefined;
let previousStateHome: string | undefined;

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), "context-watch-plugin-"));
	previousStateHome = process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME;
	process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME = stateDir;
});

afterEach(() => {
	if (previousStateHome === undefined) {
		Reflect.deleteProperty(process.env, "OPENCODE_CONTEXT_WATCH_STATE_HOME");
	} else {
		process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME = previousStateHome;
	}
	if (stateDir) rmSync(stateDir, { recursive: true, force: true });
	stateDir = undefined;
});

const stepEnded = (sessionID: string, tokens: StepTokens): PluginEvent => ({
	type: "session.step.ended",
	data: { sessionID, tokens },
});

const sessionEvent = (
	type: string,
	sessionID: string,
	extra: Record<string, unknown> = {},
): PluginEvent => ({
	type,
	data: { sessionID, ...extra },
});

/** A macrotask boundary: the plugin's event loop does no I/O per event, so
 * everything it was handed has been processed once this resolves. */
const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

interface Fix {
	options?: unknown;
	models?: ModelInfo[];
	modelListFails?: boolean;
	hookFails?: boolean;
	stepHookFails?: boolean;
	rpc?: boolean;
	tool?: boolean;
	toolTransformFails?: boolean;
	compactFails?: unknown;
	sessionModel?: ModelRef;
	parentIDs?: Record<string, string>;
	sessionGetFails?: boolean;
	getFailure?: (sessionID: string) => unknown;
	noGet?: boolean;
	noSwitchModel?: boolean;
	switchModelFails?: (input: {
		sessionID: string;
		model: ModelRef;
	}) => unknown;
	promptFails?: unknown;
	syntheticFails?: unknown;
	noSynthetic?: boolean;
	noPrompt?: boolean;
}

interface StatusResult {
	ok: boolean;
	status?: {
		sessionID?: string;
		tokens?: number;
		window?: number;
		percent?: number;
		compactAt?: number;
		warnPercent?: number | null;
		warnTokens?: number | null;
		over?: boolean;
		compacting?: boolean;
	};
}

interface EmittedEvent {
	type: string;
	data: {
		sessionID?: string;
		kind?: string;
		status?: { tokens?: number };
		settings?: Record<string, unknown>;
		overrides?: Record<string, unknown>;
		count?: number;
	};
}

interface SettingsResult {
	ok: boolean;
	error?: string;
}

function fakeContext(fix: Fix = {}) {
	const queue: PluginEvent[] = [];
	let wake: (() => void) | undefined;
	let signal: AbortSignal | undefined;
	let hooks: ((event: ContextEvent) => void | Promise<void>)[] = [];
	let stepHooks: ((event: StepEvent) => void | Promise<void>)[] = [];
	let disposals = 0;
	let statusHandler: ((input: unknown) => Promise<unknown>) | undefined;
	let snapshotHandler: ((input: unknown) => Promise<unknown>) | undefined;
	let getSettingsHandler: ((input: unknown) => Promise<unknown>) | undefined;
	let setSettingHandler: ((input: unknown) => Promise<unknown>) | undefined;
	let getSessionSettingsHandler:
		| ((input: unknown) => Promise<unknown>)
		| undefined;
	let setSessionOverrideHandler:
		| ((input: unknown) => Promise<unknown>)
		| undefined;
	let resetSessionOverrideHandler:
		| ((input: unknown) => Promise<unknown>)
		| undefined;
	let resetSessionAllOverridesHandler:
		| ((input: unknown) => Promise<unknown>)
		| undefined;
	const emits: EmittedEvent[] = [];
	let toolDefinition: ToolDefinition | undefined;
	let toolDisposals = 0;
	const calls: {
		compact: unknown[];
		prompt: unknown[];
		synthetic: unknown[];
		switchModel: unknown[];
		order: string[];
	} = { compact: [], prompt: [], synthetic: [], switchModel: [], order: [] };
	let currentModel = fix.sessionModel;
	let getCalls = 0;

	const ctx: PluginContext = {
		options: fix.options,
		model: {
			list: async () => {
				if (fix.modelListFails) throw new Error("model list boom");
				return { data: fix.models ?? [] };
			},
		},
		...(fix.rpc
			? {
					rpc: {
						register: async (_contract, handlers) => {
							statusHandler = handlers.status;
							snapshotHandler = handlers.snapshot;
							getSettingsHandler = handlers.getSettings;
							setSettingHandler = handlers.setSetting;
							getSessionSettingsHandler = handlers.getSessionSettings;
							setSessionOverrideHandler = handlers.setSessionOverride;
							resetSessionOverrideHandler = handlers.resetSessionOverride;
							resetSessionAllOverridesHandler =
								handlers.resetSessionAllOverrides;
							return {
								events: {
									emit: async (type: string, data: unknown) => {
										emits.push({ type, data: data as EmittedEvent["data"] });
									},
								},
							};
						},
					},
				}
			: {}),
		session: {
			hook: (async (
				name: "context" | "experimental.step",
				callback: (event: ContextEvent | StepEvent) => void | Promise<void>,
			) => {
				if (name === "experimental.step") {
					if (fix.stepHookFails) throw new Error("step hook boom");
					stepHooks = [
						...stepHooks,
						callback as (event: StepEvent) => void | Promise<void>,
					];
				} else {
					if (fix.hookFails) throw new Error("hook boom");
					hooks = [
						...hooks,
						callback as (event: ContextEvent) => void | Promise<void>,
					];
				}
				return {
					dispose: () => {
						disposals++;
					},
				};
			}) as PluginContext["session"]["hook"],
			...(fix.noGet
				? {}
				: {
						get: async (input: { sessionID: string }) => {
							getCalls += 1;
							if (fix.sessionGetFails) throw new Error("session get boom");
							const failure = fix.getFailure?.(input.sessionID);
							if (failure !== undefined) throw failure;
							const parentID = fix.parentIDs?.[input.sessionID];
							return {
								data: {
									model: currentModel,
									...(parentID ? { parentID } : {}),
								},
							};
						},
					}),
			...(fix.noSwitchModel
				? {}
				: {
						switchModel: async (input) => {
							calls.switchModel.push(input);
							calls.order.push(
								`switchModel:${input.model.providerID}/${input.model.id}`,
							);
							const failure = fix.switchModelFails?.(input);
							if (failure !== undefined) throw failure;
							currentModel = input.model;
						},
					}),
			compact: async (input) => {
				calls.compact.push(input);
				calls.order.push("compact");
				if (fix.compactFails !== undefined) throw fix.compactFails;
			},
			...(fix.noSynthetic
				? {}
				: {
						synthetic: async (input) => {
							calls.synthetic.push(input);
							calls.order.push("synthetic");
							if (fix.syntheticFails !== undefined) throw fix.syntheticFails;
						},
					}),
			...(fix.noPrompt
				? {}
				: {
						prompt: async (input) => {
							calls.prompt.push(input);
							calls.order.push("prompt");
							if (fix.promptFails !== undefined) throw fix.promptFails;
						},
					}),
		},
		...(fix.tool
			? {
					tool: {
						transform: async (callback) => {
							if (fix.toolTransformFails) throw new Error("tool boom");
							callback({
								add: (definition) => {
									toolDefinition = definition;
								},
							});
							return {
								dispose: () => {
									toolDisposals++;
								},
							};
						},
					},
				}
			: {}),
		event: {
			subscribe: async (options) => {
				const controller = options.signal;
				signal = controller;
				controller?.addEventListener("abort", () => {
					wake?.();
				});
				return (async function* () {
					for (;;) {
						while (queue.length > 0) yield queue.shift() as PluginEvent;
						await new Promise<void>((resolve) => {
							wake = resolve;
						});
						if (controller?.aborted) return;
					}
				})();
			},
		},
	};

	const emit = async (event: PluginEvent) => {
		queue.push(event);
		wake?.();
		wake = undefined;
		await drain();
	};

	const request = async (
		over: Partial<ContextEvent> & { sessionID: string },
	): Promise<ContextMessage[]> => {
		const messages: ContextMessage[] = [];
		await hooks[0]({
			model: { id: "big", providerID: "acme" },
			messages,
			...over,
		});
		return messages;
	};

	const step = async (
		sessionID: string,
		first = false,
	): Promise<StepMessage[]> => {
		const messages: StepMessage[] = [];
		await stepHooks[0]?.({ sessionID, first, messages });
		return messages;
	};

	return {
		ctx,
		emit,
		request,
		step,
		status: async (sessionID: string): Promise<StatusResult> => {
			if (!statusHandler) throw new Error("no status handler registered");
			return (await statusHandler({ sessionID })) as StatusResult;
		},
		snapshot: async (): Promise<SnapshotResult> => {
			if (!snapshotHandler) throw new Error("no snapshot handler registered");
			return (await snapshotHandler({})) as SnapshotResult;
		},
		getSettings: async (): Promise<ReturnType<typeof readSettings>> => {
			if (!getSettingsHandler) throw new Error("no getSettings handler");
			return (await getSettingsHandler({})) as ReturnType<typeof readSettings>;
		},
		setSetting: async (input: unknown): Promise<SettingsResult> => {
			if (!setSettingHandler) throw new Error("no setSetting handler");
			return (await setSettingHandler(input)) as SettingsResult;
		},
		getSessionSettings: async (input: unknown): Promise<unknown> => {
			if (!getSessionSettingsHandler) {
				throw new Error("no getSessionSettings handler");
			}
			return await getSessionSettingsHandler(input);
		},
		setSessionOverride: async (input: unknown): Promise<SettingsResult> => {
			if (!setSessionOverrideHandler) {
				throw new Error("no setSessionOverride handler");
			}
			return (await setSessionOverrideHandler(input)) as SettingsResult;
		},
		resetSessionOverride: async (input: unknown): Promise<SettingsResult> => {
			if (!resetSessionOverrideHandler) {
				throw new Error("no resetSessionOverride handler");
			}
			return (await resetSessionOverrideHandler(input)) as SettingsResult;
		},
		resetSessionAllOverrides: async (
			input: unknown,
		): Promise<SettingsResult> => {
			if (!resetSessionAllOverridesHandler) {
				throw new Error("no resetSessionAllOverrides handler");
			}
			return (await resetSessionAllOverridesHandler(input)) as SettingsResult;
		},
		emits: () => emits,
		disposals: () => disposals,
		aborted: () => signal?.aborted === true,
		toolDefinition: () => toolDefinition,
		toolDisposals: () => toolDisposals,
		calls: () => calls,
		getCalls: () => getCalls,
		sessionModel: () => currentModel,
		setSessionModel: (model: ModelRef | undefined) => {
			currentModel = model;
		},
	};
}

const start = async (fix: Fix = {}) => {
	const fake = fakeContext(fix);
	const dispose = await plugin.setup(fake.ctx);
	await drain();
	return { ...fake, dispose: async () => void (await dispose?.()) };
};

const injectedText = (messages: ContextMessage[]) =>
	messages
		.filter((m) => m.role === "user")
		.flatMap((m) => m.content as { type: string; text: string }[])
		.map((part) => part.text)
		.join("\n");

const defaultMessage = (
	pct: number | undefined,
	tokens: number,
	window: number | undefined,
	warnPercent: number | null,
	warnTokens: number | null,
) =>
	renderMessage(DEFAULTS.message, pct, tokens, window, warnPercent, warnTokens);

describe("plugin setup", () => {
	test("warns once a completed step is over the percent band of the model window", async () => {
		const fake = await start({
			options: { warnPercent: 0.8 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 90_000, output: 0 }));
		const messages = await fake.request({ sessionID: "s1" });
		expect(injectedText(messages)).toBe(
			defaultMessage(90, 90_000, 100_000, 0.8, DEFAULTS.warnTokens),
		);
	});

	test("does not warn before any step has completed", async () => {
		const fake = await start({ options: { warnPercent: 0.1 }, models: MODELS });
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);
	});

	test("a model with no known window can only trip the token band", async () => {
		const unknown = await start({
			options: { warnPercent: 0.1, warnTokens: 10_000_000 },
			models: [],
		});
		await unknown.emit(stepEnded("s1", { input: 90_000 }));
		expect(await unknown.request({ sessionID: "s1" })).toEqual([]);

		const listed = await start({
			options: { warnPercent: 0.1, warnTokens: 10_000_000 },
			models: MODELS,
		});
		await listed.emit(stepEnded("s1", { input: 90_000 }));
		expect(await listed.request({ sessionID: "s1" })).toHaveLength(1);
		// a window is only used for the model the request actually names
		expect(
			await listed.request({
				sessionID: "s1",
				model: { id: "big", providerID: "other" },
			}),
		).toEqual([]);
		expect(
			await listed.request({
				sessionID: "s1",
				model: { id: "tiny", providerID: "acme" },
			}),
		).toEqual([]);
	});

	test("windowTokens is the compaction threshold, not the warning window", async () => {
		const fake = await start({
			options: { warnPercent: 0.5, warnTokens: null, windowTokens: 1_000_000 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 60_000 }));
		const text = injectedText(await fake.request({ sessionID: "s1" }));
		expect(text).toContain("60,000/100,000 tokens");
		expect(text).toContain("automatic compaction at 1,000,000 tokens");

		const windowless = await start({
			options: { warnPercent: 0.5, warnTokens: null, windowTokens: 100_000 },
			models: [],
		});
		await windowless.emit(stepEnded("s2", { input: 90_000 }));
		expect(await windowless.request({ sessionID: "s2" })).toEqual([]);
	});

	test("cumulative usage events are not a context sample", async () => {
		const fake = await start({ options: { warnPercent: 0.1 }, models: MODELS });
		await fake.emit({
			type: "session.usage.updated",
			data: { sessionID: "s1", tokens: { input: 900_000 } },
		});
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);
		await fake.emit(stepEnded("s1", { input: 20_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
	});

	test("the newest completed step replaces the previous sample", async () => {
		const fake = await start({
			options: { warnPercent: 0.8, warnTokens: 10_000_000 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		await fake.emit(stepEnded("s1", { input: 1_000 }));
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);
	});

	test("usage is per session", async () => {
		const fake = await start({
			options: { warnPercent: 0.8, warnTokens: 10_000_000 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s2" })).toEqual([]);
	});

	test("a compaction suppresses the warning and clears the old sample", async () => {
		const fake = await start({
			options: { warnPercent: 0.8, warnTokens: 10_000_000 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);

		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);

		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
	});

	test("a failed compaction also clears the old sample", async () => {
		const fake = await start({
			options: { warnPercent: 0.8, warnTokens: 10_000_000 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
		await fake.emit(sessionEvent("session.compaction.failed", "s1"));
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);
	});

	test("session deletion drops the usage sample and the compacting mark", async () => {
		const fake = await start({
			options: { warnPercent: 0.8, warnTokens: 10_000_000 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		await fake.emit(sessionEvent("session.deleted", "s1"));

		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
	});

	test("a null warnPercent leaves only the token band", async () => {
		const fake = await start({
			options: { warnPercent: null, warnTokens: 1_000 },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 2_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
		await fake.emit(stepEnded("s1", { input: 500 }));
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);
	});

	test("the default message is injected without a window", async () => {
		const fake = await start({
			options: { warnPercent: null, warnTokens: 1_000 },
			models: [],
		});
		await fake.emit(stepEnded("s1", { input: 2_000 }));
		const text = injectedText(await fake.request({ sessionID: "s1" }));
		expect(text).toBe(defaultMessage(undefined, 2_000, undefined, null, 1_000));
	});

	test("warns on every above-threshold request but logs only on a rearm rise", async () => {
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { warnPercent: 0.8, verbose: true },
				models: MODELS,
			});
			await fake.emit(stepEnded("s1", { input: 90_000 }));
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
			expect(log.mock.calls.length).toBe(1);
			expect(String(log.mock.calls[0]?.[0])).toContain("s1");

			await fake.emit(stepEnded("s1", { input: 95_000 }));
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
			expect(log.mock.calls.length).toBe(2);
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
			expect(log.mock.calls.length).toBe(2);
		} finally {
			log.mockRestore();
		}
	});

	test("a warning crossing adds a session notice to the step with the board notice shape", async () => {
		const fake = await start({
			options: { warnPercent: 0.8 },
			models: MODELS,
		});
		await fake.request({ sessionID: "s1" });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.step("s1")).toEqual([
			{
				description: "Context 90% (90,000/100,000 tokens)",
				text: defaultMessage(90, 90_000, 100_000, 0.8, DEFAULTS.warnTokens),
				metadata: { source: "context-watch" },
			},
		]);
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
	});

	test("the injection repeats but the notice follows the rearm band", async () => {
		const fake = await start({
			options: { warnPercent: 0.8 },
			models: MODELS,
		});
		await fake.request({ sessionID: "s1" });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.step("s1")).toHaveLength(1);
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
		expect(await fake.step("s1")).toEqual([]);
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);

		await fake.emit(stepEnded("s1", { input: 95_000 }));
		const notice = await fake.step("s1");
		expect(notice).toHaveLength(1);
		expect(notice[0]?.description).toBe("Context 95% (95,000/100,000 tokens)");
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
	});

	test("a host without the step hook still injects the warning", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { warnPercent: 0.8 },
				models: MODELS,
				stepHookFails: true,
			});
			await fake.emit(stepEnded("s1", { input: 90_000 }));
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
			expect(await fake.step("s1")).toEqual([]);
			expect(
				error.mock.calls.some((call) =>
					String(call[0]).includes("step hook unavailable"),
				),
			).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("stays silent when verbose is off", async () => {
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { warnPercent: 0.8 },
				models: MODELS,
			});
			await fake.emit(stepEnded("s1", { input: 90_000 }));
			await fake.request({ sessionID: "s1" });
			expect(log).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});

	test("a failed model list still warns on the token band", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { warnTokens: 1_000 },
				modelListFails: true,
			});
			await fake.emit(stepEnded("s1", { input: 2_000 }));
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"model list unavailable",
			);
		} finally {
			error.mockRestore();
		}
	});

	test("config problems are logged once and the good keys still apply", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { warnPercent: "nope", warnTokens: 1_000, bogus: 1 },
				models: MODELS,
				rpc: true,
			});
			expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
				'[context-watch] bogus: unknown option "bogus" (ignored)',
				'[context-watch] warnPercent: must be a number greater than 0 and at most 100 or null (got "nope")',
			]);
			expect(error.mock.calls.length).toBe(2);
			await fake.emit(stepEnded("s1", { input: 1_500 }));
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
			await fake.status("s1");
			await fake.getSettings();
			expect(error.mock.calls.length).toBe(2);
		} finally {
			error.mockRestore();
		}
	});

	test("the template reaches the model with the placeholders filled in", async () => {
		const fake = await start({
			options: {
				warnPercent: 0.8,
				message:
					"CWVERIFIED {percent} {tokens}/{window} {warnPercent} {warnTokens}",
			},
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		const messages = await fake.request({ sessionID: "s1" });
		expect(messages[0]).toEqual({
			role: "user",
			content: [
				{ type: "text", text: "CWVERIFIED 90 90,000/100,000 80 150,000" },
			],
		});
	});

	test("a malformed step.ended does not kill the usage source", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { warnPercent: 0.8 },
				models: MODELS,
			});
			await fake.emit({ type: "session.step.ended" }); // no data at all
			await fake.emit({ type: "session.step.ended", data: null });
			await fake.emit({
				type: "session.step.ended",
				data: { sessionID: "s1" },
			}); // no tokens
			expect(await fake.request({ sessionID: "s1" })).toEqual([]);
			expect(error).not.toHaveBeenCalled();

			await fake.emit(stepEnded("s1", { input: 90_000 }));
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
		} finally {
			error.mockRestore();
		}
	});

	test("a rejected hook registration aborts the event stream", async () => {
		const fake = fakeContext({ models: MODELS, hookFails: true });
		await expect(plugin.setup(fake.ctx)).rejects.toThrow("hook boom");
		await drain();
		expect(fake.aborted()).toBe(true);
		expect(fake.disposals()).toBe(1);
	});

	test("cleanup aborts the event stream and disposes the registrations", async () => {
		const fake = await start({ models: MODELS });
		expect(fake.aborted()).toBe(false);
		await fake.dispose();
		expect(fake.aborted()).toBe(true);
		expect(fake.disposals()).toBe(2);
	});
});

describe("subagent threshold behavior", () => {
	const OPTIONS = { warnPercent: 0.5 };

	test("root sessions keep warnings and compact_context by default", async () => {
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			tool: true,
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit(stepEnded("root-1", { input: 60_000 }));
		const messages = await fake.request({ sessionID: "root-1" });
		expect(injectedText(messages)).toBe(
			defaultMessage(60, 60_000, 100_000, 0.5, DEFAULTS.warnTokens),
		);
		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "root-1" });
		expect(fake.calls().compact).toEqual([{ sessionID: "root-1" }]);
		expect(fake.calls().synthetic).toEqual([
			{
				sessionID: "root-1",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(result.content).toContain("Compaction requested");
	});

	test("subagents skip warnings, verbose logs, and compact_context by default", async () => {
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { warnPercent: 0.5, verbose: true },
				models: MODELS,
				tool: true,
				parentIDs: { sub: "parent-1" },
				sessionModel: { providerID: "acme", id: "big" },
			});
			await fake.emit(stepEnded("sub", { input: 60_000 }));
			expect(await fake.step("sub")).toEqual([]);
			expect(await fake.request({ sessionID: "sub" })).toEqual([]);
			expect(log).not.toHaveBeenCalled();

			const tool = fake.toolDefinition() as ToolDefinition;
			const result = await tool.execute({}, { sessionID: "sub" });
			expect(result.content).toContain("disabled for subagent sessions");
			expect(fake.calls().compact).toEqual([]);
			expect(fake.calls().synthetic).toEqual([]);
			expect(fake.calls().prompt).toEqual([]);
			expect(fake.calls().switchModel).toEqual([]);

			await fake.emit(stepEnded("root", { input: 60_000 }));
			expect(await fake.step("root")).toHaveLength(1);
			expect(await fake.request({ sessionID: "root" })).toHaveLength(1);
		} finally {
			log.mockRestore();
		}
	});

	test("compactSubagents true enables subagent warnings and compact_context", async () => {
		const fake = await start({
			options: { warnPercent: 0.5, compactSubagents: true },
			models: MODELS,
			tool: true,
			parentIDs: { sub: "parent-1" },
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit(stepEnded("sub", { input: 60_000 }));
		expect(await fake.step("sub")).toHaveLength(1);
		const messages = await fake.request({ sessionID: "sub" });
		expect(injectedText(messages)).toBe(
			defaultMessage(60, 60_000, 100_000, 0.5, DEFAULTS.warnTokens),
		);

		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "sub" });
		expect(result.content).toContain("Compaction requested");
		expect(fake.calls().compact).toEqual([{ sessionID: "sub" }]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "sub", text: "continue", resume: true, delivery: "steer" },
		]);
	});

	test("live setSetting toggles subagent warnings and compact_context", async () => {
		const fake = await start({
			options: { warnPercent: 0.5, compactSubagents: false },
			models: MODELS,
			tool: true,
			parentIDs: { sub: "parent-1" },
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit(stepEnded("sub", { input: 60_000 }));
		expect(await fake.request({ sessionID: "sub" })).toEqual([]);
		const tool = fake.toolDefinition() as ToolDefinition;
		expect((await tool.execute({}, { sessionID: "sub" })).content).toContain(
			"disabled for subagent sessions",
		);
		expect(fake.calls().compact).toEqual([]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);

		writeSetting("compactSubagents", true);
		expect(await fake.request({ sessionID: "sub" })).toHaveLength(1);
		const allowed = await tool.execute({}, { sessionID: "sub" });
		expect(allowed.content).toContain("Compaction requested");
		expect(fake.calls().compact).toEqual([{ sessionID: "sub" }]);
		expect(fake.calls().synthetic).toHaveLength(1);

		writeSetting("compactSubagents", false);
		await fake.emit(stepEnded("sub", { input: 60_000 }));
		expect(await fake.request({ sessionID: "sub" })).toEqual([]);
	});

	test("thresholdCompact false skips warnings and disables compact_context", async () => {
		const fake = await start({
			options: { warnPercent: 0.5, thresholdCompact: false },
			models: MODELS,
			tool: true,
			rpc: true,
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.request({ sessionID: "root" });
		await fake.emit(stepEnded("root", { input: 60_000 }));
		expect(await fake.request({ sessionID: "root" })).toEqual([]);
		const tool = fake.toolDefinition() as ToolDefinition;
		const disabled = await tool.execute({}, { sessionID: "root" });
		expect(disabled.content).toContain("threshold compaction is off");
		expect(fake.calls().compact).toEqual([]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
		const status = await fake.status("root");
		expect(status.status?.warnPercent).toBeNull();
		expect(status.status?.warnTokens).toBeNull();
		expect(status.status?.over).toBe(false);

		writeSetting("thresholdCompact", true);
		expect(await fake.request({ sessionID: "root" })).toHaveLength(1);
		const allowed = await tool.execute({}, { sessionID: "root" });
		expect(allowed.content).toContain("Compaction requested");
		expect(fake.calls().compact).toEqual([{ sessionID: "root" }]);
	});

	test("a missing or failing session.get falls back to root behavior", async () => {
		const noGet = await start({
			options: OPTIONS,
			models: MODELS,
			tool: true,
			noGet: true,
			sessionModel: { providerID: "acme", id: "big" },
		});
		await noGet.emit(stepEnded("root-no-get", { input: 60_000 }));
		expect(await noGet.request({ sessionID: "root-no-get" })).toHaveLength(1);
		const noGetTool = noGet.toolDefinition() as ToolDefinition;
		await noGetTool.execute({}, { sessionID: "root-no-get" });
		expect(noGet.calls().compact).toEqual([{ sessionID: "root-no-get" }]);

		const failing = await start({
			options: OPTIONS,
			models: MODELS,
			tool: true,
			sessionGetFails: true,
			sessionModel: { providerID: "acme", id: "big" },
		});
		await failing.emit(stepEnded("root-fail", { input: 60_000 }));
		expect(await failing.request({ sessionID: "root-fail" })).toHaveLength(1);
		const failingTool = failing.toolDefinition() as ToolDefinition;
		await failingTool.execute({}, { sessionID: "root-fail" });
		expect(failing.calls().compact).toEqual([{ sessionID: "root-fail" }]);
	});

	test("session.deleted clears the cached subagent lookup", async () => {
		const parentIDs: Record<string, string> = { sub: "parent-1" };
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			parentIDs,
		});
		await fake.emit(stepEnded("sub", { input: 60_000 }));
		expect(await fake.request({ sessionID: "sub" })).toEqual([]);
		expect(fake.getCalls()).toBe(1);
		expect(await fake.request({ sessionID: "sub" })).toEqual([]);
		expect(fake.getCalls()).toBe(1);

		Reflect.deleteProperty(parentIDs, "sub");
		await fake.emit(sessionEvent("session.deleted", "sub"));
		await fake.emit(stepEnded("sub", { input: 60_000 }));
		expect(await fake.request({ sessionID: "sub" })).toHaveLength(1);
		expect(fake.getCalls()).toBe(2);
	});

	test("idleCompactSubagents true does not enable threshold warnings or compact_context", async () => {
		const fake = await start({
			options: {
				warnPercent: 0.5,
				compactSubagents: false,
				idleCompactSubagents: true,
			},
			models: MODELS,
			tool: true,
			parentIDs: { sub: "parent-1" },
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit(stepEnded("sub", { input: 60_000 }));
		expect(await fake.request({ sessionID: "sub" })).toEqual([]);
		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "sub" });
		expect(result.content).toContain("disabled for subagent sessions");
		expect(fake.calls().compact).toEqual([]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
	});
});

describe("window threshold auto-compaction", () => {
	const WINDOW = 300_000;
	const CROSSING = { input: WINDOW, output: 0 };
	const OPTIONS = {
		windowTokens: WINDOW,
		warnPercent: 0.77,
		warnTokens: 10_000_000,
	};

	test("compacts at the step boundary once the sample crosses the threshold", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", CROSSING));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "s1", text: "continue", resume: true, delivery: "steer" },
		]);
		expect(fake.calls().prompt).toEqual([]);

		const messages = await fake.request({ sessionID: "s1" });
		expect(injectedText(messages)).toContain(
			"automatic compaction at 300,000 tokens",
		);
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
	});

	test("compacts mid-turn at the model window using the cached request window", async () => {
		const fake = await start({
			options: { warnPercent: 0.77, warnTokens: 10_000_000 },
			models: MODELS,
		});
		await fake.request({ sessionID: "s1" });
		await fake.emit(stepEnded("s1", { input: 100_000, output: 0 }));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "s1", text: "continue", resume: true, delivery: "steer" },
		]);
	});

	test("turn end still compacts when no step boundary threshold was known", async () => {
		const fake = await start({
			options: { warnPercent: 0.77, warnTokens: 10_000_000 },
			models: MODELS,
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit(stepEnded("s1", { input: 100_000, output: 0 }));
		expect(fake.calls().compact).toEqual([]);
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls().synthetic).toHaveLength(1);
	});

	test("several steps above the threshold in one execution compact once", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", CROSSING));
		await fake.emit(stepEnded("s1", { input: 320_000 }));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.emit(stepEnded("s1", { input: 340_000 }));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls().synthetic).toHaveLength(1);
	});

	test("an active compaction blocks the step boundary until it ends", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		await fake.emit(stepEnded("s1", CROSSING));
		expect(fake.calls().compact).toEqual([]);
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		await fake.emit(stepEnded("s1", CROSSING));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
	});

	test("a fresh crossing after a compaction ends compacts at the next step", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", CROSSING));
		expect(fake.calls().compact).toHaveLength(1);
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		await fake.emit(stepEnded("s1", { input: 310_000 }));
		expect(fake.calls().compact).toHaveLength(2);
		expect(fake.calls().synthetic).toHaveLength(2);
	});

	test("does not start a second compaction for the same crossing", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", CROSSING));
		await fake.request({ sessionID: "s1" });
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.emit(stepEnded("s1", { input: 320_000 }));
		await fake.request({ sessionID: "s1" });
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));

		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls().synthetic).toHaveLength(1);
	});

	test("two plugin instances on one session enqueue one compaction and one continue", async () => {
		const a = await start({ options: OPTIONS, models: MODELS });
		const b = await start({ options: OPTIONS, models: MODELS });
		await a.emit(stepEnded("s1", CROSSING));
		await b.emit(stepEnded("s1", CROSSING));
		await Promise.all([
			a.emit(sessionEvent("session.execution.succeeded", "s1")),
			b.emit(sessionEvent("session.execution.succeeded", "s1")),
		]);

		expect([...a.calls().compact, ...b.calls().compact]).toEqual([
			{ sessionID: "s1" },
		]);
		expect([...a.calls().synthetic, ...b.calls().synthetic]).toEqual([
			{ sessionID: "s1", text: "continue", resume: true, delivery: "steer" },
		]);
		expect([...a.calls().prompt, ...b.calls().prompt]).toEqual([]);

		await Promise.all([
			a.emit(sessionEvent("session.compaction.ended", "s1")),
			b.emit(sessionEvent("session.compaction.ended", "s1")),
		]);
		await a.emit(stepEnded("s1", CROSSING));
		await b.emit(stepEnded("s1", CROSSING));
		await Promise.all([
			a.emit(sessionEvent("session.execution.succeeded", "s1")),
			b.emit(sessionEvent("session.execution.succeeded", "s1")),
		]);

		expect([...a.calls().compact, ...b.calls().compact]).toHaveLength(2);
		await a.dispose();
		await b.dispose();
	});

	test("two plugin instances with a compact model continue once", async () => {
		const BIG: ModelRef = { providerID: "acme", id: "big" };
		const FAST: ModelRef = { providerID: "acme", id: "fast" };
		const fix = {
			options: { ...OPTIONS, compactModel: FAST },
			models: MODELS,
			sessionModel: BIG,
		};
		const a = await start(fix);
		const b = await start(fix);
		await a.emit(stepEnded("s1", CROSSING));
		await b.emit(stepEnded("s1", CROSSING));
		await Promise.all([
			a.emit(sessionEvent("session.execution.succeeded", "s1")),
			b.emit(sessionEvent("session.execution.succeeded", "s1")),
		]);

		expect([...a.calls().switchModel, ...b.calls().switchModel]).toHaveLength(
			1,
		);
		expect([...a.calls().compact, ...b.calls().compact]).toHaveLength(1);
		expect([...a.calls().synthetic, ...b.calls().synthetic]).toEqual([]);
		expect([...a.calls().prompt, ...b.calls().prompt]).toEqual([]);

		await Promise.all([
			a.emit(sessionEvent("session.compaction.ended", "s1")),
			b.emit(sessionEvent("session.compaction.ended", "s1")),
		]);
		expect([...a.calls().synthetic, ...b.calls().synthetic]).toEqual([
			{ sessionID: "s1", text: "continue", resume: true, delivery: "steer" },
		]);
		expect([...a.calls().prompt, ...b.calls().prompt]).toEqual([]);
		await a.dispose();
		await b.dispose();
	});

	test("re-arms after a compaction and compacts the next crossing", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toHaveLength(1);

		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		await fake.emit(stepEnded("s1", { input: 310_000 }));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toHaveLength(2);
	});

	test("re-arms after the sample drops below the window", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toHaveLength(1);

		await fake.emit(stepEnded("s1", { input: 100_000 }));
		await fake.request({ sessionID: "s1" });
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toHaveLength(1);

		await fake.emit(stepEnded("s1", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toHaveLength(2);
	});

	test("window compaction falls back to a steer prompt when synthetic is missing", async () => {
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			noSynthetic: true,
		});
		await fake.emit(stepEnded("s1", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));

		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([
			{ sessionID: "s1", text: "continue", delivery: "steer" },
		]);
		expect(fake.calls().order).toEqual(["compact", "prompt"]);
	});

	test("window compaction skips once and logs when the host has no continuation", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: OPTIONS,
				models: MODELS,
				noSynthetic: true,
				noPrompt: true,
			});
			await fake.emit(stepEnded("s1", CROSSING));
			await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
			await fake.emit(sessionEvent("session.execution.succeeded", "s1"));

			expect(fake.calls().compact).toEqual([]);
			expect(fake.calls().synthetic).toEqual([]);
			expect(fake.calls().prompt).toEqual([]);
			expect(error).toHaveBeenCalledTimes(1);
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"threshold compaction skipped",
			);
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"no session.synthetic/session.prompt",
			);
		} finally {
			error.mockRestore();
		}
	});

	test("thresholdCompact false disables window compaction and a live toggle re-enables it", async () => {
		const fake = await start({
			options: { ...OPTIONS, thresholdCompact: false },
			models: MODELS,
		});
		await fake.emit(stepEnded("s1", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([]);

		writeSetting("thresholdCompact", true);
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
	});

	test("subagent window compaction follows compactSubagents, not idleCompactSubagents", async () => {
		const fake = await start({
			options: {
				...OPTIONS,
				compactSubagents: false,
				idleCompactSubagents: true,
			},
			models: MODELS,
			parentIDs: { sub: "parent-1" },
		});
		await fake.emit(stepEnded("sub", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "sub"));
		expect(fake.calls().compact).toEqual([]);

		writeSetting("compactSubagents", true);
		await fake.emit(sessionEvent("session.execution.succeeded", "sub"));
		expect(fake.calls().compact).toEqual([{ sessionID: "sub" }]);
	});

	test("reuses the compact model override and restores before continuing", async () => {
		const BIG: ModelRef = { providerID: "acme", id: "big" };
		const FAST: ModelRef = { providerID: "acme", id: "fast" };
		const fake = await start({
			options: { ...OPTIONS, compactModel: FAST },
			models: MODELS,
			sessionModel: BIG,
		});
		await fake.emit(stepEnded("s1", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s1", model: FAST },
		]);
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s1", model: FAST },
			{ sessionID: "s1", model: BIG },
		]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "s1", text: "continue", resume: true, delivery: "steer" },
		]);
	});

	test("a parent session override applies to its subagents", async () => {
		const fake = await start({
			options: { ...OPTIONS, compactSubagents: false },
			models: MODELS,
			parentIDs: { sub: "parent-1" },
			rpc: true,
		});
		await fake.setSessionOverride({
			sessionID: "parent-1",
			key: "compactSubagents",
			value: true,
		});
		await fake.emit(stepEnded("sub", CROSSING));
		await fake.emit(sessionEvent("session.execution.succeeded", "sub"));
		expect(fake.calls().compact).toEqual([{ sessionID: "sub" }]);
	});
});

describe("model context window vs compaction threshold", () => {
	const HUGE: ModelInfo[] = [
		{ id: "huge", providerID: "acme", limit: { context: 1_000_000 } },
	];
	const HUGE_MODEL = { id: "huge", providerID: "acme" };

	test("warns at 77% of the model window, not of windowTokens", async () => {
		const fake = await start({
			options: { warnPercent: 0.77, warnTokens: null, windowTokens: 300_000 },
			models: HUGE,
			rpc: true,
		});
		await fake.emit(stepEnded("s1", { input: 231_000 }));
		expect(await fake.request({ sessionID: "s1", model: HUGE_MODEL })).toEqual(
			[],
		);
		const at231 = await fake.status("s1");
		expect(at231.status?.window).toBe(1_000_000);
		expect(at231.status?.percent).toBeCloseTo(23.1, 5);
		expect(at231.status?.compactAt).toBe(300_000);
		expect(at231.status?.over).toBe(false);

		await fake.emit(stepEnded("s1", { input: 770_000 }));
		const text = injectedText(
			await fake.request({ sessionID: "s1", model: HUGE_MODEL }),
		);
		expect(text).toContain("770,000/1,000,000 tokens");
		expect(text).toContain("warning at 77% of the 1,000,000-token window");
		expect(text).toContain("automatic compaction at 300,000 tokens");
		const at770 = await fake.status("s1");
		expect(at770.status?.over).toBe(true);
	});

	test("auto-compacts at windowTokens even below the model window", async () => {
		const fake = await start({
			options: { warnPercent: 0.77, warnTokens: null, windowTokens: 300_000 },
			models: HUGE,
		});
		await fake.emit(stepEnded("s1", { input: 231_000 }));
		await fake.request({ sessionID: "s1", model: HUGE_MODEL });
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([]);

		await fake.emit(stepEnded("s1", { input: 300_000 }));
		await fake.request({ sessionID: "s1", model: HUGE_MODEL });
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
	});

	test("a null windowTokens compacts at the model window while warning stays 77% of it", async () => {
		const fake = await start({
			options: { warnPercent: 0.77, warnTokens: null },
			models: HUGE,
			rpc: true,
		});
		await fake.emit(stepEnded("s1", { input: 770_000 }));
		const text = injectedText(
			await fake.request({ sessionID: "s1", model: HUGE_MODEL }),
		);
		expect(text).toContain("770,000/1,000,000 tokens");
		const status = await fake.status("s1");
		expect(status.status?.window).toBe(1_000_000);
		expect(status.status?.compactAt).toBe(1_000_000);
		expect(status.status?.percent).toBeCloseTo(77, 5);
		expect(status.status?.over).toBe(true);

		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([]);

		await fake.emit(stepEnded("s1", { input: 1_000_000 }));
		await fake.request({ sessionID: "s1", model: HUGE_MODEL });
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(fake.calls().compact).toEqual([{ sessionID: "s1" }]);
	});
});

describe("status RPC", () => {
	const OPTIONS = {
		warnPercent: 0.8,
		warnTokens: 10_000_000,
	};

	test("answers before any sample with the bands and no usage", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		expect(await fake.status("s1")).toEqual({
			ok: true,
			status: {
				sessionID: "s1",
				warnPercent: 0.8,
				warnTokens: 10_000_000,
				over: false,
				compacting: false,
			},
		});
	});

	test("reports tokens, window, and percent after a step", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		await fake.request({ sessionID: "s1" }); // records the model window
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.status("s1")).toEqual({
			ok: true,
			status: {
				sessionID: "s1",
				tokens: 90_000,
				window: 100_000,
				percent: 90,
				compactAt: 100_000,
				warnPercent: 0.8,
				warnTokens: 10_000_000,
				over: true,
				compacting: false,
			},
		});
	});

	test("resolves the window from the session when no hook has run", async () => {
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			rpc: true,
			sessionModel: { id: "big", providerID: "acme" },
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		const result = await fake.status("s1");
		expect(result.status?.window).toBe(100_000);
		expect(result.status?.percent).toBe(90);
	});

	test("emits changed with the new status after a step", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		await fake.request({ sessionID: "s1" });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(fake.emits()).toHaveLength(1);
		expect(fake.emits()[0]?.type).toBe("changed");
		expect(fake.emits()[0]?.data.status?.tokens).toBe(90_000);
	});

	test("compaction marks the status and clears the sample at the end", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		await fake.request({ sessionID: "s1" });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		const during = await fake.status("s1");
		expect(during.status?.compacting).toBe(true);
		expect(during.status?.over).toBe(false);

		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		const after = await fake.status("s1");
		expect(after.status?.compacting).toBe(false);
		expect(after.status?.tokens).toBeUndefined();
	});

	test("session deletion clears the status", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		await fake.request({ sessionID: "s1" });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		await fake.emit(sessionEvent("session.deleted", "s1"));
		const status = await fake.status("s1");
		expect(status.status?.tokens).toBeUndefined();
		expect(status.status?.window).toBeUndefined();
	});

	test("a missing session id is not a status", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		expect(await fake.status("")).toEqual({ ok: false });
	});
});

describe("settings RPC and live settings", () => {
	const OPTIONS = {
		warnPercent: 0.5,
		warnTokens: 10_000_000,
	};

	test("stored settings override ctx.options and reload without a restart", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
		expect(existsSync(settingsFile())).toBe(false);

		expect(writeSetting("warnPercent", 0.95)).toEqual({ ok: true });
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);

		expect(writeSetting("warnPercent", 0.2)).toEqual({ ok: true });
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
	});

	test("stored settings are read before the first edit without a restart", async () => {
		writeSetting("warnPercent", 0.95);
		const fake = await start({ options: OPTIONS, models: MODELS });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s1" })).toEqual([]);
	});

	test("status reads settings fresh on every call", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		expect((await fake.status("s1")).status?.warnPercent).toBe(0.5);
		writeSetting("warnPercent", 0.6);
		expect((await fake.status("s1")).status?.warnPercent).toBe(0.6);
	});

	test("windowTokens overrides only compactAt in status, not the model window", async () => {
		const fake = await start({
			options: { warnPercent: 0.8, windowTokens: 1_000_000 },
			models: MODELS,
			rpc: true,
		});
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		await fake.request({ sessionID: "s1" });
		const before = await fake.status("s1");
		expect(before.status?.window).toBe(100_000);
		expect(before.status?.percent).toBe(90);
		expect(before.status?.compactAt).toBe(1_000_000);
		expect(before.status?.over).toBe(true);

		expect(writeSetting("windowTokens", null)).toEqual({ ok: true });
		const after = await fake.status("s1");
		expect(after.status?.window).toBe(100_000);
		expect(after.status?.percent).toBe(90);
		expect(after.status?.compactAt).toBe(100_000);
		expect(after.status?.over).toBe(true);
	});

	test("getSettings returns the flat effective settings object", async () => {
		writeSetting("sidebar", false);
		writeSetting("verbose", true);
		const fake = await start({
			options: { warnPercent: 77, warnTokens: 250 },
			models: MODELS,
			rpc: true,
		});
		expect(await fake.getSettings()).toEqual({
			...DEFAULT_SETTINGS,
			warnPercent: 0.77,
			warnTokens: 250,
			sidebar: false,
			verbose: true,
		});
	});

	test("setSetting persists, changes getSettings, and emits settingsChanged", async () => {
		const fake = await start({ models: MODELS, rpc: true });
		expect(await fake.getSettings()).toEqual(DEFAULT_SETTINGS);

		expect(await fake.setSetting({ key: "sidebar", value: false })).toEqual({
			ok: true,
		});
		expect((await fake.getSettings()).sidebar).toBe(false);
		expect(existsSync(settingsFile())).toBe(true);
		expect(fake.emits()).toEqual([
			{
				type: "settingsChanged",
				data: { settings: { ...DEFAULT_SETTINGS, sidebar: false } },
			},
		]);
	});

	test("getSettings and setSetting expose thresholdCompact across a reopen", async () => {
		const fake = await start({ models: MODELS, rpc: true });
		expect((await fake.getSettings()).thresholdCompact).toBe(true);
		expect(
			await fake.setSetting({ key: "thresholdCompact", value: false }),
		).toEqual({ ok: true });
		expect((await fake.getSettings()).thresholdCompact).toBe(false);

		const reopened = await start({ models: MODELS, rpc: true });
		expect((await reopened.getSettings()).thresholdCompact).toBe(false);
	});

	test("getSettings and setSetting expose idleCompactMinTokens", async () => {
		const fake = await start({ models: MODELS, rpc: true });
		expect((await fake.getSettings()).idleCompactMinTokens).toBe(200_000);
		expect(
			await fake.setSetting({ key: "idleCompactMinTokens", value: 1_000 }),
		).toEqual({ ok: true });
		expect((await fake.getSettings()).idleCompactMinTokens).toBe(1_000);
	});

	test("setSetting preserves other stored settings", async () => {
		writeSetting("sidebar", false);
		const fake = await start({ models: MODELS, rpc: true });
		expect(await fake.setSetting({ key: "warnPercent", value: 77 })).toEqual({
			ok: true,
		});
		const settings = await fake.getSettings();
		expect(settings.sidebar).toBe(false);
		expect(settings.warnPercent).toBe(0.77);
	});

	test("setSetting persists compactModel and clears it to null", async () => {
		const fake = await start({ models: MODELS, rpc: true });
		const model = { providerID: "acme", id: "fast", variant: "low" };
		expect(
			await fake.setSetting({ key: "compactModel", value: model }),
		).toEqual({ ok: true });
		expect((await fake.getSettings()).compactModel).toEqual(model);
		expect(fake.emits()).toEqual([
			{
				type: "settingsChanged",
				data: { settings: { ...DEFAULT_SETTINGS, compactModel: model } },
			},
		]);

		expect(await fake.setSetting({ key: "compactModel", value: null })).toEqual(
			{ ok: true },
		);
		expect((await fake.getSettings()).compactModel).toBeNull();
		expect(fake.emits()[1]).toEqual({
			type: "settingsChanged",
			data: { settings: { ...DEFAULT_SETTINGS, compactModel: null } },
		});
	});

	test("setSetting rejects invalid keys and values without writing or emitting", async () => {
		const fake = await start({ models: MODELS, rpc: true });
		expect(await fake.setSetting({ key: "bogus", value: true })).toEqual({
			ok: false,
			error: 'unknown setting "bogus"',
		});
		expect(await fake.setSetting({ key: "verbose", value: "yes" })).toEqual({
			ok: false,
			error: "verbose must be a boolean",
		});
		expect(await fake.setSetting({ key: "warnPercent", value: 200 })).toEqual({
			ok: false,
			error:
				"warnPercent must be a number greater than 0 and at most 100 or null",
		});
		expect(await fake.setSetting({ key: "message", value: "  " })).toEqual({
			ok: false,
			error: "message must be a non-empty string",
		});
		expect(
			await fake.setSetting({
				key: "compactModel",
				value: { providerID: "acme" },
			}),
		).toEqual({
			ok: false,
			error:
				"compactModel must be a model ref with non-empty providerID and id and optional non-empty variant, or null",
		});
		expect(existsSync(settingsFile())).toBe(false);
		expect(fake.emits()).toEqual([]);
	});
});

describe("compact_context registration", () => {
	test("setup registers the tool and disposes it on cleanup", async () => {
		const fake = await start({ tool: true, models: MODELS });
		expect(fake.toolDefinition()?.name).toBe("compact_context");
		expect(fake.toolDisposals()).toBe(0);
		await fake.dispose();
		expect(fake.toolDisposals()).toBe(1);
	});

	test("the registered tool resolves the session from the execute context", async () => {
		const fake = await start({ tool: true, models: MODELS });
		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "s-9" });

		expect(fake.calls().compact).toEqual([{ sessionID: "s-9" }]);
		expect(fake.calls().synthetic).toEqual([
			{
				sessionID: "s-9",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(fake.calls().prompt).toEqual([]);
		expect(fake.calls().order).toEqual(["compact", "synthetic"]);
		expect(typeof result.content).toBe("string");
	});

	test("falls back to a steer prompt when the host has no synthetic", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			noSynthetic: true,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "s-9" });

		expect(fake.calls().compact).toEqual([{ sessionID: "s-9" }]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([
			{
				sessionID: "s-9",
				text: "continue",
				delivery: "steer",
			},
		]);
		expect(fake.calls().order).toEqual(["compact", "prompt"]);
		expect(result.content).toContain("Compaction requested");
	});

	test("a compaction conflict returns a failure result and skips the continuation", async () => {
		const conflict = Object.assign(new Error("busy"), {
			_tag: "CompactionConflictError",
		});
		const fake = await start({
			tool: true,
			models: MODELS,
			compactFails: conflict,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "s-9" });

		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
		expect(result.content).toContain("already pending");
	});

	test("a host without tool support keeps the warning path", async () => {
		const fake = await start({ models: MODELS });
		expect(fake.toolDefinition()).toBeUndefined();
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
	});

	test("a failed tool registration is logged and does not stop warnings", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				toolTransformFails: true,
				models: MODELS,
			});
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"tool registration failed",
			);
			await fake.emit(stepEnded("s1", { input: 90_000 }));
			expect(await fake.request({ sessionID: "s1" })).toHaveLength(1);
		} finally {
			error.mockRestore();
		}
	});

	test("a rejected hook registration disposes the tool registration", async () => {
		const fake = fakeContext({ models: MODELS, hookFails: true, tool: true });
		await expect(plugin.setup(fake.ctx)).rejects.toThrow("hook boom");
		await drain();
		expect(fake.aborted()).toBe(true);
		expect(fake.toolDisposals()).toBe(1);
	});
});

describe("compact model override", () => {
	const BIG: ModelRef = { providerID: "acme", id: "big" };
	const FAST: ModelRef = { providerID: "acme", id: "fast" };
	const COMPACT_OPTIONS = { compactModel: FAST };

	test("switches to the compact model before compact and restores then continues on ended", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			options: COMPACT_OPTIONS,
			sessionModel: BIG,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "s-1" });

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
		]);
		expect(fake.calls().compact).toEqual([{ sessionID: "s-1" }]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
		expect(fake.calls().order).toEqual(["switchModel:acme/fast", "compact"]);
		expect(result.content).toContain("Compaction requested");

		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "s-1", text: "continue", resume: true, delivery: "steer" },
		]);
		expect(fake.calls().order).toEqual([
			"switchModel:acme/fast",
			"compact",
			"switchModel:acme/big",
			"synthetic",
		]);

		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));
		expect(fake.calls().switchModel).toHaveLength(2);
		expect(fake.calls().synthetic).toHaveLength(1);
	});

	test("the override restore path falls back to prompt when synthetic is missing", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			options: COMPACT_OPTIONS,
			sessionModel: BIG,
			noSynthetic: true,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "s-1" });
		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));

		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([
			{ sessionID: "s-1", text: "continue", delivery: "steer" },
		]);
		expect(fake.calls().order).toEqual([
			"switchModel:acme/fast",
			"compact",
			"switchModel:acme/big",
			"prompt",
		]);
	});

	test("compaction.failed restores the original model and never continues", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			options: COMPACT_OPTIONS,
			sessionModel: BIG,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "s-1" });
		await fake.emit(sessionEvent("session.compaction.failed", "s-1"));

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));
		expect(fake.calls().switchModel).toHaveLength(2);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
	});

	test("an admission conflict restores the original model immediately", async () => {
		const conflict = Object.assign(new Error("busy"), {
			_tag: "CompactionConflictError",
		});
		const fake = await start({
			tool: true,
			models: MODELS,
			options: COMPACT_OPTIONS,
			sessionModel: BIG,
			compactFails: conflict,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		const result = await tool.execute({}, { sessionID: "s-1" });

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(fake.calls().order).toEqual([
			"switchModel:acme/fast",
			"compact",
			"switchModel:acme/big",
		]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
		expect(result.content).toContain("already pending");

		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));
		expect(fake.calls().switchModel).toHaveLength(2);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
	});

	test("a switch failure skips compaction and returns a clear failure", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				models: MODELS,
				options: COMPACT_OPTIONS,
				sessionModel: BIG,
				switchModelFails: () => new Error("switch boom"),
			});
			const tool = fake.toolDefinition() as ToolDefinition;
			const result = await tool.execute({}, { sessionID: "s-1" });

			expect(fake.calls().switchModel).toHaveLength(1);
			expect(fake.calls().compact).toEqual([]);
			expect(fake.calls().synthetic).toEqual([]);
			expect(fake.calls().prompt).toEqual([]);
			expect(result.content).toContain("Could not switch to the compact model");
			expect(result.content).toContain("not started");
		} finally {
			error.mockRestore();
		}
	});

	test("a restore failure is logged and does not queue the continuation", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				models: MODELS,
				options: COMPACT_OPTIONS,
				sessionModel: BIG,
				switchModelFails: (input) =>
					input.model.id === BIG.id ? new Error("restore boom") : undefined,
			});
			const tool = fake.toolDefinition() as ToolDefinition;
			await tool.execute({}, { sessionID: "s-1" });
			await fake.emit(sessionEvent("session.compaction.ended", "s-1"));

			expect(fake.calls().switchModel).toEqual([
				{ sessionID: "s-1", model: FAST },
				{ sessionID: "s-1", model: BIG },
			]);
			expect(fake.calls().synthetic).toEqual([]);
			expect(fake.calls().prompt).toEqual([]);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("compact model restore failed")),
			).toBe(true);

			await fake.emit(sessionEvent("session.compaction.ended", "s-1"));
			expect(fake.calls().switchModel).toHaveLength(2);
		} finally {
			error.mockRestore();
		}
	});

	test("the same original and compact model keeps the immediate continuation", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			options: { compactModel: BIG },
			sessionModel: BIG,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "s-1" });

		expect(fake.calls().switchModel).toEqual([]);
		expect(fake.calls().order).toEqual(["compact", "synthetic"]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "s-1", text: "continue", resume: true, delivery: "steer" },
		]);

		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));
		expect(fake.calls().switchModel).toEqual([]);
		expect(fake.calls().synthetic).toHaveLength(1);
	});

	test("a host without switchModel falls back to the default flow and warns once", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				models: MODELS,
				options: COMPACT_OPTIONS,
				sessionModel: BIG,
				noSwitchModel: true,
			});
			const tool = fake.toolDefinition() as ToolDefinition;
			await tool.execute({}, { sessionID: "s-1" });
			await tool.execute({}, { sessionID: "s-1" });

			expect(fake.calls().switchModel).toEqual([]);
			expect(fake.calls().order).toEqual([
				"compact",
				"synthetic",
				"compact",
				"synthetic",
			]);
			expect(error).toHaveBeenCalledTimes(1);
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"compact model override skipped",
			);
		} finally {
			error.mockRestore();
		}
	});

	test("a host without session.get falls back to the default flow", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				models: MODELS,
				options: COMPACT_OPTIONS,
				sessionModel: BIG,
				noGet: true,
			});
			const tool = fake.toolDefinition() as ToolDefinition;
			await tool.execute({}, { sessionID: "s-1" });

			expect(fake.calls().switchModel).toEqual([]);
			expect(fake.calls().order).toEqual(["compact", "synthetic"]);
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"compact model override skipped",
			);
		} finally {
			error.mockRestore();
		}
	});

	test("a stored compactModel is read live at execution time", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			sessionModel: BIG,
		});
		expect(writeSetting("compactModel", FAST)).toEqual({ ok: true });
		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "s-1" });

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
		]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));
		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "s-1", text: "continue", resume: true, delivery: "steer" },
		]);
	});

	test("a user model switch before ended is not clobbered", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			options: COMPACT_OPTIONS,
			sessionModel: BIG,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "s-1" });
		fake.setSessionModel({ providerID: "acme", id: "manual" });
		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
		]);
		expect(fake.calls().synthetic).toEqual([
			{ sessionID: "s-1", text: "continue", resume: true, delivery: "steer" },
		]);
		expect(fake.calls().order).toEqual([
			"switchModel:acme/fast",
			"compact",
			"synthetic",
		]);
	});

	test("a synthetic continuation failure after restore leaves the original model selected and keeps the event loop alive", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				models: MODELS,
				options: { ...COMPACT_OPTIONS, warnPercent: 0.5 },
				sessionModel: BIG,
				syntheticFails: new Error("synthetic boom"),
			});
			const tool = fake.toolDefinition() as ToolDefinition;
			await tool.execute({}, { sessionID: "s-1" });
			await fake.emit(sessionEvent("session.compaction.ended", "s-1"));

			expect(fake.calls().switchModel).toEqual([
				{ sessionID: "s-1", model: FAST },
				{ sessionID: "s-1", model: BIG },
			]);
			expect(fake.sessionModel()).toEqual(BIG);
			expect(fake.calls().synthetic).toHaveLength(1);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("continuation failed")),
			).toBe(true);

			await fake.emit(stepEnded("s-1", { input: 90_000 }));
			expect(await fake.request({ sessionID: "s-1" })).toHaveLength(1);
		} finally {
			error.mockRestore();
		}
	});

	test("compaction.failed restore failure is logged and never continues", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				models: MODELS,
				options: COMPACT_OPTIONS,
				sessionModel: BIG,
				switchModelFails: (input) =>
					input.model.id === BIG.id
						? new Error("failed restore boom")
						: undefined,
			});
			const tool = fake.toolDefinition() as ToolDefinition;
			await tool.execute({}, { sessionID: "s-1" });
			await fake.emit(sessionEvent("session.compaction.failed", "s-1"));

			expect(fake.calls().switchModel).toEqual([
				{ sessionID: "s-1", model: FAST },
				{ sessionID: "s-1", model: BIG },
			]);
			expect(fake.calls().synthetic).toEqual([]);
			expect(fake.calls().prompt).toEqual([]);
			expect(fake.sessionModel()).toEqual(FAST);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("compact model restore failed")),
			).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("session deletion clears a pending override without restoring", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			options: COMPACT_OPTIONS,
			sessionModel: BIG,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "s-1" });
		await fake.emit(sessionEvent("session.deleted", "s-1"));
		await fake.emit(sessionEvent("session.compaction.ended", "s-1"));

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
		]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
	});

	test("cleanup restores a pending override best-effort", async () => {
		const fake = await start({
			tool: true,
			models: MODELS,
			options: COMPACT_OPTIONS,
			sessionModel: BIG,
		});
		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "s-1" });
		await fake.dispose();

		expect(fake.calls().switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(fake.calls().synthetic).toEqual([]);
		expect(fake.calls().prompt).toEqual([]);
	});

	test("a cleanup restore failure is logged and does not reject", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				tool: true,
				models: MODELS,
				options: COMPACT_OPTIONS,
				sessionModel: BIG,
				switchModelFails: (input) =>
					input.model.id === BIG.id ? new Error("cleanup boom") : undefined,
			});
			const tool = fake.toolDefinition() as ToolDefinition;
			await tool.execute({}, { sessionID: "s-1" });
			await expect(fake.dispose()).resolves.toBeUndefined();

			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) =>
						message.includes("compact model restore on cleanup failed"),
					),
			).toBe(true);
		} finally {
			error.mockRestore();
		}
	});
});

describe("snapshot RPC", () => {
	const OPTIONS = { warnPercent: 0.8, warnTokens: 10_000_000 };

	test("empty instance returns ok, generatedAt and no sessions", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		const snapshot = await fake.snapshot();
		expect(snapshot.ok).toBe(true);
		expect(typeof snapshot.generatedAt).toBe("number");
		expect(snapshot.sessions).toEqual([]);
	});

	test("reports session metadata from created/renamed and lazily fetched model", async () => {
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			rpc: true,
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit({
			type: "session.created",
			data: {
				sessionID: "s1",
				title: "Build feature",
				agent: "build",
				model: { providerID: "acme", id: "big", variant: "low" },
				location: { directory: "/tmp/project" },
			},
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "child", parentID: "s1", title: "Explore" },
		});
		await fake.emit(
			sessionEvent("session.renamed", "s1", { title: "Ship it" }),
		);
		const snapshot = await fake.snapshot();
		const s1 = snapshot.sessions.find((s) => s.sessionID === "s1");
		const child = snapshot.sessions.find((s) => s.sessionID === "child");
		expect(s1).toMatchObject({
			sessionID: "s1",
			title: "Ship it",
			directory: "/tmp/project",
			agent: "build",
			model: { providerID: "acme", id: "big", variant: "low" },
			isSubagent: false,
			state: "unknown",
		});
		expect(child).toMatchObject({
			sessionID: "child",
			parentID: "s1",
			title: "Explore",
			isSubagent: true,
		});

		await fake.emit(stepEnded("lazy", { input: 1_000 }));
		const withLazy = await fake.snapshot();
		const lazy = withLazy.sessions.find((s) => s.sessionID === "lazy");
		expect(lazy?.model).toEqual({ providerID: "acme", id: "big" });
	});

	test("reports context tokens, window, percent, warn bands and lastStepAt", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		await fake.request({ sessionID: "s1" });
		await fake.emit(stepEnded("s1", { input: 90_000 }));
		const snapshot = await fake.snapshot();
		const s1 = snapshot.sessions[0];
		expect(s1?.sessionID).toBe("s1");
		expect(s1?.context).toEqual({
			tokens: 90_000,
			window: 100_000,
			percent: 90,
			compactAt: 100_000,
			warnPercent: 0.8,
			warnTokens: 10_000_000,
			over: true,
			lastStepAt: expect.any(Number),
		});
	});

	test("reports effective thresholdCompact and compactSubagents per session", async () => {
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			rpc: true,
			parentIDs: { child: "s1" },
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "s1", title: "Parent" },
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "child", parentID: "s1", title: "Child" },
		});
		const initial = await fake.snapshot();
		expect(
			initial.sessions.find((session) => session.sessionID === "s1"),
		).toMatchObject({ thresholdCompact: true, compactSubagents: false });

		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "thresholdCompact",
				value: false,
			}),
		).toEqual({ ok: true });
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "compactSubagents",
				value: true,
			}),
		).toEqual({ ok: true });
		const overridden = await fake.snapshot();
		for (const id of ["s1", "child"]) {
			expect(
				overridden.sessions.find((session) => session.sessionID === id),
			).toMatchObject({ thresholdCompact: false, compactSubagents: true });
		}

		expect(
			await fake.setSetting({ key: "thresholdCompact", value: false }),
		).toEqual({ ok: true });
		expect(
			await fake.setSetting({ key: "compactSubagents", value: true }),
		).toEqual({ ok: true });
		expect(
			await fake.resetSessionOverride({
				sessionID: "s1",
				key: "thresholdCompact",
			}),
		).toEqual({ ok: true });
		expect(
			await fake.resetSessionOverride({
				sessionID: "s1",
				key: "compactSubagents",
			}),
		).toEqual({ ok: true });
		const globalApplied = await fake.snapshot();
		for (const id of ["s1", "child"]) {
			expect(
				globalApplied.sessions.find((session) => session.sessionID === id),
			).toMatchObject({ thresholdCompact: false, compactSubagents: true });
		}
	});

	test("reports session state and execution outcome", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		await fake.emit(
			sessionEvent("session.status", "s1", { status: { type: "busy" } }),
		);
		expect((await fake.snapshot()).sessions[0]?.state).toBe("busy");
		await fake.emit(sessionEvent("session.status", "s1", { status: "retry" }));
		expect((await fake.snapshot()).sessions[0]?.state).toBe("retry");
		await fake.emit(sessionEvent("session.status", "s1", { status: "idle" }));
		expect((await fake.snapshot()).sessions[0]?.state).toBe("idle");

		await fake.emit(sessionEvent("session.execution.started", "s1"));
		expect((await fake.snapshot()).sessions[0]).toMatchObject({
			state: "busy",
		});
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect((await fake.snapshot()).sessions[0]).toMatchObject({
			state: "idle",
			outcome: "succeeded",
		});
	});

	test("reports compaction active, startedAt, reason, and pending model", async () => {
		const fake = await start({
			options: { ...OPTIONS, compactModel: { providerID: "acme", id: "tiny" } },
			models: MODELS,
			rpc: true,
			tool: true,
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit(
			sessionEvent("session.compaction.started", "s1", { reason: "auto" }),
		);
		const during = (await fake.snapshot()).sessions.find(
			(s) => s.sessionID === "s1",
		);
		expect(during?.state).toBe("compacting");
		expect(during?.compaction).toMatchObject({
			active: true,
			reason: "auto",
			attemptPending: false,
		});
		expect(typeof during?.compaction.startedAt).toBe("number");
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		const after = (await fake.snapshot()).sessions.find(
			(s) => s.sessionID === "s1",
		);
		expect(after?.compaction).toEqual({ active: false, attemptPending: false });

		const tool = fake.toolDefinition() as ToolDefinition;
		await tool.execute({}, { sessionID: "pending" });
		const pending = (await fake.snapshot()).sessions.find(
			(s) => s.sessionID === "pending",
		);
		expect(pending?.compaction.pendingModel).toEqual({
			original: { providerID: "acme", id: "big" },
			compact: { providerID: "acme", id: "tiny" },
		});
	});

	test("emits activityChanged on execution, session and compaction events", async () => {
		const fake = await start({ options: OPTIONS, models: MODELS, rpc: true });
		await fake.emit({
			type: "session.created",
			data: { sessionID: "s1", title: "One" },
		});
		await fake.emit(sessionEvent("session.execution.started", "s1"));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.emit(sessionEvent("session.renamed", "s1", { title: "Two" }));
		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		await fake.emit(sessionEvent("session.deleted", "s1"));
		const activity = fake
			.emits()
			.filter((event) => event.type === "activityChanged");
		expect(activity).toEqual([
			{
				type: "activityChanged",
				data: { sessionID: "s1", kind: "session.created" },
			},
			{
				type: "activityChanged",
				data: { sessionID: "s1", kind: "session.execution.started" },
			},
			{
				type: "activityChanged",
				data: { sessionID: "s1", kind: "session.execution.succeeded" },
			},
			{
				type: "activityChanged",
				data: { sessionID: "s1", kind: "session.renamed" },
			},
			{
				type: "activityChanged",
				data: { sessionID: "s1", kind: "session.compaction.started" },
			},
			{
				type: "activityChanged",
				data: { sessionID: "s1", kind: "session.compaction.ended" },
			},
			{
				type: "activityChanged",
				data: { sessionID: "s1", kind: "session.deleted" },
			},
		]);
	});

	test("a session lookup failure does not fail the snapshot", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: OPTIONS,
				models: MODELS,
				rpc: true,
				sessionGetFails: true,
			});
			await fake.emit(stepEnded("s1", { input: 90_000 }));
			const snapshot = await fake.snapshot();
			expect(snapshot.sessions[0]).toMatchObject({
				sessionID: "s1",
				context: { tokens: 90_000 },
			});
		} finally {
			error.mockRestore();
		}
	});
});

interface SessionSettingsView {
	ok: boolean;
	error?: string;
	sessionID?: string;
	ownerSessionID?: string;
	ownerTitle?: string;
	isSubagent?: boolean;
	overrides: Record<string, unknown>;
	overrideCount: number;
	global: {
		idleCompactMinutes?: unknown;
		idleCompactByModel?: unknown;
		[key: string]: unknown;
	};
	effective: {
		idleCompactMinutes?: unknown;
		idleCompactSubagents?: unknown;
		warnTokens?: unknown;
		compactModel?: unknown;
		thresholdCompact?: unknown;
		[key: string]: unknown;
	};
}

describe("session settings overrides RPC", () => {
	const OPTIONS = { warnPercent: 0.8, warnTokens: 10_000_000 };

	test("getSessionSettings resolves owner, title, overrides and by-model global", async () => {
		const fake = await start({
			options: {
				...OPTIONS,
				idleCompactMinutes: 10,
				idleCompactByModel: { "acme/big": 30 },
			},
			models: MODELS,
			rpc: true,
			parentIDs: { child: "parent", grand: "child" },
			sessionModel: { providerID: "acme", id: "big" },
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "parent", title: "Parent" },
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "child", parentID: "parent", title: "Child" },
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "grand", parentID: "child", title: "Grand" },
		});
		expect(
			await fake.setSessionOverride({
				sessionID: "parent",
				key: "idleCompactMinutes",
				value: 7,
			}),
		).toEqual({ ok: true });
		expect(
			await fake.setSessionOverride({
				sessionID: "parent",
				key: "idleCompactSubagents",
				value: true,
			}),
		).toEqual({ ok: true });

		const parent = (await fake.getSessionSettings({
			sessionID: "parent",
		})) as SessionSettingsView;
		expect(parent).toMatchObject({
			ok: true,
			sessionID: "parent",
			ownerSessionID: "parent",
			isSubagent: false,
			overrides: { idleCompactMinutes: 7, idleCompactSubagents: true },
			overrideCount: 2,
		});
		expect(parent.global.idleCompactMinutes).toBe(30);
		expect(parent.global.idleCompactByModel).toEqual({ "acme/big": 30 });
		expect(parent.effective.idleCompactMinutes).toBe(7);
		expect(parent.effective.idleCompactSubagents).toBe(true);

		const child = (await fake.getSessionSettings({
			sessionID: "child",
		})) as SessionSettingsView;
		expect(child).toMatchObject({
			ok: true,
			ownerSessionID: "parent",
			ownerTitle: "Parent",
			isSubagent: true,
			overrideCount: 2,
		});
		expect(child.effective.idleCompactMinutes).toBe(7);

		const grand = (await fake.getSessionSettings({
			sessionID: "grand",
		})) as SessionSettingsView;
		expect(grand).toMatchObject({
			ownerSessionID: "parent",
			ownerTitle: "Parent",
			isSubagent: true,
			overrideCount: 2,
		});
		expect(grand.effective.idleCompactMinutes).toBe(7);

		const other = (await fake.getSessionSettings({
			sessionID: "other",
		})) as SessionSettingsView;
		expect(other).toMatchObject({
			ok: true,
			ownerSessionID: "other",
			isSubagent: false,
			overrides: {},
			overrideCount: 0,
		});
		expect(other.global.idleCompactMinutes).toBe(30);
		expect(other.effective.idleCompactMinutes).toBe(30);
	});

	test("a failing parent lookup is not cached and retries to the root", async () => {
		let failParent = true;
		const fake = await start({
			options: { ...OPTIONS, idleCompactMinutes: 10 },
			models: MODELS,
			rpc: true,
			parentIDs: { g: "c", c: "r" },
			getFailure: (sessionID) =>
				sessionID === "c" && failParent
					? new Error("parent get boom")
					: undefined,
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "r", title: "Root" },
		});
		expect(
			await fake.setSessionOverride({
				sessionID: "r",
				key: "idleCompactMinutes",
				value: 7,
			}),
		).toEqual({ ok: true });

		const incomplete = (await fake.getSessionSettings({
			sessionID: "g",
		})) as SessionSettingsView;
		expect(incomplete).toMatchObject({
			ok: true,
			ownerSessionID: "g",
			isSubagent: true,
			overrides: {},
			overrideCount: 0,
		});
		expect(incomplete.effective.idleCompactMinutes).toBe(10);

		failParent = false;
		const healed = (await fake.getSessionSettings({
			sessionID: "g",
		})) as SessionSettingsView;
		expect(healed).toMatchObject({
			ok: true,
			ownerSessionID: "r",
			ownerTitle: "Root",
			isSubagent: true,
			overrides: { idleCompactMinutes: 7 },
			overrideCount: 1,
		});
		expect(healed.effective.idleCompactMinutes).toBe(7);

		expect(
			await fake.setSessionOverride({
				sessionID: "g",
				key: "verbose",
				value: true,
			}),
		).toEqual({ ok: true });
		expect(readSettingsState(undefined).overrides).toEqual({
			r: { idleCompactMinutes: 7, verbose: true },
		});
		expect(
			fake
				.emits()
				.filter((event) => event.type === "overridesChanged")
				.at(-1)?.data,
		).toEqual({
			sessionID: "r",
			overrides: { idleCompactMinutes: 7, verbose: true },
			count: 2,
		});
	});

	test("getSessionSettings reads the current session model after a switch", async () => {
		const fake = await start({
			options: {
				...OPTIONS,
				idleCompactMinutes: 10,
				idleCompactByModel: { "acme/big": 30, "acme/fast": 45 },
			},
			models: MODELS,
			rpc: true,
			sessionModel: { providerID: "acme", id: "big" },
		});
		const before = (await fake.getSessionSettings({
			sessionID: "s1",
		})) as SessionSettingsView;
		expect(before.global.idleCompactMinutes).toBe(30);
		fake.setSessionModel({ providerID: "acme", id: "fast" });
		const after = (await fake.getSessionSettings({
			sessionID: "s1",
		})) as SessionSettingsView;
		expect(after.global.idleCompactMinutes).toBe(45);
		expect(after.effective.idleCompactMinutes).toBe(45);
	});

	test("global by-model falls back to general minutes for a model without an entry", async () => {
		const fake = await start({
			options: {
				...OPTIONS,
				idleCompactMinutes: 10,
				idleCompactByModel: { "acme/big": 30 },
			},
			models: MODELS,
			rpc: true,
			sessionModel: { providerID: "acme", id: "tiny" },
		});
		const view = (await fake.getSessionSettings({
			sessionID: "tiny-session",
		})) as SessionSettingsView;
		expect(view.global.idleCompactMinutes).toBe(10);
		expect(view.effective.idleCompactMinutes).toBe(10);
	});

	test("set, reset one and reset all keep null overrides distinct from reset", async () => {
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			rpc: true,
		});
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "warnTokens",
				value: null,
			}),
		).toEqual({ ok: true });
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "compactModel",
				value: null,
			}),
		).toEqual({ ok: true });
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "thresholdCompact",
				value: false,
			}),
		).toEqual({ ok: true });

		let view = (await fake.getSessionSettings({
			sessionID: "s1",
		})) as SessionSettingsView;
		expect(view.overrides).toEqual({
			warnTokens: null,
			compactModel: null,
			thresholdCompact: false,
		});
		expect(view.overrideCount).toBe(3);
		expect(view.effective.warnTokens).toBeNull();
		expect(view.effective.compactModel).toBeNull();
		expect(view.effective.thresholdCompact).toBe(false);

		expect(
			await fake.resetSessionOverride({ sessionID: "s1", key: "warnTokens" }),
		).toEqual({ ok: true });
		view = (await fake.getSessionSettings({
			sessionID: "s1",
		})) as SessionSettingsView;
		expect(view.overrides).toEqual({
			compactModel: null,
			thresholdCompact: false,
		});
		expect(view.overrideCount).toBe(2);
		expect(view.effective.warnTokens).toBe(10_000_000);

		expect(await fake.resetSessionAllOverrides({ sessionID: "s1" })).toEqual({
			ok: true,
		});
		view = (await fake.getSessionSettings({
			sessionID: "s1",
		})) as SessionSettingsView;
		expect(view.overrides).toEqual({});
		expect(view.overrideCount).toBe(0);
		expect(view.effective.thresholdCompact).toBe(true);
		const events = fake
			.emits()
			.filter((event) => event.type === "overridesChanged");
		expect(events.at(-1)?.data).toEqual({
			sessionID: "s1",
			overrides: {},
			count: 0,
		});
	});

	test("overrides are isolated per session and affect status", async () => {
		const fake = await start({
			options: OPTIONS,
			models: MODELS,
			rpc: true,
		});
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "warnPercent",
				value: null,
			}),
		).toEqual({ ok: true });
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "warnTokens",
				value: 500,
			}),
		).toEqual({ ok: true });
		expect((await fake.status("s1")).status).toMatchObject({
			warnPercent: null,
			warnTokens: 500,
		});
		expect((await fake.status("s2")).status).toMatchObject({
			warnPercent: 0.8,
			warnTokens: 10_000_000,
		});
		const s2 = (await fake.getSessionSettings({
			sessionID: "s2",
		})) as SessionSettingsView;
		expect(s2.overrides).toEqual({});
	});

	test("invalid override calls fail without writing", async () => {
		const fake = await start({ models: MODELS, rpc: true });
		expect(
			await fake.setSessionOverride({
				sessionID: "",
				key: "verbose",
				value: true,
			}),
		).toEqual({ ok: false, error: "sessionID must be a non-empty string" });
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "bogus",
				value: true,
			}),
		).toEqual({ ok: false, error: 'unknown setting "bogus"' });
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "verbose",
				value: "yes",
			}),
		).toEqual({ ok: false, error: "verbose must be a boolean" });
		expect(await fake.getSessionSettings({ sessionID: "" })).toEqual({
			ok: false,
			error: "sessionID must be a non-empty string",
		});
		expect(
			await fake.resetSessionOverride({ sessionID: "s1", key: "bogus" }),
		).toEqual({ ok: false, error: 'unknown setting "bogus"' });
		expect(await fake.resetSessionAllOverrides({ sessionID: "" })).toEqual({
			ok: false,
			error: "sessionID must be a non-empty string",
		});
		expect(readSettingsState(undefined).overrides).toEqual({});
	});

	test("overridesChanged fires on set, reset and deletion, and deletion removes storage", async () => {
		const fake = await start({ models: MODELS, rpc: true });
		await fake.setSessionOverride({
			sessionID: "s1",
			key: "thresholdCompact",
			value: false,
		});
		await fake.setSessionOverride({
			sessionID: "s1",
			key: "verbose",
			value: true,
		});
		await fake.resetSessionOverride({ sessionID: "s1", key: "verbose" });
		await fake.emit(sessionEvent("session.deleted", "s1"));
		const events = fake
			.emits()
			.filter((event) => event.type === "overridesChanged")
			.map((event) => event.data);
		expect(events).toEqual([
			{
				sessionID: "s1",
				overrides: { thresholdCompact: false },
				count: 1,
			},
			{
				sessionID: "s1",
				overrides: { thresholdCompact: false, verbose: true },
				count: 2,
			},
			{
				sessionID: "s1",
				overrides: { thresholdCompact: false },
				count: 1,
			},
			{ sessionID: "s1", overrides: {}, count: 0 },
		]);
		expect(readSettingsState(undefined).overrides).toEqual({});
	});

	test("a parent override applies to its subagents and nested subagents only", async () => {
		const fake = await start({
			options: { warnPercent: 0.5, compactSubagents: false },
			models: MODELS,
			rpc: true,
			tool: true,
			parentIDs: {
				child: "parent",
				grand: "child",
				otherChild: "otherParent",
			},
			sessionModel: { providerID: "acme", id: "big" },
		});
		expect(
			await fake.setSessionOverride({
				sessionID: "parent",
				key: "compactSubagents",
				value: true,
			}),
		).toEqual({ ok: true });
		await fake.emit(stepEnded("child", { input: 60_000 }));
		await fake.emit(stepEnded("grand", { input: 60_000 }));
		await fake.emit(stepEnded("otherChild", { input: 60_000 }));
		const expected = defaultMessage(
			60,
			60_000,
			100_000,
			0.5,
			DEFAULTS.warnTokens,
		);
		expect(injectedText(await fake.request({ sessionID: "child" }))).toBe(
			expected,
		);
		expect(injectedText(await fake.request({ sessionID: "grand" }))).toBe(
			expected,
		);
		expect(await fake.request({ sessionID: "otherChild" })).toEqual([]);
		const tool = fake.toolDefinition() as ToolDefinition;
		expect((await tool.execute({}, { sessionID: "child" })).content).toContain(
			"Compaction requested",
		);
		expect((await tool.execute({}, { sessionID: "grand" })).content).toContain(
			"Compaction requested",
		);
		expect(
			(await tool.execute({}, { sessionID: "otherChild" })).content,
		).toContain("disabled for subagent sessions");
	});

	test("snapshot reports overrideCount and the no-timer reason from the session override", async () => {
		const fake = await start({
			options: { ...OPTIONS, idleCompactMinutes: 0 },
			models: MODELS,
			rpc: true,
			parentIDs: { child: "s1" },
		});
		await fake.emit({
			type: "session.created",
			data: { sessionID: "child", parentID: "s1", title: "Child" },
		});
		expect(
			await fake.setSessionOverride({
				sessionID: "s1",
				key: "thresholdCompact",
				value: false,
			}),
		).toEqual({ ok: true });
		expect(
			await fake.setSessionOverride({
				sessionID: "orphan",
				key: "verbose",
				value: true,
			}),
		).toEqual({ ok: true });
		await fake.emit(stepEnded("s1", { input: 1_000 }));
		const snapshot = await fake.snapshot();
		const s1 = snapshot.sessions.find((s) => s.sessionID === "s1");
		const child = snapshot.sessions.find((s) => s.sessionID === "child");
		const orphan = snapshot.sessions.find((s) => s.sessionID === "orphan");
		expect(s1?.overrideCount).toBe(1);
		expect(s1?.idle.reason).toBe("Idle Compact is off");
		expect(child?.overrideCount).toBe(1);
		expect(child?.idle.reason).toBe("Idle Compact is off");
		expect(orphan?.overrideCount).toBe(1);
		expect(orphan?.idle.reason).toBe("Idle Compact is off");
	});
});
