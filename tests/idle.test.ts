import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	IDLE_COMPACT_MIN_TOKENS,
	isSessionArchived,
	sessionIdleTimestamp,
	sessionTokenTotal,
} from "../src/idle";
import plugin from "../src/index";
import { setSetting as writeSetting } from "../src/settings";
import type { SnapshotResult } from "../src/snapshot";
import type {
	ContextEvent,
	ContextMessage,
	ModelInfo,
	ModelRef,
	PluginContext,
	PluginEvent,
	SessionInfo,
	StepTokens,
} from "../src/types";

const BASE = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const HIGH = 200_000;

const MODELS: ModelInfo[] = [
	{ id: "big", providerID: "acme", limit: { context: 1_000_000 } },
	{ id: "fast", providerID: "acme", limit: { context: 1_000_000 } },
];

const BIG: ModelRef = { providerID: "acme", id: "big" };
const FAST: ModelRef = { providerID: "acme", id: "fast" };
const DEEPSEEK: ModelRef = {
	providerID: "commandcode",
	id: "deepseek/deepseek-v4.1-flash",
};

interface FakeSession {
	id: string;
	parentID?: string;
	title?: string;
	agent?: string;
	model?: ModelRef;
	tokens?: StepTokens;
	time?: {
		idle?: number | string;
		archived?: boolean | number | string;
	};
}

interface Fix {
	options?: unknown;
	models?: ModelInfo[];
	sessions?: FakeSession[];
	rawSessionIds?: string[];
	compactError?: unknown;
	switchModelError?: unknown;
	noGet?: boolean;
	noSwitchModel?: boolean;
	/** Registers the RPC; its status events add session.get calls. */
	rpc?: boolean;
	getFailure?: (call: number, input: { sessionID: string }) => unknown;
	compactHandler?: (input: { sessionID: string }) => void | Promise<void>;
	switchModelHandler?: (input: {
		sessionID: string;
		model: ModelRef;
	}) => void | Promise<void>;
}

const flush = async (rounds = 60) => {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
};

const deferred = () => {
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

const sessionEvent = (
	type: string,
	sessionID: string,
	extra: Record<string, unknown> = {},
): PluginEvent => ({ type, data: { sessionID, ...extra } });

const stepEnded = (
	sessionID: string,
	tokens: unknown,
	created?: number,
): PluginEvent => ({
	type: "session.step.ended",
	data: { sessionID, tokens },
	...(created === undefined ? {} : { created }),
});

const highTokens = (over: Partial<StepTokens> = {}): StepTokens => ({
	input: 180_000,
	output: 20_000,
	...over,
});

const activeDisposers: Array<() => Promise<void>> = [];
const cleanups: Array<() => void> = [];

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date(BASE));
	const stateDir = mkdtempSync(join(tmpdir(), "context-watch-idle-"));
	const previousStateHome = process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME;
	process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME = stateDir;
	cleanups.push(() => {
		if (previousStateHome === undefined) {
			Reflect.deleteProperty(process.env, "OPENCODE_CONTEXT_WATCH_STATE_HOME");
		} else {
			process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME = previousStateHome;
		}
		rmSync(stateDir, { recursive: true, force: true });
	});
});

afterEach(async () => {
	for (const dispose of activeDisposers.splice(0).reverse()) {
		await dispose();
	}
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	jest.clearAllTimers();
	jest.useRealTimers();
});

function makeFake(fix: Fix = {}) {
	const records = new Map<string, FakeSession>();
	for (const session of fix.sessions ?? []) records.set(session.id, session);
	const storageData = new Map<string, unknown>();
	const storageCalls: Array<{ method: string; key: string }> = [];
	const listCalls: unknown[] = [];
	const hookNames: string[] = [];
	const calls = {
		compact: [] as Array<{ sessionID: string }>,
		prompt: [] as unknown[],
		synthetic: [] as unknown[],
		switchModel: [] as Array<{ sessionID: string; model: ModelRef }>,
		order: [] as string[],
		get: 0,
	};
	const queue: PluginEvent[] = [];
	let wake: (() => void) | undefined;
	let abortSignal: AbortSignal | undefined;
	let contextCallbacks: Array<(event: ContextEvent) => void | Promise<void>> =
		[];
	let disposals = 0;
	let compactError = fix.compactError;
	let switchModelError = fix.switchModelError;

	const storage = {
		get: async (key: string) => {
			storageCalls.push({ method: "get", key });
			return storageData.get(key);
		},
		set: async (key: string, value: unknown) => {
			storageCalls.push({ method: "set", key });
			storageData.set(key, value);
		},
		remove: async (key: string) => {
			storageCalls.push({ method: "remove", key });
			storageData.delete(key);
		},
	};

	const hookImpl = async (name: string, callback: unknown) => {
		hookNames.push(name);
		if (name === "context") {
			contextCallbacks = [
				...contextCallbacks,
				callback as (event: ContextEvent) => void | Promise<void>,
			];
		}
		return {
			dispose: () => {
				disposals++;
			},
		};
	};

	const get = async (input: { sessionID: string }) => {
		calls.get += 1;
		const failure = fix.getFailure?.(calls.get, input);
		if (failure !== undefined) throw failure;
		const record = records.get(input.sessionID);
		if (!record) return { data: undefined };
		if (fix.rawSessionIds?.includes(input.sessionID)) return record;
		return { data: record };
	};

	const session: PluginContext["session"] = {
		hook: hookImpl as PluginContext["session"]["hook"],
		list: async (input?: { cursor?: string }) => {
			listCalls.push(input);
			return { data: [...records.values()], cursor: {} };
		},
		...(!fix.noGet ? { get } : {}),
		...(!fix.noSwitchModel
			? {
					switchModel: async (input: {
						sessionID: string;
						model: ModelRef;
					}) => {
						calls.switchModel.push(input);
						calls.order.push(
							`switchModel:${input.model.providerID}/${input.model.id}`,
						);
						if (fix.switchModelHandler) await fix.switchModelHandler(input);
						if (switchModelError !== undefined) throw switchModelError;
						const record = records.get(input.sessionID);
						if (record) record.model = input.model;
					},
				}
			: {}),
		compact: async (input: { sessionID: string }) => {
			calls.compact.push(input);
			calls.order.push("compact");
			if (fix.compactHandler) await fix.compactHandler(input);
			if (compactError !== undefined) throw compactError;
		},
		synthetic: async (input: unknown) => {
			calls.synthetic.push(input);
			calls.order.push("synthetic");
		},
		prompt: async (input: unknown) => {
			calls.prompt.push(input);
			calls.order.push("prompt");
		},
	};

	const idleEvents: Array<{ sessionID: string; armed: boolean }> = [];
	const activityEvents: Array<{ sessionID?: string; kind?: string }> = [];
	let handlers: Record<string, (input: unknown) => Promise<unknown>> = {};

	const ctx: PluginContext = {
		options: fix.options,
		storage,
		...(fix.rpc && {
			rpc: {
				register: async (_contract, registered) => {
					handlers = registered as typeof handlers;
					return {
						events: {
							emit: async (type: string, data: unknown) => {
								if (type === "activityChanged") {
									activityEvents.push(
										data as { sessionID?: string; kind?: string },
									);
									return;
								}
								if (type !== "idleChanged") return;
								const event = data as {
									sessionID: string;
									idle: { armed: boolean };
								};
								idleEvents.push({
									sessionID: event.sessionID,
									armed: event.idle.armed,
								});
							},
						},
					};
				},
			},
		}),
		model: {
			list: async () => ({ data: fix.models ?? MODELS }),
		},
		session,
		event: {
			subscribe: async (options) => {
				abortSignal = options.signal;
				options.signal?.addEventListener("abort", () => {
					wake?.();
				});
				return (async function* () {
					for (;;) {
						while (queue.length > 0) yield queue.shift() as PluginEvent;
						await new Promise<void>((resolve) => {
							wake = resolve;
						});
						if (abortSignal?.aborted) return;
					}
				})();
			},
		},
	};

	const emit = async (event: PluginEvent) => {
		queue.push(event);
		wake?.();
		wake = undefined;
		await flush();
	};

	const context = async (sessionID: string) => {
		const callback = contextCallbacks.at(-1);
		const messages: ContextMessage[] = [];
		await callback?.({
			sessionID,
			model: { id: "big", providerID: "acme" },
			messages,
		});
		await flush();
		return messages;
	};

	const advance = async (ms: number) => {
		jest.advanceTimersByTime(ms);
		await flush();
	};

	return {
		ctx,
		records,
		calls,
		storageData,
		storageCalls,
		listCalls,
		hookNames,
		emit,
		context,
		advance,
		disposals: () => disposals,
		idleEvents,
		activityEvents,
		idleStatus: async (sessionID: string) =>
			handlers.idleStatus?.({ sessionID }),
		snapshot: async (): Promise<SnapshotResult> =>
			(await handlers.snapshot?.({})) as SnapshotResult,
		writeSetting: async (key: string, value: unknown) => {
			await handlers.setSetting?.({ key, value });
			await flush();
		},
		setOverride: async (sessionID: string, key: string, value: unknown) => {
			const result = await handlers.setSessionOverride?.({
				sessionID,
				key,
				value,
			});
			await flush();
			return result;
		},
		resetOverride: async (sessionID: string, key?: string) => {
			const result = key
				? await handlers.resetSessionOverride?.({ sessionID, key })
				: await handlers.resetSessionAllOverrides?.({ sessionID });
			await flush();
			return result;
		},
		aborted: () => abortSignal?.aborted === true,
		setCompactError: (error: unknown) => {
			compactError = error;
		},
		setSwitchModelError: (error: unknown) => {
			switchModelError = error;
		},
	};
}

const start = async (fix: Fix = {}) => {
	const fake = makeFake(fix);
	const cleanup = await plugin.setup(fake.ctx);
	await flush();
	let disposed = false;
	const dispose = async () => {
		if (disposed) return;
		disposed = true;
		await cleanup?.();
		await flush();
	};
	activeDisposers.push(dispose);
	return { ...fake, dispose };
};

const withRecord = (
	id: string,
	over: Partial<FakeSession> = {},
): FakeSession => ({
	id,
	model: BIG,
	tokens: highTokens(),
	time: {},
	...over,
});

const recordOf = (
	records: Map<string, FakeSession>,
	id: string,
): FakeSession => {
	const record = records.get(id);
	if (!record) throw new Error(`missing fake session ${id}`);
	return record;
};

const schedule = async (
	fake: {
		emit: (event: PluginEvent) => Promise<void>;
		context: (sessionID: string) => Promise<unknown>;
	},
	sessionID: string,
	tokens: unknown = highTokens(),
	eventType = "session.execution.succeeded",
) => {
	await fake.context(sessionID);
	await fake.emit(stepEnded(sessionID, tokens));
	await fake.emit(sessionEvent(eventType, sessionID));
};

const compactedIds = (fake: {
	calls: { compact: Array<{ sessionID: string }> };
}) => fake.calls.compact.map((call) => call.sessionID).sort();

describe("idle token and time helpers", () => {
	test("sessionTokenTotal sums input, output and cache but not reasoning", () => {
		expect(
			sessionTokenTotal({
				input: 100,
				output: 20,
				reasoning: 500,
				cache: { read: 30, write: 40 },
			}),
		).toBe(190);
		expect(IDLE_COMPACT_MIN_TOKENS).toBe(200_000);
		expect(sessionTokenTotal(undefined)).toBe(0);
		expect(sessionTokenTotal({} as StepTokens)).toBe(0);
		expect(
			sessionTokenTotal({
				input: Number.NaN,
				output: "nope" as unknown as number,
				reasoning: 999,
				cache: { read: null as unknown as number, write: 10 },
			}),
		).toBe(10);
	});

	test("live epoch-millisecond idle and archived semantics", () => {
		const info = (time: SessionInfo["time"]): SessionInfo => ({ time });
		expect(isSessionArchived(info({ archived: true }))).toBe(true);
		expect(isSessionArchived(info({ archived: 0 }))).toBe(false);
		expect(isSessionArchived(info({ archived: 1_700_000_000_000 }))).toBe(true);
		expect(sessionIdleTimestamp(info({ idle: 1_700_000_000_000 }))).toBe(
			1_700_000_000_000,
		);
		expect(
			sessionIdleTimestamp(info({ idle: "2026-01-01T00:00:00.000Z" })),
		).toBe(BASE);
		expect(sessionIdleTimestamp(info({ idle: "not-a-date" }))).toBeUndefined();
	});
});

describe("idle auto-compaction", () => {
	test("startup does not sweep historical sessions, call session.list, or touch storage", async () => {
		const fake = await start({
			sessions: [
				withRecord("old-1", { time: { idle: BASE - 10 * MINUTE } }),
				withRecord("old-2", { time: { idle: BASE - 60 * MINUTE } }),
			],
		});
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		expect(fake.listCalls).toEqual([]);
		expect(fake.storageCalls).toEqual([]);
		expect(fake.calls.get).toBe(0);
	});

	test("session.idle does not arm and no experimental.idle hook is registered", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { time: { idle: BASE - MINUTE } })],
		});
		expect(fake.hookNames).toEqual(["experimental.step", "context"]);
		await fake.emit(stepEnded("s1", highTokens()));
		await fake.emit(sessionEvent("session.idle", "s1"));
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("execution terminal events schedule only sessions at or above 200k tokens", async () => {
		const fake = await start({
			sessions: [
				withRecord("high-succeeded"),
				withRecord("high-failed"),
				withRecord("high-interrupted"),
				withRecord("low-succeeded"),
				withRecord("missing-tokens"),
			],
		});
		await fake.emit(stepEnded("high-succeeded", highTokens()));
		await fake.emit(stepEnded("high-failed", highTokens()));
		await fake.emit(stepEnded("high-interrupted", highTokens()));
		await fake.emit(
			stepEnded("low-succeeded", { input: 180_000, output: 19_999 }),
		);
		await fake.emit({
			type: "session.step.ended",
			data: { sessionID: "missing-tokens" },
		});
		for (const id of [
			"high-succeeded",
			"high-failed",
			"high-interrupted",
			"low-succeeded",
			"missing-tokens",
		]) {
			await fake.context(id);
		}
		await fake.emit(
			sessionEvent("session.execution.succeeded", "high-succeeded"),
		);
		await fake.emit(sessionEvent("session.execution.failed", "high-failed"));
		await fake.emit(
			sessionEvent("session.execution.interrupted", "high-interrupted"),
		);
		await fake.emit(
			sessionEvent("session.execution.succeeded", "low-succeeded"),
		);
		await fake.emit(
			sessionEvent("session.execution.succeeded", "missing-tokens"),
		);
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual([
			"high-failed",
			"high-interrupted",
			"high-succeeded",
		]);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("context sum excludes reasoning and includes cache buckets at the 200k threshold", async () => {
		const fake = await start({
			sessions: [withRecord("reasoning-only"), withRecord("exact-cache")],
		});
		await fake.emit(
			stepEnded("reasoning-only", {
				input: 100_000,
				output: 20_000,
				reasoning: 100_000,
				cache: { read: 20_000, write: 10_000 },
			}),
		);
		await fake.emit(
			stepEnded("exact-cache", {
				input: 140_000,
				output: 20_000,
				reasoning: 0,
				cache: { read: 30_000, write: 10_000 },
			}),
		);
		await fake.context("reasoning-only");
		await fake.context("exact-cache");
		await fake.emit(
			sessionEvent("session.execution.succeeded", "reasoning-only"),
		);
		await fake.emit(sessionEvent("session.execution.succeeded", "exact-cache"));
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["exact-cache"]);
	});

	test("a step.ended while compacting is ignored and the next turn can schedule again", async () => {
		const fake = await start({ sessions: [withRecord("s1")] });
		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		await fake.emit(stepEnded("s1", highTokens()));
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([]);

		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("malformed and missing step payloads or tokens are safe", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({ sessions: [withRecord("s1")] });
			await fake.emit({ type: "session.step.ended" });
			await fake.emit({ type: "session.step.ended", data: null });
			await fake.emit({
				type: "session.step.ended",
				data: { sessionID: "s1" },
			});
			await fake.emit(stepEnded("s1", null));
			await fake.emit(stepEnded("s1", { input: "x", output: Number.NaN }));
			await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
			await fake.advance(10 * MINUTE);
			expect(fake.calls.compact).toEqual([]);
			expect(error).not.toHaveBeenCalled();

			await schedule(fake, "s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
		} finally {
			error.mockRestore();
		}
	});

	test("per-model override wins over the default timeout", async () => {
		const fake = await start({
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: { "acme/fast": 1 },
			},
			sessions: [
				withRecord("fast", { model: FAST }),
				withRecord("big", { model: BIG }),
			],
		});
		await schedule(fake, "fast");
		await schedule(fake, "big");
		await fake.advance(MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "fast" }]);
		await fake.advance(4 * MINUTE);
		expect(fake.calls.compact).toEqual([
			{ sessionID: "fast" },
			{ sessionID: "big" },
		]);
	});

	test("global 0 with a deepseek override 55 schedules only deepseek at 55 minutes", async () => {
		const fake = await start({
			options: {
				idleCompactMinutes: 0,
				idleCompactByModel: {
					"commandcode/deepseek/deepseek-v4.1-flash": 55,
				},
			},
			sessions: [
				withRecord("deep", { model: DEEPSEEK }),
				withRecord("other", { model: BIG }),
			],
		});
		await schedule(fake, "deep");
		await schedule(fake, "other");
		await fake.advance(54 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		await fake.advance(MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "deep" }]);
		await fake.advance(60 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "deep" }]);
	});

	test("0 disables the default and a per-model 0 disables only that model", async () => {
		const off = await start({
			options: { idleCompactMinutes: 0 },
			sessions: [withRecord("s1")],
		});
		await schedule(off, "s1");
		await off.advance(10 * MINUTE);
		expect(off.calls.compact).toEqual([]);
		await off.dispose();

		const overridden = await start({
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: { "acme/fast": 0 },
			},
			sessions: [
				withRecord("fast", { model: FAST }),
				withRecord("big", { model: BIG }),
			],
		});
		await schedule(overridden, "fast");
		await schedule(overridden, "big");
		await overridden.advance(6 * MINUTE);
		expect(overridden.calls.compact).toEqual([{ sessionID: "big" }]);
	});

	test("execution.started, inbox.enqueued, busy status, and context hook cancel pending timers", async () => {
		const sessions = [
			"exec-start",
			"inbox-enqueued",
			"status-busy",
			"status-retry",
			"context-hook",
			"control",
		];
		const fake = await start({
			sessions: sessions.map((id) => withRecord(id)),
		});
		for (const id of sessions) await schedule(fake, id);
		await fake.advance(2 * MINUTE);
		const activity: Array<[string, () => Promise<unknown>]> = [
			[
				"exec-start",
				() =>
					fake.emit(sessionEvent("session.execution.started", "exec-start")),
			],
			[
				"inbox-enqueued",
				() =>
					fake.emit(sessionEvent("session.inbox.enqueued", "inbox-enqueued")),
			],
			[
				"status-busy",
				() =>
					fake.emit(
						sessionEvent("session.status", "status-busy", {
							status: { type: "busy" },
						}),
					),
			],
			[
				"status-retry",
				() =>
					fake.emit(
						sessionEvent("session.status", "status-retry", {
							status: "retry",
						}),
					),
			],
			["context-hook", () => fake.context("context-hook")],
		];
		for (const [, trigger] of activity) await trigger();
		await fake.advance(3 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "control" }]);
	});

	test("subagent sessions are skipped by default for both parentID response shapes", async () => {
		const fake = await start({
			sessions: [
				withRecord("subagent-top", { parentID: "parent-1" }),
				withRecord("subagent-wrapped", { parentID: "parent-1" }),
				withRecord("normal"),
			],
			rawSessionIds: ["subagent-top"],
		});
		await schedule(fake, "subagent-top");
		await schedule(fake, "subagent-wrapped");
		await schedule(fake, "normal");
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["normal"]);
	});

	test("idleCompactSubagents true permits subagent compaction", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 5, idleCompactSubagents: true },
			sessions: [withRecord("subagent", { parentID: "parent-1" })],
		});
		await schedule(fake, "subagent");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "subagent" }]);
	});

	test("a subagent timer is not armed while the gate is off and arms when the setting turns on", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 5, idleCompactSubagents: false },
			sessions: [withRecord("subagent", { parentID: "parent-1" })],
		});
		await schedule(fake, "subagent");
		expect(await fake.idleStatus("subagent")).toEqual({
			ok: true,
			idle: { armed: false, minTokens: 200_000 },
		});
		await fake.advance(2 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		await fake.writeSetting("idleCompactSubagents", true);
		expect(await fake.idleStatus("subagent")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 5,
				deadline: BASE + 5 * MINUTE,
			},
		});
		await fake.advance(3 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "subagent" }]);
	});

	test("timer fire skips missing, archived, or now-below-threshold sessions", async () => {
		const fake = await start({
			sessions: [
				withRecord("archived"),
				withRecord("lowered"),
				withRecord("live"),
			],
		});
		await schedule(fake, "missing");
		await schedule(fake, "archived");
		await schedule(fake, "lowered");
		await schedule(fake, "live");
		await fake.emit(stepEnded("lowered", { input: 100_000 }));
		recordOf(fake.records, "archived").time = { archived: 123 };
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["live"]);
	});

	test("a long step past the idle timeout compacts at the step boundary mid-turn", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 4 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.advance(4.5 * MINUTE);
		await fake.emit(stepEnded("s1", highTokens()));
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("a step boundary anchors to the step's request after a later request resets the latest one", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 4 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.advance(4.2 * MINUTE);
		await fake.context("s1");
		await fake.emit(stepEnded("s1", highTokens(), BASE + 4.1 * MINUTE));
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls.synthetic).toEqual([]);
	});

	test("a step created before its requests falls back to the latest request time", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 4 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.advance(4.2 * MINUTE);
		await fake.context("s1");
		await fake.emit(stepEnded("s1", highTokens(), BASE - 10_000));
		expect(fake.calls.compact).toEqual([]);
		expect(fake.calls.synthetic).toEqual([]);
	});

	test("a step before the idle timeout keeps the turn-end timer", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 4 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.advance(2 * MINUTE);
		const getsBefore = fake.calls.get;
		const listsBefore = fake.listCalls.length;
		await fake.emit(stepEnded("s1", highTokens()));
		expect(fake.calls.compact).toEqual([]);
		expect(fake.calls.get).toBe(getsBefore);
		expect(fake.listCalls.length).toBe(listsBefore);
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.advance(2 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("a step past the cache lifetime does not compact even when idle is due", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 4 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.advance(6 * MINUTE);
		await fake.emit(stepEnded("s1", highTokens()));
		expect(fake.calls.compact).toEqual([]);
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("a subagent step boundary obeys idleCompactSubagents", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 4, idleCompactSubagents: false },
			sessions: [withRecord("sub", { parentID: "parent-1" })],
		});
		await fake.context("sub");
		await fake.advance(4.5 * MINUTE);
		await fake.emit(stepEnded("sub", highTokens()));
		expect(fake.calls.compact).toEqual([]);
		await fake.writeSetting("idleCompactSubagents", true);
		await fake.emit(stepEnded("sub", highTokens()));
		expect(fake.calls.compact).toEqual([{ sessionID: "sub" }]);
	});

	test("a step boundary skips idle compaction while a compaction is active", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 4 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.emit(stepEnded("s1", highTokens()));
		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		await fake.advance(4.5 * MINUTE);
		await fake.emit(stepEnded("s1", highTokens()));
		expect(fake.calls.compact).toEqual([]);
	});

	test("a failed mid-turn idle compaction does not retry on the next step", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { idleCompactMinutes: 4 },
				sessions: [withRecord("s1")],
				compactError: new Error("admission boom"),
			});
			await fake.context("s1");
			await fake.advance(4.5 * MINUTE);
			await fake.emit(stepEnded("s1", highTokens()));
			expect(fake.calls.compact).toHaveLength(1);

			await fake.advance(0.25 * MINUTE);
			await fake.emit(stepEnded("s1", highTokens()));
			expect(fake.calls.compact).toHaveLength(1);

			fake.setCompactError(undefined);
			await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
			await fake.context("s1");
			await fake.advance(4.5 * MINUTE);
			await fake.emit(stepEnded("s1", highTokens()));
			expect(fake.calls.compact).toHaveLength(2);
		} finally {
			error.mockRestore();
		}
	});

	test("a mid-turn idle compaction applies the compact model and posts no continuation", async () => {
		const fake = await start({
			options: { idleCompactMinutes: 4, compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG })],
		});
		await fake.context("s1");
		await fake.advance(4.5 * MINUTE);
		await fake.emit(stepEnded("s1", highTokens()));
		expect(fake.calls.switchModel).toEqual([{ sessionID: "s1", model: FAST }]);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		expect(recordOf(fake.records, "s1").model).toEqual(BIG);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("session deleted, compaction started, ended, and failed clear pending timers and context", async () => {
		const fake = await start({
			sessions: [
				withRecord("deleted"),
				withRecord("started"),
				withRecord("ended"),
				withRecord("failed"),
			],
		});
		await schedule(fake, "deleted");
		await schedule(fake, "started");
		await fake.emit(sessionEvent("session.deleted", "deleted"));
		await fake.emit(sessionEvent("session.compaction.started", "started"));
		await fake.emit(sessionEvent("session.execution.succeeded", "started"));

		await schedule(fake, "ended");
		await fake.emit(sessionEvent("session.compaction.ended", "ended"));
		await fake.emit(sessionEvent("session.execution.succeeded", "ended"));

		await schedule(fake, "failed");
		await fake.emit(sessionEvent("session.compaction.failed", "failed"));
		await fake.emit(sessionEvent("session.execution.succeeded", "failed"));

		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("a failed compaction does not retry until a new step and turn", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				compactError: new Error("admission boom"),
				sessions: [withRecord("s1")],
			});
			await schedule(fake, "s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toHaveLength(1);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("idle compaction failed")),
			).toBe(true);

			fake.setCompactError(undefined);
			await fake.advance(15 * MINUTE);
			await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
			await fake.advance(10 * MINUTE);
			expect(fake.calls.compact).toHaveLength(1);

			await schedule(fake, "s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toHaveLength(2);
			expect(fake.calls.synthetic).toEqual([]);
			expect(fake.calls.prompt).toEqual([]);
		} finally {
			error.mockRestore();
		}
	});

	test("a session.compaction.failed event clears context and does not retry until the next turn", async () => {
		const fake = await start({ sessions: [withRecord("s1")] });
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toHaveLength(1);
		await fake.emit(sessionEvent("session.compaction.failed", "s1"));
		await fake.advance(10 * MINUTE);
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toHaveLength(1);

		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toHaveLength(2);
	});

	test("compactModel switches, restores on ended and failed, and never posts a continuation", async () => {
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [
				withRecord("ended", { model: BIG }),
				withRecord("failed", { model: BIG }),
			],
		});
		await schedule(fake, "ended");
		await schedule(fake, "failed");
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["ended", "failed"]);
		expect(fake.calls.switchModel).toEqual([
			{ sessionID: "ended", model: FAST },
			{ sessionID: "failed", model: FAST },
		]);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.ended", "ended"));
		expect(recordOf(fake.records, "ended").model).toEqual(BIG);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.failed", "failed"));
		expect(recordOf(fake.records, "failed").model).toEqual(BIG);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("an admission failure with compactModel restores the original model immediately", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const conflict = Object.assign(new Error("busy"), {
				_tag: "CompactionConflictError",
			});
			const fake = await start({
				options: { compactModel: FAST },
				compactError: conflict,
				sessions: [withRecord("s1", { model: BIG })],
			});
			await schedule(fake, "s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.switchModel).toEqual([
				{ sessionID: "s1", model: FAST },
				{ sessionID: "s1", model: BIG },
			]);
			expect(recordOf(fake.records, "s1").model).toEqual(BIG);
			expect(fake.calls.synthetic).toEqual([]);
			expect(fake.calls.prompt).toEqual([]);
			expect(fake.calls.order).toEqual([
				"switchModel:acme/fast",
				"compact",
				"switchModel:acme/big",
			]);
			fake.setCompactError(undefined);
			await fake.advance(10 * MINUTE);
			expect(fake.calls.compact).toHaveLength(1);
		} finally {
			error.mockRestore();
		}
	});

	test("a compact model switch failure logs, skips compaction, and waits for the next turn", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { compactModel: FAST },
				switchModelError: new Error("switch boom"),
				sessions: [withRecord("s1", { model: BIG })],
			});
			await schedule(fake, "s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.switchModel).toEqual([
				{ sessionID: "s1", model: FAST },
			]);
			expect(fake.calls.compact).toEqual([]);
			expect(fake.calls.synthetic).toEqual([]);
			expect(fake.calls.prompt).toEqual([]);
			expect(recordOf(fake.records, "s1").model).toEqual(BIG);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("switch failed")),
			).toBe(true);
			await fake.advance(10 * MINUTE);
			expect(fake.calls.switchModel).toHaveLength(1);
			expect(fake.calls.compact).toEqual([]);
		} finally {
			error.mockRestore();
		}
	});

	test("cleanup clears pending timers and state", async () => {
		const fake = await start({ sessions: [withRecord("s1")] });
		await schedule(fake, "s1");
		await fake.dispose();
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		expect(fake.storageCalls).toEqual([]);
		expect(fake.listCalls).toEqual([]);
		expect(fake.hookNames).toEqual(["experimental.step", "context"]);
	});

	test("cleanup during an in-flight switch restores the model and does not compact", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG })],
			switchModelHandler: async (input) => {
				if (input.model.id === FAST.id) {
					entered.resolve();
					await gate.promise;
				}
			},
		});
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		await fake.dispose();
		gate.resolve();
		await flush();
		expect(fake.calls.compact).toEqual([]);
		expect(fake.calls.switchModel).toEqual([
			{ sessionID: "s1", model: FAST },
			{ sessionID: "s1", model: BIG },
		]);
		expect(recordOf(fake.records, "s1").model).toEqual(BIG);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("cleanup during compact handles the pending override and never queues continue", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG })],
			compactHandler: async () => {
				entered.resolve();
				await gate.promise;
			},
		});
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		expect(fake.calls.compact).toHaveLength(1);
		expect(fake.calls.switchModel).toEqual([{ sessionID: "s1", model: FAST }]);
		await fake.dispose();
		expect(fake.calls.switchModel).toEqual([
			{ sessionID: "s1", model: FAST },
			{ sessionID: "s1", model: BIG },
		]);
		expect(recordOf(fake.records, "s1").model).toEqual(BIG);
		gate.resolve();
		await flush();
		expect(fake.calls.switchModel).toHaveLength(2);
		expect(fake.calls.compact).toHaveLength(1);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("ended racing ahead of compact admission still restores once", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG })],
			compactHandler: async () => {
				entered.resolve();
				await gate.promise;
			},
		});
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		expect(fake.calls.compact).toHaveLength(1);
		expect(fake.calls.switchModel).toEqual([{ sessionID: "s1", model: FAST }]);
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		expect(recordOf(fake.records, "s1").model).toEqual(BIG);
		expect(fake.calls.switchModel).toEqual([
			{ sessionID: "s1", model: FAST },
			{ sessionID: "s1", model: BIG },
		]);
		gate.resolve();
		await flush();
		expect(fake.calls.switchModel).toHaveLength(2);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		expect(fake.calls.switchModel).toHaveLength(2);
	});

	test("compactSubagents true does not enable idle compaction of subagents", async () => {
		const fake = await start({
			options: {
				idleCompactMinutes: 5,
				compactSubagents: true,
				idleCompactSubagents: false,
			},
			sessions: [withRecord("subagent", { parentID: "parent-1" })],
		});
		await schedule(fake, "subagent");
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("a throwing session.get at execution end with per-model overrides skips until recovery", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			let failNext = true;
			const fake = await start({
				options: {
					idleCompactMinutes: 5,
					idleCompactByModel: {
						"commandcode/deepseek/deepseek-v4.1-flash": 55,
					},
				},
				sessions: [withRecord("s1", { model: DEEPSEEK })],
				getFailure: () => (failNext ? new Error("get boom") : undefined),
			});
			await schedule(fake, "s1");
			failNext = false;
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toEqual([]);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("idle session lookup failed")),
			).toBe(true);

			await fake.context("s1");
			await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
			await fake.advance(54 * MINUTE);
			expect(fake.calls.compact).toEqual([]);
			await fake.advance(MINUTE);
			expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
		} finally {
			error.mockRestore();
		}
	});

	test("a missing session model at execution end with per-model overrides skips until recovery", async () => {
		const fake = await start({
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: {
					"commandcode/deepseek/deepseek-v4.1-flash": 55,
				},
			},
			sessions: [withRecord("s1", { model: undefined })],
		});
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([]);

		recordOf(fake.records, "s1").model = DEEPSEEK;
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		await fake.advance(50 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("empty idleCompactByModel uses the global timeout independent of model lookup", async () => {
		let failGet = true;
		const fake = await start({
			options: { idleCompactMinutes: 5, idleCompactByModel: {} },
			sessions: [withRecord("s1", { model: undefined })],
			getFailure: () => (failGet ? new Error("get boom") : undefined),
		});
		// The turn-end lookup for the model's cache TTL fails; the timer still arms.
		const error = spyOn(console, "error").mockImplementation(() => {});
		await schedule(fake, "s1");
		error.mockRestore();
		failGet = false;
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("a fire-time session.get failure with per-model overrides skips and reschedules next turn", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			let failAtFire = false;
			const fake = await start({
				options: {
					idleCompactMinutes: 5,
					idleCompactByModel: {
						"commandcode/deepseek/deepseek-v4.1-flash": 55,
					},
				},
				sessions: [withRecord("s1", { model: DEEPSEEK })],
				getFailure: () => (failAtFire ? new Error("fire get boom") : undefined),
			});
			await schedule(fake, "s1");
			failAtFire = true;
			await fake.advance(55 * MINUTE);
			expect(fake.calls.compact).toEqual([]);
			failAtFire = false;

			await fake.context("s1");
			await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
			await fake.advance(55 * MINUTE);
			expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
		} finally {
			error.mockRestore();
		}
	});

	test("a fire-time session without a resolvable model skips the global fallback", async () => {
		const fake = await start({
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: {
					"commandcode/deepseek/deepseek-v4.1-flash": 55,
				},
			},
			sessions: [withRecord("s1", { model: DEEPSEEK })],
		});
		await schedule(fake, "s1");
		recordOf(fake.records, "s1").model = undefined;
		await fake.advance(55 * MINUTE);
		expect(fake.calls.compact).toEqual([]);

		recordOf(fake.records, "s1").model = DEEPSEEK;
		await fake.context("s1");
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.advance(55 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("a fire-time effective timeout longer than elapsed defers instead of compacting early", async () => {
		const fake = await start({
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: {
					"commandcode/deepseek/deepseek-v4.1-flash": 55,
				},
			},
			sessions: [withRecord("s1", { model: BIG })],
		});
		await schedule(fake, "s1");
		recordOf(fake.records, "s1").model = DEEPSEEK;
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		await fake.advance(49 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		await fake.advance(MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("compaction.failed racing ahead of idle admission restores once and leaves no pending or retry", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG })],
			compactHandler: async () => {
				entered.resolve();
				await gate.promise;
			},
		});
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		expect(fake.calls.compact).toHaveLength(1);
		expect(fake.calls.switchModel).toEqual([{ sessionID: "s1", model: FAST }]);
		await fake.emit(sessionEvent("session.compaction.failed", "s1"));
		expect(recordOf(fake.records, "s1").model).toEqual(BIG);
		expect(fake.calls.switchModel).toEqual([
			{ sessionID: "s1", model: FAST },
			{ sessionID: "s1", model: BIG },
		]);
		gate.resolve();
		await flush();
		expect(fake.calls.switchModel).toHaveLength(2);
		expect(fake.calls.synthetic).toEqual([]);
		expect(fake.calls.prompt).toEqual([]);
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toHaveLength(1);

		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toHaveLength(2);
	});
});

describe("idle status for countdown views", () => {
	const OFF = { armed: false, minTokens: IDLE_COMPACT_MIN_TOKENS };

	test("reports the time left while armed and announces arm and cancel", async () => {
		const fake = await start({ rpc: true, sessions: [withRecord("s1")] });
		expect(await fake.idleStatus("s1")).toEqual({ ok: true, idle: OFF });
		await schedule(fake, "s1");
		await fake.advance(2 * MINUTE);
		expect(await fake.idleStatus("s1")).toEqual({
			ok: true,
			idle: {
				armed: true,
				minTokens: IDLE_COMPACT_MIN_TOKENS,
				minutes: 4,
				deadline: BASE + 4 * MINUTE,
				remainingMs: 2 * MINUTE,
			},
		});
		await fake.emit(sessionEvent("session.execution.started", "s1"));
		expect(await fake.idleStatus("s1")).toEqual({ ok: true, idle: OFF });
		expect(fake.idleEvents).toEqual([
			{ sessionID: "s1", armed: true },
			{ sessionID: "s1", armed: false },
		]);
	});

	test("disarms when the timer fires", async () => {
		const fake = await start({ rpc: true, sessions: [withRecord("s1")] });
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		expect(await fake.idleStatus("s1")).toEqual({ ok: true, idle: OFF });
		expect(fake.idleEvents.at(-1)).toEqual({ sessionID: "s1", armed: false });
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("moves the deadline when a longer timeout defers the fire", async () => {
		const fake = await start({ rpc: true, sessions: [withRecord("s1")] });
		await schedule(fake, "s1");
		writeSetting("idleCompactMinutes", 8);
		await fake.advance(5 * MINUTE);
		expect(await fake.idleStatus("s1")).toMatchObject({
			idle: { armed: true, minutes: 8, deadline: BASE + 8 * MINUTE },
		});
	});

	test("turning idle compaction off disarms armed timers at once", async () => {
		const fake = await start({
			rpc: true,
			sessions: [withRecord("s1"), withRecord("s2", { model: FAST })],
		});
		await schedule(fake, "s1");
		await schedule(fake, "s2");
		await fake.writeSetting("idleCompactByModel", { "acme/fast": 0 });
		expect(await fake.idleStatus("s1")).toMatchObject({
			idle: { armed: true },
		});
		expect(await fake.idleStatus("s2")).toEqual({ ok: true, idle: OFF });
		await fake.writeSetting("idleCompactByModel", {});
		await fake.writeSetting("idleCompactMinutes", 0);
		expect(await fake.idleStatus("s1")).toEqual({ ok: true, idle: OFF });
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("a reload announces that armed timers are gone", async () => {
		const fake = await start({ rpc: true, sessions: [withRecord("s1")] });
		await schedule(fake, "s1");
		await fake.dispose();
		expect(fake.idleEvents.at(-1)).toEqual({ sessionID: "s1", armed: false });
	});

	test("rejects an empty session ID", async () => {
		const fake = await start({ rpc: true });
		expect(await fake.idleStatus("")).toEqual({ ok: false });
	});
});

describe("idle compaction minimum token setting", () => {
	test("a lowered minTokens arms and compacts a session below the default 200k floor", async () => {
		const fake = await start({
			options: { idleCompactMinTokens: 1_000 },
			sessions: [withRecord("low")],
		});
		await schedule(fake, "low", { input: 1_000 });
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["low"]);
	});

	test("a below-200k session does not arm under the default floor", async () => {
		const fake = await start({
			rpc: true,
			sessions: [withRecord("low")],
		});
		await schedule(fake, "low", { input: 199_999 });
		expect(await fake.idleStatus("low")).toEqual({
			ok: true,
			idle: { armed: false, minTokens: 200_000 },
		});
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("lowering minTokens before turn end lets a below-200k session arm", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 10 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.emit(stepEnded("s1", { input: 1_000 }));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(await fake.idleStatus("s1")).toEqual({
			ok: true,
			idle: { armed: false, minTokens: 200_000 },
		});
		await fake.writeSetting("idleCompactMinTokens", 1_000);
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(await fake.idleStatus("s1")).toMatchObject({
			ok: true,
			idle: { armed: true, minTokens: 1_000 },
		});
		await fake.advance(10 * MINUTE);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("lowering minTokens does not arm an already-ended session until the next turn end", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 10 },
			sessions: [withRecord("s1")],
		});
		await fake.context("s1");
		await fake.emit(stepEnded("s1", { input: 1_000 }));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.writeSetting("idleCompactMinTokens", 1_000);
		expect(await fake.idleStatus("s1")).toEqual({
			ok: true,
			idle: { armed: false, minTokens: 1_000 },
		});
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);

		await fake.context("s1");
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(await fake.idleStatus("s1")).toMatchObject({
			ok: true,
			idle: { armed: true, minTokens: 1_000 },
		});
		await fake.advance(10 * MINUTE);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("idleStatus minTokens reflects the configured value armed and unarmed", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinTokens: 1_000 },
			sessions: [withRecord("s1")],
		});
		expect(await fake.idleStatus("s1")).toEqual({
			ok: true,
			idle: { armed: false, minTokens: 1_000 },
		});
		await schedule(fake, "s1", { input: 1_000 });
		expect(await fake.idleStatus("s1")).toMatchObject({
			ok: true,
			idle: { armed: true, minTokens: 1_000 },
		});
		await fake.writeSetting("idleCompactMinTokens", 500_000);
		expect(await fake.idleStatus("s1")).toEqual({
			ok: true,
			idle: { armed: false, minTokens: 500_000 },
		});
	});

	test("raising minTokens live cancels timers below the new floor and keeps qualifying deadlines", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 10, idleCompactMinTokens: 1_000 },
			sessions: [withRecord("low"), withRecord("high")],
		});
		await schedule(fake, "low", { input: 1_000 });
		await schedule(fake, "high", highTokens());
		await fake.advance(2 * MINUTE);
		await fake.writeSetting("idleCompactMinTokens", 5_000);
		expect(await fake.idleStatus("low")).toEqual({
			ok: true,
			idle: { armed: false, minTokens: 5_000 },
		});
		expect(await fake.idleStatus("high")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minTokens: 5_000,
				minutes: 10,
				deadline: BASE + 10 * MINUTE,
			},
		});
		await fake.advance(8 * MINUTE);
		expect(compactedIds(fake)).toEqual(["high"]);
	});
});

describe("live settings changes re-evaluate armed timers", () => {
	const OFF = { armed: false, minTokens: IDLE_COMPACT_MIN_TOKENS };

	test("shortening the timeout moves the deadline in and fires at the new time", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 55 },
			sessions: [withRecord("s1")],
		});
		await schedule(fake, "s1");
		await fake.advance(2 * MINUTE);
		await fake.writeSetting("idleCompactMinutes", 10);
		expect(await fake.idleStatus("s1")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 10,
				deadline: BASE + 10 * MINUTE,
				remainingMs: 8 * MINUTE,
			},
		});
		expect(fake.idleEvents.at(-1)).toEqual({ sessionID: "s1", armed: true });
		await fake.advance(8 * MINUTE - 1);
		expect(fake.calls.compact).toEqual([]);
		await fake.advance(1);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("raising the timeout moves the deadline from the original request and updates status at once", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 10 },
			sessions: [withRecord("s1")],
		});
		await schedule(fake, "s1");
		await fake.advance(2 * MINUTE);
		await fake.writeSetting("idleCompactMinutes", 55);
		expect(await fake.idleStatus("s1")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 55,
				deadline: BASE + 55 * MINUTE,
				remainingMs: 53 * MINUTE,
			},
		});
		await fake.advance(52 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		await fake.advance(MINUTE);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("changing a per-model override re-evaluates only the matching armed timer", async () => {
		const fake = await start({
			rpc: true,
			options: {
				idleCompactMinutes: 10,
				idleCompactByModel: { "acme/fast": 5 },
			},
			sessions: [
				withRecord("fast", { model: FAST }),
				withRecord("big", { model: BIG }),
			],
		});
		await schedule(fake, "fast");
		await schedule(fake, "big");
		await fake.advance(MINUTE);
		await fake.writeSetting("idleCompactByModel", { "acme/fast": 20 });
		expect(await fake.idleStatus("fast")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 20,
				deadline: BASE + 20 * MINUTE,
				remainingMs: 19 * MINUTE,
			},
		});
		expect(await fake.idleStatus("big")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 10,
				deadline: BASE + 10 * MINUTE,
				remainingMs: 9 * MINUTE,
			},
		});
		await fake.advance(9 * MINUTE);
		expect(compactedIds(fake)).toEqual(["big"]);
		await fake.advance(10 * MINUTE);
		expect(compactedIds(fake)).toEqual(["big", "fast"]);
	});

	test("setting the timeout to 0 cancels the armed timer at once", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 10 },
			sessions: [withRecord("s1")],
		});
		await schedule(fake, "s1");
		await fake.advance(2 * MINUTE);
		await fake.writeSetting("idleCompactMinutes", 0);
		expect(await fake.idleStatus("s1")).toEqual({ ok: true, idle: OFF });
		expect(fake.idleEvents.at(-1)).toEqual({ sessionID: "s1", armed: false });
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("a session override turning on idleCompactSubagents arms an already-idle subagent", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 5, idleCompactSubagents: false },
			sessions: [
				withRecord("parent-a"),
				withRecord("parent-b"),
				withRecord("child-a", { parentID: "parent-a" }),
				withRecord("child-b", { parentID: "parent-b" }),
			],
		});
		await schedule(fake, "child-a");
		await schedule(fake, "child-b");
		await fake.advance(2 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		expect(
			await fake.setOverride("parent-a", "idleCompactSubagents", true),
		).toEqual({ ok: true });
		expect(await fake.idleStatus("child-a")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 5,
				deadline: BASE + 5 * MINUTE,
				remainingMs: 3 * MINUTE,
			},
		});
		expect(await fake.idleStatus("child-b")).toEqual({
			ok: true,
			idle: OFF,
		});
		await fake.advance(3 * MINUTE);
		expect(compactedIds(fake)).toEqual(["child-a"]);
	});

	test("turning the gate on while the timeout is 0 keeps a subagent deferred until the timeout rises", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 0, idleCompactSubagents: false },
			sessions: [withRecord("sub", { parentID: "parent" })],
		});
		await schedule(fake, "sub");
		await fake.writeSetting("idleCompactSubagents", true);
		expect(await fake.idleStatus("sub")).toEqual({ ok: true, idle: OFF });
		await fake.writeSetting("idleCompactMinutes", 5);
		expect(await fake.idleStatus("sub")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 5,
				deadline: BASE + 5 * MINUTE,
			},
		});
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["sub"]);
	});

	test("a session override idleCompactMinutes of 0 cancels only that session's timer", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 10 },
			sessions: [withRecord("s1"), withRecord("s2")],
		});
		await schedule(fake, "s1");
		await schedule(fake, "s2");
		await fake.advance(2 * MINUTE);
		expect(await fake.setOverride("s1", "idleCompactMinutes", 0)).toEqual({
			ok: true,
		});
		expect(await fake.idleStatus("s1")).toEqual({ ok: true, idle: OFF });
		expect(await fake.idleStatus("s2")).toMatchObject({
			ok: true,
			idle: { armed: true, minutes: 10 },
		});
		await fake.advance(8 * MINUTE);
		expect(compactedIds(fake)).toEqual(["s2"]);
	});

	test("resetting a session override lets the next turn arm from global settings", async () => {
		const fake = await start({
			rpc: true,
			options: { idleCompactMinutes: 10 },
			sessions: [withRecord("s1")],
		});
		await schedule(fake, "s1");
		await fake.advance(MINUTE);
		expect(await fake.setOverride("s1", "idleCompactMinutes", 0)).toEqual({
			ok: true,
		});
		expect(await fake.idleStatus("s1")).toEqual({ ok: true, idle: OFF });
		expect(await fake.resetOverride("s1", "idleCompactMinutes")).toEqual({
			ok: true,
		});
		await fake.context("s1");
		await fake.emit(stepEnded("s1", highTokens()));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		expect(await fake.idleStatus("s1")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 10,
				deadline: BASE + 11 * MINUTE,
			},
		});
		await fake.advance(10 * MINUTE);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("an unresolvable model with a per-model map leaves the armed timer unchanged", async () => {
		const fake = await start({
			rpc: true,
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: {
					"commandcode/deepseek/deepseek-v4.1-flash": 55,
				},
			},
			sessions: [withRecord("s1", { model: DEEPSEEK })],
		});
		await schedule(fake, "s1");
		recordOf(fake.records, "s1").model = undefined;
		await fake.writeSetting("idleCompactMinutes", 30);
		expect(await fake.idleStatus("s1")).toMatchObject({
			ok: true,
			idle: {
				armed: true,
				minutes: 55,
				deadline: BASE + 55 * MINUTE,
			},
		});
	});
});

describe("idle timer follows the prompt cache like session warming", () => {
	const withTTL = (ttl: string): ModelInfo[] => [
		{
			id: "big",
			providerID: "acme",
			limit: { context: 1_000_000 },
			settings: { cache: { ttl } },
		},
	];
	/** A turn whose last request was sent `elapsed` before it ended. */
	const turn = async (
		fake: Awaited<ReturnType<typeof start>>,
		elapsed: number,
		sessionID = "s1",
	) => {
		await fake.context(sessionID);
		// Advancing by 0 still moves bun's fake clock 1 ms.
		if (elapsed > 0) await fake.advance(elapsed);
		await fake.emit(stepEnded(sessionID, highTokens()));
		await fake.emit(sessionEvent("session.execution.succeeded", sessionID));
	};
	const armed = async (fix: Fix = {}) =>
		start({ rpc: true, sessions: [withRecord("s1")], ...fix });
	const deadline = async (fake: Awaited<ReturnType<typeof start>>) => {
		const status = (await fake.idleStatus("s1")) as {
			idle: { deadline?: number };
		};
		return status.idle.deadline;
	};

	test("counts from when the request was sent, not from the turn end", async () => {
		const fake = await armed({ options: { idleCompactMinutes: 5 } });
		await turn(fake, 3 * MINUTE);
		expect(await deadline(fake)).toBe(BASE + 5 * MINUTE);
		await fake.advance(2 * MINUTE);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("each new request restarts the interval", async () => {
		const fake = await armed();
		await fake.context("s1");
		await fake.advance(3 * MINUTE);
		await turn(fake, MINUTE);
		expect(await deadline(fake)).toBe(BASE + 7 * MINUTE);
	});

	test.each([
		["1h", 54 * MINUTE],
		["5m", 4.5 * MINUTE],
		["90s", 81_000],
		["not-a-ttl", 4 * MINUTE],
	])("auto with cache.ttl %s waits %i ms", async (ttl, wait) => {
		const fake = await armed({ models: withTTL(ttl) });
		await turn(fake, 0);
		expect(await deadline(fake)).toBe(BASE + wait);
		await fake.advance(wait - 1);
		expect(compactedIds(fake)).toEqual([]);
		await fake.advance(1);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("an explicit number wins over the model's cache.ttl", async () => {
		const fake = await armed({
			models: withTTL("1h"),
			options: {
				idleCompactMinutes: "auto",
				idleCompactByModel: { "acme/big": 10 },
			},
		});
		await turn(fake, 0);
		expect(await deadline(fake)).toBe(BASE + 10 * MINUTE);
	});

	test("a turn that ends past the due time but inside the cache lifetime compacts at once", async () => {
		const fake = await armed();
		await turn(fake, 4.5 * MINUTE);
		await fake.advance(0);
		expect(compactedIds(fake)).toEqual(["s1"]);
	});

	test("a turn that outlasts the cache lifetime does not compact", async () => {
		const fake = await armed();
		await turn(fake, 5 * MINUTE);
		await fake.advance(60 * MINUTE);
		expect(compactedIds(fake)).toEqual([]);
	});

	test("an interval longer than the model's cache.ttl still arms before it is due", async () => {
		const fake = await armed({
			models: withTTL("5m"),
			options: { idleCompactMinutes: 10 },
		});
		await turn(fake, 6 * MINUTE);
		expect(await deadline(fake)).toBe(BASE + 10 * MINUTE);
	});

	test("an unavailable model list falls back to the 4 minute interval", async () => {
		const fake = await armed();
		fake.ctx.model.list = async () => {
			throw new Error("list boom");
		};
		await turn(fake, 0);
		expect(await deadline(fake)).toBe(BASE + 4 * MINUTE);
	});

	test("an instance that never saw the request arms nothing", async () => {
		// Another location's instance receives the events but not the hook.
		const fake = await armed();
		await fake.emit(stepEnded("s1", highTokens()));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		await fake.advance(60 * MINUTE);
		expect(compactedIds(fake)).toEqual([]);
	});

	test("a running child session does not block compacting its parent", async () => {
		const fake = await start({
			sessions: [
				withRecord("parent"),
				withRecord("child", { parentID: "parent" }),
			],
		});
		await turn(fake, 0, "parent");
		await fake.context("child");
		await fake.emit(stepEnded("child", highTokens()));
		await fake.advance(4 * MINUTE);
		expect(compactedIds(fake)).toEqual(["parent"]);
	});
});

describe("snapshot idle and subagent state", () => {
	const find = (snapshot: SnapshotResult, sessionID: string) =>
		snapshot.sessions.find((session) => session.sessionID === sessionID);

	test("armed idle snapshot includes armedAt, lastRequestAt and countdown without changing idleStatus", async () => {
		const fake = await start({ rpc: true, sessions: [withRecord("s1")] });
		await schedule(fake, "s1");
		await fake.advance(2 * MINUTE);
		const snapshot = await fake.snapshot();
		expect(find(snapshot, "s1")?.idle).toEqual({
			armed: true,
			minTokens: 200_000,
			minutes: 4,
			armedAt: BASE,
			lastRequestAt: BASE,
			deadline: BASE + 4 * MINUTE,
			remainingMs: 2 * MINUTE,
		});
		expect(await fake.idleStatus("s1")).toEqual({
			ok: true,
			idle: {
				armed: true,
				minTokens: 200_000,
				minutes: 4,
				deadline: BASE + 4 * MINUTE,
				remainingMs: 2 * MINUTE,
			},
		});
	});

	test("unarmed idle snapshot includes minTokens and lastRequestAt only when seen", async () => {
		const fake = await start({ rpc: true, sessions: [withRecord("s1")] });
		await fake.emit(stepEnded("s1", { input: 100 }));
		expect(find(await fake.snapshot(), "s1")?.idle).toEqual({
			armed: false,
			minTokens: 200_000,
			reason: "Below the 200k minimum",
		});
		await fake.context("s1");
		expect(find(await fake.snapshot(), "s1")?.idle).toEqual({
			armed: false,
			minTokens: 200_000,
			lastRequestAt: BASE,
			reason: "Below the 200k minimum",
		});
	});

	test("running subagents list elapsed time and child idle state", async () => {
		const fake = await start({
			rpc: true,
			sessions: [
				withRecord("parent", { title: "Parent", agent: "build" }),
				withRecord("child", {
					parentID: "parent",
					title: "Explore",
					agent: "explore",
				}),
			],
		});
		await fake.context("parent");
		await fake.context("child");
		await fake.emit(sessionEvent("session.execution.started", "child"));
		await fake.advance(2 * MINUTE);
		const snapshot = await fake.snapshot();
		const parent = find(snapshot, "parent");
		const child = find(snapshot, "child");
		expect(parent?.subagents).toEqual([
			{
				sessionID: "child",
				title: "Explore",
				agent: "explore",
				startedAt: BASE,
				elapsedMs: 2 * MINUTE,
				idle: {
					armed: false,
					minTokens: 200_000,
					lastRequestAt: BASE,
					reason: "Off for subagents",
				},
			},
		]);
		expect(child).toMatchObject({
			parentID: "parent",
			isSubagent: true,
			state: "busy",
			title: "Explore",
			agent: "explore",
		});
	});

	test("compaction snapshot reports attemptPending and pendingModel during an idle attempt", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			rpc: true,
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG })],
			compactHandler: async () => {
				entered.resolve();
				await gate.promise;
			},
		});
		await schedule(fake, "s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		const during = find(await fake.snapshot(), "s1");
		expect(during?.compaction).toEqual({
			active: false,
			attemptPending: true,
			pendingModel: { original: BIG, compact: FAST },
		});
		gate.resolve();
		await flush();
		const after = find(await fake.snapshot(), "s1");
		expect(after?.compaction).toEqual({
			active: false,
			attemptPending: false,
			pendingModel: { original: BIG, compact: FAST },
		});
	});

	test("an instance that never saw the request snapshots an unarmed idle state", async () => {
		const fake = await start({ rpc: true, sessions: [withRecord("s1")] });
		await fake.emit(stepEnded("s1", highTokens()));
		await fake.emit(sessionEvent("session.execution.succeeded", "s1"));
		const s1 = find(await fake.snapshot(), "s1");
		expect(s1?.idle).toEqual({
			armed: false,
			minTokens: 200_000,
			reason: "No timer. The next turn can start one.",
		});
		expect(s1?.compaction).toEqual({ active: false, attemptPending: false });
		expect(s1?.context.tokens).toBe(200_000);
	});
});
