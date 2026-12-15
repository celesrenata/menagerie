import { describe, expect, it } from "vitest"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { createControlServer } from "../control-server.js"
import { ExecutionController } from "../execution-controller.js"
import { TaskStore } from "../task-store.js"
import { Reconciler } from "../reconciler.js"
import type {
	AgentExecutionBackend,
	CreateExecutionInput,
	ExecutionHandle,
	ExecutionStatus,
	CancelResult,
	PermissionRequestInfo,
	PermissionDecision,
} from "@menagerie/opencode-events"
import type { NormalizedAgentEvent } from "@menagerie/opencode-events"

class FakeBackend implements AgentExecutionBackend {
	readonly created: CreateExecutionInput[] = []
	readonly replies: Array<{ taskId: string; sessionId: string; requestId: string; decision: PermissionDecision }> = []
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
	async permissions(): Promise<ReadonlyArray<PermissionRequestInfo>> {
		return [{ id: "per_1", sessionId: "ses_1", action: "edit", resources: ["/work/a.ts"] }]
	}
	async reply(input: { taskId: string; sessionId: string; requestId: string; decision: PermissionDecision }): Promise<void> {
		this.replies.push(input)
	}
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

	it("lists pending permission requests (approval relay)", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await controller.start({ taskId: "task-1", prompt: "a" })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			const res = await fetch(`http://127.0.0.1:${port}/executions/task-1/permissions`)
			expect(res.status).toBe(200)
			const body = (await res.json()) as { requests: Array<{ id: string; action: string }> }
			expect(body.requests).toHaveLength(1)
			expect(body.requests[0]).toMatchObject({ id: "per_1", action: "edit" })
		} finally {
			server.close()
		}
	})

	it("forwards an approval decision (approval relay)", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await controller.start({ taskId: "task-1", prompt: "a" })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			const res = await fetch(`http://127.0.0.1:${port}/executions/task-1/permissions/per_1/reply`, {
				method: "POST",
				body: JSON.stringify({ decision: "once" }),
			})
			expect(res.status).toBe(200)
			expect(backend.replies).toHaveLength(1)
			expect(backend.replies[0]).toMatchObject({ taskId: "task-1", requestId: "per_1", decision: "once" })
		} finally {
			server.close()
		}
	})

	it("rejects an invalid decision", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await controller.start({ taskId: "task-1", prompt: "a" })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			const res = await fetch(`http://127.0.0.1:${port}/executions/task-1/permissions/per_1/reply`, {
				method: "POST",
				body: JSON.stringify({ decision: "maybe" }),
			})
			expect(res.status).toBe(400)
		} finally {
			server.close()
		}
	})

	it("404s a reply for an unknown task", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			const res = await fetch(`http://127.0.0.1:${port}/executions/nope/permissions/per_1/reply`, {
				method: "POST",
				body: JSON.stringify({ decision: "once" }),
			})
			expect(res.status).toBe(404)
		} finally {
			server.close()
		}
	})
})

describe("control server — Phase 4 recovery endpoints", () => {
	it("serves /tasks from the durable store", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-cs-"))
		try {
			const store = new TaskStore({ dir, now: () => 1000 })
			store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 1, phase: "executing" })
			const backend = new FakeBackend()
			const controller = new ExecutionController({ serverUrl: "http://test", backend })
			const server = createControlServer({ controller, store })
			const port = await listen(server)
			try {
				const res = await fetch(`http://127.0.0.1:${port}/tasks`)
				expect(res.status).toBe(200)
				const body = (await res.json()) as { tasks: Array<{ taskId: string }> }
				expect(body.tasks).toHaveLength(1)
				expect(body.tasks[0]?.taskId).toBe("t1")
			} finally {
				server.close()
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("POST /reconcile reconciles in-flight attempts", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-cs-"))
		try {
			const store = new TaskStore({ dir, now: () => 1000 })
			store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "executing" })
			store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 1, phase: "executing" })
			const backend = new FakeBackend()
			const controller = new ExecutionController({ serverUrl: "http://test", backend })
			const reconciler = new Reconciler({ store, backend, now: () => 2000 })
			const server = createControlServer({ controller, reconciler })
			const port = await listen(server)
			try {
				const res = await fetch(`http://127.0.0.1:${port}/reconcile`, { method: "POST" })
				expect(res.status).toBe(200)
				const body = (await res.json()) as { results: Array<{ taskId: string; changed: boolean }> }
				expect(body.results).toHaveLength(1)
				expect(body.results[0]?.taskId).toBe("t1")
			} finally {
				server.close()
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("omits /tasks and /reconcile when not configured", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const server = createControlServer({ controller })
		const port = await listen(server)
		try {
			expect((await fetch(`http://127.0.0.1:${port}/tasks`)).status).toBe(404)
			expect((await fetch(`http://127.0.0.1:${port}/reconcile`, { method: "POST" })).status).toBe(404)
		} finally {
			server.close()
		}
	})
})