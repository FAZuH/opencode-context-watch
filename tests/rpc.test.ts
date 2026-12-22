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
		expect(output.required).toContain("idleCompactMinutes");
		expect(output.required).toContain("idleCompactMinTokens");
		expect(output.required).toContain("idleCompactByModel");
		expect(output.required).toContain("idleCompactSubagents");
		expect(output.required).toContain("compactSubagents");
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
	});
});
