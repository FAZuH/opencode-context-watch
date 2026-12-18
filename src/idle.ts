/**
 * Idle auto-compaction — the idle-period domain.
 *
 * Tracks idle timestamps, effective per-model timeouts, one-shot timers, and
 * persisted watermarks so a session compacts at most once per idle period and
 * a reload continues instead of duplicating work. Timers live in a process-wide
 * runtime; the first ready plugin member leads reload and periodic sweeps.
 */

import {
	type PendingOverride,
	modelRefFromInfo,
	restoreIfStillCompact,
	restoreModel,
	sameModelRef,
} from "./compact";
import type { ContextWatchSettings } from "./settings";
import type {
	ModelRef,
	PluginContext,
	SessionCommands,
	SessionInfo,
	StepTokens,
} from "./types";

const PREFIX = "[context-watch]";

export const IDLE_RUNTIME_KEY = Symbol.for("fazuh.context-watch.idle.v1");
export const IDLE_WATERMARK_KEY = "context-watch.idle-compact.watermarks.v1";

const IDLE_SWEEP_INTERVAL_MS = 60_000;
const MAX_SWEEP_PAGES = 1_000;

interface IdleTimer {
	handle: ReturnType<typeof setTimeout>;
	/** Expected server idle timestamp; undefined for a live transition timer. */
	idleTimestamp?: number;
	member: IdleMember;
}

export interface IdleMember {
	ready: boolean;
	stopped: boolean;
	runtime: IdleRuntime;
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getSettings: () => ContextWatchSettings;
	periodic?: ReturnType<typeof setTimeout>;
	storageUnavailable: boolean;
	warnedCompactUnsupported: boolean;
	warnedOverrideUnsupported: boolean;
}

export interface IdleRuntime {
	members: Set<IdleMember>;
	timers: Map<string, IdleTimer>;
	watermarks: Map<string, number>;
	loaded: boolean;
	loading?: Promise<void>;
	storageWarned: boolean;
	firing: Set<string>;
	sweeping: boolean;
	writeChain: Promise<void>;
	epochs: Map<string, number>;
}

const runtimeHost = globalThis as { [IDLE_RUNTIME_KEY]?: IdleRuntime };

function runtimeFor(): IdleRuntime {
	const existing = runtimeHost[IDLE_RUNTIME_KEY];
	if (existing) return existing;
	const created: IdleRuntime = {
		members: new Set(),
		timers: new Map(),
		watermarks: new Map(),
		loaded: false,
		storageWarned: false,
		firing: new Set(),
		sweeping: false,
		writeChain: Promise.resolve(),
		epochs: new Map(),
	};
	runtimeHost[IDLE_RUNTIME_KEY] = created;
	return created;
}

const epochOf = (runtime: IdleRuntime, sessionID: string): number =>
	runtime.epochs.get(sessionID) ?? 0;

const bumpEpoch = (runtime: IdleRuntime, sessionID: string): void => {
	runtime.epochs.set(sessionID, epochOf(runtime, sessionID) + 1);
};

const syntheticIdleMarker = (runtime: IdleRuntime, sessionID: string): number =>
	-(epochOf(runtime, sessionID) + 1);

const parseTimestamp = (value: unknown): number | undefined => {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
		const numeric = Number(trimmed);
		return Number.isFinite(numeric) ? numeric : undefined;
	}
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
};

const truthyFlag = (value: unknown): boolean => {
	if (value === undefined || value === null || value === false) return false;
	if (typeof value === "number") {
		return Number.isFinite(value) ? value !== 0 : false;
	}
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		return (
			normalized.length > 0 &&
			normalized !== "false" &&
			normalized !== "0" &&
			normalized !== "no" &&
			normalized !== "off" &&
			normalized !== "null" &&
			normalized !== "undefined"
		);
	}
	return Boolean(value);
};

/** Sum a session's cumulative token buckets. Missing tokens or a sum <= 0
 * means the session is empty and idle auto-compaction skips it. */
export function sessionTokenTotal(tokens: StepTokens | undefined): number {
	const value = (raw: unknown): number =>
		typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
	return (
		value(tokens?.input) +
		value(tokens?.output) +
		value(tokens?.reasoning) +
		value(tokens?.cache?.read) +
		value(tokens?.cache?.write)
	);
}

export function sessionIdleTimestamp(
	session: SessionInfo | undefined,
): number | undefined {
	return parseTimestamp(session?.time?.idle);
}

export function isSessionBusy(session: SessionInfo | undefined): boolean {
	const rawBusy = session?.time?.busy;
	if (typeof rawBusy === "boolean") return rawBusy;
	const busy = parseTimestamp(rawBusy);
	const idle = sessionIdleTimestamp(session);
	if (busy !== undefined && idle !== undefined) return busy > idle;
	if (busy !== undefined) return busy !== 0;
	return truthyFlag(rawBusy);
}

export function isSessionArchived(session: SessionInfo | undefined): boolean {
	const rawArchived = session?.time?.archived;
	if (typeof rawArchived === "boolean") return rawArchived;
	const archived = parseTimestamp(rawArchived);
	if (archived !== undefined) return archived !== 0;
	return truthyFlag(rawArchived);
}

export function isSessionBusyOrArchived(
	session: SessionInfo | undefined,
): boolean {
	return isSessionBusy(session) || isSessionArchived(session);
}

export function effectiveIdleMinutes(
	settings: Pick<
		ContextWatchSettings,
		"idleCompactMinutes" | "idleCompactByModel"
	>,
	model: { providerID?: unknown; id?: unknown } | undefined,
): number {
	const providerID =
		typeof model?.providerID === "string" ? model.providerID.trim() : "";
	const id = typeof model?.id === "string" ? model.id.trim() : "";
	if (providerID.length > 0 && id.length > 0) {
		const key = `${providerID}/${id}`;
		if (Object.hasOwn(settings.idleCompactByModel, key)) {
			return settings.idleCompactByModel[key] ?? 0;
		}
	}
	return settings.idleCompactMinutes;
}

export function isBusyStatus(status: unknown): boolean {
	const rawType =
		typeof status === "string"
			? status
			: status && typeof status === "object"
				? (status as { type?: unknown }).type
				: undefined;
	if (typeof rawType !== "string") return false;
	const type = rawType.trim().toLowerCase();
	return type === "busy" || type === "retry";
}

const sessionRecordOf = (response: unknown): SessionInfo | undefined => {
	if (!response || typeof response !== "object" || Array.isArray(response)) {
		return undefined;
	}
	const outer = response as { data?: unknown };
	if ("data" in outer) {
		const record = outer.data;
		if (!record || typeof record !== "object" || Array.isArray(record)) {
			return undefined;
		}
		return record as SessionInfo;
	}
	return response as SessionInfo;
};

const parseListPage = (
	response: unknown,
): { sessions: SessionInfo[]; next?: string } => {
	if (Array.isArray(response)) {
		return { sessions: response as SessionInfo[] };
	}
	if (!response || typeof response !== "object") return { sessions: [] };
	const outer = response as {
		data?: unknown;
		cursor?: { next?: unknown };
	};
	const outerNext =
		typeof outer.cursor?.next === "string" ? outer.cursor.next : undefined;
	if (Array.isArray(outer.data)) {
		return { sessions: outer.data as SessionInfo[], next: outerNext };
	}
	if (outer.data && typeof outer.data === "object") {
		const inner = outer.data as {
			data?: unknown;
			cursor?: { next?: unknown };
		};
		if (Array.isArray(inner.data)) {
			const innerNext =
				typeof inner.cursor?.next === "string" ? inner.cursor.next : outerNext;
			return { sessions: inner.data as SessionInfo[], next: innerNext };
		}
	}
	return { sessions: [], next: outerNext };
};

async function getSession(
	member: IdleMember,
	sessionID: string,
): Promise<SessionInfo | undefined> {
	const session = member.ctx.session;
	if (typeof session.get !== "function") return undefined;
	try {
		return sessionRecordOf(await session.get({ sessionID }));
	} catch (err) {
		if (!member.stopped) {
			console.error(
				`${PREFIX} idle session lookup failed for ${sessionID}:`,
				err,
			);
		}
		return undefined;
	}
}

async function listSessions(member: IdleMember): Promise<SessionInfo[]> {
	const session = member.ctx.session;
	if (typeof session.list !== "function") return [];
	const sessions: SessionInfo[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < MAX_SWEEP_PAGES; page++) {
		let response: unknown;
		try {
			response = await session.list(cursor ? { cursor } : undefined);
		} catch (err) {
			if (!member.stopped) {
				console.error(`${PREFIX} idle sweep session list failed:`, err);
			}
			break;
		}
		const parsed = parseListPage(response);
		sessions.push(...parsed.sessions);
		const next = parsed.next;
		if (!next || seen.has(next)) break;
		seen.add(next);
		cursor = next;
	}
	return sessions;
}

function warnStorageOnce(
	runtime: IdleRuntime,
	message: string,
	err?: unknown,
): void {
	if (runtime.storageWarned) return;
	runtime.storageWarned = true;
	if (err !== undefined) {
		console.error(
			`${PREFIX} idle compaction watermark storage ${message}:`,
			err,
		);
	} else {
		console.error(
			`${PREFIX} idle compaction watermark storage ${message}; continuing in memory only`,
		);
	}
}

async function ensureWatermarksLoaded(
	runtime: IdleRuntime,
	member: IdleMember,
): Promise<void> {
	if (runtime.loaded || member.storageUnavailable) return;
	if (runtime.loading) {
		await runtime.loading;
		return;
	}
	const storage = member.ctx.storage;
	const get = storage?.get;
	if (typeof get !== "function") return;
	const load = (async () => {
		try {
			const raw = await get.call(storage, IDLE_WATERMARK_KEY);
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				for (const [sessionID, value] of Object.entries(
					raw as Record<string, unknown>,
				)) {
					if (
						typeof value === "number" &&
						Number.isFinite(value) &&
						!runtime.watermarks.has(sessionID)
					) {
						runtime.watermarks.set(sessionID, value);
					}
				}
			}
			runtime.loaded = true;
		} catch (err) {
			member.storageUnavailable = true;
			warnStorageOnce(runtime, "read failed", err);
		}
	})();
	runtime.loading = load;
	try {
		await load;
	} finally {
		if (runtime.loading === load) runtime.loading = undefined;
	}
}

async function persistWatermarks(
	runtime: IdleRuntime,
	member: IdleMember,
): Promise<void> {
	if (member.storageUnavailable) return;
	const run = async (): Promise<void> => {
		if (member.storageUnavailable) return;
		const storage = member.ctx.storage;
		if (typeof storage?.set !== "function") {
			member.storageUnavailable = true;
			warnStorageOnce(
				runtime,
				"unavailable (ctx.storage.set missing); watermarks kept in memory only",
			);
			return;
		}
		try {
			if (
				runtime.watermarks.size === 0 &&
				typeof storage.remove === "function"
			) {
				await storage.remove(IDLE_WATERMARK_KEY);
				return;
			}
			const snapshot: Record<string, number> = {};
			for (const [sessionID, stamp] of runtime.watermarks) {
				snapshot[sessionID] = stamp;
			}
			await storage.set(IDLE_WATERMARK_KEY, snapshot);
		} catch (err) {
			member.storageUnavailable = true;
			warnStorageOnce(
				runtime,
				"write failed; watermarks kept in memory only",
				err,
			);
		}
	};
	runtime.writeChain = runtime.writeChain.then(run);
	await runtime.writeChain;
}

async function setWatermark(
	runtime: IdleRuntime,
	member: IdleMember,
	sessionID: string,
	stamp: number,
): Promise<void> {
	runtime.watermarks.set(sessionID, stamp);
	await persistWatermarks(runtime, member);
}

async function removeWatermark(
	runtime: IdleRuntime,
	member: IdleMember,
	sessionID: string,
): Promise<void> {
	if (!runtime.watermarks.has(sessionID)) return;
	runtime.watermarks.delete(sessionID);
	await persistWatermarks(runtime, member);
}

function cancelTimer(runtime: IdleRuntime, sessionID: string): void {
	const entry = runtime.timers.get(sessionID);
	if (!entry) return;
	clearTimeout(entry.handle);
	runtime.timers.delete(sessionID);
}

function scheduleIdleTimer(
	member: IdleMember,
	sessionID: string,
	delayMs: number,
	expectedIdleTimestamp?: number,
): void {
	if (member.stopped) return;
	const runtime = member.runtime;
	const handle = setTimeout(
		() => {
			const current = runtime.timers.get(sessionID);
			if (current && current.handle === handle) {
				runtime.timers.delete(sessionID);
			}
			if (member.stopped) return;
			void attemptIdleCompact(member, sessionID, expectedIdleTimestamp);
		},
		Math.max(0, delayMs),
	);
	handle.unref?.();
	runtime.timers.set(sessionID, {
		handle,
		idleTimestamp: expectedIdleTimestamp,
		member,
	});
}

function armSweepTimer(
	member: IdleMember,
	sessionID: string,
	idleTimestamp: number,
	delayMs: number,
): void {
	const runtime = member.runtime;
	const existing = runtime.timers.get(sessionID);
	if (existing) {
		if (existing.idleTimestamp === undefined) return;
		if (existing.idleTimestamp === idleTimestamp) return;
		cancelTimer(runtime, sessionID);
	}
	if (delayMs <= 0) {
		void attemptIdleCompact(member, sessionID, idleTimestamp);
		return;
	}
	scheduleIdleTimer(member, sessionID, delayMs, idleTimestamp);
}

async function compactPlain(
	member: IdleMember,
	sessionID: string,
): Promise<boolean> {
	try {
		await member.ctx.session.compact?.({ sessionID });
		return true;
	} catch (err) {
		if (!member.stopped) {
			console.error(`${PREFIX} idle compaction failed for ${sessionID}:`, err);
		}
		return false;
	}
}

async function performIdleCompaction(
	member: IdleMember,
	session: SessionInfo,
	sessionID: string,
	settings: ContextWatchSettings,
	epoch: number,
): Promise<void> {
	const runtime = member.runtime;
	const aborted = (): boolean =>
		member.stopped || epochOf(runtime, sessionID) !== epoch;
	const compactModel = settings.compactModel;
	if (!compactModel) {
		if (aborted()) return;
		await compactPlain(member, sessionID);
		return;
	}
	const sessionCommand: SessionCommands = member.ctx.session;
	if (
		typeof sessionCommand.switchModel !== "function" ||
		typeof sessionCommand.get !== "function"
	) {
		if (!member.warnedOverrideUnsupported) {
			member.warnedOverrideUnsupported = true;
			console.error(
				`${PREFIX} idle compaction: compact model override skipped: host lacks session.switchModel/session.get; using default compaction.`,
			);
		}
		if (aborted()) return;
		await compactPlain(member, sessionID);
		return;
	}

	const original = modelRefFromInfo(session.model);
	if (!original) {
		console.error(
			`${PREFIX} idle compaction: session ${sessionID} has no model; using default compaction.`,
		);
		if (aborted()) return;
		await compactPlain(member, sessionID);
		return;
	}
	if (sameModelRef(original, compactModel)) {
		if (aborted()) return;
		await compactPlain(member, sessionID);
		return;
	}

	const compact = compactModel as ModelRef;
	try {
		await sessionCommand.switchModel({
			sessionID,
			model: compact,
		});
	} catch (err) {
		if (!member.stopped) {
			console.error(
				`${PREFIX} idle compact model switch failed for ${sessionID}:`,
				err,
			);
		}
		return;
	}
	if (aborted()) {
		await restoreModel(
			sessionCommand,
			sessionID,
			original,
			"idle compact model restore failed",
		);
		return;
	}

	const pendingEntry: PendingOverride = {
		original,
		compact,
		continue: false,
	};
	member.pending.set(sessionID, pendingEntry);
	let compactFailed = false;
	let compactFailure: unknown;
	try {
		await sessionCommand.compact?.({ sessionID });
	} catch (err) {
		compactFailed = true;
		compactFailure = err;
	}
	if (compactFailed) {
		if (!member.stopped) {
			console.error(
				`${PREFIX} idle compaction failed for ${sessionID}:`,
				compactFailure,
			);
		}
		if (member.pending.get(sessionID) === pendingEntry) {
			member.pending.delete(sessionID);
			await restoreIfStillCompact(
				sessionCommand,
				sessionID,
				pendingEntry,
				"idle compact model restore failed",
			);
		}
		return;
	}
	if (member.stopped) {
		if (member.pending.get(sessionID) === pendingEntry) {
			member.pending.delete(sessionID);
			await restoreIfStillCompact(
				sessionCommand,
				sessionID,
				pendingEntry,
				"idle compact model restore failed",
			);
		}
		return;
	}
}

async function attemptIdleCompact(
	member: IdleMember,
	sessionID: string,
	expectedIdleTimestamp?: number,
): Promise<void> {
	const runtime = member.runtime;
	if (member.stopped) return;
	if (runtime.firing.has(sessionID)) return;
	runtime.firing.add(sessionID);
	const epoch = epochOf(runtime, sessionID);
	const aborted = (): boolean =>
		member.stopped || epochOf(runtime, sessionID) !== epoch;
	try {
		const session = await getSession(member, sessionID);
		if (aborted() || !session) return;
		if (isSessionBusyOrArchived(session)) return;
		const currentStamp = sessionIdleTimestamp(session);
		if (
			expectedIdleTimestamp !== undefined &&
			currentStamp !== expectedIdleTimestamp
		) {
			return;
		}
		const stamp =
			expectedIdleTimestamp ??
			currentStamp ??
			syntheticIdleMarker(runtime, sessionID);
		const settings = member.getSettings();
		const minutes = effectiveIdleMinutes(settings, session.model);
		if (!(minutes > 0)) return;
		if (runtime.watermarks.get(sessionID) === stamp) return;

		if (typeof member.ctx.session.compact !== "function") {
			if (!member.warnedCompactUnsupported) {
				member.warnedCompactUnsupported = true;
				console.error(
					`${PREFIX} idle compaction skipped: host has no session.compact`,
				);
			}
			return;
		}

		if (
			member.compacting.has(sessionID) ||
			member.pending.has(sessionID) ||
			member.compactAttempting.has(sessionID)
		) {
			if (aborted()) return;
			await setWatermark(runtime, member, sessionID, stamp);
			return;
		}

		if (sessionTokenTotal(session.tokens) <= 0) {
			if (aborted()) return;
			await setWatermark(runtime, member, sessionID, stamp);
			return;
		}
		if (aborted()) return;
		if (member.compactAttempting.has(sessionID)) return;
		member.compactAttempting.add(sessionID);
		try {
			await setWatermark(runtime, member, sessionID, stamp);
			if (aborted()) return;
			const confirmed = await getSession(member, sessionID);
			if (aborted() || !confirmed) return;
			if (isSessionBusyOrArchived(confirmed)) return;
			const confirmedStamp = sessionIdleTimestamp(confirmed);
			if (expectedIdleTimestamp !== undefined) {
				if (confirmedStamp !== expectedIdleTimestamp) return;
			} else {
				const confirmedMarker =
					confirmedStamp ?? syntheticIdleMarker(runtime, sessionID);
				if (confirmedMarker !== stamp) return;
			}
			if (member.compacting.has(sessionID) || member.pending.has(sessionID)) {
				return;
			}
			if (aborted()) return;
			await performIdleCompaction(
				member,
				confirmed,
				sessionID,
				settings,
				epoch,
			);
		} finally {
			member.compactAttempting.delete(sessionID);
		}
	} catch (err) {
		if (!member.stopped) {
			console.error(`${PREFIX} idle compaction failed for ${sessionID}:`, err);
		}
	} finally {
		runtime.firing.delete(sessionID);
	}
}

async function onIdle(member: IdleMember, sessionID: string): Promise<void> {
	if (member.stopped || !sessionID) return;
	const runtime = member.runtime;
	const epoch = epochOf(runtime, sessionID);
	const aborted = (): boolean =>
		member.stopped || epochOf(runtime, sessionID) !== epoch;
	await ensureWatermarksLoaded(runtime, member);
	if (aborted()) return;
	if (runtime.timers.has(sessionID)) return;
	if (
		member.compacting.has(sessionID) ||
		member.pending.has(sessionID) ||
		member.compactAttempting.has(sessionID) ||
		runtime.firing.has(sessionID)
	) {
		return;
	}
	const session = await getSession(member, sessionID);
	if (aborted() || !session) return;
	if (isSessionBusyOrArchived(session)) return;
	const settings = member.getSettings();
	const minutes = effectiveIdleMinutes(settings, session.model);
	if (!(minutes > 0)) return;
	const stamp = sessionIdleTimestamp(session);
	if (stamp === undefined) {
		const marker = syntheticIdleMarker(runtime, sessionID);
		if (runtime.watermarks.get(sessionID) === marker) return;
	}
	if (runtime.timers.has(sessionID)) return;
	if (
		member.compacting.has(sessionID) ||
		member.pending.has(sessionID) ||
		member.compactAttempting.has(sessionID) ||
		runtime.firing.has(sessionID)
	) {
		return;
	}
	if (aborted()) return;
	scheduleIdleTimer(member, sessionID, minutes * 60_000, undefined);
}

function onActivity(member: IdleMember, sessionID: string): void {
	if (!sessionID) return;
	const runtime = member.runtime;
	cancelTimer(runtime, sessionID);
	bumpEpoch(runtime, sessionID);
}

async function onCompactionStarted(
	member: IdleMember,
	sessionID: string,
): Promise<void> {
	if (member.stopped || !sessionID) return;
	const runtime = member.runtime;
	const entry = runtime.timers.get(sessionID);
	const hadTimer = entry !== undefined;
	let stamp = entry?.idleTimestamp;
	cancelTimer(runtime, sessionID);
	if (stamp === undefined) {
		const session = await getSession(member, sessionID);
		if (member.stopped) return;
		if (session) {
			stamp =
				sessionIdleTimestamp(session) ??
				(hadTimer ? syntheticIdleMarker(runtime, sessionID) : undefined);
		}
	}
	if (stamp !== undefined) {
		await setWatermark(runtime, member, sessionID, stamp);
	}
}

async function onDeleted(member: IdleMember, sessionID: string): Promise<void> {
	if (!sessionID) return;
	const runtime = member.runtime;
	cancelTimer(runtime, sessionID);
	bumpEpoch(runtime, sessionID);
	await removeWatermark(runtime, member, sessionID);
}

const leads = (runtime: IdleRuntime, member: IdleMember): boolean =>
	[...runtime.members].find((other) => other.ready) === member;

async function runSweep(member: IdleMember): Promise<void> {
	const runtime = member.runtime;
	await ensureWatermarksLoaded(runtime, member);
	const sessions = await listSessions(member);
	if (member.stopped) return;
	for (const session of sessions) {
		if (member.stopped) return;
		const sessionID = typeof session.id === "string" ? session.id : undefined;
		if (!sessionID) continue;
		if (isSessionBusyOrArchived(session)) {
			cancelTimer(runtime, sessionID);
			continue;
		}
		const settings = member.getSettings();
		const minutes = effectiveIdleMinutes(settings, session.model);
		if (!(minutes > 0)) {
			cancelTimer(runtime, sessionID);
			continue;
		}
		const existing = runtime.timers.get(sessionID);
		if (existing && existing.idleTimestamp === undefined) continue;
		const stamp = sessionIdleTimestamp(session);
		if (stamp === undefined) continue;

		if (runtime.watermarks.get(sessionID) === stamp) {
			cancelTimer(runtime, sessionID);
			continue;
		}
		if (
			member.compacting.has(sessionID) ||
			member.pending.has(sessionID) ||
			member.compactAttempting.has(sessionID)
		) {
			cancelTimer(runtime, sessionID);
			await setWatermark(runtime, member, sessionID, stamp);
			continue;
		}
		if (runtime.firing.has(sessionID)) continue;
		const timeoutMs = minutes * 60_000;
		const elapsed = Date.now() - stamp;
		if (elapsed >= timeoutMs) {
			cancelTimer(runtime, sessionID);
			await attemptIdleCompact(member, sessionID, stamp);
		} else {
			armSweepTimer(member, sessionID, stamp, timeoutMs - elapsed);
		}
	}
}

async function sweepAsLeader(member: IdleMember): Promise<void> {
	const runtime = member.runtime;
	if (member.stopped || !leads(runtime, member)) return;
	if (runtime.sweeping) return;
	runtime.sweeping = true;
	try {
		await runSweep(member);
	} catch (err) {
		if (!member.stopped) {
			console.error(`${PREFIX} idle sweep failed:`, err);
		}
	} finally {
		runtime.sweeping = false;
	}
}

function schedulePeriodicSweep(member: IdleMember): void {
	if (member.stopped) return;
	member.periodic = setTimeout(() => {
		if (member.stopped) return;
		void sweepAsLeader(member);
		schedulePeriodicSweep(member);
	}, IDLE_SWEEP_INTERVAL_MS);
	member.periodic.unref?.();
}

async function activate(member: IdleMember): Promise<void> {
	if (member.stopped) return;
	member.ready = true;
	if (leads(member.runtime, member)) {
		await sweepAsLeader(member);
	}
	schedulePeriodicSweep(member);
}

async function cleanup(member: IdleMember): Promise<void> {
	if (member.stopped) return;
	member.stopped = true;
	member.ready = false;
	if (member.periodic) {
		clearTimeout(member.periodic);
		member.periodic = undefined;
	}
	const runtime = member.runtime;
	runtime.members.delete(member);
	member.compactAttempting.clear();
	for (const [sessionID, entry] of [...runtime.timers]) {
		if (entry.member === member || runtime.members.size === 0) {
			clearTimeout(entry.handle);
			runtime.timers.delete(sessionID);
		}
	}
	await runtime.writeChain.catch(() => undefined);
	if (runtime.members.size === 0) {
		for (const entry of runtime.timers.values()) clearTimeout(entry.handle);
		runtime.timers.clear();
		if (runtimeHost[IDLE_RUNTIME_KEY] === runtime) {
			delete runtimeHost[IDLE_RUNTIME_KEY];
		}
	}
}

export interface IdleAutoCompactOptions {
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getSettings: () => ContextWatchSettings;
}

export interface IdleAutoCompact {
	onIdle(sessionID: string): Promise<void>;
	onActivity(sessionID: string): void;
	onCompactionStarted(sessionID: string): Promise<void>;
	onDeleted(sessionID: string): Promise<void>;
	activate(): Promise<void>;
	cleanup(): Promise<void>;
}

export async function startIdleAutoCompact(
	options: IdleAutoCompactOptions,
): Promise<IdleAutoCompact> {
	const runtime = runtimeFor();
	const member: IdleMember = {
		ready: false,
		stopped: false,
		runtime,
		ctx: options.ctx,
		compacting: options.compacting,
		pending: options.pending,
		compactAttempting: options.compactAttempting,
		getSettings: options.getSettings,
		storageUnavailable: false,
		warnedCompactUnsupported: false,
		warnedOverrideUnsupported: false,
	};
	runtime.members.add(member);
	await ensureWatermarksLoaded(runtime, member);
	return {
		onIdle: (sessionID) => onIdle(member, sessionID),
		onActivity: (sessionID) => onActivity(member, sessionID),
		onCompactionStarted: (sessionID) => onCompactionStarted(member, sessionID),
		onDeleted: (sessionID) => onDeleted(member, sessionID),
		activate: () => activate(member),
		cleanup: () => cleanup(member),
	};
}
