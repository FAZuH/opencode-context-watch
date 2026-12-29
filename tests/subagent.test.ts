import { describe, expect, test } from "bun:test";

import { createSubagentResolver, sessionParentID } from "../src/subagent";
import type { SessionCommands } from "../src/types";

describe("subagent detection", () => {
	test("reads parentID from direct and { data } session envelopes", () => {
		expect(sessionParentID({ parentID: "parent-1" })).toBe("parent-1");
		expect(sessionParentID({ data: { parentID: " parent-2 " } })).toBe(
			"parent-2",
		);
		expect(sessionParentID({ data: { parentID: "" } })).toBeUndefined();
		expect(sessionParentID({ parentID: null })).toBeUndefined();
		expect(sessionParentID({ parentID: 5 })).toBeUndefined();
		expect(sessionParentID(undefined)).toBeUndefined();
		expect(sessionParentID([])).toBeUndefined();
	});

	test("caches lookups per session and clears on forget and clear", async () => {
		let calls = 0;
		let parentID: string | undefined = "parent-1";
		const session: SessionCommands = {
			get: async () => {
				calls += 1;
				return { data: { parentID } };
			},
		};
		const resolver = createSubagentResolver(session);
		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(calls).toBe(1);
		expect(await resolver.isSubagent("s2")).toBe(true);
		expect(calls).toBe(2);

		parentID = undefined;
		expect(await resolver.isSubagent("s1")).toBe(true);
		resolver.forget("s1");
		expect(await resolver.isSubagent("s1")).toBe(false);
		expect(calls).toBe(3);

		parentID = "parent-2";
		resolver.clear();
		expect(await resolver.isSubagent("s2")).toBe(true);
		expect(calls).toBe(4);
	});

	test("missing or failing session.get falls back to root", async () => {
		const missing = createSubagentResolver({});
		expect(await missing.isSubagent("s1")).toBe(false);

		let fail = true;
		const flaky: SessionCommands = {
			get: async () => {
				if (fail) throw new Error("get boom");
				return { parentID: "parent-1" };
			},
		};
		const resolver = createSubagentResolver(flaky);
		expect(await resolver.isSubagent("s1")).toBe(false);
		fail = false;
		expect(await resolver.isSubagent("s1")).toBe(true);
	});

	test("does not cache undefined or empty envelopes and retries next call", async () => {
		let calls = 0;
		const responses: unknown[] = [
			undefined,
			{ data: undefined },
			{ data: null },
			{ data: { parentID: "parent-1" } },
		];
		const session: SessionCommands = {
			get: async () => {
				calls += 1;
				return responses[calls - 1];
			},
		};
		const resolver = createSubagentResolver(session);
		expect(await resolver.isSubagent("s1")).toBe(false);
		expect(await resolver.isSubagent("s1")).toBe(false);
		expect(await resolver.isSubagent("s1")).toBe(false);
		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(calls).toBe(4);
		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(calls).toBe(4);
	});

	test("does not cache thrown failures and retries next call", async () => {
		let calls = 0;
		const session: SessionCommands = {
			get: async () => {
				calls += 1;
				if (calls === 1) throw new Error("get boom");
				return { data: { parentID: "parent-1" } };
			},
		};
		const resolver = createSubagentResolver(session);
		expect(await resolver.isSubagent("s1")).toBe(false);
		expect(calls).toBe(1);
		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(calls).toBe(2);
		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(calls).toBe(2);
	});

	test("an in-flight lookup finishing after forget does not repopulate cache", async () => {
		let calls = 0;
		let release!: (value: unknown) => void;
		const first = new Promise((resolve) => {
			release = resolve;
		});
		const session: SessionCommands = {
			get: async () => {
				calls += 1;
				if (calls === 1) return await first;
				return { data: { parentID: "parent-2" } };
			},
		};
		const resolver = createSubagentResolver(session);
		const pending = resolver.isSubagent("s1");
		expect(calls).toBe(1);
		resolver.forget("s1");
		release({ data: { parentID: "parent-1" } });
		expect(await pending).toBe(true);
		expect(calls).toBe(1);

		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(calls).toBe(2);
	});

	test("clear also prevents an in-flight lookup from repopulating cache", async () => {
		let calls = 0;
		let release!: (value: unknown) => void;
		const first = new Promise((resolve) => {
			release = resolve;
		});
		const session: SessionCommands = {
			get: async () => {
				calls += 1;
				if (calls === 1) return await first;
				return { parentID: "parent-2" };
			},
		};
		const resolver = createSubagentResolver(session);
		const pending = resolver.isSubagent("s1");
		resolver.clear();
		resolver.forget("s1");
		release({ parentID: "parent-1" });
		expect(await pending).toBe(true);
		expect(await resolver.isSubagent("s1")).toBe(true);
		expect(calls).toBe(2);
	});
});

describe("ownerOf", () => {
	test("walks nested parents to the confirmed root and caches", async () => {
		const calls: string[] = [];
		const records = new Map<string, unknown>([
			["g", { data: { parentID: "c" } }],
			["c", { data: { parentID: "r" } }],
			["r", { data: { title: "Root" } }],
		]);
		const session: SessionCommands = {
			get: async ({ sessionID }) => {
				calls.push(sessionID);
				return records.get(sessionID);
			},
		};
		const resolver = createSubagentResolver(session);
		expect(await resolver.ownerOf("g")).toEqual({
			ownerID: "r",
			isSubagent: true,
			complete: true,
		});
		expect(calls).toEqual(["g", "c", "r"]);
		expect(await resolver.ownerOf("g")).toEqual({
			ownerID: "r",
			isSubagent: true,
			complete: true,
		});
		expect(calls).toEqual(["g", "c", "r"]);
	});

	test("does not cache an incomplete nested walk when a parent lookup fails", async () => {
		let failC = true;
		const calls: string[] = [];
		const session: SessionCommands = {
			get: async ({ sessionID }) => {
				calls.push(sessionID);
				if (sessionID === "c" && failC) throw new Error("get boom");
				if (sessionID === "g") return { data: { parentID: "c" } };
				if (sessionID === "c") return { data: { parentID: "r" } };
				if (sessionID === "r") return { data: { title: "Root" } };
				return { data: undefined };
			},
		};
		const resolver = createSubagentResolver(session);
		expect(await resolver.ownerOf("g")).toEqual({
			ownerID: "g",
			isSubagent: true,
			complete: false,
		});
		expect(calls).toEqual(["g", "c"]);
		failC = false;
		expect(await resolver.ownerOf("g")).toEqual({
			ownerID: "r",
			isSubagent: true,
			complete: true,
		});
		expect(calls).toEqual(["g", "c", "c", "r"]);
		const afterHeal = calls.length;
		expect(await resolver.ownerOf("g")).toEqual({
			ownerID: "r",
			isSubagent: true,
			complete: true,
		});
		expect(calls.length).toBe(afterHeal);
	});

	test("reports an incomplete walk for missing records and cycles", async () => {
		const missing = createSubagentResolver({});
		expect(await missing.ownerOf("s1")).toEqual({
			ownerID: "s1",
			isSubagent: false,
			complete: false,
		});
		const cycle: SessionCommands = {
			get: async ({ sessionID }) => ({
				data: { parentID: sessionID === "a" ? "b" : "a" },
			}),
		};
		const resolver = createSubagentResolver(cycle);
		expect(await resolver.ownerOf("a")).toEqual({
			ownerID: "a",
			isSubagent: true,
			complete: false,
		});
	});
});
