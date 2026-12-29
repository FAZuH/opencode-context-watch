/**
 * Settings module — the plugin's live settings store.
 *
 * Reads the XDG state file fresh on each call, layers stored values over
 * `ctx.options` over defaults, and writes one validated key atomically.
 */

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
	COMPACT_MODEL_EXPECTED,
	type ContextWatchOptions,
	DEFAULTS,
	IDLE_COMPACT_BY_MODEL_EXPECTED,
	parseCompactModel,
	parseIdleCompactByModel,
	resolveOptions,
} from "./config";

const PREFIX = "[context-watch]";

export interface ContextWatchSettings extends Required<ContextWatchOptions> {
	sidebar: boolean;
}

export const DEFAULT_SETTINGS: ContextWatchSettings = {
	...DEFAULTS,
	sidebar: true,
};

export type SettingKey = keyof ContextWatchSettings;
export type SettingValue = ContextWatchSettings[SettingKey];
export type SessionOverrides = Partial<ContextWatchSettings>;

export type SettingValidation =
	| { ok: true; key: SettingKey; value: SettingValue }
	| { ok: false; error: string };

export interface SetSettingResult {
	ok: boolean;
	error?: string;
}

export function stateHome(): string {
	const override = process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME;
	if (typeof override === "string" && override.length > 0) return override;
	const xdg = process.env.XDG_STATE_HOME;
	const base =
		typeof xdg === "string" && xdg.length > 0
			? xdg
			: join(homedir(), ".local", "state");
	return join(base, "opencode", "context-watch");
}

export function settingsFile(): string {
	return join(stateHome(), "settings.json");
}

function readStoredRaw(): Record<string, unknown> {
	const file = settingsFile();
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") {
			const message = err instanceof Error ? err.message : String(err);
			console.error(`${PREFIX} settings file ${file} unreadable: ${message}`);
		}
		return {};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`${PREFIX} settings file ${file} is malformed: ${message}`);
		return {};
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		console.error(
			`${PREFIX} settings file ${file} is malformed: root must be an object`,
		);
		return {};
	}
	return parsed as Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function readStoredGlobals(
	raw: Record<string, unknown>,
): Partial<ContextWatchSettings> {
	const stored: Partial<ContextWatchSettings> = {};
	const storedRecord = stored as Record<string, unknown>;

	if (Object.hasOwn(raw, "sidebar")) {
		const value = raw.sidebar;
		if (typeof value === "boolean") {
			stored.sidebar = value;
		} else {
			console.error(
				`${PREFIX} sidebar: must be a boolean (got ${JSON.stringify(value)})`,
			);
		}
	}

	for (const key of Object.keys(DEFAULTS)) {
		if (!Object.hasOwn(raw, key)) continue;
		const resolved = resolveOptions({ [key]: raw[key] });
		if (resolved.problems.length > 0) {
			for (const problem of resolved.problems) {
				console.error(`${PREFIX} ${problem.key}: ${problem.message}`);
			}
			continue;
		}
		storedRecord[key] = resolved.options[key as keyof ContextWatchOptions];
	}

	return stored;
}

function readStoredOverrides(
	raw: Record<string, unknown>,
): Record<string, SessionOverrides> {
	const result: Record<string, SessionOverrides> = {};
	if (!Object.hasOwn(raw, "sessionOverrides")) return result;
	const root = raw.sessionOverrides;
	if (!isRecord(root)) {
		console.error(
			`${PREFIX} sessionOverrides: must be an object (got ${JSON.stringify(root)})`,
		);
		return result;
	}
	for (const sessionID of Object.keys(root)) {
		if (sessionID.trim().length === 0) {
			console.error(`${PREFIX} sessionOverrides: empty session ID (ignored)`);
			continue;
		}
		const entry = root[sessionID];
		if (!isRecord(entry)) {
			console.error(
				`${PREFIX} sessionOverrides.${sessionID}: must be an object (got ${JSON.stringify(entry)})`,
			);
			continue;
		}
		const parsed: SessionOverrides = {};
		const parsedRecord = parsed as Record<string, unknown>;
		for (const key of Object.keys(entry)) {
			if (!Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
			const validated = validateSetting(key, entry[key]);
			if (!validated.ok) {
				console.error(
					`${PREFIX} sessionOverrides.${sessionID}.${key}: ${validated.error}`,
				);
				continue;
			}
			parsedRecord[key] = validated.value;
		}
		if (Object.keys(parsed).length > 0) result[sessionID] = parsed;
	}
	return result;
}

function mergeStoredSettings(
	optionsRaw: unknown,
	stored: Partial<ContextWatchSettings>,
): ContextWatchSettings {
	const base = resolveOptions(optionsRaw).options;
	const pick = <K extends keyof ContextWatchSettings>(
		key: K,
		fallback: ContextWatchSettings[K],
	): ContextWatchSettings[K] => {
		const value = stored[key];
		return value === undefined ? fallback : value;
	};
	return {
		sidebar: pick("sidebar", DEFAULT_SETTINGS.sidebar),
		warnPercent: pick("warnPercent", base.warnPercent),
		warnTokens: pick("warnTokens", base.warnTokens),
		windowTokens: pick("windowTokens", base.windowTokens),
		rearmPercent: pick("rearmPercent", base.rearmPercent),
		rearmTokens: pick("rearmTokens", base.rearmTokens),
		verbose: pick("verbose", base.verbose),
		message: pick("message", base.message),
		compactModel: pick("compactModel", base.compactModel),
		idleCompactMinutes: pick("idleCompactMinutes", base.idleCompactMinutes),
		idleCompactMinTokens: pick(
			"idleCompactMinTokens",
			base.idleCompactMinTokens,
		),
		idleCompactByModel: pick("idleCompactByModel", base.idleCompactByModel),
		idleCompactSubagents: pick(
			"idleCompactSubagents",
			base.idleCompactSubagents,
		),
		compactSubagents: pick("compactSubagents", base.compactSubagents),
		thresholdCompact: pick("thresholdCompact", base.thresholdCompact),
	};
}

export interface SettingsState {
	global: ContextWatchSettings;
	overrides: Record<string, SessionOverrides>;
}

/** One settings-file read for global settings and every session override. */
export function readSettingsState(optionsRaw: unknown): SettingsState {
	const raw = readStoredRaw();
	return {
		global: mergeStoredSettings(optionsRaw, readStoredGlobals(raw)),
		overrides: readStoredOverrides(raw),
	};
}

export function readSettings(optionsRaw: unknown): ContextWatchSettings {
	return readSettingsState(optionsRaw).global;
}

export function applyOverrides(
	global: ContextWatchSettings,
	overrides: SessionOverrides | undefined,
): ContextWatchSettings {
	return overrides && Object.keys(overrides).length > 0
		? { ...global, ...overrides }
		: global;
}

export function readSessionOverrides(sessionID: string): SessionOverrides {
	return readSettingsState(undefined).overrides[sessionID] ?? {};
}

export function sessionOverrideSessionIDs(): string[] {
	return Object.keys(readSettingsState(undefined).overrides);
}

export function validateSetting(
	key: unknown,
	value: unknown,
): SettingValidation {
	if (typeof key !== "string" || !Object.hasOwn(DEFAULT_SETTINGS, key)) {
		return { ok: false, error: `unknown setting "${String(key)}"` };
	}

	switch (key as SettingKey) {
		case "sidebar":
			if (typeof value !== "boolean") {
				return { ok: false, error: "sidebar must be a boolean" };
			}
			return { ok: true, key: "sidebar", value };
		case "verbose":
			if (typeof value !== "boolean") {
				return { ok: false, error: "verbose must be a boolean" };
			}
			return { ok: true, key: "verbose", value };
		case "message":
			if (typeof value !== "string" || value.trim().length === 0) {
				return { ok: false, error: "message must be a non-empty string" };
			}
			return { ok: true, key: "message", value };
		case "compactModel": {
			const parsed = parseCompactModel(value);
			if (!parsed.ok) {
				return {
					ok: false,
					error: `compactModel must be ${COMPACT_MODEL_EXPECTED}`,
				};
			}
			return { ok: true, key: "compactModel", value: parsed.value };
		}
		case "idleCompactMinutes": {
			if (value === "auto") {
				return { ok: true, key: "idleCompactMinutes", value };
			}
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
				return {
					ok: false,
					error:
						'idleCompactMinutes must be "auto" or a number greater than or equal to 0',
				};
			}
			return {
				ok: true,
				key: "idleCompactMinutes",
				value: resolveOptions({ idleCompactMinutes: value }).options
					.idleCompactMinutes,
			};
		}
		case "idleCompactMinTokens": {
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
				return {
					ok: false,
					error:
						"idleCompactMinTokens must be a number greater than or equal to 0",
				};
			}
			return { ok: true, key: "idleCompactMinTokens", value };
		}
		case "idleCompactSubagents": {
			if (typeof value !== "boolean") {
				return {
					ok: false,
					error: "idleCompactSubagents must be a boolean",
				};
			}
			return { ok: true, key: "idleCompactSubagents", value };
		}
		case "compactSubagents": {
			if (typeof value !== "boolean") {
				return {
					ok: false,
					error: "compactSubagents must be a boolean",
				};
			}
			return { ok: true, key: "compactSubagents", value };
		}
		case "thresholdCompact": {
			if (typeof value !== "boolean") {
				return {
					ok: false,
					error: "thresholdCompact must be a boolean",
				};
			}
			return { ok: true, key: "thresholdCompact", value };
		}
		case "idleCompactByModel": {
			const parsed = parseIdleCompactByModel(value);
			if (!parsed.ok) {
				return {
					ok: false,
					error: `idleCompactByModel must be ${IDLE_COMPACT_BY_MODEL_EXPECTED}`,
				};
			}
			return {
				ok: true,
				key: "idleCompactByModel",
				value: parsed.value,
			};
		}
		case "warnPercent": {
			if (value !== null && typeof value !== "number") {
				return {
					ok: false,
					error:
						"warnPercent must be a number greater than 0 and at most 100 or null",
				};
			}
			const resolved = resolveOptions({ warnPercent: value });
			if (resolved.problems.length > 0) {
				return {
					ok: false,
					error:
						"warnPercent must be a number greater than 0 and at most 100 or null",
				};
			}
			return {
				ok: true,
				key: "warnPercent",
				value: resolved.options.warnPercent,
			};
		}
		case "warnTokens": {
			if (value !== null && typeof value !== "number") {
				return {
					ok: false,
					error: "warnTokens must be a positive number or null",
				};
			}
			const resolved = resolveOptions({ warnTokens: value });
			if (resolved.problems.length > 0) {
				return {
					ok: false,
					error: "warnTokens must be a positive number or null",
				};
			}
			return {
				ok: true,
				key: "warnTokens",
				value: resolved.options.warnTokens,
			};
		}
		case "windowTokens": {
			if (value !== null && typeof value !== "number") {
				return {
					ok: false,
					error: "windowTokens must be a positive number or null",
				};
			}
			const resolved = resolveOptions({ windowTokens: value });
			if (resolved.problems.length > 0) {
				return {
					ok: false,
					error: "windowTokens must be a positive number or null",
				};
			}
			return {
				ok: true,
				key: "windowTokens",
				value: resolved.options.windowTokens,
			};
		}
		case "rearmPercent": {
			if (typeof value !== "number") {
				return { ok: false, error: "rearmPercent must be a positive number" };
			}
			const resolved = resolveOptions({ rearmPercent: value });
			if (resolved.problems.length > 0) {
				return { ok: false, error: "rearmPercent must be a positive number" };
			}
			return {
				ok: true,
				key: "rearmPercent",
				value: resolved.options.rearmPercent,
			};
		}
		case "rearmTokens": {
			if (typeof value !== "number") {
				return { ok: false, error: "rearmTokens must be a positive number" };
			}
			const resolved = resolveOptions({ rearmTokens: value });
			if (resolved.problems.length > 0) {
				return { ok: false, error: "rearmTokens must be a positive number" };
			}
			return {
				ok: true,
				key: "rearmTokens",
				value: resolved.options.rearmTokens,
			};
		}
	}
}

function writeStoredRaw(raw: Record<string, unknown>): SetSettingResult {
	const file = settingsFile();
	const temp = `${file}.${process.pid}-${randomUUID()}.tmp`;
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
		chmodSync(temp, 0o600);
		renameSync(temp, file);
		return { ok: true };
	} catch (err) {
		try {
			unlinkSync(temp);
		} catch {}
		const message = err instanceof Error ? err.message : String(err);
		console.error(`${PREFIX} settings write failed: ${message}`);
		return { ok: false, error: `could not write settings: ${message}` };
	}
}

export function setSetting(key: unknown, value: unknown): SetSettingResult {
	const validated = validateSetting(key, value);
	if (!validated.ok) return { ok: false, error: validated.error };

	const raw = readStoredRaw();
	raw[validated.key] = validated.value;
	return writeStoredRaw(raw);
}

function validSessionID(sessionID: unknown): string | undefined {
	return typeof sessionID === "string" && sessionID.trim().length > 0
		? sessionID
		: undefined;
}

function overrideRoot(raw: Record<string, unknown>): Record<string, unknown> {
	return isRecord(raw.sessionOverrides) ? { ...raw.sessionOverrides } : {};
}

export function setSessionOverride(
	sessionID: unknown,
	key: unknown,
	value: unknown,
): SetSettingResult {
	const id = validSessionID(sessionID);
	if (!id) return { ok: false, error: "sessionID must be a non-empty string" };
	const validated = validateSetting(key, value);
	if (!validated.ok) return { ok: false, error: validated.error };

	const raw = readStoredRaw();
	const root = overrideRoot(raw);
	const existing = isRecord(root[id]) ? root[id] : {};
	root[id] = {
		...(existing as Record<string, unknown>),
		[validated.key]: validated.value,
	};
	raw.sessionOverrides = root;
	return writeStoredRaw(raw);
}

export function resetSessionOverride(
	sessionID: unknown,
	key: unknown,
): SetSettingResult {
	const id = validSessionID(sessionID);
	if (!id) return { ok: false, error: "sessionID must be a non-empty string" };
	if (typeof key !== "string" || !Object.hasOwn(DEFAULT_SETTINGS, key)) {
		return { ok: false, error: `unknown setting "${String(key)}"` };
	}
	const raw = readStoredRaw();
	if (!isRecord(raw.sessionOverrides)) return { ok: true };
	const root = { ...raw.sessionOverrides };
	const entry = root[id];
	if (!isRecord(entry) || !Object.hasOwn(entry, key)) return { ok: true };
	const next = { ...entry };
	Reflect.deleteProperty(next, key);
	if (Object.keys(next).length === 0) Reflect.deleteProperty(root, id);
	else root[id] = next;
	if (Object.keys(root).length === 0) {
		Reflect.deleteProperty(raw, "sessionOverrides");
	} else raw.sessionOverrides = root;
	return writeStoredRaw(raw);
}

export function resetAllSessionOverrides(sessionID: unknown): SetSettingResult {
	const id = validSessionID(sessionID);
	if (!id) return { ok: false, error: "sessionID must be a non-empty string" };
	const raw = readStoredRaw();
	if (
		!isRecord(raw.sessionOverrides) ||
		!Object.hasOwn(raw.sessionOverrides, id)
	) {
		return { ok: true };
	}
	const root = { ...raw.sessionOverrides };
	Reflect.deleteProperty(root, id);
	if (Object.keys(root).length === 0) {
		Reflect.deleteProperty(raw, "sessionOverrides");
	} else raw.sessionOverrides = root;
	return writeStoredRaw(raw);
}

/** Remove a deleted session's overrides; returns true when the file changed. */
export function removeSessionOverrides(sessionID: string): boolean {
	const id = validSessionID(sessionID);
	if (!id) return false;
	const raw = readStoredRaw();
	if (
		!isRecord(raw.sessionOverrides) ||
		!Object.hasOwn(raw.sessionOverrides, id)
	) {
		return false;
	}
	const root = { ...raw.sessionOverrides };
	Reflect.deleteProperty(root, id);
	if (Object.keys(root).length === 0) {
		Reflect.deleteProperty(raw, "sessionOverrides");
	} else raw.sessionOverrides = root;
	return writeStoredRaw(raw).ok;
}
