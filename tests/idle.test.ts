import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";

import {
	IDLE_RUNTIME_KEY,
	IDLE_WATERMARK_KEY,
	isSessionArchived,
	isSessionBusy,
	sessionIdleTimestamp,
} from "../src/idle";
import plugin from "../src/index";
import type {
	ContextEvent,
	ContextMessage,
	IdleEvent,
	ModelInfo,
	ModelRef,
	PluginContext,
	PluginEvent,
	SessionInfo,
	StepTokens,
} from "../src/types";

const BASE = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000;

const MODELS: ModelInfo[] = [
	{ id: "big", providerID: "acme", limit: { context: 100_000 } },
	{ id: "fast", providerID: "acme", limit: { context: 100_000 } },
];

const BIG: ModelRef = { providerID: "acme", id: "big" };
const FAST: ModelRef = { providerID: "acme", id: "fast" };

interface FakeSession {
	id: string;
	model?: ModelRef;
	tokens?: StepTokens;
	time?: {
		idle?: number | string;
		busy?: boolean | number | string;
		archived?: boolean | number | string;
	};
}

interface Fix {
	options?: unknown;
	models?: ModelInfo[];
	sessions?: FakeSession[];
	storageData?: Map<string, unknown>;
	noStorage?: boolean;
	storageGetFails?: boolean;
	storageSetFails?: boolean;
	idleHookFails?: boolean;
	compactError?: unknown;
	switchModelError?: unknown;
	pageSize?: number;
}

const flush = async (rounds = 40) => {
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

const activeDisposers: Array<() => Promise<void>> = [];

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date(BASE));
	delete (globalThis as { [IDLE_RUNTIME_KEY]?: unknown })[IDLE_RUNTIME_KEY];
});

afterEach(async () => {
	for (const dispose of activeDisposers.splice(0).reverse()) {
		await dispose();
	}
	delete (globalThis as { [IDLE_RUNTIME_KEY]?: unknown })[IDLE_RUNTIME_KEY];
	jest.clearAllTimers();
	jest.useRealTimers();
});

function makeFake(fix: Fix = {}) {
	const records = new Map<string, FakeSession>();
	for (const session of fix.sessions ?? []) records.set(session.id, session);
	const storageData = fix.storageData ?? new Map<string, unknown>();
	const storageCalls: Array<{ method: string; key: string }> = [];
	const calls = {
		compact: [] as unknown[],
		prompt: [] as unknown[],
		switchModel: [] as unknown[],
		order: [] as string[],
		get: 0,
	};
	const queue: PluginEvent[] = [];
	let wake: (() => void) | undefined;
	let abortSignal: AbortSignal | undefined;
	let contextCallbacks: Array<(event: ContextEvent) => void | Promise<void>> =
		[];
	let idleCallbacks: Array<(event: IdleEvent) => void | Promise<void>> = [];
	let disposals = 0;
	let compactError = fix.compactError;
	let compactHandler:
		| ((input: { sessionID: string }) => void | Promise<void>)
		| undefined;
	let switchModelHandler:
		| ((input: { sessionID: string; model: ModelRef }) => void | Promise<void>)
		| undefined;
	let storageSetHandler:
		| ((key: string, value: unknown) => void | Promise<void>)
		| undefined;

	const storage = fix.noStorage
		? undefined
		: {
				get: async (key: string) => {
					storageCalls.push({ method: "get", key });
					if (fix.storageGetFails) throw new Error("storage get boom");
					const value = storageData.get(key);
					return value === undefined
						? undefined
						: JSON.parse(JSON.stringify(value));
				},
				set: async (key: string, value: unknown) => {
					storageCalls.push({ method: "set", key });
					if (storageSetHandler) await storageSetHandler(key, value);
					if (fix.storageSetFails) throw new Error("storage set boom");
					storageData.set(key, JSON.parse(JSON.stringify(value)));
				},
				remove: async (key: string) => {
					storageCalls.push({ method: "remove", key });
					storageData.delete(key);
				},
			};

	const hookImpl = async (name: string, callback: unknown) => {
		if (name === "experimental.idle" && fix.idleHookFails) {
			throw new Error("idle hook boom");
		}
		if (name === "context") {
			contextCallbacks = [
				...contextCallbacks,
				callback as (event: ContextEvent) => void | Promise<void>,
			];
		} else if (name === "experimental.idle") {
			idleCallbacks = [
				...idleCallbacks,
				callback as (event: IdleEvent) => void | Promise<void>,
			];
		}
		return {
			dispose: () => {
				disposals++;
			},
		};
	};

	const session: PluginContext["session"] = {
		hook: hookImpl as PluginContext["session"]["hook"],
		get: async (input: { sessionID: string }) => {
			calls.get += 1;
			return { data: records.get(input.sessionID) };
		},
		list: async (input?: { cursor?: string }) => {
			const all = [...records.values()];
			const start = input?.cursor ? Number(input.cursor) : 0;
			const size =
				typeof fix.pageSize === "number" && fix.pageSize > 0
					? fix.pageSize
					: Math.max(1, all.length);
			const nextIndex = start + size;
			return {
				data: all.slice(start, nextIndex),
				cursor: {
					next: nextIndex < all.length ? String(nextIndex) : undefined,
				},
			};
		},
		switchModel: async (input: {
			sessionID: string;
			model: ModelRef;
		}) => {
			calls.switchModel.push(input);
			calls.order.push(
				`switchModel:${input.model.providerID}/${input.model.id}`,
			);
			if (switchModelHandler) await switchModelHandler(input);
			if (fix.switchModelError !== undefined) throw fix.switchModelError;
			const record = records.get(input.sessionID);
			if (record) record.model = input.model;
		},
		compact: async (input: { sessionID: string }) => {
			calls.compact.push(input);
			calls.order.push("compact");
			if (compactHandler) await compactHandler(input);
			if (compactError !== undefined) throw compactError;
		},
		prompt: async (input: unknown) => {
			calls.prompt.push(input);
			calls.order.push("prompt");
		},
	};

	const ctx: PluginContext = {
		options: fix.options,
		...(!storage ? {} : { storage }),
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

	const idle = async (sessionID: string) => {
		const callback = idleCallbacks.at(-1);
		if (callback) await callback({ sessionID });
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
		emit,
		idle,
		context,
		advance,
		disposals: () => disposals,
		aborted: () => abortSignal?.aborted === true,
		setCompactError: (error: unknown) => {
			compactError = error;
		},
		setCompactHandler: (
			handler: (input: { sessionID: string }) => void | Promise<void>,
		) => {
			compactHandler = handler;
		},
		setSwitchModelHandler: (
			handler: (input: {
				sessionID: string;
				model: ModelRef;
			}) => void | Promise<void>,
		) => {
			switchModelHandler = handler;
		},
		setStorageSetHandler: (
			handler: (key: string, value: unknown) => void | Promise<void>,
		) => {
			storageSetHandler = handler;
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
	tokens: { input: 1_000, output: 100 },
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

const compactedIds = (fake: {
	calls: { compact: unknown[] };
}): string[] =>
	fake.calls.compact
		.map((call) => (call as { sessionID: string }).sessionID)
		.sort();

describe("idle auto-compaction", () => {
	test("compacts once after the default idle timeout with no continue prompt", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { time: {} })],
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");

		await fake.advance(4 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		await fake.advance(MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("the experimental.idle hook and session.idle event arm idempotently", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { time: {} })],
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");
		await fake.advance(3 * MINUTE);
		await fake.emit(sessionEvent("session.idle", "s1"));
		await fake.advance(2 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("session.idle events arm when the experimental.idle hook is unavailable", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				sessions: [withRecord("s1", { time: {} })],
				idleHookFails: true,
			});
			recordOf(fake.records, "s1").time = { idle: Date.now() };
			await fake.emit(sessionEvent("session.idle", "s1"));
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("experimental.idle hook")),
			).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("activity cancels the pending timer for every activity source", async () => {
		const sessions = [
			"status-busy",
			"status-retry",
			"exec-start",
			"inbox-enqueued",
			"inbox-delivered",
			"step-started",
			"step-ended",
			"context-hook",
			"control",
		];
		const fake = await start({
			sessions: sessions.map((id) => withRecord(id, { time: {} })),
		});
		for (const id of sessions) {
			recordOf(fake.records, id).time = { idle: Date.now() };
			await fake.idle(id);
		}
		await fake.advance(2 * MINUTE);
		const activity: Array<[string, () => Promise<unknown>]> = [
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
				"inbox-delivered",
				() =>
					fake.emit(sessionEvent("session.inbox.delivered", "inbox-delivered")),
			],
			[
				"step-started",
				() => fake.emit(sessionEvent("session.step.started", "step-started")),
			],
			[
				"step-ended",
				() => fake.emit(sessionEvent("session.step.ended", "step-ended")),
			],
			["context-hook", () => fake.context("context-hook")],
		];
		for (const [id, trigger] of activity) {
			await trigger();
			// A real activity event is followed by the session no longer being idle.
			recordOf(fake.records, id).time = {};
		}

		await fake.advance(3 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "control" }]);
	});

	test("idle compaction is once per idle period and a new idle timestamp re-arms", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { time: {} })],
		});
		const firstIdle = Date.now();
		recordOf(fake.records, "s1").time = { idle: firstIdle };
		await fake.idle("s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toHaveLength(1);

		await fake.emit(sessionEvent("session.idle", "s1"));
		await fake.idle("s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toHaveLength(1);

		await fake.emit(sessionEvent("session.step.started", "s1"));
		const secondIdle = Date.now();
		recordOf(fake.records, "s1").time = { idle: secondIdle };
		await fake.emit(sessionEvent("session.idle", "s1"));
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toHaveLength(2);
	});

	test("per-model override wins over the default timeout", async () => {
		const fake = await start({
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: { "acme/fast": 1 },
			},
			sessions: [
				withRecord("fast", { model: FAST, time: {} }),
				withRecord("big", { model: BIG, time: {} }),
			],
		});
		for (const id of ["fast", "big"]) {
			recordOf(fake.records, id).time = { idle: Date.now() };
			await fake.idle(id);
		}
		await fake.advance(MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "fast" }]);
		await fake.advance(4 * MINUTE);
		expect(fake.calls.compact).toEqual([
			{ sessionID: "fast" },
			{ sessionID: "big" },
		]);
	});

	test("0 disables the default and a per-model 0 disables only that model", async () => {
		const off = await start({
			options: { idleCompactMinutes: 0 },
			sessions: [withRecord("s1", { time: {} })],
		});
		recordOf(off.records, "s1").time = { idle: Date.now() };
		await off.idle("s1");
		await off.advance(10 * MINUTE);
		expect(off.calls.compact).toEqual([]);
		await off.dispose();

		const overridden = await start({
			options: {
				idleCompactMinutes: 5,
				idleCompactByModel: { "acme/fast": 0 },
			},
			sessions: [
				withRecord("fast", { model: FAST, time: {} }),
				withRecord("big", { model: BIG, time: {} }),
			],
		});
		for (const id of ["fast", "big"]) {
			recordOf(overridden.records, id).time = { idle: Date.now() };
			await overridden.idle(id);
		}
		await overridden.advance(6 * MINUTE);
		expect(overridden.calls.compact).toEqual([{ sessionID: "big" }]);
	});

	test("reload sweep re-arms from time.idle, fires elapsed sessions, paginates, and skips watermarked ones", async () => {
		const watermarkStamp = BASE - 10 * MINUTE;
		const storageData = new Map<string, unknown>([
			[IDLE_WATERMARK_KEY, { s3: watermarkStamp }],
		]);
		const fake = await start({
			storageData,
			pageSize: 1,
			sessions: [
				withRecord("s1", { time: { idle: BASE - 4 * MINUTE } }),
				withRecord("s2", { time: { idle: BASE - 6 * MINUTE } }),
				withRecord("s3", { time: { idle: watermarkStamp } }),
			],
		});
		// Elapsed sessions compact during the startup sweep.
		expect(fake.calls.compact).toEqual([{ sessionID: "s2" }]);
		// Watermarked s3 is skipped even though its idle timestamp is old.
		await fake.advance(59_000);
		expect(fake.calls.compact).toEqual([{ sessionID: "s2" }]);
		await fake.advance(1_000);
		expect(fake.calls.compact).toEqual([
			{ sessionID: "s2" },
			{ sessionID: "s1" },
		]);
		await fake.advance(10 * MINUTE);
		expect(
			fake.calls.compact.some(
				(c) => (c as { sessionID: string }).sessionID === "s3",
			),
		).toBe(false);
	});

	test("a persisted watermark prevents a duplicate compaction across reload", async () => {
		const storageData = new Map<string, unknown>();
		const first = await start({
			storageData,
			sessions: [withRecord("s1", { time: {} })],
		});
		const stamp = Date.now();
		recordOf(first.records, "s1").time = { idle: stamp };
		await first.idle("s1");
		await first.advance(5 * MINUTE);
		expect(first.calls.compact).toHaveLength(1);
		expect(storageData.get(IDLE_WATERMARK_KEY)).toEqual({ s1: stamp });
		await first.dispose();

		const second = await start({
			storageData,
			sessions: [withRecord("s1", { time: { idle: stamp } })],
		});
		await second.advance(10 * MINUTE);
		expect(second.calls.compact).toEqual([]);
		await second.emit(sessionEvent("session.idle", "s1"));
		await second.advance(5 * MINUTE);
		expect(second.calls.compact).toEqual([]);
	});

	test("skips empty sessions and busy or archived sessions at fire time", async () => {
		const fake = await start({
			sessions: [
				withRecord("missing", { tokens: undefined, time: {} }),
				withRecord("zero", { tokens: { input: 0, output: 0 }, time: {} }),
				withRecord("busy", { time: {} }),
				withRecord("archived", { time: {} }),
				withRecord("live", { time: {} }),
			],
		});
		for (const id of ["missing", "zero", "busy", "archived", "live"]) {
			recordOf(fake.records, id).time = { idle: Date.now() };
			await fake.idle(id);
		}
		recordOf(fake.records, "busy").time = {
			idle: recordOf(fake.records, "busy").time?.idle,
			busy: true,
		};
		recordOf(fake.records, "archived").time = {
			idle: recordOf(fake.records, "archived").time?.idle,
			archived: 123,
		};
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "live" }]);
	});

	test("skips a session already compacting and covers its idle period with a watermark", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { time: {} })],
		});
		const stamp = Date.now();
		recordOf(fake.records, "s1").time = { idle: stamp };
		await fake.idle("s1");
		await fake.advance(3 * MINUTE);
		await fake.emit(sessionEvent("session.compaction.started", "s1"));
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		expect(fake.storageData.get(IDLE_WATERMARK_KEY)).toEqual({ s1: stamp });
	});

	test("a failed compaction logs once, waits for the next idle, and does not retry", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				compactError: new Error("admission boom"),
				sessions: [withRecord("s1", { time: {} })],
			});
			const stamp = Date.now();
			recordOf(fake.records, "s1").time = { idle: stamp };
			await fake.idle("s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toHaveLength(1);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("idle compaction failed")),
			).toBe(true);
			expect(fake.storageData.get(IDLE_WATERMARK_KEY)).toEqual({ s1: stamp });

			fake.setCompactError(undefined);
			await fake.advance(15 * MINUTE);
			expect(fake.calls.compact).toHaveLength(1);

			await fake.emit(sessionEvent("session.step.started", "s1"));
			const nextStamp = Date.now();
			recordOf(fake.records, "s1").time = { idle: nextStamp };
			await fake.emit(sessionEvent("session.idle", "s1"));
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toHaveLength(2);
		} finally {
			error.mockRestore();
		}
	});

	test("idle compaction with compactModel switches, restores on ended and failed, and never posts continue", async () => {
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [
				withRecord("ended", { model: BIG, time: {} }),
				withRecord("failed", { model: BIG, time: {} }),
			],
		});
		for (const id of ["ended", "failed"]) {
			recordOf(fake.records, id).time = { idle: Date.now() };
			await fake.idle(id);
		}
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([
			{ sessionID: "ended" },
			{ sessionID: "failed" },
		]);
		expect(fake.calls.switchModel).toEqual([
			{ sessionID: "ended", model: FAST },
			{ sessionID: "failed", model: FAST },
		]);
		expect(fake.calls.prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.ended", "ended"));
		expect(recordOf(fake.records, "ended").model).toEqual(BIG);
		expect(fake.calls.prompt).toEqual([]);

		await fake.emit(sessionEvent("session.compaction.failed", "failed"));
		expect(recordOf(fake.records, "failed").model).toEqual(BIG);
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
				sessions: [withRecord("s1", { model: BIG, time: {} })],
			});
			recordOf(fake.records, "s1").time = { idle: Date.now() };
			await fake.idle("s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.switchModel).toEqual([
				{ sessionID: "s1", model: FAST },
				{ sessionID: "s1", model: BIG },
			]);
			expect(recordOf(fake.records, "s1").model).toEqual(BIG);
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

	test("session deletion clears the timer and prunes the watermark", async () => {
		const fake = await start({
			sessions: [
				withRecord("pending", { time: {} }),
				withRecord("done", { time: {} }),
			],
		});
		for (const id of ["pending", "done"]) {
			recordOf(fake.records, id).time = { idle: Date.now() };
			await fake.idle(id);
		}
		await fake.advance(2 * MINUTE);
		fake.records.delete("pending");
		await fake.emit(sessionEvent("session.deleted", "pending"));
		await fake.advance(3 * MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "done" }]);
		expect(fake.storageData.get(IDLE_WATERMARK_KEY)).toEqual({
			done: recordOf(fake.records, "done").time?.idle,
		});
		fake.records.delete("done");
		await fake.emit(sessionEvent("session.deleted", "done"));
		expect(fake.storageData.has(IDLE_WATERMARK_KEY)).toBe(false);
	});

	test("missing storage keeps watermarks in memory and logs once", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				noStorage: true,
				sessions: [withRecord("s1", { time: {} })],
			});
			const stamp = Date.now();
			recordOf(fake.records, "s1").time = { idle: stamp };
			await fake.idle("s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toHaveLength(1);
			await fake.emit(sessionEvent("session.idle", "s1"));
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toHaveLength(1);
			await fake.emit(sessionEvent("session.step.started", "s1"));
			recordOf(fake.records, "s1").time = { idle: Date.now() };
			await fake.emit(sessionEvent("session.idle", "s1"));
			await fake.advance(5 * MINUTE);
			expect(fake.calls.compact).toHaveLength(2);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.filter((message) => message.includes("watermark storage")),
			).toHaveLength(1);
		} finally {
			error.mockRestore();
		}
	});

	test("cleanup clears idle timers", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { time: {} })],
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");
		await fake.dispose();
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("live epoch-millisecond busy, idle, and archived semantics", () => {
		const info = (time: SessionInfo["time"]): SessionInfo => ({ time });
		expect(isSessionBusy(info({ idle: 2_000, busy: 1_000 }))).toBe(false);
		expect(isSessionBusy(info({ idle: 1_000, busy: 2_000 }))).toBe(true);
		expect(isSessionBusy(info({ busy: 2_000 }))).toBe(true);
		expect(isSessionBusy(info({ busy: 0 }))).toBe(false);
		expect(isSessionBusy(info({ busy: false }))).toBe(false);
		expect(isSessionBusy(info({ idle: 9_999, busy: true }))).toBe(true);
		expect(isSessionBusy(info({ idle: 2_000, busy: "false" }))).toBe(false);
		expect(isSessionBusy(info({ idle: 2_000, busy: "1000" }))).toBe(false);
		expect(isSessionBusy(info({ busy: "1700000000000" }))).toBe(true);
		expect(isSessionArchived(info({ archived: true }))).toBe(true);
		expect(isSessionArchived(info({ archived: 0 }))).toBe(false);
		expect(isSessionArchived(info({ archived: 1_700_000_000_000 }))).toBe(true);
		expect(sessionIdleTimestamp(info({ idle: 1_700_000_000_000 }))).toBe(
			1_700_000_000_000,
		);
		expect(sessionIdleTimestamp(info({ idle: "1700000000000" }))).toBe(
			1_700_000_000_000,
		);
		expect(
			sessionIdleTimestamp(info({ idle: "2026-01-01T00:00:00.000Z" })),
		).toBe(BASE);
		expect(sessionIdleTimestamp(info({ idle: "not-a-date" }))).toBeUndefined();
	});

	test("live epoch-ms time fields arm idle sessions and reject busy ones", async () => {
		const fake = await start({
			sessions: [
				withRecord("idle-ts", { time: {} }),
				withRecord("busy-ts", { time: {} }),
				withRecord("new-busy", { time: {} }),
				withRecord("bool-idle", { time: {} }),
				withRecord("bool-busy", { time: {} }),
				withRecord("early-busy", { time: {} }),
			],
		});
		recordOf(fake.records, "idle-ts").time = {
			idle: BASE,
			busy: BASE - 1_000,
		};
		recordOf(fake.records, "busy-ts").time = {
			idle: BASE - 1_000,
			busy: BASE,
		};
		recordOf(fake.records, "new-busy").time = { busy: BASE };
		recordOf(fake.records, "bool-idle").time = { idle: BASE, busy: false };
		recordOf(fake.records, "bool-busy").time = { idle: BASE, busy: true };
		recordOf(fake.records, "early-busy").time = {
			idle: BASE,
			busy: BASE - 1_000,
		};
		for (const id of [
			"idle-ts",
			"busy-ts",
			"new-busy",
			"bool-idle",
			"bool-busy",
			"early-busy",
		]) {
			await fake.idle(id);
		}
		recordOf(fake.records, "early-busy").time = {
			idle: BASE,
			busy: BASE + 1_000,
		};
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["bool-idle", "idle-ts"]);
	});

	test("live idle transition arms from now despite stale time.idle and old watermark", async () => {
		const oldStamp = BASE - 100 * MINUTE;
		const storageData = new Map<string, unknown>([
			[IDLE_WATERMARK_KEY, { s1: oldStamp, s2: oldStamp }],
		]);
		const fake = await start({
			storageData,
			sessions: [
				withRecord("s1", { time: { idle: oldStamp } }),
				withRecord("s2", { time: { idle: oldStamp } }),
			],
		});
		await fake.emit(sessionEvent("session.step.started", "s1"));
		await fake.emit(sessionEvent("session.step.started", "s2"));
		await fake.emit(sessionEvent("session.idle", "s1"));
		await fake.emit(sessionEvent("session.idle", "s2"));
		await fake.advance(4 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.advance(MINUTE);
		expect(fake.calls.compact).toEqual([{ sessionID: "s1" }]);
	});

	test("a sweep-armed timer rejects a vanished idle marker", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { time: { idle: BASE - 4 * MINUTE } })],
		});
		recordOf(fake.records, "s1").time = {};
		await fake.advance(MINUTE);
		expect(fake.calls.compact).toEqual([]);
		expect(fake.storageData.has(IDLE_WATERMARK_KEY)).toBe(false);
	});

	test("the watermark and synthetic marker prevent duplicate compactions", async () => {
		const fake = await start({
			sessions: [
				withRecord("server-stamp", { time: {} }),
				withRecord("no-stamp", { time: {} }),
			],
		});
		const stamp = Date.now();
		recordOf(fake.records, "server-stamp").time = { idle: stamp };
		await fake.idle("server-stamp");
		await fake.idle("no-stamp");
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["no-stamp", "server-stamp"]);

		await fake.emit(sessionEvent("session.idle", "server-stamp"));
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["no-stamp", "server-stamp"]);

		await fake.idle("no-stamp");
		await fake.emit(sessionEvent("session.idle", "no-stamp"));
		await fake.advance(5 * MINUTE);
		expect(compactedIds(fake)).toEqual(["no-stamp", "server-stamp"]);
		expect(fake.storageData.get(IDLE_WATERMARK_KEY)).toEqual({
			"server-stamp": stamp,
			"no-stamp": -1,
		});
	});

	test("empty sessions write a watermark and are not retried by sweeps", async () => {
		const fake = await start({
			sessions: [withRecord("s1", { tokens: { input: 0 }, time: {} })],
		});
		const stamp = Date.now();
		recordOf(fake.records, "s1").time = { idle: stamp };
		await fake.idle("s1");
		await fake.advance(5 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		expect(fake.storageData.get(IDLE_WATERMARK_KEY)).toEqual({ s1: stamp });
		const getsAfterFire = fake.calls.get;
		const setsAfterFire = fake.storageCalls.filter(
			(call) => call.method === "set",
		).length;
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
		expect(fake.calls.get).toBe(getsAfterFire);
		expect(
			fake.storageCalls.filter((call) => call.method === "set").length,
		).toBe(setsAfterFire);
	});

	test("a compact model switch failure logs, skips compaction, and waits for the next idle", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const fake = await start({
				options: { compactModel: FAST },
				switchModelError: new Error("switch boom"),
				sessions: [withRecord("s1", { model: BIG, time: {} })],
			});
			const stamp = Date.now();
			recordOf(fake.records, "s1").time = { idle: stamp };
			await fake.idle("s1");
			await fake.advance(5 * MINUTE);
			expect(fake.calls.switchModel).toEqual([
				{ sessionID: "s1", model: FAST },
			]);
			expect(fake.calls.compact).toEqual([]);
			expect(fake.calls.prompt).toEqual([]);
			expect(recordOf(fake.records, "s1").model).toEqual(BIG);
			expect(fake.storageData.get(IDLE_WATERMARK_KEY)).toEqual({
				s1: stamp,
			});
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("switch failed")),
			).toBe(true);
			await fake.advance(10 * MINUTE);
			expect(fake.calls.compact).toEqual([]);
			expect(fake.calls.switchModel).toHaveLength(1);
		} finally {
			error.mockRestore();
		}
	});

	test("storage read and write failures log once and keep in-memory watermarks", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const readFailed = await start({
				storageGetFails: true,
				sessions: [withRecord("s1", { time: { idle: BASE - 4 * MINUTE } })],
			});
			await readFailed.advance(MINUTE);
			expect(readFailed.calls.compact).toEqual([{ sessionID: "s1" }]);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.filter((message) => message.includes("watermark storage")),
			).toHaveLength(1);
			await readFailed.dispose();

			const setFailed = await start({
				storageSetFails: true,
				sessions: [withRecord("s1", { time: {} })],
			});
			recordOf(setFailed.records, "s1").time = { idle: Date.now() };
			await setFailed.idle("s1");
			await setFailed.advance(5 * MINUTE);
			expect(setFailed.calls.compact).toHaveLength(1);
			expect(
				setFailed.storageCalls.filter((call) => call.method === "set"),
			).toHaveLength(1);
			await setFailed.emit(sessionEvent("session.idle", "s1"));
			await setFailed.advance(5 * MINUTE);
			expect(setFailed.calls.compact).toHaveLength(1);
			await setFailed.emit(sessionEvent("session.step.started", "s1"));
			recordOf(setFailed.records, "s1").time = { idle: Date.now() };
			await setFailed.emit(sessionEvent("session.idle", "s1"));
			await setFailed.advance(5 * MINUTE);
			expect(setFailed.calls.compact).toHaveLength(2);
			expect(
				setFailed.storageCalls.filter((call) => call.method === "set"),
			).toHaveLength(1);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.filter((message) => message.includes("watermark storage")),
			).toHaveLength(2);
		} finally {
			error.mockRestore();
		}
	});

	test("malformed stored watermarks are ignored", async () => {
		const storageData = new Map<string, unknown>([
			[IDLE_WATERMARK_KEY, { good: BASE, bad: "nope", empty: null, list: [1] }],
		]);
		const fake = await start({
			storageData,
			sessions: [
				withRecord("good", { time: { idle: BASE } }),
				withRecord("bad", { time: { idle: BASE - 6 * MINUTE } }),
			],
		});
		expect(fake.calls.compact).toEqual([{ sessionID: "bad" }]);
		await fake.dispose();

		const second = await start({
			storageData: new Map([[IDLE_WATERMARK_KEY, [1, 2]]]),
			sessions: [withRecord("s2", { time: { idle: BASE - 6 * MINUTE } })],
		});
		expect(second.calls.compact).toEqual([{ sessionID: "s2" }]);
	});

	test("cleanup during a switch restores the model and does not compact", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG, time: {} })],
		});
		fake.setSwitchModelHandler(async (input) => {
			if (input.model.id === FAST.id) {
				entered.resolve();
				await gate.promise;
			}
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");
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
		expect(fake.calls.prompt).toEqual([]);
		await fake.advance(10 * MINUTE);
		expect(fake.calls.compact).toEqual([]);
	});

	test("cleanup during compact handles the pending override and never queues continue", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG, time: {} })],
		});
		fake.setCompactHandler(async () => {
			entered.resolve();
			await gate.promise;
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");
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
		expect(fake.calls.prompt).toEqual([]);
	});

	test("ended racing ahead of compact admission still restores once", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG, time: {} })],
		});
		fake.setCompactHandler(async () => {
			entered.resolve();
			await gate.promise;
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");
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
		expect(fake.calls.prompt).toEqual([]);
		await fake.emit(sessionEvent("session.compaction.ended", "s1"));
		expect(fake.calls.switchModel).toHaveLength(2);
	});

	test("a late admission rejection after ended does not double-restore", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const entered = deferred();
			const gate = deferred();
			const fake = await start({
				options: { compactModel: FAST },
				sessions: [withRecord("s1", { model: BIG, time: {} })],
			});
			fake.setCompactHandler(async () => {
				entered.resolve();
				await gate.promise;
			});
			recordOf(fake.records, "s1").time = { idle: Date.now() };
			await fake.idle("s1");
			await fake.advance(5 * MINUTE);
			await entered.promise;
			await fake.emit(sessionEvent("session.compaction.ended", "s1"));
			expect(fake.calls.switchModel).toHaveLength(2);
			gate.reject(new Error("late admission boom"));
			await flush();
			expect(fake.calls.switchModel).toHaveLength(2);
			expect(recordOf(fake.records, "s1").model).toEqual(BIG);
			expect(fake.calls.prompt).toEqual([]);
		} finally {
			error.mockRestore();
		}
	});

	test("activity during an in-flight switch aborts and restores the model", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			options: { compactModel: FAST },
			sessions: [withRecord("s1", { model: BIG, time: {} })],
		});
		fake.setSwitchModelHandler(async (input) => {
			if (input.model.id === FAST.id) {
				entered.resolve();
				await gate.promise;
			}
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		await fake.emit(sessionEvent("session.step.started", "s1"));
		gate.resolve();
		await flush();
		expect(fake.calls.compact).toEqual([]);
		expect(fake.calls.switchModel).toEqual([
			{ sessionID: "s1", model: FAST },
			{ sessionID: "s1", model: BIG },
		]);
		expect(recordOf(fake.records, "s1").model).toEqual(BIG);
		expect(fake.calls.prompt).toEqual([]);
	});

	test("deletion during the watermark write aborts and prunes the watermark", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			sessions: [withRecord("s1", { time: {} })],
		});
		fake.setStorageSetHandler(async () => {
			entered.resolve();
			await gate.promise;
		});
		recordOf(fake.records, "s1").time = { idle: Date.now() };
		await fake.idle("s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		fake.records.delete("s1");
		await fake.emit(sessionEvent("session.deleted", "s1"));
		gate.resolve();
		await flush();
		expect(fake.calls.compact).toEqual([]);
		expect(fake.storageData.has(IDLE_WATERMARK_KEY)).toBe(false);
	});

	test("a session that becomes busy after the watermark write is not compacted", async () => {
		const entered = deferred();
		const gate = deferred();
		const fake = await start({
			sessions: [withRecord("s1", { time: {} })],
		});
		fake.setStorageSetHandler(async () => {
			entered.resolve();
			await gate.promise;
		});
		const stamp = Date.now();
		recordOf(fake.records, "s1").time = { idle: stamp };
		await fake.idle("s1");
		await fake.advance(5 * MINUTE);
		await entered.promise;
		recordOf(fake.records, "s1").time = {
			idle: stamp,
			busy: stamp + 1_000,
		};
		gate.resolve();
		await flush();
		expect(fake.calls.compact).toEqual([]);
	});

	test("a member without storage does not disable persistence for a member with storage", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const storageData = new Map<string, unknown>();
			const withoutStorage = await start({
				noStorage: true,
				sessions: [withRecord("s1", { time: {} })],
			});
			recordOf(withoutStorage.records, "s1").time = { idle: Date.now() };
			await withoutStorage.idle("s1");
			await withoutStorage.advance(5 * MINUTE);
			expect(withoutStorage.calls.compact).toHaveLength(1);
			expect(storageData.size).toBe(0);

			const withStorage = await start({
				storageData,
				sessions: [withRecord("s2", { time: {} })],
			});
			recordOf(withStorage.records, "s2").time = { idle: Date.now() };
			await withStorage.idle("s2");
			await withStorage.advance(5 * MINUTE);
			expect(withStorage.calls.compact).toHaveLength(1);
			expect(storageData.get(IDLE_WATERMARK_KEY)).toMatchObject({
				s1: expect.any(Number),
				s2: expect.any(Number),
			});
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.filter((message) => message.includes("watermark storage")),
			).toHaveLength(1);
		} finally {
			error.mockRestore();
		}
	});

	test("departing leader timers are cleared and the next 60-second sweep re-arms", async () => {
		const storageData = new Map<string, unknown>();
		const leader = await start({
			storageData,
			sessions: [
				withRecord("leader-session", {
					time: { idle: BASE - 4 * MINUTE },
				}),
			],
		});
		const follower = await start({
			storageData,
			sessions: [
				withRecord("follower-session", {
					time: { idle: BASE - 4 * MINUTE },
				}),
			],
		});
		expect(follower.calls.compact).toEqual([]);
		await leader.dispose();
		expect(follower.calls.compact).toEqual([]);
		await follower.advance(MINUTE);
		expect(leader.calls.compact).toEqual([]);
		expect(follower.calls.compact).toEqual([{ sessionID: "follower-session" }]);
	});
});
