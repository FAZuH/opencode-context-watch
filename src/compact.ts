/** Session identity comes from the tool context. */

import { claimCompactionAdmission, releaseCompactionAdmission } from "./claim";
import type { CompactModel } from "./config";
import type { ContextWatchSettings } from "./settings";
import type {
	ModelRef,
	SessionCommands,
	ToolDefinition,
	ToolResult,
} from "./types";

const PREFIX = "[context-watch]";

const result = (content: string): ToolResult => ({ content });

/** Identify a conflict by its tag or name without importing an OpenCode SDK. */
const errorTag = (err: unknown): string => {
	if (typeof err !== "object" || err === null) return "";
	const { _tag, name } = err as { _tag?: unknown; name?: unknown };
	return typeof _tag === "string" ? _tag : typeof name === "string" ? name : "";
};

const compactErrorResult = (err: unknown): ToolResult =>
	result(
		errorTag(err) === "CompactionConflictError"
			? "Compaction already pending; retry."
			: "Compaction failed.",
	);

const promptErrorResult = (err: unknown): ToolResult =>
	result(
		errorTag(err) === "PromptConflictError"
			? "Prompt already pending; retry."
			: "Continuation failed.",
	);

export interface PendingOverride {
	original: ModelRef;
	compact: ModelRef;
	/** False for idle auto-compaction: restore the model but post no continue. */
	continue?: boolean;
}

export interface CompactToolOptions {
	getSettings?: (sessionID?: string) =>
		| (Pick<ContextWatchSettings, "compactModel"> & {
				compactSubagents?: boolean;
				thresholdCompact?: boolean;
		  })
		| Promise<
				Pick<ContextWatchSettings, "compactModel"> & {
					compactSubagents?: boolean;
					thresholdCompact?: boolean;
				}
		  >;
	pending?: Map<string, PendingOverride>;
	attempting?: Set<string>;
	isSubagent?: (sessionID: string) => boolean | Promise<boolean>;
}

export interface CompactionOutcome {
	ok: boolean;
	content: string;
}

/** OpenCode reports the default variant as `"default"`; treat it as unset. */
const normalizedVariant = (variant: string | undefined): string | undefined =>
	variant === "default" ? undefined : variant;

export function sameModelRef(a: ModelRef, b: ModelRef): boolean {
	return (
		a.providerID === b.providerID &&
		a.id === b.id &&
		normalizedVariant(a.variant) === normalizedVariant(b.variant)
	);
}

export function modelRefFromInfo(
	model: { providerID?: unknown; id?: unknown; variant?: unknown } | undefined,
): ModelRef | undefined {
	if (
		typeof model?.providerID !== "string" ||
		!model.providerID ||
		typeof model?.id !== "string" ||
		!model.id
	) {
		return undefined;
	}
	const variant =
		typeof model.variant === "string" && model.variant.length > 0
			? normalizedVariant(model.variant)
			: undefined;
	return {
		providerID: model.providerID,
		id: model.id,
		...(variant ? { variant } : {}),
	};
}

export async function sessionModel(
	session: SessionCommands,
	sessionID: string,
): Promise<ModelRef | undefined> {
	if (typeof session.get !== "function") return undefined;
	const response = (await session.get({ sessionID })) as
		| {
				data?: {
					model?: { providerID?: unknown; id?: unknown; variant?: unknown };
				};
				model?: { providerID?: unknown; id?: unknown; variant?: unknown };
		  }
		| undefined;
	const record = response?.data ?? response;
	return modelRefFromInfo(record?.model);
}

export async function restoreModel(
	session: SessionCommands,
	sessionID: string,
	model: ModelRef,
	label = "compact model restore failed",
): Promise<boolean> {
	if (typeof session.switchModel !== "function") {
		console.error(
			`${PREFIX} ${label} for ${sessionID}: host has no session.switchModel`,
		);
		return false;
	}
	try {
		await session.switchModel({ sessionID, model });
		return true;
	} catch (err) {
		console.error(`${PREFIX} ${label} for ${sessionID}:`, err);
		return false;
	}
}

export async function restoreIfStillCompact(
	session: SessionCommands,
	sessionID: string,
	pending: PendingOverride,
	label = "compact model restore failed",
): Promise<boolean> {
	let shouldRestore = true;
	if (typeof session.get === "function") {
		try {
			const current = await sessionModel(session, sessionID);
			if (current && !sameModelRef(current, pending.compact)) {
				shouldRestore = false;
			}
		} catch (err) {
			console.error(
				`${PREFIX} session model check failed for ${sessionID}; restoring original model:`,
				err,
			);
		}
	}
	if (!shouldRestore) return true;
	return restoreModel(session, sessionID, pending.original, label);
}

function canContinue(session: SessionCommands): boolean {
	return (
		typeof session.synthetic === "function" ||
		typeof session.prompt === "function"
	);
}

/**
 * Resume the session with `continue`. OpenCode 2.7.0's `synthetic` stores a
 * hidden message that the model reads as a user turn; older hosts fall back to
 * the visible `prompt`. No description or notice metadata is passed.
 */
async function postContinue(
	session: SessionCommands,
	sessionID: string,
): Promise<void> {
	if (typeof session.synthetic === "function") {
		await session.synthetic({
			sessionID,
			text: "continue",
			resume: true,
			delivery: "steer",
		});
		return;
	}
	await session.prompt?.({
		sessionID,
		text: "continue",
		delivery: "steer",
	});
}

export async function handleCompactionEnded(
	session: SessionCommands,
	sessionID: string,
	pendingMap: Map<string, PendingOverride>,
): Promise<void> {
	const pending = pendingMap.get(sessionID);
	if (!pending) return;
	pendingMap.delete(sessionID);
	const safe = await restoreIfStillCompact(session, sessionID, pending);
	if (!safe) return;
	if (pending.continue === false) return;
	if (!canContinue(session)) {
		console.error(
			`${PREFIX} continuation failed for ${sessionID}: host has no session.synthetic or session.prompt`,
		);
		return;
	}
	try {
		await postContinue(session, sessionID);
	} catch (err) {
		console.error(`${PREFIX} continuation failed for ${sessionID}:`, err);
	}
}

export async function handleCompactionFailed(
	session: SessionCommands,
	sessionID: string,
	pendingMap: Map<string, PendingOverride>,
): Promise<void> {
	const pending = pendingMap.get(sessionID);
	if (!pending) return;
	pendingMap.delete(sessionID);
	await restoreIfStillCompact(session, sessionID, pending);
}

export async function restorePendingOnCleanup(
	session: SessionCommands,
	pendingMap: Map<string, PendingOverride>,
): Promise<void> {
	for (const [sessionID, pending] of pendingMap) {
		pendingMap.delete(sessionID);
		await restoreModel(
			session,
			sessionID,
			pending.original,
			"compact model restore on cleanup failed",
		);
	}
}

/**
 * Admit a compaction and queue the `continue` steer continuation, applying the
 * compact-model override when configured. Shared by `compact_context` and the
 * window threshold auto-compaction.
 */
export async function compactWithContinue(
	session: SessionCommands,
	sessionID: string,
	compactModel: CompactModel,
	pending: Map<string, PendingOverride>,
	attempting: Set<string>,
	onUnsupported: () => void = () => {},
): Promise<CompactionOutcome> {
	const normalFlow = async (): Promise<CompactionOutcome> => {
		try {
			await session.compact?.({ sessionID });
		} catch (err) {
			return { ok: false, content: compactErrorResult(err).content ?? "" };
		}
		try {
			await postContinue(session, sessionID);
		} catch (err) {
			return { ok: false, content: promptErrorResult(err).content ?? "" };
		}
		return { ok: true, content: "Compaction requested; continuation queued." };
	};

	if (pending.has(sessionID) || attempting.has(sessionID)) {
		return { ok: false, content: "Compaction already pending; retry." };
	}
	if (!claimCompactionAdmission(sessionID)) {
		return { ok: false, content: "Compaction already pending; retry." };
	}
	try {
		if (!compactModel) return await normalFlow();

		attempting.add(sessionID);
		try {
			if (
				typeof session.switchModel !== "function" ||
				typeof session.get !== "function"
			) {
				onUnsupported();
				return await normalFlow();
			}

			let original: ModelRef | undefined;
			try {
				original = await sessionModel(session, sessionID);
			} catch (err) {
				console.error(
					`${PREFIX} compact model override skipped: could not read session model for ${sessionID}:`,
					err,
				);
				return await normalFlow();
			}
			if (!original) {
				console.error(
					`${PREFIX} compact model override skipped: session ${sessionID} has no model; using default compaction.`,
				);
				return await normalFlow();
			}
			if (sameModelRef(original, compactModel)) {
				return await normalFlow();
			}

			try {
				await session.switchModel({
					sessionID,
					model: compactModel,
				});
			} catch (err) {
				console.error(
					`${PREFIX} compact model switch failed for ${sessionID}:`,
					err,
				);
				return {
					ok: false,
					content:
						"Could not switch to the compact model; compaction not started.",
				};
			}

			try {
				await session.compact?.({ sessionID });
			} catch (err) {
				await restoreModel(session, sessionID, original);
				return { ok: false, content: compactErrorResult(err).content ?? "" };
			}

			pending.set(sessionID, { original, compact: compactModel });
			return {
				ok: true,
				content: "Compaction requested; continuation queued.",
			};
		} finally {
			attempting.delete(sessionID);
		}
	} finally {
		releaseCompactionAdmission(sessionID);
	}
}

export function compactContextTool(
	session: SessionCommands,
	options: CompactToolOptions = {},
): ToolDefinition {
	const getSettings =
		options.getSettings ??
		(() => ({
			compactModel: null as CompactModel,
			compactSubagents: false,
			thresholdCompact: true,
		}));
	const pending = options.pending ?? new Map<string, PendingOverride>();
	const attempting = options.attempting ?? new Set<string>();
	let warnedUnsupported = false;

	return {
		name: "compact_context",
		description:
			"Compact the current session and post a single continue after the summary.",
		input: {
			type: "object",
			properties: {},
		},
		async execute(_input, context): Promise<ToolResult> {
			const sessionID = context.sessionID;
			if (typeof sessionID !== "string" || !sessionID) {
				return result("compact_context has no calling session.");
			}
			const settings = await getSettings(sessionID);
			if (settings.thresholdCompact === false) {
				return result(
					"compact_context is disabled because threshold compaction is off.",
				);
			}
			let subagent = false;
			if (typeof options.isSubagent === "function") {
				try {
					subagent = await options.isSubagent(sessionID);
				} catch {
					subagent = false;
				}
			}
			if (subagent && settings.compactSubagents !== true) {
				return result("compact_context is disabled for subagent sessions.");
			}
			if (typeof session.compact !== "function" || !canContinue(session)) {
				return result(
					"This OpenCode host does not support session compaction.",
				);
			}

			const outcome = await compactWithContinue(
				session,
				sessionID,
				settings.compactModel,
				pending,
				attempting,
				() => {
					if (!warnedUnsupported) {
						warnedUnsupported = true;
						console.error(
							`${PREFIX} compact model override skipped: host lacks session.switchModel/session.get; using default compaction.`,
						);
					}
				},
			);
			return result(outcome.content);
		},
	};
}
