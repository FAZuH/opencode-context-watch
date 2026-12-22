/**
 * Idle auto-compaction — the idle-period domain.
 *
 * Keeps each session's latest completed-step context size and arms one
 * in-memory timer when a turn ends above the minimum-token threshold. Timers
 * are never persisted or rebuilt from history: reload/cleanup drops them, and
 * only a later turn end re-arms compaction.
 */

import {
	type PendingOverride,
	modelRefFromInfo,
	restoreIfStillCompact,
	restoreModel,
	sameModelRef,
} from "./compact";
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

export const IDLE_COMPACT_MIN_TOKENS = 200_000;

/** setTimeout holds 32 bits; a longer delay would fire after 1 ms. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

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

interface IdleMember {
	stopped: boolean;
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getSettings: () => ContextWatchSettings;
	context: Map<string, number>;
	timers: Map<string, IdleTimer>;
	firing: Set<string>;
	epochs: Map<string, number>;
	warnedCompactUnsupported: boolean;
	warnedOverrideUnsupported: boolean;
	onChange?: (sessionID: string, status: IdleStatus) => void;
}

function statusOf(member: IdleMember, sessionID: string): IdleStatus {
	const entry = member.timers.get(sessionID);
	if (!entry) return { armed: false, minTokens: IDLE_COMPACT_MIN_TOKENS };
	return {
		armed: true,
		minTokens: IDLE_COMPACT_MIN_TOKENS,
		minutes: entry.minutes,
		deadline: entry.deadline,
		remainingMs: Math.max(0, entry.deadline - Date.now()),
	};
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

export function isSessionBusyOrArchived(
	session: SessionInfo | undefined,
): boolean {
	return isSessionBusy(session) || isSessionArchived(session);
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
): number {
	const key = idleModelKey(model);
	if (key !== undefined && Object.hasOwn(settings.idleCompactByModel, key)) {
		return settings.idleCompactByModel[key] ?? 0;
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
	delayMs: number,
	armedAt: number,
	minutes: number,
): void {
	const deadline = Date.now() + Math.max(0, delayMs);
	const handle = setTimeout(
		() => {
			if (member.stopped) return;
			const current = member.timers.get(sessionID);
			if (!current || current.handle !== handle) return;
			if (delayMs > MAX_TIMER_DELAY_MS) {
				armTimer(member, sessionID, deadline - Date.now(), armedAt, minutes);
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
		Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS),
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
	member.context.delete(sessionID);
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
	epoch: number,
): Promise<void> {
	const aborted = (): boolean =>
		member.stopped || epochOf(member, sessionID) !== epoch;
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
	armedAt?: number,
): Promise<void> {
	if (member.stopped) return;
	if (member.firing.has(sessionID)) return;
	member.firing.add(sessionID);
	const epoch = epochOf(member, sessionID);
	const aborted = (): boolean =>
		member.stopped || epochOf(member, sessionID) !== epoch;
	try {
		if ((member.context.get(sessionID) ?? 0) < IDLE_COMPACT_MIN_TOKENS) {
			return;
		}
		if (
			member.compacting.has(sessionID) ||
			member.pending.has(sessionID) ||
			member.compactAttempting.has(sessionID)
		) {
			return;
		}
		const settings = member.getSettings();
		const fetched = await fetchSession(member, sessionID);
		if (aborted() || !fetched) return;
		const { session, parentID } = fetched;
		if (isSessionBusyOrArchived(session)) return;
		if (parentID && !settings.idleCompactSubagents) return;
		if (hasPerModelTimeouts(settings) && !idleModelKey(session.model)) return;
		const minutes = effectiveIdleMinutes(settings, session.model);
		if (!(minutes > 0)) return;
		const effectiveMs = minutes * 60_000;
		if (armedAt !== undefined && Date.now() - armedAt < effectiveMs) {
			if (aborted()) return;
			armTimer(
				member,
				sessionID,
				effectiveMs - (Date.now() - armedAt),
				armedAt,
				minutes,
			);
			return;
		}
		if ((member.context.get(sessionID) ?? 0) < IDLE_COMPACT_MIN_TOKENS) {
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
		try {
			await performIdleCompaction(member, session, sessionID, settings, epoch);
		} finally {
			member.compactAttempting.delete(sessionID);
		}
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
): void {
	if (member.stopped || !sessionID) return;
	if (member.compacting.has(sessionID)) return;
	member.context.set(sessionID, sessionTokenTotal(tokens));
}

function onActivity(member: IdleMember, sessionID: string): void {
	if (!sessionID) return;
	cancelTimer(member, sessionID);
	bumpEpoch(member, sessionID);
}

async function onExecutionEnded(
	member: IdleMember,
	sessionID: string,
): Promise<void> {
	if (member.stopped || !sessionID) return;
	cancelTimer(member, sessionID);
	bumpEpoch(member, sessionID);
	const epoch = epochOf(member, sessionID);
	const aborted = (): boolean =>
		member.stopped || epochOf(member, sessionID) !== epoch;
	if (
		(member.context.get(sessionID) ?? 0) < IDLE_COMPACT_MIN_TOKENS ||
		member.compacting.has(sessionID)
	) {
		return;
	}
	const minutes = await timeoutMinutes(member, sessionID);
	if (minutes === undefined || aborted()) return;
	if (!(minutes > 0)) return;
	if (aborted()) return;
	if (
		(member.context.get(sessionID) ?? 0) < IDLE_COMPACT_MIN_TOKENS ||
		member.compacting.has(sessionID)
	) {
		return;
	}
	armTimer(member, sessionID, minutes * 60_000, Date.now(), minutes);
}

/** `undefined` when per-model timeouts apply and the model cannot be read. */
async function timeoutMinutes(
	member: IdleMember,
	sessionID: string,
): Promise<number | undefined> {
	const settings = member.getSettings();
	if (!hasPerModelTimeouts(settings)) return settings.idleCompactMinutes;
	const fetched = await fetchSession(member, sessionID);
	if (!fetched || !idleModelKey(fetched.session.model)) return undefined;
	return effectiveIdleMinutes(settings, fetched.session.model);
}

/** Drop timers that a settings change turned off, so no countdown outlives it. */
async function onSettingsChanged(member: IdleMember): Promise<void> {
	for (const [sessionID, entry] of [...member.timers]) {
		const minutes = await timeoutMinutes(member, sessionID);
		if (member.stopped) return;
		if (minutes === 0 && member.timers.get(sessionID) === entry) {
			cancelTimer(member, sessionID);
		}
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
	member.compactAttempting.clear();
	member.firing.clear();
	member.epochs.clear();
}

export interface IdleAutoCompactOptions {
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getSettings: () => ContextWatchSettings;
	/** Called after a session's timer is armed, cancelled or fired. */
	onChange?: (sessionID: string, status: IdleStatus) => void;
}

export interface IdleAutoCompact {
	status(sessionID: string): IdleStatus;
	onSettingsChanged(): Promise<void>;
	onStepEnded(sessionID: string, tokens: StepTokens | undefined): void;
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
		firing: new Set(),
		epochs: new Map(),
		warnedCompactUnsupported: false,
		warnedOverrideUnsupported: false,
		onChange: options.onChange,
	};
	return {
		status: (sessionID) => statusOf(member, sessionID),
		onSettingsChanged: () => onSettingsChanged(member),
		onStepEnded: (sessionID, tokens) => onStepEnded(member, sessionID, tokens),
		onActivity: (sessionID) => onActivity(member, sessionID),
		onExecutionEnded: (sessionID) => onExecutionEnded(member, sessionID),
		onCompactionStarted: (sessionID) => onCompactionStarted(member, sessionID),
		onCompactionEnded: (sessionID) => onCompactionEnded(member, sessionID),
		onDeleted: (sessionID) => onDeleted(member, sessionID),
		cleanup: () => cleanup(member),
	};
}
