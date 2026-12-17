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

	test("settingsChanged carries the full settings schema", () => {
		const schema = Contract.events.settingsChanged.schema;
		expect(schema.properties.settings).toBe(
			Contract.methods.getSettings.output,
		);
		expect(schema.properties.settings.properties.compactModel).toBeDefined();
	});
});
