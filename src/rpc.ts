/** The RPC contract the sidebar reads context state and settings through. */
export const RPC_ID = "context-watch";

const SETTINGS_PROPERTIES = {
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
	thresholdCompact: { type: "boolean" },
} as const;

const OVERRIDES_SCHEMA = {
	type: "object",
	properties: SETTINGS_PROPERTIES,
	additionalProperties: false,
} as const;

const SETTINGS_SCHEMA = {
	type: "object",
	properties: SETTINGS_PROPERTIES,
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
		"thresholdCompact",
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

const MODEL_REF_SCHEMA = {
	type: "object",
	properties: {
		providerID: { type: "string" },
		id: { type: "string" },
		variant: { type: "string" },
	},
	required: ["providerID", "id"],
	additionalProperties: false,
} as const;

const IDLE_SNAPSHOT_SCHEMA = {
	type: "object",
	properties: {
		armed: { type: "boolean" },
		minTokens: { type: "number" },
		minutes: { type: "number" },
		armedAt: { type: "number" },
		lastRequestAt: { type: "number" },
		deadline: { type: "number" },
		remainingMs: { type: "number" },
		reason: { type: "string" },
	},
	required: ["armed", "minTokens"],
	additionalProperties: false,
} as const;

const CONTEXT_SNAPSHOT_SCHEMA = {
	type: "object",
	properties: {
		tokens: { type: "number" },
		window: { type: "number" },
		percent: { type: "number" },
		compactAt: { type: "number" },
		warnPercent: { type: ["number", "null"] },
		warnTokens: { type: ["number", "null"] },
		over: { type: "boolean" },
		lastStepAt: { type: "number" },
	},
	required: ["warnPercent", "warnTokens", "over"],
	additionalProperties: false,
} as const;

const COMPACTION_SNAPSHOT_SCHEMA = {
	type: "object",
	properties: {
		active: { type: "boolean" },
		startedAt: { type: "number" },
		reason: { type: "string" },
		attemptPending: { type: "boolean" },
		pendingModel: {
			type: "object",
			properties: {
				original: MODEL_REF_SCHEMA,
				compact: MODEL_REF_SCHEMA,
			},
			required: ["original", "compact"],
			additionalProperties: false,
		},
	},
	required: ["active", "attemptPending"],
	additionalProperties: false,
} as const;

const SUBAGENT_SNAPSHOT_SCHEMA = {
	type: "object",
	properties: {
		sessionID: { type: "string" },
		title: { type: "string" },
		agent: { type: "string" },
		startedAt: { type: "number" },
		elapsedMs: { type: "number" },
		idle: IDLE_SNAPSHOT_SCHEMA,
	},
	required: ["sessionID", "startedAt", "elapsedMs", "idle"],
	additionalProperties: false,
} as const;

const SESSION_SNAPSHOT_SCHEMA = {
	type: "object",
	properties: {
		sessionID: { type: "string" },
		title: { type: "string" },
		directory: { type: "string" },
		parentID: { type: "string" },
		isSubagent: { type: "boolean" },
		agent: { type: "string" },
		model: MODEL_REF_SCHEMA,
		state: {
			type: "string",
			enum: ["idle", "busy", "retry", "compacting", "unknown"],
		},
		outcome: { type: "string" },
		context: CONTEXT_SNAPSHOT_SCHEMA,
		compaction: COMPACTION_SNAPSHOT_SCHEMA,
		idle: IDLE_SNAPSHOT_SCHEMA,
		overrideCount: { type: "number" },
		thresholdCompact: { type: "boolean" },
		compactSubagents: { type: "boolean" },
		subagents: {
			type: "array",
			items: SUBAGENT_SNAPSHOT_SCHEMA,
		},
	},
	required: [
		"sessionID",
		"isSubagent",
		"state",
		"context",
		"compaction",
		"idle",
		"overrideCount",
		"thresholdCompact",
		"compactSubagents",
		"subagents",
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
		snapshot: {
			input: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					generatedAt: { type: "number" },
					sessions: {
						type: "array",
						items: SESSION_SNAPSHOT_SCHEMA,
					},
				},
				required: ["ok", "generatedAt", "sessions"],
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
		getSessionSettings: {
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
					error: { type: "string" },
					sessionID: { type: "string" },
					ownerSessionID: { type: "string" },
					ownerTitle: { type: "string" },
					isSubagent: { type: "boolean" },
					overrides: OVERRIDES_SCHEMA,
					overrideCount: { type: "number" },
					global: SETTINGS_SCHEMA,
					effective: SETTINGS_SCHEMA,
				},
				required: ["ok"],
				additionalProperties: false,
			},
		},
		setSessionOverride: {
			input: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					key: { type: "string" },
					value: {},
				},
				required: ["sessionID", "key", "value"],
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
		resetSessionOverride: {
			input: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					key: { type: "string" },
				},
				required: ["sessionID", "key"],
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
		resetSessionAllOverrides: {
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
		overridesChanged: {
			schema: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					overrides: OVERRIDES_SCHEMA,
					count: { type: "number" },
				},
				required: ["sessionID", "overrides", "count"],
				additionalProperties: false,
			},
		},
		activityChanged: {
			schema: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					kind: { type: "string" },
				},
				additionalProperties: false,
			},
		},
	},
} as const;
