import { describe, expect, test } from "bun:test";
import { DEFAULTS, resolveOptions } from "../src/config";

const keysOf = (raw: unknown) => resolveOptions(raw).problems.map((p) => p.key);

describe("resolveOptions", () => {
	test("absent options resolve to the defaults with no problems", () => {
		const { options, problems } = resolveOptions(undefined);
		expect(problems).toEqual([]);
		expect(options).toEqual(DEFAULTS);
	});

	test("valid options are applied and compactModel refs are canonicalized", () => {
		const { options, problems } = resolveOptions({
			warnPercent: 0.5,
			warnTokens: 42,
			windowTokens: 1_000,
			rearmPercent: 1,
			rearmTokens: 2,
			verbose: true,
			message: "hi",
			compactModel: { providerID: "acme", id: "fast", variant: "low" },
			idleCompactMinutes: 2.5,
			idleCompactMinTokens: 1_000,
			idleCompactByModel: {
				" acme / fast ": 1,
				"acme/team/tiny": 0,
			},
			idleCompactSubagents: true,
			compactSubagents: true,
			thresholdCompact: false,
		});
		expect(problems).toEqual([]);
		expect(options).toEqual({
			warnPercent: 0.5,
			warnTokens: 42,
			windowTokens: 1_000,
			rearmPercent: 1,
			rearmTokens: 2,
			verbose: true,
			message: "hi",
			compactModel: { providerID: "acme", id: "fast", variant: "low" },
			idleCompactMinutes: 2.5,
			idleCompactMinTokens: 1_000,
			idleCompactByModel: { "acme/fast": 1, "acme/team/tiny": 0 },
			idleCompactSubagents: true,
			compactSubagents: true,
			thresholdCompact: false,
		});
	});

	test("compactModel defaults to null, accepts null, and rejects malformed refs", () => {
		expect(DEFAULTS.compactModel).toBeNull();
		expect(resolveOptions(undefined).options.compactModel).toBeNull();
		expect(
			resolveOptions({ compactModel: null }).options.compactModel,
		).toBeNull();
		expect(
			resolveOptions({ compactModel: { providerID: "acme", id: "tiny" } })
				.options.compactModel,
		).toEqual({ providerID: "acme", id: "tiny" });
		expect(
			resolveOptions({
				compactModel: { providerID: "acme", id: "tiny", variant: "low" },
			}).options.compactModel,
		).toEqual({ providerID: "acme", id: "tiny", variant: "low" });
		const padded = resolveOptions({
			compactModel: {
				providerID: " acme ",
				id: " tiny ",
				variant: " low ",
			},
		});
		expect(padded.problems).toEqual([]);
		expect(padded.options.compactModel).toEqual({
			providerID: "acme",
			id: "tiny",
			variant: "low",
		});

		const valid = { providerID: "acme", id: "tiny" };
		const invalid = [
			"acme/tiny",
			[],
			[valid],
			{},
			{ providerID: "acme" },
			{ id: "tiny" },
			{ providerID: "", id: "tiny" },
			{ providerID: "  ", id: "tiny" },
			{ providerID: "acme", id: "" },
			{ providerID: 1, id: "tiny" },
			{ providerID: "acme", id: "tiny", variant: "" },
			{ providerID: "acme", id: "tiny", variant: 1 },
			{ ...valid, extra: true },
		];
		for (const compactModel of invalid) {
			const resolved = resolveOptions({ compactModel, warnTokens: 42 });
			expect(resolved.options.compactModel).toBeNull();
			expect(resolved.options.warnTokens).toBe(42);
			expect(resolved.problems.map((p) => p.key)).toEqual(["compactModel"]);
		}
	});

	test("a percent-style warnPercent is normalized to a fraction", () => {
		expect(resolveOptions({ warnPercent: 77 }).options.warnPercent).toBe(0.77);
		expect(resolveOptions({ warnPercent: 0.77 }).options.warnPercent).toBe(
			0.77,
		);
	});

	test("null disables a band and keeps the other one", () => {
		const percentOff = resolveOptions({ warnPercent: null });
		expect(percentOff.problems).toEqual([]);
		expect(percentOff.options.warnPercent).toBeNull();
		expect(percentOff.options.warnTokens).toBe(DEFAULTS.warnTokens);

		const tokensOff = resolveOptions({ warnTokens: null });
		expect(tokensOff.problems).toEqual([]);
		expect(tokensOff.options.warnTokens).toBeNull();
		expect(tokensOff.options.warnPercent).toBe(DEFAULTS.warnPercent);

		const bothOff = resolveOptions({
			warnPercent: null,
			warnTokens: null,
		});
		expect(bothOff.problems).toEqual([]);
		expect(bothOff.options.warnPercent).toBeNull();
		expect(bothOff.options.warnTokens).toBeNull();
	});

	test("a bad value falls back per key and reports only that key", () => {
		const { options, problems } = resolveOptions({
			warnPercent: 0.5,
			warnTokens: "nope",
			rearmTokens: -1,
			verbose: "yes",
		});
		expect(options.warnPercent).toBe(0.5);
		expect(options.warnTokens).toBe(DEFAULTS.warnTokens);
		expect(options.rearmTokens).toBe(DEFAULTS.rearmTokens);
		expect(options.verbose).toBe(DEFAULTS.verbose);
		expect(problems.map((p) => p.key)).toEqual([
			"warnTokens",
			"rearmTokens",
			"verbose",
		]);
	});

	test("a boolean cannot sneak into a numeric option", () => {
		const { options, problems } = resolveOptions({ warnPercent: true });
		expect(options.warnPercent).toBe(DEFAULTS.warnPercent);
		expect(problems.map((p) => p.key)).toEqual(["warnPercent"]);
	});

	test("windowTokens accepts null, a positive number, and rejects the rest", () => {
		expect(
			resolveOptions({ windowTokens: null }).options.windowTokens,
		).toBeNull();
		expect(resolveOptions({ windowTokens: 500 }).options.windowTokens).toBe(
			500,
		);
		expect(resolveOptions({ windowTokens: 0 }).options.windowTokens).toBeNull();
		expect(keysOf({ windowTokens: -5 })).toEqual(["windowTokens"]);
	});

	test("an empty message template is rejected", () => {
		const { options, problems } = resolveOptions({ message: "  " });
		expect(options.message).toBe(DEFAULTS.message);
		expect(problems.map((p) => p.key)).toEqual(["message"]);
	});

	test("the default message uses the compact_context tool, not a shell command", () => {
		expect(DEFAULTS.message).toContain("compact_context");
		expect(DEFAULTS.message).toContain(
			"2. Call the compact_context tool to compact now and continue.",
		);
		expect(DEFAULTS.message).toContain(
			"the plugin compacts this session itself at the compaction threshold, at the next step boundary or when the turn ends",
		);
		expect(DEFAULTS.message).toContain(
			"warning at {warnPercent}% of the {window}-token window or {warnTokens} tokens; automatic compaction at {compactAt} tokens",
		);
		expect(DEFAULTS.message).not.toMatch(/continuation message/i);
		expect(DEFAULTS.message).not.toContain("opencode api");
		expect(DEFAULTS.message).not.toContain("/api/session/");
	});

	test("idleCompactMinutes defaults to auto, accepts 0, and rejects negatives or non-numbers", () => {
		expect(DEFAULTS.idleCompactMinutes).toBe("auto");
		expect(DEFAULTS.idleCompactByModel).toEqual({});
		expect(resolveOptions(undefined).options.idleCompactMinutes).toBe("auto");
		expect(
			resolveOptions({ idleCompactMinutes: 0 }).options.idleCompactMinutes,
		).toBe(0);
		expect(
			resolveOptions({ idleCompactMinutes: 2.5 }).options.idleCompactMinutes,
		).toBe(2.5);
		expect(
			resolveOptions({ idleCompactMinutes: "auto" }).options.idleCompactMinutes,
		).toBe("auto");
		for (const idleCompactMinutes of [
			-1,
			null,
			"nope",
			true,
			Number.POSITIVE_INFINITY,
			Number.NaN,
		]) {
			const resolved = resolveOptions({ idleCompactMinutes, warnTokens: 42 });
			expect(resolved.options.idleCompactMinutes).toBe("auto");
			expect(resolved.options.warnTokens).toBe(42);
			expect(resolved.problems.map((p) => p.key)).toEqual([
				"idleCompactMinutes",
			]);
		}
	});

	test("idleCompactMinTokens defaults to 200000, accepts 0 and positive numbers, and rejects the rest", () => {
		expect(DEFAULTS.idleCompactMinTokens).toBe(200_000);
		expect(resolveOptions(undefined).options.idleCompactMinTokens).toBe(
			200_000,
		);
		expect(
			resolveOptions({ idleCompactMinTokens: 0 }).options.idleCompactMinTokens,
		).toBe(0);
		expect(
			resolveOptions({ idleCompactMinTokens: 1_000 }).options
				.idleCompactMinTokens,
		).toBe(1_000);
		for (const idleCompactMinTokens of [
			-1,
			"1000",
			"nope",
			null,
			true,
			Number.POSITIVE_INFINITY,
			Number.NaN,
		]) {
			const resolved = resolveOptions({ idleCompactMinTokens, warnTokens: 42 });
			expect(resolved.options.idleCompactMinTokens).toBe(200_000);
			expect(resolved.options.warnTokens).toBe(42);
			expect(resolved.problems.map((p) => p.key)).toEqual([
				"idleCompactMinTokens",
			]);
		}
	});

	test("idleCompactByModel validates provider/model keys and non-negative numbers", () => {
		const resolved = resolveOptions({
			idleCompactByModel: {
				" acme / fast ": 0.5,
				"other/team/tiny ": 3,
			},
		});
		expect(resolved.problems).toEqual([]);
		expect(resolved.options.idleCompactByModel).toEqual({
			"acme/fast": 0.5,
			"other/team/tiny": 3,
		});

		const invalid = [
			null,
			"acme/fast",
			5,
			[],
			[{ "acme/fast": 1 }],
			{ "": 1 },
			{ acme: 1 },
			{ "/fast": 1 },
			{ "acme/": 1 },
			{ " /fast": 1 },
			{ "acme/ ": 1 },
			{ "acme/fast": -1 },
			{ "acme/fast": Number.POSITIVE_INFINITY },
			{ "acme/fast": Number.NaN },
			{ "acme/fast": "1" },
			{ "acme/fast": null },
			{ "acme/fast": true },
			{ "acme/fast": 1, "acme/": 2 },
		];
		for (const idleCompactByModel of invalid) {
			const bad = resolveOptions({ idleCompactByModel, warnTokens: 42 });
			expect(bad.options.idleCompactByModel).toEqual({});
			expect(bad.options.warnTokens).toBe(42);
			expect(bad.problems.map((p) => p.key)).toEqual(["idleCompactByModel"]);
		}
	});

	test("idleCompactSubagents defaults to false and rejects non-booleans", () => {
		expect(DEFAULTS.idleCompactSubagents).toBe(false);
		expect(resolveOptions(undefined).options.idleCompactSubagents).toBe(false);
		expect(
			resolveOptions({ idleCompactSubagents: true }).options
				.idleCompactSubagents,
		).toBe(true);
		for (const idleCompactSubagents of ["true", 1, null, {}, [true]]) {
			const resolved = resolveOptions({ idleCompactSubagents, warnTokens: 42 });
			expect(resolved.options.idleCompactSubagents).toBe(false);
			expect(resolved.options.warnTokens).toBe(42);
			expect(resolved.problems.map((p) => p.key)).toEqual([
				"idleCompactSubagents",
			]);
		}
	});

	test("compactSubagents defaults to false and rejects non-booleans", () => {
		expect(DEFAULTS.compactSubagents).toBe(false);
		expect(resolveOptions(undefined).options.compactSubagents).toBe(false);
		expect(
			resolveOptions({ compactSubagents: true }).options.compactSubagents,
		).toBe(true);
		for (const compactSubagents of ["true", 1, null, {}, [true]]) {
			const resolved = resolveOptions({ compactSubagents, warnTokens: 42 });
			expect(resolved.options.compactSubagents).toBe(false);
			expect(resolved.options.warnTokens).toBe(42);
			expect(resolved.problems.map((p) => p.key)).toEqual(["compactSubagents"]);
		}
	});

	test("thresholdCompact defaults to true and rejects non-booleans", () => {
		expect(DEFAULTS.thresholdCompact).toBe(true);
		expect(resolveOptions(undefined).options.thresholdCompact).toBe(true);
		expect(
			resolveOptions({ thresholdCompact: false }).options.thresholdCompact,
		).toBe(false);
		for (const thresholdCompact of ["true", 0, null, {}, [false]]) {
			const resolved = resolveOptions({ thresholdCompact, warnTokens: 42 });
			expect(resolved.options.thresholdCompact).toBe(true);
			expect(resolved.options.warnTokens).toBe(42);
			expect(resolved.problems.map((p) => p.key)).toEqual(["thresholdCompact"]);
		}
	});

	test("unknown keys and a non-object root are reported", () => {
		expect(keysOf({ toast: false, compact_context: true })).toEqual([
			"toast",
			"compact_context",
		]);
		expect(keysOf([{ warnPercent: 0.5 }])).toEqual(["options"]);
		expect(resolveOptions([{ warnPercent: 0.5 }]).options.warnPercent).toBe(
			DEFAULTS.warnPercent,
		);
	});
});
