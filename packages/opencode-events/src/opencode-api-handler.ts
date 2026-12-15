/**
 * Menagerie OpenCode events — OpenCode-backed ApiHandler (Operation
 * CONVERGENCE, task 3.6).
 *
 * This module is the seam that lets Menagerie's existing `Task` /
 * `runParallelTasks` worker dispatch run through OpenCode instead of the
 * legacy VS Code inference loop. It implements Menagerie's `ApiHandler`
 * contract (`createMessage` → `ApiStream`) by driving an
 * `AgentExecutionBackend` session and translating its normalized event stream
 * back into the chunk stream the `Task` loop consumes.
 *
 * Design notes:
 * - The handler is transport-agnostic: it depends only on the
 *   `AgentExecutionBackend` contract (ADR §4), never on a concrete transport.
 *   It stays dependency-free: it mirrors the minimal `ApiStreamChunk` /
 *   `ModelInfo` shapes it needs locally instead of importing the VS
 *   Code-coupled `src/` tree.
 * - Completion is derived from the server's session lifecycle (the ADR §5
 *   gate), never from assistant message text.
 * - The handler maps OpenCode's normalized events onto `ApiStreamChunk`s:
 *     - `assistant.message`  → `{ type: "text", text }`
 *     - `session.failed`     → `{ type: "error", ... }`
 *     - `session.completed`  → end of stream (the Task loop treats the
 *       absence of further chunks plus a terminal session state as done).
 * - The handler does NOT re-enter Menagerie's tool loop and does NOT relay
 *   tool lifecycle events as stream chunks: OpenCode owns tool execution
 *   inside its session. Emitting `tool_call` chunks would make the Task loop
 *   re-execute the same tools OpenCode is already running (double execution),
 *   and `tool_call_start`/`tool_call_end` are not part of Menagerie's
 *   `ApiStreamChunk` union. Tool activity remains observable through the
 *   engine's event stream (the control plane), not the inference stream. This
 *   is the "delegate execution to OpenCode" mandate.
 * - `getModel` / `countTokens` exist only to satisfy the `ApiHandler` shape;
 *   the token estimate is a dependency-free character heuristic (no tiktoken
 *   in this package) used solely for context-management gating.
 */

import type { AgentExecutionBackend, NormalizedAgentEvent } from "./index.js"

/**
 * The chunk shape Menagerie's `Task` loop consumes. Mirrors the subset of
 * `src/api/transform/stream.ts` `ApiStreamChunk` this handler emits, without
 * importing it (the opencode-events package is dependency-free and must not
 * reach into the VS Code-coupled `src/` tree). Only `text` and `error`
 * variants are produced; tool lifecycle is owned by OpenCode (see header).
 */
export type OpenCodeApiChunk =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "error"; readonly error: string; readonly message: string }

/** Options for the OpenCode-backed API handler. */
export interface OpenCodeApiHandlerOptions {
	/** The backend that owns the OpenCode session. */
	readonly backend: AgentExecutionBackend
	/** Menagerie task id this handler's session belongs to. */
	readonly taskId: string
	/** Attempt number within the task. */
	readonly attempt: number
	/** The prompt to send when the first `createMessage` is called. */
	readonly prompt: string
	/** Optional model override. */
	readonly model?: string
	/** Optional agent override. */
	readonly agent?: string
	/** Model id reported by `getModel()` (informational). */
	readonly modelId?: string
	/** Context window reported by `getModel()` (informational). */
	readonly contextWindow?: number
	/** Max output tokens reported by `getModel()` (informational). */
	readonly maxTokens?: number
	/** Whether the backing model supports prompt caching (reported by `getModel()`). */
	readonly supportsPromptCache?: boolean
	/** Called once the session is created, with its id. */
	readonly onSessionCreated?: (sessionId: string) => void
}

/**
 * An `ApiHandler`-shaped object backed by an OpenCode session. It satisfies
 * the structural contract Menagerie's `Task` consumes (`createMessage`,
 * `getModel`, `countTokens`) without importing the VS Code-coupled
 * `ApiHandler` type — the opencode-events package stays dependency-free.
 */
export class OpenCodeApiHandler {
	#options: OpenCodeApiHandlerOptions
	#sessionId: string | undefined
	#started = false

	constructor(options: OpenCodeApiHandlerOptions) {
		this.#options = options
	}

	/** The OpenCode session id backing this handler (undefined until first use). */
	get sessionId(): string | undefined {
		return this.#sessionId
	}

	getModel(): { id: string; info: { contextWindow: number; supportsPromptCache: boolean; maxTokens?: number | null } } {
		return {
			id: this.#options.modelId ?? this.#options.model ?? "opencode",
			info: {
				contextWindow: this.#options.contextWindow ?? 200_000,
				supportsPromptCache: this.#options.supportsPromptCache ?? false,
				...(this.#options.maxTokens !== undefined ? { maxTokens: this.#options.maxTokens } : {}),
			},
		}
	}

	/**
	 * Dependency-free token estimate (characters / 4) used only for
	 * context-management gating. This package cannot pull in tiktoken, and an
	 * OpenCode-backed worker does not expose a provider token-count endpoint,
	 * so a conservative heuristic is the honest choice.
	 */
	async countTokens(content: ReadonlyArray<unknown>): Promise<number> {
		let chars = 0
		for (const block of content) {
			chars += estimateBlockChars(block)
		}
		return Math.ceil(chars / 4)
	}

	/**
	 * Starts (or continues) the OpenCode session and returns the translated
	 * chunk stream. The first call creates the session and sends the prompt;
	 * subsequent calls send follow-up prompts into the same session.
	 */
	async *createMessage(
		_systemPrompt: string,
		messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>,
	): AsyncGenerator<OpenCodeApiChunk> {
		if (!this.#started) {
			const handle = await this.#options.backend.createExecution({
				taskId: this.#options.taskId,
				attempt: this.#options.attempt,
				prompt: this.#options.prompt,
				...(this.#options.model !== undefined ? { model: this.#options.model } : {}),
				...(this.#options.agent !== undefined ? { agent: this.#options.agent } : {}),
			})
			this.#sessionId = handle.sessionId
			this.#started = true
			this.#options.onSessionCreated?.(handle.sessionId)
		} else {
			// Follow-up turn: send the latest user message into the session.
			const lastUser = [...messages].reverse().find((m) => m.role === "user")
			const text = extractText(lastUser?.content)
			if (text !== undefined && this.#sessionId !== undefined) {
				await this.#options.backend.send({
					taskId: this.#options.taskId,
					sessionId: this.#sessionId,
					prompt: text,
				})
			}
		}

		if (this.#sessionId === undefined) {
			yield { type: "error", error: "OpenCodeApiHandler: no session id", message: "session creation failed" }
			return
		}

		// Translate the normalized event stream into chunks until the session
		// reaches a terminal state. The ADR §5 gate: completion comes from the
		// server lifecycle, not from message text.
		for await (const event of this.#options.backend.events({
			taskId: this.#options.taskId,
			sessionId: this.#sessionId,
		})) {
			const chunk = translateEvent(event)
			if (chunk !== undefined) yield chunk
			if (isTerminal(event)) return
		}
	}
}

/** Maps one normalized event onto an API chunk, or undefined if not chunkable. */
function translateEvent(event: NormalizedAgentEvent): OpenCodeApiChunk | undefined {
	switch (event.kind) {
		case "assistant.message":
			return { type: "text", text: event.text }
		case "session.failed":
			return { type: "error", error: "session_failed", message: event.error }
		case "session.cancelled":
			return { type: "error", error: "session_cancelled", message: event.reason }
		default:
			// Tool lifecycle, permissions, file changes, and session bookkeeping
			// are not part of the inference stream. OpenCode owns tool execution;
			// these events remain observable through the engine's event stream.
			return undefined
	}
}

function isTerminal(event: NormalizedAgentEvent): boolean {
	return (
		event.kind === "session.completed" ||
		event.kind === "session.failed" ||
		event.kind === "session.cancelled"
	)
}

function extractText(content: unknown): string | undefined {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		const parts = content
			.filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null)
			.filter((block) => block.type === "text" && typeof block.text === "string")
			.map((block) => block.text as string)
		return parts.length > 0 ? parts.join("\n") : undefined
	}
	return undefined
}

/**
 * Rough character count of a single Anthropic-shaped content block. Handles
 * the shapes that carry text (text, thinking, tool_result nesting) without
 * importing provider types.
 */
function estimateBlockChars(block: unknown): number {
	if (block === null || typeof block !== "object") return 0
	const b = block as Record<string, unknown>
	if (typeof b.text === "string") return b.text.length
	if (typeof b.thinking === "string") return b.thinking.length
	if (b.content !== undefined) return estimateBlockChars(b.content)
	if (b.input !== undefined) return JSON.stringify(b.input).length
	return 0
}