/** Per-session snapshot types and metadata helpers for the Auto Compact panel. */

import { modelRefFromInfo } from "./compact";
import type { IdleSnapshot } from "./idle";
import type { ModelRef } from "./types";

export type SessionState = "idle" | "busy" | "retry" | "compacting" | "unknown";

export interface SessionMetadata {
	title?: string;
	directory?: string;
	parentID?: string;
	agent?: string;
	model?: ModelRef;
}

export interface SessionContextSnapshot {
	tokens?: number;
	window?: number;
	percent?: number;
	compactAt?: number;
	warnPercent: number | null;
	warnTokens: number | null;
	over: boolean;
	lastStepAt?: number;
}

export interface SessionCompactionSnapshot {
	active: boolean;
	startedAt?: number;
	reason?: string;
	attemptPending: boolean;
	pendingModel?: { original: ModelRef; compact: ModelRef };
}

export interface SubagentSnapshot {
	sessionID: string;
	title?: string;
	agent?: string;
	startedAt: number;
	elapsedMs: number;
	idle: IdleSnapshot;
}

export interface SessionSnapshot {
	sessionID: string;
	title?: string;
	directory?: string;
	parentID?: string;
	isSubagent: boolean;
	agent?: string;
	model?: ModelRef;
	state: SessionState;
	outcome?: string;
	context: SessionContextSnapshot;
	compaction: SessionCompactionSnapshot;
	idle: IdleSnapshot;
	overrideCount: number;
	thresholdCompact: boolean;
	compactSubagents: boolean;
	subagents: SubagentSnapshot[];
}

export interface SnapshotResult {
	ok: boolean;
	generatedAt: number;
	sessions: SessionSnapshot[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);

const stringValue = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
};

/** Reads a session record from either a direct object or a `{ data }` envelope. */
export function sessionRecordOf(
	response: unknown,
): Record<string, unknown> | undefined {
	if (!isRecord(response)) return undefined;
	if ("data" in response) {
		return isRecord(response.data) ? response.data : undefined;
	}
	return response;
}

/** The session ID on a `session.created` payload (`sessionID`, else `id`). */
export function sessionIDFromData(data: unknown): string | undefined {
	if (!isRecord(data)) return undefined;
	return stringValue(data.sessionID) ?? stringValue(data.id);
}

/** Metadata carried by a session record or a `session.created` payload. */
export function metadataFrom(data: unknown): SessionMetadata {
	const record = sessionRecordOf(data);
	if (!record) return {};
	const location = isRecord(record.location) ? record.location : undefined;
	const directory =
		stringValue(location?.directory) ?? stringValue(record.directory);
	const parentID = stringValue(record.parentID);
	const agent = stringValue(record.agent);
	const model = modelRefFromInfo(
		isRecord(record.model) ? record.model : undefined,
	);
	return {
		...(stringValue(record.title) !== undefined
			? { title: stringValue(record.title) }
			: {}),
		...(directory !== undefined ? { directory } : {}),
		...(parentID !== undefined ? { parentID } : {}),
		...(agent !== undefined ? { agent } : {}),
		...(model !== undefined ? { model } : {}),
	};
}

export function renamedTitle(data: unknown): string | undefined {
	if (!isRecord(data)) return undefined;
	return stringValue(data.title);
}

export function mergeMetadata(
	base: SessionMetadata,
	next: SessionMetadata,
): SessionMetadata {
	return {
		...base,
		...next,
	};
}
