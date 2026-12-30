import { describe, expect, spyOn, test } from "bun:test";
import {
	type PendingOverride,
	compactContextTool,
	handleCompactionEnded,
} from "../src/compact";
import type { CompactModel } from "../src/config";
import type { ModelRef, SessionCommands, ToolContext } from "../src/types";

const toolContext = (sessionID: string): ToolContext => ({ sessionID });

const BIG: ModelRef = { providerID: "acme", id: "big" };
const FAST: ModelRef = { providerID: "acme", id: "fast" };

const withModel = (compactModel: CompactModel) => ({
	getSettings: () => ({ compactModel }),
});

function sessionDouble(
	over: {
		compactError?: unknown;
		promptError?: unknown;
		syntheticError?: unknown;
		syntheticMissing?: boolean;
		promptMissing?: boolean;
		model?: ModelRef;
		getError?: unknown;
		getMissing?: boolean;
		switchMissing?: boolean;
		switchError?: (input: {
			sessionID: string;
			model: { providerID: string; id: string; variant?: string };
		}) => unknown;
	} = {},
) {
	const calls: {
		compact: unknown[];
		prompt: unknown[];
		synthetic: unknown[];
		switchModel: unknown[];
		order: string[];
	} = { compact: [], prompt: [], synthetic: [], switchModel: [], order: [] };
	let current = over.model;
	const session: SessionCommands = {
		...(over.getMissing
			? {}
			: {
					get: async (input) => {
						calls.order.push("get");
						if (over.getError !== undefined) throw over.getError;
						return { data: { sessionID: input.sessionID, model: current } };
					},
				}),
		...(over.switchMissing
			? {}
			: {
					switchModel: async (input) => {
						calls.switchModel.push(input);
						calls.order.push(
							`switchModel:${input.model.providerID}/${input.model.id}`,
						);
						const failure = over.switchError?.(input);
						if (failure !== undefined) throw failure;
						current = input.model;
					},
				}),
		compact: async (input) => {
			calls.compact.push(input);
			calls.order.push("compact");
			if (over.compactError !== undefined) throw over.compactError;
		},
		...(over.syntheticMissing
			? {}
			: {
					synthetic: async (input: {
						sessionID: string;
						text: string;
						resume?: boolean;
						delivery?: "steer" | "queue";
					}) => {
						calls.synthetic.push(input);
						calls.order.push("synthetic");
						if (over.syntheticError !== undefined) throw over.syntheticError;
					},
				}),
		...(over.promptMissing
			? {}
			: {
					prompt: async (input: {
						sessionID: string;
						text: string;
						delivery: "steer";
					}) => {
						calls.prompt.push(input);
						calls.order.push("prompt");
						if (over.promptError !== undefined) throw over.promptError;
					},
				}),
	};
	return {
		session,
		calls,
		model: () => current,
		setModel: (model: ModelRef) => {
			current = model;
		},
	};
}

describe("compact_context tool", () => {
	test("declares an empty input schema", () => {
		const tool = compactContextTool({});
		expect(tool.name).toBe("compact_context");
		expect(tool.input).toEqual({ type: "object", properties: {} });
	});

	test("compacts the calling session then posts a hidden continue steer", async () => {
		const { session, calls } = sessionDouble();
		const result = await compactContextTool(session).execute(
			{},
			toolContext("s-42"),
		);

		expect(calls.compact).toEqual([{ sessionID: "s-42" }]);
		expect(calls.synthetic).toEqual([
			{
				sessionID: "s-42",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(calls.prompt).toEqual([]);
		expect(calls.order).toEqual(["compact", "synthetic"]);
		expect(typeof result.content).toBe("string");
	});

	test("keeps the active-turn steer path for the synthetic continue", async () => {
		const { session, calls } = sessionDouble();
		let active = true;
		const compact = session.compact;
		session.compact = async (input) => {
			calls.order.push(`compact:active=${active}`);
			await compact?.(input);
		};
		const synthetic = session.synthetic;
		session.synthetic = async (input) => {
			calls.order.push(`synthetic:active=${active}`);
			await synthetic?.(input);
			active = false;
		};

		const result = await compactContextTool(session).execute(
			{},
			toolContext("s-1"),
		);

		expect(calls.synthetic).toEqual([
			{
				sessionID: "s-1",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(calls.order).toEqual([
			"compact:active=true",
			"compact",
			"synthetic:active=true",
			"synthetic",
		]);
		expect(result.content).toContain("Compaction requested");
	});

	test("falls back to a steer prompt when the host has no synthetic", async () => {
		const { session, calls } = sessionDouble({ syntheticMissing: true });
		const result = await compactContextTool(session).execute(
			{},
			toolContext("s-42"),
		);

		expect(calls.compact).toEqual([{ sessionID: "s-42" }]);
		expect(calls.synthetic).toEqual([]);
		expect(calls.prompt).toEqual([
			{ sessionID: "s-42", text: "continue", delivery: "steer" },
		]);
		expect(calls.order).toEqual(["compact", "prompt"]);
		expect(result.content).toContain("Compaction requested");
	});

	test("a host with synthetic but no prompt still compacts and resumes", async () => {
		const { session, calls } = sessionDouble({ promptMissing: true });
		const result = await compactContextTool(session).execute(
			{},
			toolContext("s-42"),
		);

		expect(calls.compact).toEqual([{ sessionID: "s-42" }]);
		expect(calls.synthetic).toEqual([
			{
				sessionID: "s-42",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(result.content).toContain("Compaction requested");
	});

	test("a compaction conflict identified by _tag skips the continuation and returns a failure", async () => {
		const conflict = Object.assign(new Error("busy"), {
			_tag: "CompactionConflictError",
		});
		const { session, calls } = sessionDouble({ compactError: conflict });
		const result = await compactContextTool(session).execute(
			{},
			toolContext("s-1"),
		);

		expect(calls.synthetic).toEqual([]);
		expect(calls.prompt).toEqual([]);
		expect(result.content).toContain("already pending");
	});

	test("a continuation conflict identified by name returns a failure after compaction", async () => {
		const conflict = new Error("busy");
		conflict.name = "PromptConflictError";
		const { session, calls } = sessionDouble({ syntheticError: conflict });
		const result = await compactContextTool(session).execute(
			{},
			toolContext("s-1"),
		);

		expect(calls.compact).toEqual([{ sessionID: "s-1" }]);
		expect(calls.synthetic).toHaveLength(1);
		expect(result.content).toContain("already pending");
	});

	test("an unexpected error returns a failure instead of throwing", async () => {
		const { session } = sessionDouble({
			compactError: new Error("socket exploded"),
		});
		const result = await compactContextTool(session).execute(
			{},
			toolContext("s-1"),
		);

		expect(typeof result.content).toBe("string");
		expect(result.content).toContain("failed");
	});

	test("a missing calling session is rejected before touching the session", async () => {
		const { session, calls } = sessionDouble();
		const result = await compactContextTool(session).execute({}, {});

		expect(calls.order).toEqual([]);
		expect(result.content).toContain("session");
	});

	test("a host without compact or continuation returns a failure", async () => {
		expect(
			(await compactContextTool({}).execute({}, toolContext("s-1"))).content,
		).toContain("does not support");
		expect(
			(
				await compactContextTool({ compact: async () => {} }).execute(
					{},
					toolContext("s-1"),
				)
			).content,
		).toContain("does not support");
	});

	test("no compactModel keeps the existing flow without reading or switching models", async () => {
		const { session, calls } = sessionDouble({ model: BIG });
		const result = await compactContextTool(session, withModel(null)).execute(
			{},
			toolContext("s-1"),
		);

		expect(calls.switchModel).toEqual([]);
		expect(calls.compact).toEqual([{ sessionID: "s-1" }]);
		expect(calls.synthetic).toEqual([
			{
				sessionID: "s-1",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(calls.prompt).toEqual([]);
		expect(calls.order).toEqual(["compact", "synthetic"]);
		expect(result.content).toContain("Compaction requested");
	});

	test("with a compactModel switches before compact and delays the continuation", async () => {
		const pending = new Map<string, PendingOverride>();
		const { session, calls } = sessionDouble({ model: BIG });
		const result = await compactContextTool(session, {
			...withModel(FAST),
			pending,
		}).execute({}, toolContext("s-1"));

		expect(calls.switchModel).toEqual([{ sessionID: "s-1", model: FAST }]);
		expect(calls.compact).toEqual([{ sessionID: "s-1" }]);
		expect(calls.prompt).toEqual([]);
		expect(calls.order).toEqual(["get", "switchModel:acme/fast", "compact"]);
		expect(pending.get("s-1")).toEqual({ original: BIG, compact: FAST });
		expect(result.content).toBe("Compaction requested; continuation queued.");
	});

	test("a compactModel variant is passed to switchModel", async () => {
		const pending = new Map<string, PendingOverride>();
		const fastLow = { ...FAST, variant: "low" };
		const { session, calls } = sessionDouble({ model: BIG });
		await compactContextTool(session, {
			...withModel(fastLow),
			pending,
		}).execute({}, toolContext("s-1"));

		expect(calls.switchModel).toEqual([{ sessionID: "s-1", model: fastLow }]);
		expect(pending.get("s-1")).toEqual({
			original: BIG,
			compact: fastLow,
		});
	});

	test("the same model uses the normal flow without switching or pending state", async () => {
		const pending = new Map<string, PendingOverride>();
		const { session, calls } = sessionDouble({ model: BIG });
		await compactContextTool(session, {
			...withModel({ providerID: "acme", id: "big" }),
			pending,
		}).execute({}, toolContext("s-1"));

		expect(calls.switchModel).toEqual([]);
		expect(calls.compact).toEqual([{ sessionID: "s-1" }]);
		expect(calls.synthetic).toEqual([
			{
				sessionID: "s-1",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(calls.prompt).toEqual([]);
		expect(calls.order).toEqual(["get", "compact", "synthetic"]);
		expect(pending.size).toBe(0);
	});

	test("a host default variant equals an unset variant for comparison and restore", async () => {
		const pending = new Map<string, PendingOverride>();
		const { session, calls } = sessionDouble({
			model: { ...BIG, variant: "default" },
		});
		await compactContextTool(session, {
			...withModel(FAST),
			pending,
		}).execute({}, toolContext("s-1"));
		expect(pending.get("s-1")?.original).toEqual(BIG);

		session.get = async () => ({
			data: { model: { ...FAST, variant: "default" } },
		});
		await handleCompactionEnded(session, "s-1", pending);
		expect(calls.switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(calls.synthetic).toEqual([
			{
				sessionID: "s-1",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
	});

	test("a variant difference counts as a model change", async () => {
		const pending = new Map<string, PendingOverride>();
		const bigHigh = { ...BIG, variant: "high" };
		const { session, calls } = sessionDouble({ model: bigHigh });
		await compactContextTool(session, {
			...withModel(BIG),
			pending,
		}).execute({}, toolContext("s-1"));

		expect(calls.switchModel).toEqual([{ sessionID: "s-1", model: BIG }]);
		expect(pending.get("s-1")?.original).toEqual(bigHigh);
	});

	test("a switch failure does not compact and returns a clear failure", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const pending = new Map<string, PendingOverride>();
			const { session, calls } = sessionDouble({
				model: BIG,
				switchError: () => new Error("switch boom"),
			});
			const result = await compactContextTool(session, {
				...withModel(FAST),
				pending,
			}).execute({}, toolContext("s-1"));

			expect(calls.switchModel).toHaveLength(1);
			expect(calls.compact).toEqual([]);
			expect(calls.prompt).toEqual([]);
			expect(pending.size).toBe(0);
			expect(result.content).toContain("Could not switch to the compact model");
			expect(result.content).toContain("not started");
		} finally {
			error.mockRestore();
		}
	});

	test("a compaction conflict restores the original model immediately", async () => {
		const conflict = Object.assign(new Error("busy"), {
			_tag: "CompactionConflictError",
		});
		const pending = new Map<string, PendingOverride>();
		const { session, calls } = sessionDouble({
			model: BIG,
			compactError: conflict,
		});
		const result = await compactContextTool(session, {
			...withModel(FAST),
			pending,
		}).execute({}, toolContext("s-1"));

		expect(calls.switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(calls.order).toEqual([
			"get",
			"switchModel:acme/fast",
			"compact",
			"switchModel:acme/big",
		]);
		expect(calls.prompt).toEqual([]);
		expect(pending.size).toBe(0);
		expect(result.content).toContain("already pending");
	});

	test("a compaction failure restores the original model immediately", async () => {
		const pending = new Map<string, PendingOverride>();
		const { session, calls } = sessionDouble({
			model: BIG,
			compactError: new Error("boom"),
		});
		const result = await compactContextTool(session, {
			...withModel(FAST),
			pending,
		}).execute({}, toolContext("s-1"));

		expect(calls.switchModel).toEqual([
			{ sessionID: "s-1", model: FAST },
			{ sessionID: "s-1", model: BIG },
		]);
		expect(calls.prompt).toEqual([]);
		expect(pending.size).toBe(0);
		expect(result.content).toBe("Compaction failed.");
	});

	test("a restore failure after an admission conflict keeps the existing error mapping", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const conflict = Object.assign(new Error("busy"), {
				_tag: "CompactionConflictError",
			});
			const pending = new Map<string, PendingOverride>();
			const { session, calls } = sessionDouble({
				model: BIG,
				compactError: conflict,
				switchError: (input) =>
					input.model.id === BIG.id ? new Error("restore boom") : undefined,
			});
			const result = await compactContextTool(session, {
				...withModel(FAST),
				pending,
			}).execute({}, toolContext("s-1"));

			expect(calls.switchModel).toHaveLength(2);
			expect(calls.prompt).toEqual([]);
			expect(pending.size).toBe(0);
			expect(result.content).toContain("already pending");
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("restore failed")),
			).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("a host missing switchModel falls back to default compaction and warns once", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const pending = new Map<string, PendingOverride>();
			const { session, calls } = sessionDouble({
				model: BIG,
				switchMissing: true,
			});
			const tool = compactContextTool(session, {
				...withModel(FAST),
				pending,
			});
			for (const _ of [0, 1]) {
				const result = await tool.execute({}, toolContext("s-1"));
				expect(result.content).toContain("Compaction requested");
			}

			expect(calls.switchModel).toEqual([]);
			expect(calls.compact).toHaveLength(2);
			expect(calls.synthetic).toHaveLength(2);
			expect(calls.order).toEqual([
				"compact",
				"synthetic",
				"compact",
				"synthetic",
			]);
			expect(pending.size).toBe(0);
			expect(error).toHaveBeenCalledTimes(1);
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"compact model override skipped",
			);
		} finally {
			error.mockRestore();
		}
	});

	test("a host missing session.get falls back to default compaction", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const { session, calls } = sessionDouble({
				model: BIG,
				getMissing: true,
			});
			await compactContextTool(session, withModel(FAST)).execute(
				{},
				toolContext("s-1"),
			);

			expect(calls.switchModel).toEqual([]);
			expect(calls.order).toEqual(["compact", "synthetic"]);
			expect(String(error.mock.calls[0]?.[0])).toContain(
				"compact model override skipped",
			);
		} finally {
			error.mockRestore();
		}
	});

	test("a session model read failure or missing model falls back without switching", async () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			const failed = sessionDouble({
				model: BIG,
				getError: new Error("get boom"),
			});
			await compactContextTool(failed.session, withModel(FAST)).execute(
				{},
				toolContext("s-1"),
			);
			expect(failed.calls.switchModel).toEqual([]);
			expect(failed.calls.order).toEqual(["get", "compact", "synthetic"]);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("could not read session model")),
			).toBe(true);

			const missing = sessionDouble({ model: undefined });
			await compactContextTool(missing.session, withModel(FAST)).execute(
				{},
				toolContext("s-1"),
			);
			expect(missing.calls.switchModel).toEqual([]);
			expect(missing.calls.order).toEqual(["get", "compact", "synthetic"]);
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((message) => message.includes("has no model")),
			).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("a pending override blocks a second call without clobbering it", async () => {
		const pending = new Map<string, PendingOverride>();
		const { session, calls } = sessionDouble({ model: BIG });
		const tool = compactContextTool(session, {
			...withModel(FAST),
			pending,
		});
		await tool.execute({}, toolContext("s-1"));
		const second = await tool.execute({}, toolContext("s-1"));

		expect(second.content).toContain("already pending");
		expect(calls.switchModel).toEqual([{ sessionID: "s-1", model: FAST }]);
		expect(calls.compact).toEqual([{ sessionID: "s-1" }]);
		expect(pending.get("s-1")).toEqual({ original: BIG, compact: FAST });
	});

	test("a pending override still blocks a later call after compactModel is cleared to null", async () => {
		const pending = new Map<string, PendingOverride>();
		let compactModel: CompactModel = FAST;
		const { session, calls } = sessionDouble({ model: BIG });
		const tool = compactContextTool(session, {
			getSettings: () => ({ compactModel }),
			pending,
		});
		await tool.execute({}, toolContext("s-1"));
		compactModel = null;
		const second = await tool.execute({}, toolContext("s-1"));

		expect(second.content).toContain("already pending");
		expect(calls.switchModel).toEqual([{ sessionID: "s-1", model: FAST }]);
		expect(calls.compact).toEqual([{ sessionID: "s-1" }]);
		expect(calls.prompt).toEqual([]);
		expect(pending.get("s-1")).toEqual({ original: BIG, compact: FAST });
	});

	test("an in-flight switch blocks a concurrent call for the same session", async () => {
		const pending = new Map<string, PendingOverride>();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started!: () => void;
		const inSwitch = new Promise<void>((resolve) => {
			started = resolve;
		});
		const { session, calls } = sessionDouble({ model: BIG });
		session.switchModel = async (input) => {
			calls.switchModel.push(input);
			started();
			await gate;
			calls.order.push("switchModel:s-1");
		};
		const tool = compactContextTool(session, {
			...withModel(FAST),
			pending,
		});
		const first = tool.execute({}, toolContext("s-1"));
		await inSwitch;
		const second = await tool.execute({}, toolContext("s-1"));
		release();
		await first;

		expect(second.content).toContain("already pending");
		expect(calls.switchModel).toEqual([{ sessionID: "s-1", model: FAST }]);
	});

	test("rejects subagent sessions by default before compact or prompt", async () => {
		const { session, calls } = sessionDouble({ model: BIG });
		const result = await compactContextTool(session, {
			getSettings: () => ({ compactModel: null, compactSubagents: false }),
			isSubagent: () => true,
		}).execute({}, toolContext("sub-1"));

		expect(calls.order).toEqual([]);
		expect(calls.compact).toEqual([]);
		expect(calls.prompt).toEqual([]);
		expect(result.content).toContain("disabled for subagent sessions");
	});

	test("rejects compaction when thresholdCompact is false before compact or prompt", async () => {
		const { session, calls } = sessionDouble({ model: BIG });
		const result = await compactContextTool(session, {
			getSettings: () => ({
				compactModel: null,
				compactSubagents: true,
				thresholdCompact: false,
			}),
		}).execute({}, toolContext("s-1"));

		expect(calls.order).toEqual([]);
		expect(calls.compact).toEqual([]);
		expect(calls.prompt).toEqual([]);
		expect(result.content).toContain("threshold compaction is off");
	});

	test("allows subagent compaction when compactSubagents is true", async () => {
		const { session, calls } = sessionDouble({ model: BIG });
		const result = await compactContextTool(session, {
			getSettings: () => ({ compactModel: null, compactSubagents: true }),
			isSubagent: () => true,
		}).execute({}, toolContext("sub-1"));

		expect(calls.compact).toEqual([{ sessionID: "sub-1" }]);
		expect(calls.synthetic).toEqual([
			{
				sessionID: "sub-1",
				text: "continue",
				resume: true,
				delivery: "steer",
			},
		]);
		expect(result.content).toContain("Compaction requested");
	});

	test("root sessions and a failing subagent check keep the normal flow", async () => {
		const root = sessionDouble({ model: BIG });
		await compactContextTool(root.session, {
			getSettings: () => ({ compactModel: null }),
			isSubagent: () => false,
		}).execute({}, toolContext("root-1"));
		expect(root.calls.compact).toEqual([{ sessionID: "root-1" }]);
		expect(root.calls.synthetic).toHaveLength(1);

		const failed = sessionDouble({ model: BIG });
		await compactContextTool(failed.session, {
			getSettings: () => ({ compactModel: null, compactSubagents: false }),
			isSubagent: () => {
				throw new Error("lookup boom");
			},
		}).execute({}, toolContext("unknown-1"));
		expect(failed.calls.compact).toEqual([{ sessionID: "unknown-1" }]);
		expect(failed.calls.synthetic).toHaveLength(1);
	});
});
