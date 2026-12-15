import { describe, expect, it } from "vitest"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { createControlServer } from "../control-server.js"
import { ExecutionController } from "../execution-controller.js"
import type { AgentExecutionBackend, CreateExecutionInput, ExecutionHandle, ExecutionStatus, CancelResult } from "@menagerie/opencode-events"
import type { NormalizedAgentEvent } from "@menagerie/opencode-events"

class FakeBackend implements AgentExecutionBackend {
	readonly created: CreateExecutionInput[] = []
	#counter = 0
	async createExecution(input: CreateExecutionInput): Promise<ExecutionHandle> {
		this.created.push(input)
		this.#counter += 1
		return { taskId: input.taskId, attempt: input.attempt, sessionId: `ses_${this.#counter}` }
	}
	async send(): Promise<void> {}
	async cancel(input: { taskId: string; sessionId: string; reason: string }): Promise<CancelResult> {
		void input
		return { cancelled: true, alreadySettled: false }
	}
	async status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus> {
		return { taskId: input.taskId, sessionId: input.sessionId, phase: "executing", running: true }
	}
	async *events(): AsyncGenerator<NormalizedAgentEvent> {}
	async dispose(): Promise<void> {}
}

function listen(server: http.Server): Promise<number> {
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)))
}

describe("control server", () => {
	it("starts an attempt via POST /executions", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			const res = await fetch(`http://127.0.0.1:${port}/executions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ taskId: "task-1", prompt: "do it", projectPath: "/work/p" }),
			})
			expect(res.status).toBe(201)
			const body = (await res.json()) as { attempt: { taskId: string; attempt: number; sessionId: string; phase: string } }
			expect(body.attempt.taskId).toBe("task-1")
			expect(body.attempt.attempt).toBe(1)
			expect(body.attempt.sessionId).toBe("ses_1")
			expect(backend.created[0]).toMatchObject({ taskId: "task-1", projectPath: "/work/p" })
		} finally {
			server.close()
		}
	})

	it("rejects a start without taskId or prompt", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			const noTask = await fetch(`http://127.0.0.1:${port}/executions`, {
				method: "POST",
				body: JSON.stringify({ prompt: "x" }),
			})
			expect(noTask.status).toBe(400)
			const noPrompt = await fetch(`http://127.0.0.1:${port}/executions`, {
				method: "POST",
				body: JSON.stringify({ taskId: "t" }),
			})
			expect(noPrompt.status).toBe(400)
		} finally {
			server.close()
		}
	})

	it("lists attempts and cancels", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await controller.start({ taskId: "task-1", prompt: "a" })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			const list = (await (await fetch(`http://127.0.0.1:${port}/executions`)).json()) as {
				attempts: Array<{ taskId: string }>
			}
			expect(list.attempts).toHaveLength(1)

			const cancel = await fetch(`http://127.0.0.1:${port}/executions/task-1/cancel`, {
				method: "POST",
				body: JSON.stringify({ reason: "stop" }),
			})
			expect(cancel.status).toBe(200)
			const cancelled = (await cancel.json()) as { attempt: { phase: string } }
			expect(cancelled.attempt.phase).toBe("cancelled")

			const missing = await fetch(`http://127.0.0.1:${port}/executions/nope/cancel`, { method: "POST", body: "{}" })
			expect(missing.status).toBe(404)
		} finally {
			server.close()
		}
	})

	it("serves /healthz and 404s otherwise", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200)
			expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404)
		} finally {
			server.close()
		}
	})
})