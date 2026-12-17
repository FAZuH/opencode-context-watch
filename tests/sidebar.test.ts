import { describe, expect, test } from "bun:test";

import {
	LEGACY_SIDEBAR_STORAGE_KEY,
	type SidebarRpc,
	createSidebarController,
	planSidebarMigration,
	toggleSidebar,
} from "../src/sidebar";

describe("legacy sidebar migration", () => {
	test("migrates a legacy hidden sidebar once and marks it consumed", () => {
		const plan = planSidebarMigration({ shown: false }, true);
		expect(plan).toEqual({ consume: true, write: false });

		const consumed = planSidebarMigration({ shown: true }, false);
		expect(consumed).toEqual({ consume: false });
	});

	test("does not write when the server setting is already hidden", () => {
		expect(planSidebarMigration({ shown: false }, false)).toEqual({
			consume: true,
		});
	});

	test("preserves hidden state when the server setting is unknown", () => {
		expect(planSidebarMigration({ shown: false }, undefined)).toEqual({
			consume: true,
			write: false,
		});
	});

	test("leaves a shown or missing legacy value alone", () => {
		expect(planSidebarMigration({ shown: true }, false)).toEqual({
			consume: false,
		});
		expect(planSidebarMigration(undefined, true)).toEqual({ consume: false });
		expect(planSidebarMigration("bad", true)).toEqual({ consume: false });
	});

	test("a later page toggle is not overridden by the consumed legacy value", () => {
		let serverSidebar = true;
		let legacyShown = false;
		const plan = planSidebarMigration({ shown: legacyShown }, serverSidebar);
		expect(plan).toEqual({ consume: true, write: false });
		if (plan.write !== undefined) serverSidebar = plan.write;
		if (plan.consume) legacyShown = true;
		expect(serverSidebar).toBe(false);

		serverSidebar = toggleSidebar(serverSidebar);
		expect(serverSidebar).toBe(true);
		expect(planSidebarMigration({ shown: legacyShown }, serverSidebar)).toEqual(
			{ consume: false },
		);
	});

	test("names the legacy host storage key", () => {
		expect(LEGACY_SIDEBAR_STORAGE_KEY).toBe("context-watch-view-v1");
		expect(toggleSidebar(true)).toBe(false);
		expect(toggleSidebar(false)).toBe(true);
	});
});

describe("sidebar controller wiring", () => {
	const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

	test("legacy hidden value writes sidebar false once and is consumed", async () => {
		let legacy: { shown?: unknown } = { shown: false };
		let consumed = 0;
		const writes: { key: "sidebar"; value: boolean }[] = [];
		let resolveSet: (value: unknown) => void = () => {};
		const rpc: SidebarRpc = {
			getSettings: async () => ({ sidebar: true }),
			setSetting: (input) => {
				writes.push(input);
				return new Promise<unknown>((resolve) => {
					resolveSet = resolve;
				});
			},
		};
		const changes: boolean[] = [];
		const controller = createSidebarController({
			rpc,
			legacy: {
				get: () => legacy,
				consume: () => {
					consumed++;
					legacy = { ...legacy, shown: true };
				},
			},
			onChange: (value) => changes.push(value),
		});

		controller.start();
		await flush();
		expect(writes).toEqual([{ key: "sidebar", value: false }]);
		expect(controller.sidebar()).toBe(true);

		resolveSet({ ok: true });
		await flush();
		expect(controller.sidebar()).toBe(false);
		expect(changes).toEqual([false]);
		expect(consumed).toBe(1);
		expect(legacy.shown).toBe(true);

		let reapplied = 0;
		const second = createSidebarController({
			rpc: {
				getSettings: async () => ({ sidebar: true }),
				setSetting: () => {
					reapplied++;
					return Promise.resolve({ ok: true });
				},
			},
			legacy: { get: () => legacy, consume: () => {} },
			onChange: () => {},
		});
		second.start();
		await flush();
		expect(reapplied).toBe(0);
		expect(second.sidebar()).toBe(true);
	});

	test("updates from getSettings and settingsChanged", async () => {
		const changes: boolean[] = [];
		const controller = createSidebarController({
			rpc: {
				getSettings: async () => ({ sidebar: false }),
				setSetting: async () => ({ ok: true }),
			},
			legacy: { get: () => ({ shown: true }), consume: () => {} },
			onChange: (value) => changes.push(value),
		});

		controller.start();
		await flush();
		expect(controller.sidebar()).toBe(false);
		expect(changes).toEqual([false]);

		controller.settingsChanged({ sidebar: true });
		expect(controller.sidebar()).toBe(true);
		expect(changes).toEqual([false, true]);

		controller.settingsChanged({ sidebar: "no" });
		expect(controller.sidebar()).toBe(true);
		expect(changes).toEqual([false, true]);
	});

	test("/context-watch toggle writes setSetting and consumes the legacy marker", async () => {
		let legacy: { shown?: unknown } = { shown: false };
		let consumed = 0;
		const writes: { key: "sidebar"; value: boolean }[] = [];
		const changes: boolean[] = [];
		const controller = createSidebarController({
			rpc: {
				getSettings: async () => ({ sidebar: true }),
				setSetting: async (input) => {
					writes.push(input);
					return { ok: true };
				},
			},
			legacy: {
				get: () => legacy,
				consume: () => {
					consumed++;
					legacy = { ...legacy, shown: true };
				},
			},
			onChange: (value) => changes.push(value),
		});

		controller.toggle();
		expect(controller.sidebar()).toBe(false);
		expect(changes).toEqual([false]);
		expect(writes).toEqual([{ key: "sidebar", value: false }]);
		expect(consumed).toBe(1);
		expect(legacy.shown).toBe(true);

		await flush();
		controller.toggle();
		await flush();
		expect(controller.sidebar()).toBe(true);
		expect(changes).toEqual([false, true]);
		expect(writes).toEqual([
			{ key: "sidebar", value: false },
			{ key: "sidebar", value: true },
		]);
	});
});
