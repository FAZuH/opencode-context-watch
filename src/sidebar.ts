/**
 * Sidebar module — server-owned sidebar visibility, the one-time migration of
 * the legacy host TUI storage key, and the RPC wiring TUI setup drives.
 */

export const LEGACY_SIDEBAR_STORAGE_KEY = "context-watch-view-v1";

export interface SidebarMigrationPlan {
	consume: boolean;
	write?: boolean;
}

export function planSidebarMigration(
	legacy: unknown,
	serverSidebar: boolean | undefined,
): SidebarMigrationPlan {
	const shown =
		typeof legacy === "object" && legacy !== null
			? (legacy as { shown?: unknown }).shown
			: undefined;
	if (shown !== false) return { consume: false };
	if (serverSidebar === false) return { consume: true };
	return { consume: true, write: false };
}

export function toggleSidebar(current: boolean): boolean {
	return !current;
}

export interface SidebarStorage {
	get(): unknown;
	consume(): void;
}

export interface SidebarRpc {
	getSettings(): unknown;
	setSetting(input: { key: "sidebar"; value: boolean }): unknown;
}

export interface SidebarController {
	start(): void;
	settingsChanged(settings: unknown): void;
	toggle(): void;
	sidebar(): boolean;
}

export function createSidebarController(options: {
	rpc: SidebarRpc;
	legacy: SidebarStorage;
	onChange: (sidebar: boolean) => void;
	initial?: boolean;
}): SidebarController {
	let sidebar = options.initial ?? true;
	let toggled = false;

	const update = (value: boolean) => {
		if (sidebar === value) return;
		sidebar = value;
		options.onChange(value);
	};

	const applySettings = (settings: unknown) => {
		const value = (settings as { sidebar?: unknown } | undefined)?.sidebar;
		if (typeof value === "boolean") update(value);
	};

	const migrateLegacy = (serverSidebar: boolean | undefined) => {
		if (toggled) return;
		const plan = planSidebarMigration(options.legacy.get(), serverSidebar);
		if (!plan.consume) return;
		if (typeof plan.write !== "boolean") {
			options.legacy.consume();
			return;
		}
		const value = plan.write;
		try {
			Promise.resolve(options.rpc.setSetting({ key: "sidebar", value }))
				.then((result) => {
					const ok = (result as { ok?: unknown } | undefined)?.ok;
					if (toggled || ok !== true) return;
					update(value);
					options.legacy.consume();
				})
				.catch(() => {});
		} catch {}
	};

	const start = () => {
		try {
			Promise.resolve(options.rpc.getSettings())
				.then((settings) => {
					if (toggled) return;
					applySettings(settings);
					const server = (settings as { sidebar?: unknown } | undefined)
						?.sidebar;
					migrateLegacy(typeof server === "boolean" ? server : undefined);
				})
				.catch(() => migrateLegacy(undefined));
		} catch {
			migrateLegacy(undefined);
		}
	};

	const settingsChanged = (settings: unknown) => {
		applySettings(settings);
	};

	const toggle = () => {
		const next = toggleSidebar(sidebar);
		toggled = true;
		update(next);
		options.legacy.consume();
		try {
			Promise.resolve(options.rpc.setSetting({ key: "sidebar", value: next }))
				.then((result) => {
					const ok = (result as { ok?: unknown } | undefined)?.ok;
					if (ok !== true) update(toggleSidebar(next));
				})
				.catch(() => update(toggleSidebar(next)));
		} catch {
			update(toggleSidebar(next));
		}
	};

	return { start, settingsChanged, toggle, sidebar: () => sidebar };
}
