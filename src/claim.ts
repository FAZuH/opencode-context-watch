/**
 * Process-wide claims shared by every loaded plugin instance. A session's
 * event stream is broadcast to each location's instance, so an in-memory
 * per-instance latch cannot stop ten instances from compacting the same
 * crossing at once.
 */

import { settingsFile } from "./settings";

type Registry = Map<string, object>;

const REGISTRY_KEY = Symbol.for("opencode-context-watch.claims");

function registry(): Registry {
	const host = globalThis as unknown as Record<symbol, unknown>;
	const existing = host[REGISTRY_KEY];
	if (existing instanceof Map) return existing as Registry;
	const created: Registry = new Map();
	host[REGISTRY_KEY] = created;
	return created;
}

const keyOf = (namespace: string, sessionID: string): string =>
	`${settingsFile()}\0${namespace}\0${sessionID}`;

export function claimWindowCrossing(sessionID: string, owner: object): boolean {
	const claims = registry();
	const key = keyOf("window", sessionID);
	if (claims.has(key)) return false;
	claims.set(key, owner);
	return true;
}

export function releaseWindowCrossing(sessionID: string, owner?: object): void {
	const claims = registry();
	const key = keyOf("window", sessionID);
	if (owner === undefined || claims.get(key) === owner) {
		claims.delete(key);
	}
}

export function hasWindowCrossing(sessionID: string): boolean {
	return registry().has(keyOf("window", sessionID));
}

export function claimCompactionAdmission(sessionID: string): boolean {
	const claims = registry();
	const key = keyOf("admission", sessionID);
	if (claims.has(key)) return false;
	claims.set(key, {});
	return true;
}

export function releaseCompactionAdmission(sessionID: string): void {
	registry().delete(keyOf("admission", sessionID));
}
