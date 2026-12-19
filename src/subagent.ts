/** Cached parentID lookup to identify subagent sessions. */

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

export interface SubagentResolver {
	isSubagent(sessionID: string): Promise<boolean>;
	forget(sessionID: string): void;
	clear(): void;
}

export function createSubagentResolver(
	session: SessionCommands,
): SubagentResolver {
	const cache = new Map<string, boolean>();
	const sessionEpochs = new Map<string, number>();
	let clearEpoch = 0;
	const tokenOf = (sessionID: string): string =>
		`${clearEpoch}:${sessionEpochs.get(sessionID) ?? 0}`;

	return {
		async isSubagent(sessionID: string): Promise<boolean> {
			if (!sessionID) return false;
			const cached = cache.get(sessionID);
			if (cached !== undefined) return cached;
			if (typeof session.get !== "function") return false;
			const token = tokenOf(sessionID);
			try {
				const response = await session.get({ sessionID });
				if (!hasSessionRecord(response)) return false;
				const subagent = sessionParentID(response) !== undefined;
				if (tokenOf(sessionID) !== token) return subagent;
				cache.set(sessionID, subagent);
				return subagent;
			} catch {
				return false;
			}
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
