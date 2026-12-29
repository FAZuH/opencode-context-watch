/** Cached parentID lookup to identify subagent sessions and their owner. */

import { type SessionMetadata, metadataFrom } from "./snapshot";
import type { SessionCommands } from "./types";

const parentIDOf = (value: unknown): string | undefined => {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const parentID = (value as { parentID?: unknown }).parentID;
	return typeof parentID === "string" && parentID.trim().length > 0
		? parentID.trim()
		: undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Reads parentID from either a direct session record or a { data } envelope. */
export function sessionParentID(response: unknown): string | undefined {
	const outer = parentIDOf(response);
	if (outer) return outer;
	if (isRecord(response)) {
		return parentIDOf(response.data);
	}
	return undefined;
}

const hasSessionRecord = (response: unknown): boolean => {
	if (!isRecord(response)) return false;
	if ("data" in response) return isRecord(response.data);
	return true;
};

export interface SessionOwner {
	ownerID: string;
	isSubagent: boolean;
	/** True only when the walk reached a confirmed root session record. */
	complete: boolean;
}

export interface SubagentResolver {
	isSubagent(sessionID: string): Promise<boolean>;
	/** Session metadata from one cached session.get lookup. */
	info(sessionID: string): Promise<SessionMetadata | undefined>;
	/** Walk parentID to the primary session that owns this session's overrides. */
	ownerOf(sessionID: string): Promise<SessionOwner>;
	forget(sessionID: string): void;
	clear(): void;
}

export function createSubagentResolver(
	session: SessionCommands,
): SubagentResolver {
	const cache = new Map<string, SessionMetadata>();
	const sessionEpochs = new Map<string, number>();
	let clearEpoch = 0;
	const tokenOf = (sessionID: string): string =>
		`${clearEpoch}:${sessionEpochs.get(sessionID) ?? 0}`;

	const infoOf = async (
		sessionID: string,
	): Promise<SessionMetadata | undefined> => {
		if (!sessionID) return undefined;
		const cached = cache.get(sessionID);
		if (cached !== undefined) return cached;
		if (typeof session.get !== "function") return undefined;
		const token = tokenOf(sessionID);
		try {
			const response = await session.get({ sessionID });
			if (!hasSessionRecord(response)) return undefined;
			const info = metadataFrom(response);
			if (tokenOf(sessionID) !== token) return info;
			cache.set(sessionID, info);
			return info;
		} catch {
			return undefined;
		}
	};

	return {
		async isSubagent(sessionID: string): Promise<boolean> {
			const info = await infoOf(sessionID);
			return info?.parentID !== undefined;
		},
		info: infoOf,
		async ownerOf(sessionID: string): Promise<SessionOwner> {
			let current = sessionID;
			let isSubagent = false;
			let complete = false;
			const seen = new Set<string>();
			for (let depth = 0; depth < 16; depth++) {
				if (!current || seen.has(current)) break;
				seen.add(current);
				const info = await infoOf(current);
				if (info === undefined) break;
				const parentID = info.parentID;
				if (!parentID) {
					complete = true;
					break;
				}
				isSubagent = true;
				current = parentID;
			}
			// An incomplete walk retries next time instead of caching a wrong owner.
			return complete
				? { ownerID: current, isSubagent, complete: true }
				: { ownerID: sessionID, isSubagent, complete: false };
		},
		forget(sessionID: string): void {
			cache.delete(sessionID);
			sessionEpochs.set(sessionID, (sessionEpochs.get(sessionID) ?? 0) + 1);
		},
		clear(): void {
			cache.clear();
			sessionEpochs.clear();
			clearEpoch += 1;
		},
	};
}
