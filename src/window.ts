/**
 * Window threshold auto-compaction — compact once a session's context crosses
 * its compaction threshold, at the next safe boundary after the step sample.
 *
 * The compaction threshold is `windowTokens` when set, otherwise the model's
 * context window. It is separate from the model context window the warning
 * percent and status percentage use. A step sample triggers the check at the
 * step boundary; the execution terminal event is the fallback when a step
 * boundary could not decide. The host admits the compaction at its next step
 * boundary, never inside a model request or tool call.
 */

import {
	claimWindowCrossing,
	hasWindowCrossing,
	releaseWindowCrossing,
} from "./claim";
import { type PendingOverride, compactWithContinue } from "./compact";
import type { ContextWatchSettings } from "./settings";
import type { PluginContext } from "./types";

const PREFIX = "[context-watch]";

/** `windowTokens` overrides the model context window for auto-compaction only. */
export function compactionThreshold(
	windowTokens: number | null | undefined,
	modelWindow: number | undefined,
): number | undefined {
	if (typeof windowTokens === "number" && windowTokens > 0) return windowTokens;
	return modelWindow;
}

interface WindowMember {
	stopped: boolean;
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getTokens: (sessionID: string) => number | undefined;
	getCompactionThreshold: (
		sessionID: string,
		settings: ContextWatchSettings,
	) => Promise<number | undefined>;
	getStepCompactionThreshold?: (
		sessionID: string,
		settings: ContextWatchSettings,
	) => number | undefined;
	getSettings: (sessionID: string) => Promise<ContextWatchSettings>;
	isSubagent: (sessionID: string) => Promise<boolean>;
	owner: object;
	owned: Set<string>;
	warnedUnsupported: boolean;
	warnedNoCompact: boolean;
}

const usableTokens = (tokens: unknown): tokens is number =>
	typeof tokens === "number" && Number.isFinite(tokens);

function noteSample(
	member: WindowMember,
	sessionID: string,
	tokens: number | undefined,
	threshold: number | undefined,
): void {
	if (member.stopped || !sessionID) return;
	if (!usableTokens(tokens) || !usableTokens(threshold) || !(threshold > 0)) {
		return;
	}
	if (tokens < threshold) {
		releaseWindowCrossing(sessionID);
		member.owned.delete(sessionID);
	}
}

async function compactAtThreshold(
	member: WindowMember,
	sessionID: string,
	atStep: boolean,
): Promise<boolean> {
	if (member.stopped || !sessionID) return false;
	const settings = await member.getSettings(sessionID);
	const tokens = member.getTokens(sessionID);
	const threshold =
		atStep && member.getStepCompactionThreshold
			? member.getStepCompactionThreshold(sessionID, settings)
			: await member.getCompactionThreshold(sessionID, settings);
	if (member.stopped) return false;
	if (!usableTokens(tokens) || !usableTokens(threshold) || !(threshold > 0)) {
		return false;
	}
	if (tokens < threshold) {
		releaseWindowCrossing(sessionID);
		member.owned.delete(sessionID);
		return false;
	}
	if (!settings.thresholdCompact) return false;
	if (hasWindowCrossing(sessionID)) return false;
	if (
		member.compacting.has(sessionID) ||
		member.pending.has(sessionID) ||
		member.compactAttempting.has(sessionID)
	) {
		return false;
	}
	if (!settings.compactSubagents) {
		let subagent = false;
		try {
			subagent = await member.isSubagent(sessionID);
		} catch {
			subagent = false;
		}
		if (member.stopped) return false;
		if (subagent) return false;
	}
	if (
		member.compacting.has(sessionID) ||
		member.pending.has(sessionID) ||
		member.compactAttempting.has(sessionID)
	) {
		return false;
	}
	if (
		typeof member.ctx.session.compact !== "function" ||
		(typeof member.ctx.session.synthetic !== "function" &&
			typeof member.ctx.session.prompt !== "function")
	) {
		if (!member.warnedNoCompact) {
			member.warnedNoCompact = true;
			console.error(
				`${PREFIX} threshold compaction skipped: host has no session.compact and no session.synthetic/session.prompt`,
			);
		}
		return false;
	}
	if (!claimWindowCrossing(sessionID, member.owner)) return false;
	member.owned.add(sessionID);
	const outcome = await compactWithContinue(
		member.ctx.session,
		sessionID,
		settings.compactModel,
		member.pending,
		member.compactAttempting,
		() => {
			if (!member.warnedUnsupported) {
				member.warnedUnsupported = true;
				console.error(
					`${PREFIX} compact model override skipped: host lacks session.switchModel/session.get; using default compaction.`,
				);
			}
		},
	);
	if (!outcome.ok && !member.stopped) {
		console.error(
			`${PREFIX} threshold compaction failed for ${sessionID}: ${outcome.content}`,
		);
	}
	return true;
}

export interface WindowAutoCompactOptions {
	ctx: PluginContext;
	compacting: Set<string>;
	pending: Map<string, PendingOverride>;
	compactAttempting: Set<string>;
	getTokens: (sessionID: string) => number | undefined;
	getCompactionThreshold: (
		sessionID: string,
		settings: ContextWatchSettings,
	) => Promise<number | undefined>;
	getStepCompactionThreshold?: (
		sessionID: string,
		settings: ContextWatchSettings,
	) => number | undefined;
	getSettings: (sessionID: string) => Promise<ContextWatchSettings>;
	isSubagent: (sessionID: string) => Promise<boolean>;
}

export interface WindowAutoCompact {
	/** Clear the latch when a sample drops below the compaction threshold. */
	noteSample(
		sessionID: string,
		tokens: number | undefined,
		threshold: number | undefined,
	): void;
	hasTriggered(sessionID: string): boolean;
	/** Compact once at a step boundary when usage is at or above the threshold. */
	onStepEnded(sessionID: string): Promise<boolean>;
	/** Fallback: compact once at a turn end when usage is at or above the threshold. */
	onExecutionEnded(sessionID: string): Promise<boolean>;
	onCompactionEnded(sessionID: string): void;
	onDeleted(sessionID: string): void;
	cleanup(): void;
}

export function startWindowAutoCompact(
	options: WindowAutoCompactOptions,
): WindowAutoCompact {
	const member: WindowMember = {
		stopped: false,
		ctx: options.ctx,
		compacting: options.compacting,
		pending: options.pending,
		compactAttempting: options.compactAttempting,
		getTokens: options.getTokens,
		getCompactionThreshold: options.getCompactionThreshold,
		getStepCompactionThreshold: options.getStepCompactionThreshold,
		getSettings: options.getSettings,
		isSubagent: options.isSubagent,
		owner: {},
		owned: new Set(),
		warnedUnsupported: false,
		warnedNoCompact: false,
	};
	const release = (sessionID: string) => {
		releaseWindowCrossing(sessionID, member.owner);
		member.owned.delete(sessionID);
	};
	return {
		noteSample: (sessionID, tokens, threshold) =>
			noteSample(member, sessionID, tokens, threshold),
		hasTriggered: (sessionID) => hasWindowCrossing(sessionID),
		onStepEnded: (sessionID) => compactAtThreshold(member, sessionID, true),
		onExecutionEnded: (sessionID) =>
			compactAtThreshold(member, sessionID, false),
		onCompactionEnded: (sessionID) => {
			if (!member.stopped) {
				releaseWindowCrossing(sessionID);
				member.owned.delete(sessionID);
			}
		},
		onDeleted: (sessionID) => {
			if (!member.stopped) {
				releaseWindowCrossing(sessionID);
				member.owned.delete(sessionID);
			}
		},
		cleanup: () => {
			member.stopped = true;
			for (const sessionID of member.owned) release(sessionID);
			member.owned.clear();
		},
	};
}
