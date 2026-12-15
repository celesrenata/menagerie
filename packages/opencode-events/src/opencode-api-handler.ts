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
 * - Completion is derived from the server's session lifecycle (the ADR §5
 *   gate), never from assistant message text.
 * - The handler maps OpenCode's normalized events onto `ApiStreamChunk`s:
 *     - `assistant.message`  → `{ type: "text", text }`
 *     - `tool.started`       → `{ type: "tool_call", ... }` (partial)
 *     - `tool.completed`     → tool call completion
 *     - `session.failed`     → `{ type: "error", ... }`
 *     - `session.completed`  → end of stream (the Task loop treats the
 *       absence of further chunks plus a terminal session state as done).
 * - The handler does NOT re-enter Menagerie's tool loop: OpenCode owns tool
 *   execution inside its session. Menagerie's `Task` loop consumes the
 *   translated stream and, for an OpenCode-backed worker, the tool calls are
 *   surfaced as informational chunks; the authoritative work happens in the
 *   OpenCode session. This is the "delegate execution to OpenCode" mandate.
 */

import type { AgentExecutionBackend, NormalizedAgentEvent } from "./index.js"

/**
 * The chunk shape Menagerie's `Task` loop consumes. Mirrors
 * `src/api/transform/stream.ts` `ApiStreamChunk` without importing it (the
 * opencode-events package is dependency-free and must not reach into the
 * VS Code-coupled `src/` tree).
 */
export interface OpenCodeApiChunk {
	readonly type: "text" | "tool_call" | "tool_call_start" | "tool_call_end" | "error" | "usage"
	readonly text?: string
	readonly toolName?: string
	readonly callId?: string
	readonly arguments?: string
	readonly error?: string
	readonly message?: string
	readonly inputTokens?: number
	readonly outputTokens?: number
}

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
	/** Called once the session is created, with its id. */
	readonly onSessionCreated?: (sessionId: string) => void
}

/**
 * An `ApiHandler`-shaped object backed by an OpenCode session. It satisfies
 * the structural contract Menagerie's `Task` consumes (`createMessage`,
 * `getModel`) without importing the VS Code-coupled `ApiHandler` type.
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

	getModel(): { id: string; info: { contextWindow: number } } {
		return {
			id: this.#options.modelId ?? this.#options.model ?? "opencode",
			info: { contextWindow: this.#options.contextWindow ?? 200_000 },
		}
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
		case "tool.started":
			return { type: "tool_call_start", callId: event.callId, toolName: event.tool }
		case "tool.completed":
			return { type: "tool_call_end", callId: event.callId, toolName: event.tool }
		case "session.failed":
			return { type: "error", error: event.error, message: event.error }
		default:
			return undefined
	}
}

/** Whether an event ends the session (terminal lifecycle state). */
function isTerminal(event: NormalizedAgentEvent): boolean {
	return (
		event.kind === "session.completed" ||
		event.kind === "session.failed" ||
		event.kind === "session.cancelled"
	)
}

/** Extracts plain text from a message content value (string or block array). */
function extractText(content: unknown): string | undefined {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		const parts = content
			.filter((block): block is { readonly type: string; readonly text?: string } =>
				typeof block === "object" && block !== null && (block as { type?: string }).type === "text",
			)
			.map((block) => block.text ?? "")
			.filter((text) => text.length > 0)
		return parts.length > 0 ? parts.join("\n") : undefined
	}
	return undefined
}