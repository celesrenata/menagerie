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
	it("creates a session on first createMessage and yields text chunks", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_1"], [
			{ kind: "assistant.message", sessionId: "ses_1", text: "hello" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
		const handler = new OpenCodeApiHandler({
			backend,
			taskId: "t1",
			attempt: 1,
			prompt: "do it",
		})
		const chunks = []
		for await (const chunk of handler.createMessage("sys", [{ role: "user", content: "go" }])) {
			chunks.push(chunk)
		}
		expect(backend.created).toHaveLength(1)
		expect(handler.sessionId).toBe("ses_1")
		expect(chunks).toEqual([{ type: "text", text: "hello" }])
	})

	it("reports the session id via onSessionCreated", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_9"], [{ kind: "session.completed", sessionId: "ses_9" }])
		let captured: string | undefined
		const handler = new OpenCodeApiHandler({
			backend,
			taskId: "t1",
			attempt: 1,
			prompt: "p",
			onSessionCreated: (id) => {
				captured = id
			},
		})
		for await (const _ of handler.createMessage("sys", [])) void _
		expect(captured).toBe("ses_9")
	})

	it("translates tool events into tool_call chunks", async () => {
		const backend = new FakeBackend()
		backend.script(
			["ses_1"],
			[
				{ kind: "tool.started", sessionId: "ses_1", callId: "c1", tool: "bash" },
				{ kind: "tool.completed", sessionId: "ses_1", callId: "c1", tool: "bash" },
				{ kind: "session.completed", sessionId: "ses_1" },
			],
		)
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "p" })
		const chunks = []
		for await (const chunk of handler.createMessage("sys", [])) chunks.push(chunk)
		expect(chunks).toEqual([
			{ type: "tool_call_start", callId: "c1", toolName: "bash" },
			{ type: "tool_call_end", callId: "c1", toolName: "bash" },
		])
	})

	it("emits an error chunk on session.failed", async () => {
		const backend = new FakeBackend()
		backend.script(
			["ses_1"],
			[{ kind: "session.failed", sessionId: "ses_1", error: "boom", failureClass: "provider_error" }],
		)
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "p" })
		const chunks = []
		for await (const chunk of handler.createMessage("sys", [])) chunks.push(chunk)
		expect(chunks).toEqual([{ type: "error", error: "boom", message: "boom" }])
	})

	it("sends a follow-up prompt on subsequent createMessage calls", async () => {
		const backend = new FakeBackend()
		backend.script(["ses_1"], [{ kind: "session.completed", sessionId: "ses_1" }])
		const handler = new OpenCodeApiHandler({ backend, taskId: "t1", attempt: 1, prompt: "p" })
		for await (const _ of handler.createMessage("sys", [{ role: "user", content: "first" }])) void _
		for await (const _ of handler.createMessage("sys", [{ role: "user", content: "second" }])) void _
		expect(backend.created).toHaveLength(1)
		expect(backend.sent).toEqual([{ sessionId: "ses_1", prompt: "second" }])
	})

	it("getModel reports the configured model id and context window", () => {
		const backend = new FakeBackend()
		const handler = new OpenCodeApiHandler({
			backend,
			taskId: "t1",
			attempt: 1,
			prompt: "p",
			modelId: "claude-sonnet",
			contextWindow: 123_456,
		})
		expect(handler.getModel()).toEqual({ id: "claude-sonnet", info: { contextWindow: 123_456 } })
	})
})