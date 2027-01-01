/**
 * Narrow structural types for the OpenCode V2 plugin context members this
 * plugin calls. Verified against OpenCode 2.0.16 on 2026-09-25; session list
 * and time fields live-probed on 2026-12-18 (GET /api/session);
 * `experimental.step` hook live-probed on OpenCode 2.6.7 (2026-12-29);
 * `session.synthetic` live-probed on OpenCode 2.7.0 (2026-12-30). Widen them
 * only from a live probe, never from a package type.
 */

export interface StepTokens {
	input?: number;
	output?: number;
	reasoning?: number;
	cache?: { read?: number; write?: number };
}

export interface StepEndedData {
	sessionID: string;
	tokens?: StepTokens;
}

export interface PluginEvent {
	type: string;
	data?: unknown;
	/** Host record time (epoch ms); live-probed on 2.7.0. */
	created?: number;
}

export interface ModelInfo {
	id: string;
	providerID: string;
	limit?: { context?: number };
	settings?: { cache?: { ttl?: string } };
}

export interface ModelRef {
	providerID: string;
	id: string;
	variant?: string;
}

export interface SessionTime {
	/** Epoch milliseconds of the last idle transition (live probe 2026-12-18). */
	idle?: number | string;
	/** Epoch milliseconds; numeric busy > idle means busy, with no idle it means busy. Boolean compatibility is kept for old hosts. */
	busy?: boolean | number | string;
	archived?: boolean | number | string;
}

export interface SessionInfo {
	id?: string;
	parentID?: string;
	model?: { providerID?: unknown; id?: unknown; variant?: unknown };
	tokens?: StepTokens;
	time?: SessionTime;
}

export interface SessionListPage {
	data?: SessionInfo[];
	cursor?: { next?: string | null };
}

export interface Storage {
	get?(key: string): Promise<unknown> | unknown;
	set?(key: string, value: unknown): Promise<void> | void;
	remove?(key: string): Promise<void> | void;
}

/** A message in the `context` hook's assembled list. The plugin only appends
 * to it; the rest of the runtime shape is deliberately not modelled. */
export interface ContextMessage {
	role: string;
	content: unknown[];
}

export interface ContextEvent {
	sessionID: string;
	model: { id: string; providerID: string };
	messages: ContextMessage[];
}

export interface Registration {
	dispose(): void;
}

export interface RpcRegistration {
	events: {
		emit(type: string, data: unknown): Promise<void>;
	};
}

/** A message pushed in the `experimental.step` hook (live probe 2026-12-29). */
export interface StepMessage {
	text: string;
	description?: string;
	metadata?: Record<string, unknown>;
}

/** Input to the `experimental.step` hook (live probe 2026-12-29, OpenCode 2.6.7). */
export interface StepEvent {
	sessionID: string;
	first: boolean;
	messages: StepMessage[];
}

export interface SessionCommands {
	get?(input: { sessionID: string }): Promise<unknown>;
	list?(input?: { cursor?: string; limit?: number }): Promise<unknown>;
	switchModel?(input: {
		sessionID: string;
		model: { providerID: string; id: string; variant?: string };
	}): Promise<unknown>;
	compact?(input: { sessionID: string }): Promise<unknown>;
	/** Omit description/metadata so Rune renders no transcript line or bubble. */
	synthetic?(input: {
		sessionID: string;
		text: string;
		description?: string;
		metadata?: Record<string, unknown>;
		delivery?: "steer" | "queue";
		resume?: boolean;
		id?: string;
	}): Promise<unknown>;
	prompt?(input: {
		sessionID: string;
		text: string;
		delivery: "steer";
	}): Promise<unknown>;
}

export interface ToolContext {
	sessionID?: string;
}

export interface ToolResult {
	content?: string;
}

export interface ToolDefinition {
	name: string;
	description: string;
	input: {
		type: "object";
		properties: Record<string, { type: string }>;
		required?: string[];
	};
	execute(input: unknown, context: ToolContext): Promise<ToolResult>;
}

export interface ToolEditor {
	add(definition: ToolDefinition): void;
}

export interface PluginContext {
	options?: unknown;
	model: { list(): Promise<{ data?: ModelInfo[] }> };
	session: {
		hook(
			name: "context",
			callback: (event: ContextEvent) => void | Promise<void>,
		): Promise<Registration>;
		hook(
			name: "experimental.step",
			callback: (event: StepEvent) => void | Promise<void>,
		): Promise<Registration>;
	} & SessionCommands;
	storage?: Storage;
	event: {
		subscribe(options: {
			signal?: AbortSignal;
		}): Promise<AsyncIterable<PluginEvent>> | AsyncIterable<PluginEvent>;
	};
	tool?: {
		transform(callback: (editor: ToolEditor) => void): Promise<Registration>;
	};
	rpc?: {
		register(
			contract: unknown,
			handlers: Record<string, (input: unknown) => Promise<unknown>>,
		): Promise<RpcRegistration>;
	};
}
