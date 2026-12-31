import { describe, expect, test } from "bun:test";

import { Contract } from "../src/rpc";

describe("RPC contract", () => {
	test("getSettings schema declares compactModel and requires it", () => {
		const output = Contract.methods.getSettings.output;
		expect(output.properties.compactModel).toEqual({
			type: ["object", "null"],
			properties: {
				providerID: { type: "string" },
				id: { type: "string" },
				variant: { type: "string" },
			},
			required: ["providerID", "id"],
			additionalProperties: false,
		});
		expect(output.required).toContain("compactModel");
	});

	test("getSettings schema declares idle compaction settings and requires them", () => {
		const output = Contract.methods.getSettings.output;
		expect(output.properties.idleCompactMinutes).toEqual({
			anyOf: [{ type: "number" }, { type: "string", enum: ["auto"] }],
		});
		expect(output.properties.idleCompactMinTokens).toEqual({ type: "number" });
		expect(output.properties.idleCompactByModel).toEqual({
			type: "object",
			additionalProperties: { type: "number" },
		});
		expect(output.properties.idleCompactSubagents).toEqual({ type: "boolean" });
		expect(output.properties.compactSubagents).toEqual({ type: "boolean" });
		expect(output.properties.thresholdCompact).toEqual({ type: "boolean" });
		expect(output.required).toContain("idleCompactMinutes");
		expect(output.required).toContain("idleCompactMinTokens");
		expect(output.required).toContain("idleCompactByModel");
		expect(output.required).toContain("idleCompactSubagents");
		expect(output.required).toContain("compactSubagents");
		expect(output.required).toContain("thresholdCompact");
	});

	test("settingsChanged carries the full settings schema", () => {
		const schema = Contract.events.settingsChanged.schema;
		expect(schema.properties.settings).toBe(
			Contract.methods.getSettings.output,
		);
		expect(schema.properties.settings.properties.compactModel).toBeDefined();
		expect(schema.properties.settings.properties.idleCompactMinutes).toBe(
			Contract.methods.getSettings.output.properties.idleCompactMinutes,
		);
		expect(schema.properties.settings.properties.idleCompactMinTokens).toEqual({
			type: "number",
		});
		expect(schema.properties.settings.properties.idleCompactByModel).toEqual({
			type: "object",
			additionalProperties: { type: "number" },
		});
		expect(schema.properties.settings.properties.idleCompactSubagents).toEqual({
			type: "boolean",
		});
		expect(schema.properties.settings.properties.compactSubagents).toEqual({
			type: "boolean",
		});
		expect(schema.properties.settings.properties.thresholdCompact).toEqual({
			type: "boolean",
		});
	});

	test("snapshot method declares the empty input and session snapshot output", () => {
		const method = Contract.methods.snapshot;
		expect(method.input).toEqual({
			type: "object",
			properties: {},
			additionalProperties: false,
		});
		expect(method.output.required).toEqual(["ok", "generatedAt", "sessions"]);
		expect(method.output.properties.ok).toEqual({ type: "boolean" });
		expect(method.output.properties.generatedAt).toEqual({ type: "number" });
		const item = method.output.properties.sessions.items;
		expect(item.properties.sessionID).toEqual({ type: "string" });
		expect(item.properties.isSubagent).toEqual({ type: "boolean" });
		expect(item.properties.state).toEqual({
			type: "string",
			enum: ["idle", "busy", "retry", "compacting", "unknown"],
		});
		expect(item.required).toContain("sessionID");
		expect(item.required).toContain("isSubagent");
		expect(item.required).toContain("state");
		expect(item.required).toContain("context");
		expect(item.required).toContain("compaction");
		expect(item.required).toContain("idle");
		expect(item.required).toContain("overrideCount");
		expect(item.required).toContain("subagents");
		expect(item.properties.overrideCount).toEqual({ type: "number" });
		expect(item.properties.idle.properties.reason).toEqual({
			type: "string",
		});
		expect(item.properties.context.properties.compactAt).toEqual({
			type: "number",
		});
		expect(item.properties.context.required).toEqual([
			"warnPercent",
			"warnTokens",
			"over",
		]);
		expect(item.properties.compaction.required).toEqual([
			"active",
			"attemptPending",
		]);
		expect(item.properties.idle.required).toEqual(["armed", "minTokens"]);
		expect(item.properties.subagents.items.required).toEqual([
			"sessionID",
			"startedAt",
			"elapsedMs",
			"idle",
		]);
	});

	test("activityChanged event carries optional sessionID and kind", () => {
		const schema = Contract.events.activityChanged.schema;
		expect(schema).toEqual({
			type: "object",
			properties: {
				sessionID: { type: "string" },
				kind: { type: "string" },
			},
			additionalProperties: false,
		});
	});

	test("idleStatus output shape stays unchanged", () => {
		const output = Contract.methods.idleStatus.output;
		expect(output.properties.idle).toEqual({
			type: "object",
			properties: {
				armed: { type: "boolean" },
				minTokens: { type: "number" },
				minutes: { type: "number" },
				deadline: { type: "number" },
				remainingMs: { type: "number" },
			},
			required: ["armed", "minTokens"],
			additionalProperties: false,
		});
	});
});

describe("session override RPC contract", () => {
	test("getSessionSettings returns overrides, owner and resolved settings", () => {
		const method = Contract.methods.getSessionSettings;
		expect(method.input.required).toEqual(["sessionID"]);
		expect(method.output.required).toEqual(["ok"]);
		expect(method.output.properties.overrides).toEqual({
			type: "object",
			properties: Contract.methods.getSettings.output.properties,
			additionalProperties: false,
		});
		expect(method.output.properties.global).toBe(
			Contract.methods.getSettings.output,
		);
		expect(method.output.properties.effective).toBe(
			Contract.methods.getSettings.output,
		);
		expect(method.output.properties.ownerSessionID).toEqual({
			type: "string",
		});
		expect(method.output.properties.ownerTitle).toEqual({ type: "string" });
		expect(method.output.properties.isSubagent).toEqual({ type: "boolean" });
		expect(method.output.properties.overrideCount).toEqual({ type: "number" });
	});

	test("set and reset calls are separate and require a session ID", () => {
		expect(Contract.methods.setSessionOverride.input.required).toEqual([
			"sessionID",
			"key",
			"value",
		]);
		expect(Contract.methods.resetSessionOverride.input.required).toEqual([
			"sessionID",
			"key",
		]);
		expect(Contract.methods.resetSessionAllOverrides.input.required).toEqual([
			"sessionID",
		]);
		for (const method of [
			Contract.methods.setSessionOverride,
			Contract.methods.resetSessionOverride,
			Contract.methods.resetSessionAllOverrides,
		]) {
			expect(method.output.required).toEqual(["ok"]);
			expect(method.output.properties.error).toEqual({ type: "string" });
		}
	});

	test("overridesChanged carries sessionID, overrides and count", () => {
		const schema = Contract.events.overridesChanged.schema;
		expect(schema.required).toEqual(["sessionID", "overrides", "count"]);
		expect(schema.properties.overrides).toEqual({
			type: "object",
			properties: Contract.methods.getSettings.output.properties,
			additionalProperties: false,
		});
		expect(schema.properties.count).toEqual({ type: "number" });
	});
});
