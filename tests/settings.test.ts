import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
	DEFAULT_SETTINGS,
	type SettingValidation,
	readSessionOverrides,
	readSettings,
	readSettingsState,
	removeSessionOverrides,
	resetAllSessionOverrides,
	resetSessionOverride,
	sessionOverrideSessionIDs,
	setSessionOverride,
	setSetting,
	settingsFile,
	stateHome,
	validateSetting,
} from "../src/settings";

let baseDir: string | undefined;
let stateDir: string | undefined;
let previousStateHome: string | undefined;
let previousXdgStateHome: string | undefined;

beforeEach(() => {
	previousStateHome = process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME;
	previousXdgStateHome = process.env.XDG_STATE_HOME;
	baseDir = mkdtempSync(join(tmpdir(), "context-watch-settings-"));
	stateDir = join(baseDir, "state");
	process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME = stateDir;
});

afterEach(() => {
	if (previousStateHome === undefined) {
		Reflect.deleteProperty(process.env, "OPENCODE_CONTEXT_WATCH_STATE_HOME");
	} else {
		process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME = previousStateHome;
	}
	if (previousXdgStateHome === undefined) {
		Reflect.deleteProperty(process.env, "XDG_STATE_HOME");
	} else {
		process.env.XDG_STATE_HOME = previousXdgStateHome;
	}
	if (baseDir) rmSync(baseDir, { recursive: true, force: true });
	baseDir = undefined;
	stateDir = undefined;
});

const writeRaw = (content: string) => {
	mkdirSync(stateHome(), { recursive: true });
	writeFileSync(settingsFile(), content);
};

describe("readSettings", () => {
	test("uses defaults with no file and writes nothing", () => {
		expect(readSettings(undefined)).toEqual(DEFAULT_SETTINGS);
		expect(existsSync(stateHome())).toBe(false);
		expect(existsSync(settingsFile())).toBe(false);
	});

	test("falls back to ctx.options over defaults with no file", () => {
		expect(readSettings({ warnPercent: 0.5, verbose: true })).toEqual({
			...DEFAULT_SETTINGS,
			warnPercent: 0.5,
			verbose: true,
		});
	});

	test("fills every known key from defaults for a partial file", () => {
		writeRaw(JSON.stringify({ verbose: true, sidebar: false }));
		expect(readSettings({ warnPercent: 0.5 })).toEqual({
			...DEFAULT_SETTINGS,
			warnPercent: 0.5,
			verbose: true,
			sidebar: false,
		});
	});

	test("ignores unknown stored keys silently", () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			writeRaw(JSON.stringify({ bogus: 1, warnPercent: 0.6 }));
			expect(readSettings(undefined)).toEqual({
				...DEFAULT_SETTINGS,
				warnPercent: 0.6,
			});
			expect(error).not.toHaveBeenCalled();
		} finally {
			error.mockRestore();
		}
	});

	test("a malformed file logs and falls back to options then defaults", () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			writeRaw("{not json");
			expect(readSettings({ warnPercent: 0.5 })).toEqual({
				...DEFAULT_SETTINGS,
				warnPercent: 0.5,
			});
			expect(String(error.mock.calls[0]?.[0])).toContain("[context-watch]");
			expect(String(error.mock.calls[0]?.[0])).toContain("malformed");

			writeRaw("[]");
			expect(readSettings(undefined)).toEqual(DEFAULT_SETTINGS);
			expect(String(error.mock.calls[1]?.[0])).toContain(
				"root must be an object",
			);
		} finally {
			error.mockRestore();
		}
	});

	test("stored values take precedence over options over defaults", () => {
		writeRaw(
			JSON.stringify({
				warnPercent: 0.6,
				warnTokens: 12_345,
				sidebar: false,
			}),
		);
		const settings = readSettings({
			warnPercent: 0.4,
			warnTokens: 999,
			verbose: true,
		});
		expect(settings.warnPercent).toBe(0.6);
		expect(settings.warnTokens).toBe(12_345);
		expect(settings.sidebar).toBe(false);
		expect(settings.verbose).toBe(true);
		expect(settings.windowTokens).toBeNull();
	});

	test("normalizes a percent-style stored warnPercent to a fraction", () => {
		writeRaw(JSON.stringify({ warnPercent: 77 }));
		expect(readSettings(undefined).warnPercent).toBe(0.77);
	});

	test("compactModel layers stored over options over the null default", () => {
		const optionModel = { providerID: "acme", id: "option" };
		const storedModel = { providerID: "acme", id: "stored", variant: "high" };
		expect(readSettings(undefined).compactModel).toBeNull();
		expect(readSettings({ compactModel: optionModel }).compactModel).toEqual(
			optionModel,
		);
		writeRaw(JSON.stringify({ compactModel: storedModel }));
		expect(readSettings({ compactModel: optionModel }).compactModel).toEqual(
			storedModel,
		);
	});

	test("stored compactModel null clears an options override", () => {
		writeRaw(JSON.stringify({ compactModel: null }));
		expect(
			readSettings({
				compactModel: { providerID: "acme", id: "option" },
			}).compactModel,
		).toBeNull();
	});

	test("an invalid stored compactModel logs and falls back to options", () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			writeRaw(JSON.stringify({ compactModel: { providerID: "acme" } }));
			expect(
				readSettings({
					compactModel: { providerID: "acme", id: "option" },
				}).compactModel,
			).toEqual({ providerID: "acme", id: "option" });
			expect(
				error.mock.calls
					.map((call) => String(call[0]))
					.some((m) => m.includes("compactModel")),
			).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("invalid stored keys log and fall back to the next source", () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			writeRaw(
				JSON.stringify({
					warnPercent: "nope",
					verbose: "yes",
					sidebar: "no",
				}),
			);
			const settings = readSettings({ warnPercent: 0.5, verbose: true });
			expect(settings.warnPercent).toBe(0.5);
			expect(settings.verbose).toBe(true);
			expect(settings.sidebar).toBe(true);
			const messages = error.mock.calls.map((call) => String(call[0]));
			expect(messages.some((m) => m.includes("warnPercent"))).toBe(true);
			expect(messages.some((m) => m.includes("verbose"))).toBe(true);
			expect(messages.some((m) => m.includes("sidebar"))).toBe(true);

			writeRaw(JSON.stringify({ warnPercent: "nope" }));
			expect(readSettings(undefined).warnPercent).toBe(
				DEFAULT_SETTINGS.warnPercent,
			);
		} finally {
			error.mockRestore();
		}
	});

	test("idle settings layer stored values over options over defaults", () => {
		expect(readSettings(undefined).idleCompactMinutes).toBe("auto");
		expect(readSettings(undefined).idleCompactMinTokens).toBe(200_000);
		expect(readSettings(undefined).idleCompactByModel).toEqual({});
		expect(readSettings(undefined).idleCompactSubagents).toBe(false);
		expect(
			readSettings({
				idleCompactMinutes: 7,
				idleCompactMinTokens: 700,
				idleCompactByModel: { "acme/fast": 2 },
				idleCompactSubagents: true,
			}),
		).toEqual({
			...DEFAULT_SETTINGS,
			idleCompactMinutes: 7,
			idleCompactMinTokens: 700,
			idleCompactByModel: { "acme/fast": 2 },
			idleCompactSubagents: true,
		});

		writeRaw(
			JSON.stringify({
				idleCompactMinutes: 3,
				idleCompactMinTokens: 400,
				idleCompactByModel: { " acme / fast ": 1, "acme/tiny": 0 },
				idleCompactSubagents: false,
			}),
		);
		expect(
			readSettings({
				idleCompactMinutes: 8,
				idleCompactMinTokens: 500,
				idleCompactByModel: { "acme/fast": 9, "acme/big": 4 },
				idleCompactSubagents: true,
			}),
		).toEqual({
			...DEFAULT_SETTINGS,
			idleCompactMinutes: 3,
			idleCompactMinTokens: 400,
			idleCompactByModel: { "acme/fast": 1, "acme/tiny": 0 },
			idleCompactSubagents: false,
		});
	});

	test("an invalid stored idle setting logs and falls back to options", () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			writeRaw(
				JSON.stringify({
					idleCompactMinutes: -1,
					idleCompactMinTokens: -1,
					idleCompactByModel: { "acme/": 1 },
					idleCompactSubagents: "yes",
				}),
			);
			const settings = readSettings({
				idleCompactMinutes: 2,
				idleCompactMinTokens: 500,
				idleCompactByModel: { "acme/fast": 1 },
				idleCompactSubagents: true,
			});
			expect(settings.idleCompactMinutes).toBe(2);
			expect(settings.idleCompactMinTokens).toBe(500);
			expect(settings.idleCompactByModel).toEqual({ "acme/fast": 1 });
			expect(settings.idleCompactSubagents).toBe(true);
			const messages = error.mock.calls.map((call) => String(call[0]));
			expect(messages.some((m) => m.includes("idleCompactMinutes"))).toBe(true);
			expect(messages.some((m) => m.includes("idleCompactMinTokens"))).toBe(
				true,
			);
			expect(messages.some((m) => m.includes("idleCompactByModel"))).toBe(true);
			expect(messages.some((m) => m.includes("idleCompactSubagents"))).toBe(
				true,
			);
		} finally {
			error.mockRestore();
		}
	});

	test("compactSubagents layers stored values over options over defaults", () => {
		expect(readSettings(undefined).compactSubagents).toBe(false);
		expect(readSettings({ compactSubagents: true }).compactSubagents).toBe(
			true,
		);
		writeRaw(JSON.stringify({ compactSubagents: false }));
		expect(readSettings({ compactSubagents: true }).compactSubagents).toBe(
			false,
		);
		writeRaw(
			JSON.stringify({ compactSubagents: "yes", idleCompactSubagents: "no" }),
		);
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(
				readSettings({
					compactSubagents: true,
					idleCompactSubagents: true,
				}).compactSubagents,
			).toBe(true);
			const messages = error.mock.calls.map((call) => String(call[0]));
			expect(messages.some((m) => m.includes("compactSubagents"))).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("thresholdCompact layers stored values over options over defaults", () => {
		expect(readSettings(undefined).thresholdCompact).toBe(true);
		expect(readSettings({ thresholdCompact: false }).thresholdCompact).toBe(
			false,
		);
		writeRaw(JSON.stringify({ thresholdCompact: false }));
		expect(readSettings({ thresholdCompact: true }).thresholdCompact).toBe(
			false,
		);
		writeRaw(JSON.stringify({ thresholdCompact: "yes" }));
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(readSettings({ thresholdCompact: false }).thresholdCompact).toBe(
				false,
			);
			const messages = error.mock.calls.map((call) => String(call[0]));
			expect(messages.some((m) => m.includes("thresholdCompact"))).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	test("settingsFile follows the override, XDG_STATE_HOME, then home", () => {
		expect(settingsFile()).toBe(join(stateDir as string, "settings.json"));

		const xdg = mkdtempSync(join(tmpdir(), "context-watch-xdg-"));
		try {
			Reflect.deleteProperty(process.env, "OPENCODE_CONTEXT_WATCH_STATE_HOME");
			process.env.XDG_STATE_HOME = xdg;
			expect(stateHome()).toBe(join(xdg, "opencode", "context-watch"));
			expect(settingsFile()).toBe(
				join(xdg, "opencode", "context-watch", "settings.json"),
			);

			process.env.OPENCODE_CONTEXT_WATCH_STATE_HOME = "";
			expect(stateHome()).toBe(join(xdg, "opencode", "context-watch"));

			process.env.XDG_STATE_HOME = "";
			expect(stateHome()).toBe(
				join(homedir(), ".local", "state", "opencode", "context-watch"),
			);
		} finally {
			rmSync(xdg, { recursive: true, force: true });
		}
	});
});

describe("validateSetting", () => {
	test("accepts and canonicalizes boolean and message settings", () => {
		expect(validateSetting("sidebar", false)).toEqual({
			ok: true,
			key: "sidebar",
			value: false,
		});
		expect(validateSetting("verbose", true)).toEqual({
			ok: true,
			key: "verbose",
			value: true,
		});
		expect(validateSetting("idleCompactSubagents", false)).toEqual({
			ok: true,
			key: "idleCompactSubagents",
			value: false,
		});
		expect(validateSetting("idleCompactSubagents", true)).toEqual({
			ok: true,
			key: "idleCompactSubagents",
			value: true,
		});
		expect(validateSetting("compactSubagents", false)).toEqual({
			ok: true,
			key: "compactSubagents",
			value: false,
		});
		expect(validateSetting("compactSubagents", true)).toEqual({
			ok: true,
			key: "compactSubagents",
			value: true,
		});
		expect(validateSetting("thresholdCompact", false)).toEqual({
			ok: true,
			key: "thresholdCompact",
			value: false,
		});
		expect(validateSetting("thresholdCompact", true)).toEqual({
			ok: true,
			key: "thresholdCompact",
			value: true,
		});
		expect(validateSetting("message", "hello")).toEqual({
			ok: true,
			key: "message",
			value: "hello",
		});
	});

	test("accepts and canonicalizes compactModel refs and null", () => {
		expect(validateSetting("compactModel", null)).toEqual({
			ok: true,
			key: "compactModel",
			value: null,
		});
		expect(
			validateSetting("compactModel", { providerID: "acme", id: "tiny" }),
		).toEqual({
			ok: true,
			key: "compactModel",
			value: { providerID: "acme", id: "tiny" },
		});
		expect(
			validateSetting("compactModel", {
				providerID: "acme",
				id: "tiny",
				variant: "low",
			}),
		).toEqual({
			ok: true,
			key: "compactModel",
			value: { providerID: "acme", id: "tiny", variant: "low" },
		});
		expect(
			validateSetting("compactModel", {
				providerID: " acme ",
				id: " tiny ",
				variant: " low ",
			}),
		).toEqual({
			ok: true,
			key: "compactModel",
			value: { providerID: "acme", id: "tiny", variant: "low" },
		});
	});

	test("compactModel rejects malformed refs with a stable error", () => {
		const expected: SettingValidation = {
			ok: false,
			error:
				"compactModel must be a model ref with non-empty providerID and id and optional non-empty variant, or null",
		};
		const invalid = [
			undefined,
			"acme/tiny",
			[],
			[{ providerID: "acme", id: "tiny" }],
			{},
			{ providerID: "acme" },
			{ id: "tiny" },
			{ providerID: "", id: "tiny" },
			{ providerID: "acme", id: " " },
			{ providerID: "acme", id: "tiny", variant: "" },
			{ providerID: "acme", id: "tiny", variant: 1 },
			{ providerID: "acme", id: "tiny", extra: true },
		];
		for (const value of invalid) {
			expect(validateSetting("compactModel", value)).toEqual(expected);
		}
	});

	test("rejects strict type mismatches with stable errors", () => {
		expect(validateSetting("sidebar", "no")).toEqual({
			ok: false,
			error: "sidebar must be a boolean",
		});
		expect(validateSetting("verbose", 1)).toEqual({
			ok: false,
			error: "verbose must be a boolean",
		});
		for (const value of ["true", 1, null, {}, [true]]) {
			expect(validateSetting("idleCompactSubagents", value)).toEqual({
				ok: false,
				error: "idleCompactSubagents must be a boolean",
			});
			expect(validateSetting("compactSubagents", value)).toEqual({
				ok: false,
				error: "compactSubagents must be a boolean",
			});
			expect(validateSetting("thresholdCompact", value)).toEqual({
				ok: false,
				error: "thresholdCompact must be a boolean",
			});
		}
		expect(validateSetting("message", "  ")).toEqual({
			ok: false,
			error: "message must be a non-empty string",
		});
		expect(validateSetting("warnPercent", "0.5")).toEqual({
			ok: false,
			error:
				"warnPercent must be a number greater than 0 and at most 100 or null",
		});
		expect(validateSetting("warnTokens", true)).toEqual({
			ok: false,
			error: "warnTokens must be a positive number or null",
		});
		expect(validateSetting("rearmPercent", null)).toEqual({
			ok: false,
			error: "rearmPercent must be a positive number",
		});
	});

	test("normalizes numeric settings and allows null only where valid", () => {
		expect(validateSetting("warnPercent", 77)).toEqual({
			ok: true,
			key: "warnPercent",
			value: 0.77,
		});
		expect(validateSetting("warnPercent", null)).toEqual({
			ok: true,
			key: "warnPercent",
			value: null,
		});
		expect(validateSetting("warnTokens", null)).toEqual({
			ok: true,
			key: "warnTokens",
			value: null,
		});
		expect(validateSetting("windowTokens", null)).toEqual({
			ok: true,
			key: "windowTokens",
			value: null,
		});
		expect(validateSetting("windowTokens", 1_000)).toEqual({
			ok: true,
			key: "windowTokens",
			value: 1_000,
		});
		expect(validateSetting("rearmPercent", 2)).toEqual({
			ok: true,
			key: "rearmPercent",
			value: 2,
		});
		expect(validateSetting("rearmTokens", 100)).toEqual({
			ok: true,
			key: "rearmTokens",
			value: 100,
		});
		expect(validateSetting("warnPercent", 0).ok).toBe(false);
		expect(validateSetting("warnPercent", 101).ok).toBe(false);
		expect(validateSetting("warnTokens", 0).ok).toBe(false);
		expect(validateSetting("windowTokens", 0).ok).toBe(false);
	});

	test("accepts and canonicalizes idle settings", () => {
		expect(validateSetting("idleCompactMinutes", 0)).toEqual({
			ok: true,
			key: "idleCompactMinutes",
			value: 0,
		});
		expect(validateSetting("idleCompactMinutes", "auto")).toEqual({
			ok: true,
			key: "idleCompactMinutes",
			value: "auto",
		});
		expect(validateSetting("idleCompactMinutes", 2.5)).toEqual({
			ok: true,
			key: "idleCompactMinutes",
			value: 2.5,
		});
		expect(validateSetting("idleCompactMinTokens", 0)).toEqual({
			ok: true,
			key: "idleCompactMinTokens",
			value: 0,
		});
		expect(validateSetting("idleCompactMinTokens", 1_000)).toEqual({
			ok: true,
			key: "idleCompactMinTokens",
			value: 1_000,
		});
		expect(
			validateSetting("idleCompactByModel", {
				" acme / fast ": 1,
				"other/team/tiny": 0,
			}),
		).toEqual({
			ok: true,
			key: "idleCompactByModel",
			value: { "acme/fast": 1, "other/team/tiny": 0 },
		});
		expect(validateSetting("idleCompactByModel", {})).toEqual({
			ok: true,
			key: "idleCompactByModel",
			value: {},
		});
	});

	test("idle settings reject malformed values with stable errors", () => {
		const minutesError: SettingValidation = {
			ok: false,
			error:
				'idleCompactMinutes must be "auto" or a number greater than or equal to 0',
		};
		for (const value of [
			-1,
			null,
			"5",
			true,
			Number.POSITIVE_INFINITY,
			Number.NaN,
		]) {
			expect(validateSetting("idleCompactMinutes", value)).toEqual(
				minutesError,
			);
		}

		const minTokensError: SettingValidation = {
			ok: false,
			error: "idleCompactMinTokens must be a number greater than or equal to 0",
		};
		for (const value of [
			undefined,
			-1,
			"1000",
			null,
			true,
			Number.POSITIVE_INFINITY,
			Number.NaN,
		]) {
			expect(validateSetting("idleCompactMinTokens", value)).toEqual(
				minTokensError,
			);
		}

		const mapError: SettingValidation = {
			ok: false,
			error:
				'idleCompactByModel must be a map of "providerID/modelID" to a number greater than or equal to 0',
		};
		const invalidMaps = [
			undefined,
			null,
			"acme/fast",
			5,
			[],
			[{ "acme/fast": 1 }],
			{ "": 1 },
			{ acme: 1 },
			{ "/fast": 1 },
			{ "acme/": 1 },
			{ " /fast": 1 },
			{ "acme/ ": 1 },
			{ "acme/fast": -1 },
			{ "acme/fast": Number.POSITIVE_INFINITY },
			{ "acme/fast": Number.NaN },
			{ "acme/fast": "1" },
			{ "acme/fast": null },
			{ "acme/fast": true },
			{ "acme/fast": 1, "acme/": 2 },
		];
		for (const value of invalidMaps) {
			expect(validateSetting("idleCompactByModel", value)).toEqual(mapError);
		}
	});

	test("rejects unknown keys", () => {
		expect(validateSetting("bogus", 1)).toEqual({
			ok: false,
			error: 'unknown setting "bogus"',
		});
		expect(validateSetting(null, 1)).toEqual({
			ok: false,
			error: 'unknown setting "null"',
		});
	});
});

describe("setSetting", () => {
	test("writes atomically with mode 0600 and canonical values", () => {
		expect(setSetting("warnPercent", 77)).toEqual({ ok: true });
		const file = settingsFile();
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			warnPercent: 0.77,
		});
		expect(readdirSync(stateHome())).toEqual(["settings.json"]);
	});

	test("writes and clears compactModel while preserving other keys", () => {
		expect(
			setSetting("compactModel", {
				providerID: "acme",
				id: "tiny",
				variant: "low",
			}),
		).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			compactModel: { providerID: "acme", id: "tiny", variant: "low" },
		});
		expect(readSettings(undefined).compactModel).toEqual({
			providerID: "acme",
			id: "tiny",
			variant: "low",
		});

		expect(setSetting("compactModel", null)).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			compactModel: null,
		});

		expect(setSetting("sidebar", false)).toEqual({ ok: true });
		expect(
			setSetting("compactModel", { providerID: "acme", id: "fast" }),
		).toEqual({
			ok: true,
		});
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			compactModel: { providerID: "acme", id: "fast" },
			sidebar: false,
		});
	});

	test("preserves other stored values on a single-key edit", () => {
		expect(setSetting("sidebar", false)).toEqual({ ok: true });
		expect(setSetting("warnPercent", 0.6)).toEqual({ ok: true });
		expect(readSettings({ warnPercent: 0.4, verbose: true })).toEqual({
			...DEFAULT_SETTINGS,
			sidebar: false,
			warnPercent: 0.6,
			verbose: true,
		});
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			sidebar: false,
			warnPercent: 0.6,
		});
	});

	test("writes and preserves idle settings in canonical form", () => {
		expect(setSetting("idleCompactByModel", { " acme / fast ": 1 })).toEqual({
			ok: true,
		});
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			idleCompactByModel: { "acme/fast": 1 },
		});
		expect(setSetting("idleCompactMinutes", 0)).toEqual({ ok: true });
		expect(setSetting("idleCompactMinTokens", 1_000)).toEqual({ ok: true });
		expect(setSetting("idleCompactSubagents", true)).toEqual({ ok: true });
		expect(setSetting("compactSubagents", true)).toEqual({ ok: true });
		expect(setSetting("sidebar", false)).toEqual({ ok: true });
		expect(readSettings(undefined)).toEqual({
			...DEFAULT_SETTINGS,
			idleCompactMinutes: 0,
			idleCompactMinTokens: 1_000,
			idleCompactByModel: { "acme/fast": 1 },
			idleCompactSubagents: true,
			compactSubagents: true,
			sidebar: false,
		});
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			sidebar: false,
			idleCompactMinutes: 0,
			idleCompactMinTokens: 1_000,
			idleCompactByModel: { "acme/fast": 1 },
			idleCompactSubagents: true,
			compactSubagents: true,
		});
	});

	test("writes thresholdCompact and reads it back after reopening", () => {
		expect(readSettings(undefined).thresholdCompact).toBe(true);
		expect(setSetting("thresholdCompact", false)).toEqual({ ok: true });
		expect(readFileSync(settingsFile(), "utf8")).toContain(
			'"thresholdCompact": false',
		);
		expect(readSettings(undefined).thresholdCompact).toBe(false);
		expect(setSetting("thresholdCompact", true)).toEqual({ ok: true });
		expect(readSettings(undefined).thresholdCompact).toBe(true);
	});

	test("returns an error and writes nothing for invalid keys or values", () => {
		expect(setSetting("bogus", true)).toEqual({
			ok: false,
			error: 'unknown setting "bogus"',
		});
		expect(setSetting("warnPercent", 200)).toEqual({
			ok: false,
			error:
				"warnPercent must be a number greater than 0 and at most 100 or null",
		});
		expect(setSetting("compactModel", { providerID: "acme" })).toEqual({
			ok: false,
			error:
				"compactModel must be a model ref with non-empty providerID and id and optional non-empty variant, or null",
		});
		expect(existsSync(stateHome())).toBe(false);

		expect(setSetting("sidebar", false)).toEqual({ ok: true });
		const before = readFileSync(settingsFile(), "utf8");
		expect(setSetting("verbose", "yes")).toEqual({
			ok: false,
			error: "verbose must be a boolean",
		});
		expect(readFileSync(settingsFile(), "utf8")).toBe(before);
	});
});

describe("session overrides storage", () => {
	test("stores one key under its session ID without touching globals", () => {
		expect(setSessionOverride("ses_1", "warnPercent", null)).toEqual({
			ok: true,
		});
		expect(setSessionOverride("ses_1", "idleCompactMinutes", 7)).toEqual({
			ok: true,
		});
		expect(setSessionOverride("ses_2", "verbose", true)).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			sessionOverrides: {
				ses_1: { warnPercent: null, idleCompactMinutes: 7 },
				ses_2: { verbose: true },
			},
		});
		expect(readSettings(undefined)).toEqual(DEFAULT_SETTINGS);
		const state = readSettingsState(undefined);
		expect(state.overrides).toEqual({
			ses_1: { warnPercent: null, idleCompactMinutes: 7 },
			ses_2: { verbose: true },
		});
		expect(readSessionOverrides("ses_1")).toEqual({
			warnPercent: null,
			idleCompactMinutes: 7,
		});
		expect(readSessionOverrides("missing")).toEqual({});
		expect(sessionOverrideSessionIDs().sort()).toEqual(["ses_1", "ses_2"]);
	});

	test("null stays a stored override until reset", () => {
		expect(setSessionOverride("ses_1", "warnTokens", null)).toEqual({
			ok: true,
		});
		expect(setSessionOverride("ses_1", "compactModel", null)).toEqual({
			ok: true,
		});
		expect(readSessionOverrides("ses_1")).toEqual({
			warnTokens: null,
			compactModel: null,
		});
		expect(resetSessionOverride("ses_1", "warnTokens")).toEqual({ ok: true });
		expect(readSessionOverrides("ses_1")).toEqual({ compactModel: null });
		expect(readSessionOverrides("ses_1")).not.toHaveProperty("warnTokens");
	});

	test("reset one and reset all drop empty containers", () => {
		expect(setSessionOverride("ses_1", "verbose", true)).toEqual({ ok: true });
		expect(setSessionOverride("ses_1", "sidebar", false)).toEqual({
			ok: true,
		});
		expect(setSessionOverride("ses_2", "verbose", true)).toEqual({ ok: true });
		expect(resetSessionOverride("ses_1", "verbose")).toEqual({ ok: true });
		expect(readSessionOverrides("ses_1")).toEqual({ sidebar: false });
		expect(resetSessionOverride("ses_1", "sidebar")).toEqual({ ok: true });
		expect(readSessionOverrides("ses_1")).toEqual({});
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({
			sessionOverrides: { ses_2: { verbose: true } },
		});
		expect(resetAllSessionOverrides("ses_2")).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({});
		expect(sessionOverrideSessionIDs()).toEqual([]);
	});

	test("resets for missing sessions and keys are no-ops without writing", () => {
		expect(resetSessionOverride("ses_1", "verbose")).toEqual({ ok: true });
		expect(resetAllSessionOverrides("ses_1")).toEqual({ ok: true });
		expect(removeSessionOverrides("ses_1")).toBe(false);
		expect(existsSync(settingsFile())).toBe(false);
		expect(setSessionOverride("ses_1", "verbose", true)).toEqual({ ok: true });
		const before = readFileSync(settingsFile(), "utf8");
		expect(resetSessionOverride("ses_1", "sidebar")).toEqual({ ok: true });
		expect(readFileSync(settingsFile(), "utf8")).toBe(before);
	});

	test("invalid session IDs and values fail without writing", () => {
		expect(setSessionOverride("", "verbose", true)).toEqual({
			ok: false,
			error: "sessionID must be a non-empty string",
		});
		expect(setSessionOverride("  ", "verbose", true)).toEqual({
			ok: false,
			error: "sessionID must be a non-empty string",
		});
		expect(setSessionOverride("ses_1", "bogus", true)).toEqual({
			ok: false,
			error: 'unknown setting "bogus"',
		});
		expect(setSessionOverride("ses_1", "idleCompactMinutes", -1)).toEqual({
			ok: false,
			error:
				'idleCompactMinutes must be "auto" or a number greater than or equal to 0',
		});
		expect(resetSessionOverride("ses_1", "bogus")).toEqual({
			ok: false,
			error: 'unknown setting "bogus"',
		});
		expect(resetAllSessionOverrides("")).toEqual({
			ok: false,
			error: "sessionID must be a non-empty string",
		});
		expect(existsSync(stateHome())).toBe(false);
	});

	test("removeSessionOverrides deletes one session and reports whether it changed", () => {
		expect(setSessionOverride("ses_1", "verbose", true)).toEqual({ ok: true });
		expect(setSessionOverride("ses_2", "verbose", false)).toEqual({
			ok: true,
		});
		expect(removeSessionOverrides("ses_1")).toBe(true);
		expect(readSessionOverrides("ses_1")).toEqual({});
		expect(readSessionOverrides("ses_2")).toEqual({ verbose: false });
		expect(removeSessionOverrides("ses_1")).toBe(false);
		expect(removeSessionOverrides("ses_2")).toBe(true);
		expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toEqual({});
	});

	test("invalid stored override entries are dropped while valid ones survive", () => {
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			writeRaw(
				JSON.stringify({
					sessionOverrides: {
						ses_1: { warnPercent: 200, verbose: true, bogus: 1 },
						ses_2: "not-an-object",
						"": { verbose: true },
						ses_3: { thresholdCompact: false },
					},
				}),
			);
			expect(readSettingsState(undefined).overrides).toEqual({
				ses_1: { verbose: true },
				ses_3: { thresholdCompact: false },
			});
			expect(error).toHaveBeenCalled();
		} finally {
			error.mockRestore();
		}
	});
});
