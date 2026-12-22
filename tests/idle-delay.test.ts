import { expect, spyOn } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import { startIdleAutoCompact } from "../src/idle";
import { DEFAULT_SETTINGS } from "../src/settings";
import type { PluginContext } from "../src/types";

// setTimeout takes a 32-bit delay; anything longer fires after 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Runs the armed timer chain on a hand-driven clock. */
async function compactionTime(minutes: number): Promise<number | undefined> {
	let now = 1_000_000;
	const start = now;
	let next: { run: () => void; delay: number } | undefined;
	let compactedAt: number | undefined;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
		run: () => void,
		delay: number,
	) => {
		next = { run, delay: delay > MAX_TIMER_MS ? 1 : delay };
		return 0;
	}) as unknown as typeof setTimeout);
	try {
		const idle = await startIdleAutoCompact({
			ctx: {
				session: {
					get: async () => ({ data: {} }),
					compact: async () => {
						compactedAt = now - start;
					},
				},
			} as unknown as PluginContext,
			compacting: new Set(),
			pending: new Map(),
			compactAttempting: new Set(),
			getSettings: () => ({
				...DEFAULT_SETTINGS,
				idleCompactMinutes: minutes,
			}),
		});
		idle.onRequest("s");
		idle.onStepEnded("s", { input: 200_000 });
		await idle.onExecutionEnded("s");
		for (let fires = 0; next && fires < 1000; fires++) {
			const timer = next;
			next = undefined;
			now += timer.delay;
			timer.run();
			for (let i = 0; i < 20; i++) await Promise.resolve();
		}
		await idle.cleanup();
		return compactedAt;
	} finally {
		timers.mockRestore();
		clock.mockRestore();
	}
}

// Up to about two years, which spans many 32-bit timer periods.
propTest(
	"idle compaction fires once the whole timeout has passed, however long",
	property(gen.int({ min: 1, max: 1_000_000 }), async (minutes, cx) => {
		cx.collect(minutes * 60_000 > MAX_TIMER_MS ? "long" : "short");
		expect(await compactionTime(minutes)).toBe(minutes * 60_000);
	}).example([40_000]),
);
