/**
 * Idle auto-compaction — the idle-period domain.
 *
 * Keeps each session's latest completed-step context size and arms one
 * in-memory timer when a turn ends above the minimum-token threshold. The
 * timer follows OpenCode's session warming (`plugin/warming.ts`): it counts
 * from when the latest model request was sent, since that is when the prompt
 * cache lifetime starts. A due timeout is also checked at each step boundary
 * while a turn is still running, so a long execution can compact mid-turn at
 * a safe boundary. Timers are never persisted or rebuilt from history:
 * reload/cleanup drops them, and only a later turn end re-arms compaction.
 */

import {
	type PendingOverride,
	modelRefFromInfo,
	restoreIfStillCompact,
	restoreModel,
	sameModelRef,
} from "./compact";
import { DEFAULTS, type IdleCompactMinutes } from "./config";
import type { ContextWatchSettings } from "./settings";
import { sessionParentID } from "./subagent";
import type {
	ModelRef,
	PluginContext,
	SessionCommands,
	SessionInfo,
	StepTokens,
} from "./types";

const PREFIX = "[context-watch]";

export const IDLE_COMPACT_MIN_TOKENS = DEFAULTS.idleCompactMinTokens;

/** setTimeout holds 32 bits; a longer delay would fire after 1 ms. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** OpenCode warming's values for a model without `cache.ttl`. */
const AUTO_FALLBACK_MS = 4 * 60_000;
const CACHE_TTL_FALLBACK_MS = 5 * 60_000;
const TTL_UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

interface IdleTiming {
	/** Time from the last request to compaction; 0 disables it. */
	intervalMs: number;
	/** How long the provider keeps the prompt cache after that request. */
	lifetimeMs: number;
}

interface IdleTimer {
	handle: ReturnType<typeof setTimeout>;
	armedAt: number;
	minutes: number;
	deadline: number;
}

/** One session's idle timer, as a countdown view reads it. */
export interface IdleStatus {
	armed: boolean;
	minTokens: number;
	minutes?: number;
	deadline?: number;
	/** Time left when this status was read; immune to client clock skew. */
	remainingMs?: number;
}

/** Idle state plus the tracking times the Auto Compact panel shows. */
export interface IdleSnapshot extends IdleStatus {
	armedAt?: number;
	lastRequestAt?: number;
	/** Why no timer is armed, when unarmed. Snapshot-only. */
	reason?: string;
}

interface IdleMember {
	stopped: boolean;
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getSettings: (sessionID?: string) => ContextWatchSettings;
	context: Map<string, number>;
	timers: Map<string, IdleTimer>;
	/** When each session's latest model request was sent. */
	sent: Map<string, number>;
	/** Recent request times per session, newest last. */
	requests: Map<string, number[]>;
	/** The request time of each session's last completed step. */
	stepSent: Map<string, number>;
	/** Subagents skipped at turn end only by the subagent gate. */
	deferredSubagents: Set<string>;
	firing: Set<string>;
	epochs: Map<string, number>;
	midTurnBlocked: Set<string>;
	warnedCompactUnsupported: boolean;
	warnedOverrideUnsupported: boolean;
	onChange?: (sessionID: string, status: IdleStatus) => void;
}

function statusOf(member: IdleMember, sessionID: string): IdleStatus {
	const minTokens = member.getSettings(sessionID).idleCompactMinTokens;
	const entry = member.timers.get(sessionID);
	if (!entry) return { armed: false, minTokens };
	return {
		armed: true,
		minTokens,
		minutes: entry.minutes,
		deadline: entry.deadline,
		remainingMs: Math.max(0, entry.deadline - Date.now()),
	};
}

function snapshotOf(member: IdleMember, sessionID: string): IdleSnapshot {
	const base = statusOf(member, sessionID);
	const entry = member.timers.get(sessionID);
	const lastRequestAt = member.sent.get(sessionID);
	return {
		...base,
		...(entry ? { armedAt: entry.armedAt } : {}),
		...(lastRequestAt !== undefined ? { lastRequestAt } : {}),
	};
}

function trackedSessions(member: IdleMember): string[] {
	const ids = new Set<string>([
		...member.timers.keys(),
		...member.sent.keys(),
		...member.context.keys(),
	]);
	return [...ids];
}

const notify = (member: IdleMember, sessionID: string): void => {
	member.onChange?.(sessionID, statusOf(member, sessionID));
};

const epochOf = (member: IdleMember, sessionID: string): number =>
	member.epochs.get(sessionID) ?? 0;

const bumpEpoch = (member: IdleMember, sessionID: string): void => {
	member.epochs.set(sessionID, epochOf(member, sessionID) + 1);
};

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

/**
 * Context size for idle scheduling: input + output + cache.read + cache.write.
 * Reasoning is excluded, matching the reference idle-compaction plugin.
 * Missing or malformed buckets read as zero.
 */
export function sessionTokenTotal(tokens: StepTokens | undefined): number {
	const value = (raw: unknown): number =>
		typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
	return (
		value(tokens?.input) +
		value(tokens?.output) +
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

const idleModelKey = (
	model: { providerID?: unknown; id?: unknown } | undefined,
): string | undefined => {
	const providerID =
		typeof model?.providerID === "string" ? model.providerID.trim() : "";
	const id = typeof model?.id === "string" ? model.id.trim() : "";
	return providerID.length > 0 && id.length > 0
		? `${providerID}/${id}`
		: undefined;
};

const hasPerModelTimeouts = (
	settings: Pick<ContextWatchSettings, "idleCompactByModel">,
): boolean => Object.keys(settings.idleCompactByModel ?? {}).length > 0;

export function effectiveIdleMinutes(
	settings: Pick<
		ContextWatchSettings,
		"idleCompactMinutes" | "idleCompactByModel"
	>,
	model: { providerID?: unknown; id?: unknown } | undefined,
): IdleCompactMinutes {
	const key = idleModelKey(model);
	if (key !== undefined && Object.hasOwn(settings.idleCompactByModel, key)) {
		return settings.idleCompactByModel[key] ?? 0;
	}
	return settings.idleCompactMinutes;
}

function formatMinTokens(tokens: number): string {
	if (tokens >= 1_000_000) {
		const value = tokens / 1_000_000;
		return `${Number.isInteger(value) ? value : Number(value.toFixed(1))}M`;
	}
	if (tokens >= 1_000) {
		const value = tokens / 1_000;
		return `${Number.isInteger(value) ? value : Number(value.toFixed(1))}k`;
	}
	return String(tokens);
}

/** Why an unarmed session has no idle timer, for the snapshot's idle line. */
export function idleNoTimerReason(input: {
	settings: Pick<
		ContextWatchSettings,
		| "idleCompactMinutes"
		| "idleCompactByModel"
		| "idleCompactSubagents"
		| "idleCompactMinTokens"
	>;
	model?: { providerID?: unknown; id?: unknown };
	isSubagent: boolean;
	busy: boolean;
	contextTokens?: number;
}): string {
	const minutes = effectiveIdleMinutes(input.settings, input.model);
	if (minutes !== "auto" && minutes <= 0) return "Idle Compact is off";
	if (input.isSubagent && !input.settings.idleCompactSubagents) {
		return "Off for subagents";
	}
	if ((input.contextTokens ?? 0) < input.settings.idleCompactMinTokens) {
		return `Below the ${formatMinTokens(input.settings.idleCompactMinTokens)} minimum`;
	}
	if (input.busy) return "Session is busy";
	return "No timer. The next turn can start one.";
}

function parseTTL(ttl: unknown): number | undefined {
	const match =
		typeof ttl === "string" ? ttl.match(/^([\d.]+)(ms|s|m|h|d)$/) : null;
	if (!match) return undefined;
	const value = Number(match[1]) * TTL_UNIT_MS[match[2] as "ms"];
	return Number.isFinite(value) ? value : undefined;
}

/** Read per use, as warming does, so a config change applies at once. */
async function cacheTTL(
	member: IdleMember,
	model: SessionInfo["model"],
): Promise<number | undefined> {
	const key = idleModelKey(model);
	if (key === undefined) return undefined;
	try {
		const list = await member.ctx.model.list();
		const info = list.data?.find((entry) => idleModelKey(entry) === key);
		return parseTTL(info?.settings?.cache?.ttl);
	} catch {
		return undefined;
	}
}

/** `undefined` when per-model timeouts apply and the model cannot be read. */
async function idleTiming(
	member: IdleMember,
	settings: ContextWatchSettings,
	model: SessionInfo["model"],
): Promise<IdleTiming | undefined> {
	if (hasPerModelTimeouts(settings) && !idleModelKey(model)) return undefined;
	const minutes = effectiveIdleMinutes(settings, model);
	const ttl = await cacheTTL(member, model);
	const auto = ttl === undefined ? AUTO_FALLBACK_MS : ttl * 0.9;
	const intervalMs = minutes === "auto" ? auto : minutes * 60_000;
	return {
		intervalMs,
		lifetimeMs: ttl ?? Math.max(CACHE_TTL_FALLBACK_MS, intervalMs),
	};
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

interface FetchedSession {
	session: SessionInfo;
	parentID?: string;
}

async function fetchSession(
	member: IdleMember,
	sessionID: string,
): Promise<FetchedSession | undefined> {
	const sessionCommand = member.ctx.session;
	if (typeof sessionCommand.get !== "function") return undefined;
	let response: unknown;
	try {
		response = await sessionCommand.get({ sessionID });
	} catch (err) {
		if (!member.stopped) {
			console.error(
				`${PREFIX} idle session lookup failed for ${sessionID}:`,
				err,
			);
		}
		return undefined;
	}
	const session = sessionRecordOf(response);
	if (!session) return undefined;
	const recordParent =
		typeof session.parentID === "string" && session.parentID.trim().length > 0
			? session.parentID.trim()
			: undefined;
	return { session, parentID: sessionParentID(response) ?? recordParent };
}

function cancelTimer(member: IdleMember, sessionID: string): void {
	const entry = member.timers.get(sessionID);
	if (!entry) return;
	clearTimeout(entry.handle);
	member.timers.delete(sessionID);
	notify(member, sessionID);
}

function armTimer(
	member: IdleMember,
	sessionID: string,
	deadline: number,
	armedAt: number,
	minutes: number,
): void {
	const delayMs = Math.max(0, deadline - Date.now());
	const handle = setTimeout(
		() => {
			if (member.stopped) return;
			const current = member.timers.get(sessionID);
			if (!current || current.handle !== handle) return;
			if (delayMs > MAX_TIMER_DELAY_MS) {
				armTimer(member, sessionID, deadline, armedAt, minutes);
				return;
			}
			member.timers.delete(sessionID);
			notify(member, sessionID);
			void attemptIdleCompact(member, sessionID, armedAt).catch((err) => {
				if (!member.stopped) {
					console.error(
						`${PREFIX} idle compaction failed for ${sessionID}:`,
						err,
					);
				}
			});
		},
		Math.min(delayMs, MAX_TIMER_DELAY_MS),
	);
	handle.unref?.();
	member.timers.set(sessionID, {
		handle,
		armedAt,
		minutes,
		deadline,
	});
	notify(member, sessionID);
}

function clearSession(member: IdleMember, sessionID: string): void {
	cancelTimer(member, sessionID);
	member.sent.delete(sessionID);
	member.requests.delete(sessionID);
	member.stepSent.delete(sessionID);
	member.context.delete(sessionID);
	member.deferredSubagents.delete(sessionID);
	member.midTurnBlocked.delete(sessionID);
	bumpEpoch(member, sessionID);
}

async function compactPlain(
	member: IdleMember,
	sessionID: string,
): Promise<boolean> {
	if (typeof member.ctx.session.compact !== "function") return false;
	try {
		await member.ctx.session.compact({ sessionID });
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
	aborted: () => boolean,
): Promise<boolean> {
	const compactModel = settings.compactModel;
	if (!compactModel) {
		if (aborted()) return false;
		return await compactPlain(member, sessionID);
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
		if (aborted()) return false;
		return await compactPlain(member, sessionID);
	}

	const original = modelRefFromInfo(session.model);
	if (!original) {
		console.error(
			`${PREFIX} idle compaction: session ${sessionID} has no model; using default compaction.`,
		);
		if (aborted()) return false;
		return await compactPlain(member, sessionID);
	}
	if (sameModelRef(original, compactModel)) {
		if (aborted()) return false;
		return await compactPlain(member, sessionID);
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
		return false;
	}
	if (aborted()) {
		await restoreModel(
			sessionCommand,
			sessionID,
			original,
			"idle compact model restore failed",
		);
		return false;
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
		return false;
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
		return false;
	}
	return true;
}

async function attemptIdleCompact(
	member: IdleMember,
	sessionID: string,
	armedAt?: number,
	atStep = false,
): Promise<void> {
	if (member.stopped) return;
	if (member.firing.has(sessionID)) return;
	if (atStep && member.midTurnBlocked.has(sessionID)) return;
	member.firing.add(sessionID);
	const epoch = epochOf(member, sessionID);
	// A step-boundary check runs on the event loop while the next request's
	// context hook may already reset the idle request time; that activity must
	// not cancel a due mid-turn compaction.
	const aborted = (): boolean =>
		member.stopped || (!atStep && epochOf(member, sessionID) !== epoch);
	try {
		const settings = member.getSettings(sessionID);
		if ((member.context.get(sessionID) ?? 0) < settings.idleCompactMinTokens) {
			return;
		}
		if (
			member.compacting.has(sessionID) ||
			member.pending.has(sessionID) ||
			member.compactAttempting.has(sessionID)
		) {
			return;
		}
		const fetched = await fetchSession(member, sessionID);
		if (aborted() || !fetched) return;
		const { session, parentID } = fetched;
		if (isSessionArchived(session)) return;
		if (parentID && !settings.idleCompactSubagents) return;
		const timing = await idleTiming(member, settings, session.model);
		if (aborted() || !timing || !(timing.intervalMs > 0)) return;
		const effectiveMs = timing.intervalMs;
		if (armedAt !== undefined && Date.now() - armedAt < effectiveMs) {
			if (atStep) return;
			if (aborted()) return;
			armTimer(
				member,
				sessionID,
				armedAt + effectiveMs,
				armedAt,
				effectiveMs / 60_000,
			);
			return;
		}
		if (
			atStep &&
			armedAt !== undefined &&
			Date.now() - armedAt >= timing.lifetimeMs
		) {
			return;
		}
		if ((member.context.get(sessionID) ?? 0) < settings.idleCompactMinTokens) {
			return;
		}
		if (aborted()) return;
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
			return;
		}
		member.context.delete(sessionID);
		member.compactAttempting.add(sessionID);
		let compacted = false;
		try {
			compacted = await performIdleCompaction(
				member,
				session,
				sessionID,
				settings,
				aborted,
			);
		} finally {
			member.compactAttempting.delete(sessionID);
		}
		if (atStep && !compacted) member.midTurnBlocked.add(sessionID);
	} catch (err) {
		if (!member.stopped) {
			console.error(`${PREFIX} idle compaction failed for ${sessionID}:`, err);
		}
	} finally {
		member.firing.delete(sessionID);
	}
}

function onStepEnded(
	member: IdleMember,
	sessionID: string,
	tokens: StepTokens | undefined,
	createdAt?: number,
): void {
	if (member.stopped || !sessionID) return;
	if (member.compacting.has(sessionID)) return;
	member.context.set(sessionID, sessionTokenTotal(tokens));
	const sent = stepRequestTime(member, sessionID, createdAt);
	if (sent === undefined) {
		member.stepSent.delete(sessionID);
	} else {
		member.stepSent.set(sessionID, sent);
	}
}

async function onStepBoundary(
	member: IdleMember,
	sessionID: string,
): Promise<void> {
	if (member.stopped || !sessionID) return;
	const sent = member.stepSent.get(sessionID);
	if (sent === undefined) return;
	await attemptIdleCompact(member, sessionID, sent, true);
}

function onActivity(member: IdleMember, sessionID: string): void {
	if (!sessionID) return;
	cancelTimer(member, sessionID);
	member.deferredSubagents.delete(sessionID);
	bumpEpoch(member, sessionID);
}

function onRequest(member: IdleMember, sessionID: string): void {
	if (member.stopped || !sessionID) return;
	const now = Date.now();
	member.sent.set(sessionID, now);
	const history = member.requests.get(sessionID) ?? [];
	history.push(now);
	if (history.length > 32) history.splice(0, history.length - 32);
	member.requests.set(sessionID, history);
	onActivity(member, sessionID);
}

/** The request time that produced a step ending at `createdAt`. */
function stepRequestTime(
	member: IdleMember,
	sessionID: string,
	createdAt: number | undefined,
): number | undefined {
	const history = member.requests.get(sessionID);
	if (!history || history.length === 0) return member.sent.get(sessionID);
	if (createdAt === undefined) return history[history.length - 1];
	for (let i = history.length - 1; i >= 0; i--) {
		const time = history[i];
		if (time !== undefined && time <= createdAt) return time;
	}
	return history[0];
}

async function onExecutionEnded(
	member: IdleMember,
	sessionID: string,
): Promise<void> {
	if (member.stopped || !sessionID) return;
	member.midTurnBlocked.delete(sessionID);
	cancelTimer(member, sessionID);
	bumpEpoch(member, sessionID);
	const epoch = epochOf(member, sessionID);
	const aborted = (): boolean =>
		member.stopped || epochOf(member, sessionID) !== epoch;
	const settings = member.getSettings(sessionID);
	if (
		(member.context.get(sessionID) ?? 0) < settings.idleCompactMinTokens ||
		member.compacting.has(sessionID)
	) {
		return;
	}
	// Every location's instance receives this event, but only the one whose hook
	// saw the request knows when it was sent. The others arm nothing.
	const sent = member.sent.get(sessionID);
	if (sent === undefined) return;
	const fetched = await fetchSession(member, sessionID);
	if (aborted()) return;
	const parentID = fetched?.parentID;
	if (parentID && !settings.idleCompactSubagents) {
		member.deferredSubagents.add(sessionID);
		return;
	}
	const timing = await idleTiming(member, settings, fetched?.session.model);
	if (aborted() || !timing || !(timing.intervalMs > 0)) return;
	if (
		(member.context.get(sessionID) ?? 0) < settings.idleCompactMinTokens ||
		member.compacting.has(sessionID)
	) {
		return;
	}
	const now = Date.now();
	const due = sent + timing.intervalMs;
	// Like warming: a turn still running when due is acted on as soon as it
	// ends, unless it outlasted the cache.
	if (now >= due && now >= sent + timing.lifetimeMs) return;
	armTimer(member, sessionID, due, sent, timing.intervalMs / 60_000);
}

/**
 * Re-evaluate every armed timer against live settings. A per-model map with
 * no resolvable session model leaves the timer to re-check at fire. A subagent
 * skipped at turn end only because the subagent gate was off is armed when a
 * settings or override change turns the gate on and its prompt cache is alive.
 */
async function onSettingsChanged(member: IdleMember): Promise<void> {
	for (const sessionID of [...member.timers.keys()]) {
		const entry = member.timers.get(sessionID);
		if (!entry) continue;
		const settings = member.getSettings(sessionID);
		if ((member.context.get(sessionID) ?? 0) < settings.idleCompactMinTokens) {
			cancelTimer(member, sessionID);
			continue;
		}
		const fetched = await fetchSession(member, sessionID);
		if (member.stopped) return;
		if (member.timers.get(sessionID) !== entry) continue;
		if (fetched?.parentID && !settings.idleCompactSubagents) {
			cancelTimer(member, sessionID);
			if (member.sent.has(sessionID)) member.deferredSubagents.add(sessionID);
			continue;
		}
		const timing = await idleTiming(member, settings, fetched?.session.model);
		if (member.stopped) return;
		if (member.timers.get(sessionID) !== entry) continue;
		if (!timing) continue;
		if (timing.intervalMs <= 0) {
			cancelTimer(member, sessionID);
			continue;
		}
		const minutes = timing.intervalMs / 60_000;
		const deadline = entry.armedAt + timing.intervalMs;
		if (entry.minutes === minutes && entry.deadline === deadline) continue;
		clearTimeout(entry.handle);
		armTimer(member, sessionID, deadline, entry.armedAt, minutes);
	}
	for (const sessionID of [...member.deferredSubagents]) {
		if (member.timers.has(sessionID)) {
			member.deferredSubagents.delete(sessionID);
			continue;
		}
		const settings = member.getSettings(sessionID);
		if ((member.context.get(sessionID) ?? 0) < settings.idleCompactMinTokens) {
			member.deferredSubagents.delete(sessionID);
			continue;
		}
		const sent = member.sent.get(sessionID);
		if (sent === undefined) {
			member.deferredSubagents.delete(sessionID);
			continue;
		}
		const fetched = await fetchSession(member, sessionID);
		if (member.stopped) return;
		if (member.timers.has(sessionID)) {
			member.deferredSubagents.delete(sessionID);
			continue;
		}
		if (!fetched) continue;
		if (!fetched.parentID) {
			member.deferredSubagents.delete(sessionID);
			continue;
		}
		if (!settings.idleCompactSubagents) continue;
		if (
			member.compacting.has(sessionID) ||
			member.pending.has(sessionID) ||
			member.compactAttempting.has(sessionID) ||
			member.firing.has(sessionID)
		) {
			continue;
		}
		const timing = await idleTiming(member, settings, fetched.session.model);
		if (member.stopped) return;
		// Keep the deferred mark while the timeout is 0 so raising it can arm.
		if (!timing || !(timing.intervalMs > 0)) continue;
		const now = Date.now();
		const due = sent + timing.intervalMs;
		// A cache that expired while the gate was off cannot be compacted warm.
		if (now >= due && now >= sent + timing.lifetimeMs) {
			member.deferredSubagents.delete(sessionID);
			continue;
		}
		member.deferredSubagents.delete(sessionID);
		armTimer(member, sessionID, due, sent, timing.intervalMs / 60_000);
	}
}

function onCompactionStarted(member: IdleMember, sessionID: string): void {
	if (member.stopped || !sessionID) return;
	clearSession(member, sessionID);
}

function onCompactionEnded(member: IdleMember, sessionID: string): void {
	if (member.stopped || !sessionID) return;
	clearSession(member, sessionID);
}

function onDeleted(member: IdleMember, sessionID: string): void {
	if (member.stopped || !sessionID) return;
	clearSession(member, sessionID);
}

async function cleanup(member: IdleMember): Promise<void> {
	if (member.stopped) return;
	member.stopped = true;
	// A reload drops every timer; tell open countdowns before they go stale.
	for (const sessionID of [...member.timers.keys()]) {
		cancelTimer(member, sessionID);
	}
	member.context.clear();
	member.sent.clear();
	member.requests.clear();
	member.stepSent.clear();
	member.deferredSubagents.clear();
	member.midTurnBlocked.clear();
	member.compactAttempting.clear();
	member.firing.clear();
	member.epochs.clear();
}

export interface IdleAutoCompactOptions {
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getSettings: (sessionID?: string) => ContextWatchSettings;
	/** Called after a session's timer is armed, cancelled or fired. */
	onChange?: (sessionID: string, status: IdleStatus) => void;
}

export interface IdleAutoCompact {
	status(sessionID: string): IdleStatus;
	snapshot(sessionID: string): IdleSnapshot;
	contextTokens(sessionID: string): number | undefined;
	trackedSessions(): string[];
	onSettingsChanged(): Promise<void>;
	onStepEnded(
		sessionID: string,
		tokens: StepTokens | undefined,
		createdAt?: number,
	): void;
	/** A step ended mid-execution: compact here when the idle timeout is due. */
	onStepBoundary(sessionID: string): Promise<void>;
	/** A model request is about to be sent. */
	onRequest(sessionID: string): void;
	onActivity(sessionID: string): void;
	onExecutionEnded(sessionID: string): Promise<void>;
	onCompactionStarted(sessionID: string): void;
	onCompactionEnded(sessionID: string): void;
	onDeleted(sessionID: string): void;
	cleanup(): Promise<void>;
}

export async function startIdleAutoCompact(
	options: IdleAutoCompactOptions,
): Promise<IdleAutoCompact> {
	const member: IdleMember = {
		stopped: false,
		ctx: options.ctx,
		compacting: options.compacting,
		pending: options.pending,
		compactAttempting: options.compactAttempting,
		getSettings: options.getSettings,
		context: new Map(),
		timers: new Map(),
		sent: new Map(),
		requests: new Map(),
		stepSent: new Map(),
		deferredSubagents: new Set(),
		firing: new Set(),
		midTurnBlocked: new Set(),
		epochs: new Map(),
		warnedCompactUnsupported: false,
		warnedOverrideUnsupported: false,
		onChange: options.onChange,
	};
	return {
		status: (sessionID) => statusOf(member, sessionID),
		snapshot: (sessionID) => snapshotOf(member, sessionID),
		contextTokens: (sessionID) => member.context.get(sessionID),
		trackedSessions: () => trackedSessions(member),
		onSettingsChanged: () => onSettingsChanged(member),
		onStepEnded: (sessionID, tokens, createdAt) =>
			onStepEnded(member, sessionID, tokens, createdAt),
		onStepBoundary: (sessionID) => onStepBoundary(member, sessionID),
		onRequest: (sessionID) => onRequest(member, sessionID),
		onActivity: (sessionID) => onActivity(member, sessionID),
		onExecutionEnded: (sessionID) => onExecutionEnded(member, sessionID),
		onCompactionStarted: (sessionID) => onCompactionStarted(member, sessionID),
		onCompactionEnded: (sessionID) => onCompactionEnded(member, sessionID),
		onDeleted: (sessionID) => onDeleted(member, sessionID),
		cleanup: () => cleanup(member),
	};
}
