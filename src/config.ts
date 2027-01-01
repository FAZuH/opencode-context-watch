/**
 * Config module — the plugin's configuration domain.
 *
 * Pure validation of the options object opencode hands the plugin through
 * `ctx.options`, with per-key fallback to defaults and a problem per rejected
 * value. No filesystem, no environment: opencode owns both now.
 */

import type { ModelRef } from "./types";

export type CompactModel = ModelRef | null;
export type IdleCompactByModel = Record<string, number>;
/** Minutes, or `"auto"` to follow the model's prompt-cache lifetime. */
export type IdleCompactMinutes = number | "auto";

export interface ContextWatchOptions {
	warnPercent?: number | null;
	warnTokens?: number | null;
	windowTokens?: number | null;
	rearmPercent?: number;
	rearmTokens?: number;
	verbose?: boolean;
	message?: string;
	compactModel?: CompactModel;
	idleCompactMinutes?: IdleCompactMinutes;
	idleCompactMinTokens?: number;
	idleCompactByModel?: IdleCompactByModel;
	idleCompactSubagents?: boolean;
	compactSubagents?: boolean;
	thresholdCompact?: boolean;
}

export interface ConfigProblem {
	key: string;
	message: string;
}

export const DEFAULTS: Required<ContextWatchOptions> = {
	warnPercent: 0.77,
	warnTokens: 150_000,
	windowTokens: null,
	rearmPercent: 5,
	rearmTokens: 5_000,
	verbose: false,
	message: `[context-watch] Context is {usage}.
Limits set for this session: warning at {warnPercent}% of the {window}-token window or {warnTokens} tokens; automatic compaction at {compactAt} tokens.
1. Persist only what your workflow requires: scratch space, memory, or task notes.
2. Call the compact_context tool to compact now and continue. If you do not, the plugin compacts this session itself at the compaction threshold, at the next step boundary or when the turn ends.`,
	compactModel: null,
	idleCompactMinutes: "auto",
	idleCompactMinTokens: 200_000,
	idleCompactByModel: {},
	idleCompactSubagents: false,
	compactSubagents: false,
	thresholdCompact: true,
};

export const COMPACT_MODEL_EXPECTED =
	"a model ref with non-empty providerID and id and optional non-empty variant, or null";

export const IDLE_COMPACT_BY_MODEL_EXPECTED =
	'a map of "providerID/modelID" to a number greater than or equal to 0';

const COMPACT_MODEL_KEYS = new Set(["providerID", "id", "variant"]);

export function parseCompactModel(
	value: unknown,
): { ok: true; value: CompactModel } | { ok: false } {
	if (value === null) return { ok: true, value: null };
	if (typeof value !== "object" || Array.isArray(value)) return { ok: false };
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!COMPACT_MODEL_KEYS.has(key)) return { ok: false };
	}
	const providerID = record.providerID;
	const id = record.id;
	const variant = record.variant;
	if (
		typeof providerID !== "string" ||
		providerID.trim().length === 0 ||
		typeof id !== "string" ||
		id.trim().length === 0
	) {
		return { ok: false };
	}
	if (
		variant !== undefined &&
		(typeof variant !== "string" || variant.trim().length === 0)
	) {
		return { ok: false };
	}
	return {
		ok: true,
		value: {
			providerID: providerID.trim(),
			id: id.trim(),
			...(variant !== undefined ? { variant: variant.trim() } : {}),
		},
	};
}

export function parseIdleCompactByModel(
	value: unknown,
): { ok: true; value: IdleCompactByModel } | { ok: false } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false };
	}
	const record = value as Record<string, unknown>;
	const parsed: IdleCompactByModel = {};
	for (const rawKey of Object.keys(record)) {
		const slash = rawKey.indexOf("/");
		if (slash <= 0 || slash === rawKey.length - 1) return { ok: false };
		const providerID = rawKey.slice(0, slash).trim();
		const id = rawKey.slice(slash + 1).trim();
		if (providerID.length === 0 || id.length === 0) return { ok: false };
		const minutes = record[rawKey];
		if (
			typeof minutes !== "number" ||
			!Number.isFinite(minutes) ||
			minutes < 0
		) {
			return { ok: false };
		}
		parsed[`${providerID}/${id}`] = minutes;
	}
	return { ok: true, value: parsed };
}

const CONFIG_KEYS = new Set(Object.keys(DEFAULTS));

export function resolveOptions(raw: unknown): {
	options: Required<ContextWatchOptions>;
	problems: ConfigProblem[];
} {
	const problems: ConfigProblem[] = [];
	let conf: Record<string, unknown> = {};
	if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
		conf = raw as Record<string, unknown>;
	} else if (raw !== undefined) {
		problems.push({
			key: "options",
			message: `must be an object (got ${JSON.stringify(raw)})`,
		});
	}

	for (const key of Object.keys(conf)) {
		if (!CONFIG_KEYS.has(key)) {
			problems.push({ key, message: `unknown option "${key}" (ignored)` });
		}
	}

	// Booleans, null and objects are not numbers, so they fail validation rather
	// than coercing to 0/1 behind the user's back.
	const toNumber = (value: unknown): number =>
		typeof value === "number" || typeof value === "string"
			? Number(value)
			: Number.NaN;

	const num = (
		key: keyof ContextWatchOptions,
		expected: string,
		test: (n: number) => boolean,
	): number => {
		const value = conf[key];
		if (value === undefined) return DEFAULTS[key] as number;
		const n = toNumber(value);
		if (Number.isFinite(n) && test(n)) return n;
		problems.push({
			key,
			message: `must be ${expected} (got ${JSON.stringify(value)})`,
		});
		return DEFAULTS[key] as number;
	};

	const numOrNull = (
		key: "warnPercent" | "warnTokens",
		expected: string,
		test: (n: number) => boolean,
	): number | null => {
		const value = conf[key];
		if (value === undefined) return DEFAULTS[key] as number;
		if (value === null) return null;
		const n = toNumber(value);
		if (Number.isFinite(n) && test(n)) return n;
		problems.push({
			key,
			message: `must be ${expected} or null (got ${JSON.stringify(value)})`,
		});
		return DEFAULTS[key] as number;
	};

	const warnPercent = numOrNull(
		"warnPercent",
		"a number greater than 0 and at most 100",
		(n) => n > 0 && n <= 100,
	);
	const warnTokens = numOrNull("warnTokens", "a positive number", (n) => n > 0);
	const rearmPercent = num("rearmPercent", "a positive number", (n) => n > 0);
	const rearmTokens = num("rearmTokens", "a positive number", (n) => n > 0);
	const idleCompactMinutes: IdleCompactMinutes =
		conf.idleCompactMinutes === "auto"
			? "auto"
			: num(
					"idleCompactMinutes",
					'"auto" or a number greater than or equal to 0',
					(n) => n >= 0,
				);

	let idleCompactMinTokens = DEFAULTS.idleCompactMinTokens;
	if (conf.idleCompactMinTokens !== undefined) {
		const value = conf.idleCompactMinTokens;
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
			idleCompactMinTokens = value;
		} else {
			problems.push({
				key: "idleCompactMinTokens",
				message: `must be a number greater than or equal to 0 (got ${JSON.stringify(value)})`,
			});
		}
	}

	const windowValue = conf.windowTokens;
	let windowTokens: number | null = DEFAULTS.windowTokens;
	if (windowValue !== undefined && windowValue !== null) {
		const n = toNumber(windowValue);
		if (Number.isFinite(n) && n > 0) {
			windowTokens = n;
		} else {
			problems.push({
				key: "windowTokens",
				message: `must be a positive number or null (got ${JSON.stringify(windowValue)})`,
			});
		}
	}

	const verboseValue = conf.verbose;
	let verbose = DEFAULTS.verbose;
	if (verboseValue !== undefined) {
		if (typeof verboseValue === "boolean") {
			verbose = verboseValue;
		} else {
			problems.push({
				key: "verbose",
				message: `must be a boolean (got ${JSON.stringify(verboseValue)})`,
			});
		}
	}

	let message = DEFAULTS.message;
	if (conf.message !== undefined) {
		if (typeof conf.message === "string" && conf.message.trim().length > 0) {
			message = conf.message;
		} else {
			problems.push({
				key: "message",
				message: `must be a non-empty string (got ${JSON.stringify(conf.message)})`,
			});
		}
	}

	let idleCompactSubagents = DEFAULTS.idleCompactSubagents;
	if (conf.idleCompactSubagents !== undefined) {
		if (typeof conf.idleCompactSubagents === "boolean") {
			idleCompactSubagents = conf.idleCompactSubagents;
		} else {
			problems.push({
				key: "idleCompactSubagents",
				message: `must be a boolean (got ${JSON.stringify(conf.idleCompactSubagents)})`,
			});
		}
	}

	let compactSubagents = DEFAULTS.compactSubagents;
	if (conf.compactSubagents !== undefined) {
		if (typeof conf.compactSubagents === "boolean") {
			compactSubagents = conf.compactSubagents;
		} else {
			problems.push({
				key: "compactSubagents",
				message: `must be a boolean (got ${JSON.stringify(conf.compactSubagents)})`,
			});
		}
	}

	let thresholdCompact = DEFAULTS.thresholdCompact;
	if (conf.thresholdCompact !== undefined) {
		if (typeof conf.thresholdCompact === "boolean") {
			thresholdCompact = conf.thresholdCompact;
		} else {
			problems.push({
				key: "thresholdCompact",
				message: `must be a boolean (got ${JSON.stringify(conf.thresholdCompact)})`,
			});
		}
	}

	let compactModel: CompactModel = DEFAULTS.compactModel;
	if (conf.compactModel !== undefined) {
		const parsed = parseCompactModel(conf.compactModel);
		if (parsed.ok) {
			compactModel = parsed.value;
		} else {
			problems.push({
				key: "compactModel",
				message: `must be ${COMPACT_MODEL_EXPECTED} (got ${JSON.stringify(conf.compactModel)})`,
			});
		}
	}

	let idleCompactByModel: IdleCompactByModel = {};
	if (conf.idleCompactByModel !== undefined) {
		const parsed = parseIdleCompactByModel(conf.idleCompactByModel);
		if (parsed.ok) {
			idleCompactByModel = parsed.value;
		} else {
			problems.push({
				key: "idleCompactByModel",
				message: `must be ${IDLE_COMPACT_BY_MODEL_EXPECTED} (got ${JSON.stringify(conf.idleCompactByModel)})`,
			});
		}
	}

	return {
		options: {
			warnPercent:
				warnPercent === null
					? null
					: warnPercent > 1
						? warnPercent / 100
						: warnPercent,
			warnTokens,
			windowTokens,
			rearmPercent,
			rearmTokens,
			verbose,
			message,
			compactModel,
			idleCompactMinutes,
			idleCompactMinTokens,
			idleCompactByModel,
			idleCompactSubagents,
			compactSubagents,
			thresholdCompact,
		},
		problems,
	};
}
