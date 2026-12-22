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
		compactModel: {
			type: ["object", "null"],
			properties: {
				providerID: { type: "string" },
				id: { type: "string" },
				variant: { type: "string" },
			},
			required: ["providerID", "id"],
			additionalProperties: false,
		},
		idleCompactMinutes: {
			anyOf: [{ type: "number" }, { type: "string", enum: ["auto"] }],
		},
		idleCompactMinTokens: { type: "number" },
		idleCompactByModel: {
			type: "object",
			additionalProperties: { type: "number" },
		},
		idleCompactSubagents: { type: "boolean" },
		compactSubagents: { type: "boolean" },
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
		"compactModel",
		"idleCompactMinutes",
		"idleCompactMinTokens",
		"idleCompactByModel",
		"idleCompactSubagents",
		"compactSubagents",
	],
	additionalProperties: false,
} as const;

const IDLE_SCHEMA = {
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
		idleStatus: {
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
					idle: IDLE_SCHEMA,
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
		idleChanged: {
			schema: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					idle: IDLE_SCHEMA,
				},
				required: ["sessionID", "idle"],
				additionalProperties: false,
			},
		},
		settingsChanged: {
			schema: {
				type: "object",
				properties: {
					settings: SETTINGS_SCHEMA,
				},
				required: ["settings"],
				additionalProperties: false,
			},
		},
	},
} as const;
