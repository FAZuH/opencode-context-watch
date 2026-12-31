import { describe, expect, test } from "bun:test";

import { compactionThreshold } from "../src/window";

describe("compactionThreshold", () => {
	test("uses windowTokens when set, even below the model window", () => {
		expect(compactionThreshold(300_000, 1_000_000)).toBe(300_000);
	});

	test("falls back to the model window when windowTokens is null or absent", () => {
		expect(compactionThreshold(null, 1_000_000)).toBe(1_000_000);
		expect(compactionThreshold(undefined, 1_000_000)).toBe(1_000_000);
	});

	test("ignores a non-positive windowTokens", () => {
		expect(compactionThreshold(0, 1_000_000)).toBe(1_000_000);
		expect(compactionThreshold(-1, 1_000_000)).toBe(1_000_000);
	});

	test("is undefined when neither threshold is known", () => {
		expect(compactionThreshold(null, undefined)).toBeUndefined();
	});
});
