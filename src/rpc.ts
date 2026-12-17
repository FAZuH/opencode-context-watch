/** The RPC contract the sidebar reads context state and settings through. */
export const RPC_ID = "context-watch";

const SETTINGS_SCHEMA = {
	type: "object",
	properties: {
		sidebar: { type: "boolean" },
		warnPercent: { type: ["number", "null"] },
		warnTokens: { type: ["number", "null"] },
		windowTokens: { type: ["number", "null"] },
		rearmPercent: { type: "number" },
		rearmTokens: { type: "number" },
		verbose: { type: "boolean" },
		message: { type: "string" },
	},
	required: [
		"sidebar",
		"warnPercent",
		"warnTokens",
		"windowTokens",
		"rearmPercent",
		"rearmTokens",
		"verbose",
		"message",
	],
	additionalProperties: false,
} as const;

export const Contract = {
	id: RPC_ID,
	methods: {
		status: {
			input: {
				type: "object",
				properties: { sessionID: { type: "string" } },
				required: ["sessionID"],
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					status: { type: "object", additionalProperties: true },
				},
				required: ["ok"],
				additionalProperties: false,
			},
		},
		getSettings: {
			input: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			output: SETTINGS_SCHEMA,
		},
		setSetting: {
			input: {
				type: "object",
				properties: {
					key: { type: "string" },
					value: {},
				},
				required: ["key", "value"],
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					error: { type: "string" },
				},
				required: ["ok"],
				additionalProperties: false,
			},
		},
	},
	events: {
		changed: {
			schema: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					status: { type: "object", additionalProperties: true },
				},
				required: ["sessionID", "status"],
				additionalProperties: false,
			},
		},
		settingsChanged: {
			schema: {
				type: "object",
				properties: {
					settings: { type: "object", additionalProperties: true },
				},
				required: ["settings"],
				additionalProperties: false,
			},
		},
	},
} as const;
