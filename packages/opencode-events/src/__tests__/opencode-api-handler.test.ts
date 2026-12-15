import { describe, expect, it } from "vitest"
import { OpenCodeApiHandler } from "../opencode-api-handler.js"
import type { AgentExecutionBackend, ExecutionHandle, ExecutionStatus, CancelResult, NormalizedAgentEvent } from "../index.js"

/** A scripted backend that replays a fixed event sequence per session. */
class FakeBackend implements AgentExecutionBackend {
	#sessions: string[] = []
	#events: NormalizedAgentEvent[] = []
	#sent: Array<{ sessionId: string; prompt: string }> = []
	created: Array<{ taskId: string; attempt: number; prompt: string }> = []

	script(sessions: string[], events: NormalizedAgentEvent[]): void {
		this.#sessions = sessions
		this.#events = events
	}

	async createExecution(input: { taskId: string; attempt: number; prompt: string }): Promise<ExecutionHandle> {
		this.created.push({ taskId: input.taskId, attempt: input.attempt, prompt: input.prompt })
		return { taskId: input.taskId, attempt: input.attempt, sessionId: this.#sessions[0] ?? "ses_x" }
	}

	async send(input: { sessionId: string; prompt: string }): Promise<void> {
		this.#sent.push({ sessionId: input.sessionId, prompt: input.prompt })
	}

	async cancel(input: { taskId: string; sessionId: string; reason: string }): Promise<CancelResult> {
		void input
		return { cancelled: true, alreadySettled: false }
	}

	async status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus> {
		void input
		return { taskId: "t1", sessionId: "ses_1", phase: "completed", running: false }
	}

	async *events(input: { taskId: string; sessionId: string }): AsyncIterable<NormalizedAgentEvent> {
		void input
		for (const event of this.#events) yield event
	}

	async dispose(): Promise<void> {}

	get sent(): ReadonlyArray<{ sessionId: string; prompt: string }> {
		return this.#sent
	}
}

describe("OpenCodeApiHandler", () => {
	it("creates a session on the first turn and emits assistant text", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_1"], [
			{ kind: "session.created", sessionId: "ses_1" },
			{ kind: "assistant.message", sessionId: "ses_1", text: "hello from opencode" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
		const handler = new OpenCodeApiHandler({
			backend,
			taskId: "t1",
			attempt: 1,
			prompt: "do the thing",
		})

		const chunks = []
		for await (const chunk of handler.createMessage("system", [{ role: "user", content: "do the thing" }])) {
			chunks.push(chunk)
		}

		expect(backend.created).toEqual([{ taskId: "t1", attempt: 1, prompt: "do the thing" }])
		expect(handler.sessionId).toBe("ses_1")
		expect(chunks).toEqual([{ type: "text", text: "hello from opencode" }])
	})

	it("sends follow-up prompts into the same session without recreating it", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_1"], [
			{ kind: "session.created", sessionId: "ses_1" },
			{ kind: "assistant.message", sessionId: "ses_1", text: "first" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "initial" })

		// First turn.
		for await (const _ of handler.createMessage("system", [{ role: "user", content: "initial" }])) void _

		// Second turn: follow-up text is sent into the existing session.
		backend.script(["ses_1"], [
			{ kind: "assistant.message", sessionId: "ses_1", text: "second" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
		const chunks = []
		for await (const chunk of handler.createMessage("system", [
			{ role: "user", content: "follow up please" },
		])) {
			chunks.push(chunk)
		}

		expect(backend.created).toHaveLength(1)
		expect(backend.sent).toEqual([{ sessionId: "ses_1", prompt: "follow up please" }])
		expect(chunks).toEqual([{ type: "text", text: "second" }])
	})

	it("emits an error chunk when the session fails", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_1"], [
			{ kind: "session.failed", sessionId: "ses_1", error: "provider exploded", failureClass: "provider_error" },
		])
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "boom" })

		const chunks = []
		for await (const chunk of handler.createMessage("system", [{ role: "user", content: "boom" }])) {
			chunks.push(chunk)
		}

		expect(chunks).toEqual([{ type: "error", error: "session_failed", message: "provider exploded" }])
	})

	it("emits an error chunk when the session is cancelled", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_1"], [{ kind: "session.cancelled", sessionId: "ses_1", reason: "user aborted" }])
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "stop" })

		const chunks = []
		for await (const chunk of handler.createMessage("system", [{ role: "user", content: "stop" }])) {
			chunks.push(chunk)
		}

		expect(chunks).toEqual([{ type: "error", error: "session_cancelled", message: "user aborted" }])
	})

	it("does not relay tool lifecycle as stream chunks (OpenCode owns tools)", async () => {
		// Tool execution belongs to the OpenCode session. Emitting tool_call
		// chunks would make the Task loop re-execute them (double execution),
		// and tool_call_start/tool_call_end are not part of ApiStreamChunk.
		const backend = new FakeBackend()
		backend.script(["ses_1"], [
			{ kind: "tool.started", sessionId: "ses_1", callId: "c1", tool: "read_file" },
			{ kind: "assistant.message", sessionId: "ses_1", text: "done" },
			{ kind: "tool.completed", sessionId: "ses_1", callId: "c1", tool: "read_file" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "read the file" })

		const chunks = []
		for await (const chunk of handler.createMessage("system", [{ role: "user", content: "read the file" }])) {
			chunks.push(chunk)
		}

		expect(chunks).toEqual([{ type: "text", text: "done" }])
	})

	it("extracts text from array-shaped content blocks", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_1"], [
			{ kind: "assistant.message", sessionId: "ses_1", text: "ok" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "initial" })

		// First turn establishes the session.
		for await (const _ of handler.createMessage("system", [{ role: "user", content: "initial" }])) void _

		// Second turn with array-shaped content.
		backend.script(["ses_1"], [
			{ kind: "assistant.message", sessionId: "ses_1", text: "ok" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
		for await (const _ of handler.createMessage("system", [
			{ role: "user", content: [{ type: "text", text: "first part" }, { type: "text", text: "second part" }] },
		])) {
			void _
		}

		expect(backend.sent).toEqual([{ sessionId: "ses_1", prompt: "first part\nsecond part" }])
	})

	it("getModel reports the configured model id, context window, and prompt-cache flag", () => {
		const backend = new FakeBackend()
		const handler = new OpenCodeApiHandler({
			backend,
			taskId: "t1",
			attempt: 1,
			prompt: "x",
			model: "claude-sonnet",
			modelId: "claude-sonnet-4",
			contextWindow: 128_000,
			maxTokens: 8192,
			supportsPromptCache: true,
		})
		expect(handler.getModel()).toEqual({
			id: "claude-sonnet-4",
			info: { contextWindow: 128_000, supportsPromptCache: true, maxTokens: 8192 },
		})
	})

	it("getModel falls back to defaults when nothing is configured", () => {
		const backend = new FakeBackend()
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "x" })
		expect(handler.getModel()).toEqual({
			id: "opencode",
			info: { contextWindow: 200_000, supportsPromptCache: false },
		})
	})

	it("countTokens returns a positive estimate for text blocks and zero for empty content", async () => {
		const backend = new FakeBackend()
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "x" })

		expect(await handler.countTokens([{ type: "text", text: "a".repeat(40) }])).toBe(10)
		expect(await handler.countTokens([])).toBe(0)
		// Non-text blocks (e.g. tool input) still contribute their serialized size.
		expect(await handler.countTokens([{ type: "tool_use", input: { path: "a/b/c" } }])).toBeGreaterThan(0)
	})
})