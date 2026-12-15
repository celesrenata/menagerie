import { describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ExecutionController } from "../execution-controller.js"
import { TaskStore } from "../task-store.js"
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

/** A fake backend that records calls and returns canned results. */
class FakeBackend implements AgentExecutionBackend {
	readonly created: CreateExecutionInput[] = []
	readonly cancelled: Array<{ taskId: string; sessionId: string; reason: string }> = []
	readonly replies: Array<{ taskId: string; sessionId: string; requestId: string; decision: PermissionDecision }> = []
	readonly permissionRequests: PermissionRequestInfo[] = [
		{ id: "per_1", sessionId: "ses_1", action: "edit", resources: ["/work/a.ts"] },
	]
	#sessions = new Map<string, string>()
	#counter = 0

	async createExecution(input: CreateExecutionInput): Promise<ExecutionHandle> {
		this.created.push(input)
		this.#counter += 1
		const sessionId = `ses_${this.#counter}`
		this.#sessions.set(input.taskId, sessionId)
		return { taskId: input.taskId, attempt: input.attempt, sessionId }
	}

	async send(): Promise<void> {}

	async cancel(input: { taskId: string; sessionId: string; reason: string }): Promise<CancelResult> {
		this.cancelled.push(input)
		return { cancelled: true, alreadySettled: false }
	}

	async status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus> {
		return { taskId: input.taskId, sessionId: input.sessionId, phase: "executing", running: true }
	}

	async *events(): AsyncGenerator<NormalizedAgentEvent> {}

	async permissions(): Promise<ReadonlyArray<PermissionRequestInfo>> {
		return this.permissionRequests
	}

	async reply(input: { taskId: string; sessionId: string; requestId: string; decision: PermissionDecision }): Promise<void> {
		this.replies.push(input)
	}

	async dispose(): Promise<void> {}
}

describe("ExecutionController", () => {
	it("starts an attempt and tracks the session binding", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const attempt = await controller.start({ taskId: "task-1", prompt: "do it" })
		expect(attempt.taskId).toBe("task-1")
		expect(attempt.attempt).toBe(1)
		expect(attempt.phase).toBe("starting")
		expect(backend.created[0]).toMatchObject({ taskId: "task-1", attempt: 1, prompt: "do it" })
	})

	it("increments the attempt counter per task (one session per attempt)", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const first = await controller.start({ taskId: "task-1", prompt: "a" })
		const second = await controller.start({ taskId: "task-1", prompt: "b" })
		expect(first.attempt).toBe(1)
		expect(second.attempt).toBe(2)
		expect(first.sessionId).not.toBe(second.sessionId)
		// Latest attempt is the one tracked.
		expect(controller.list("task-1")).toHaveLength(2)
	})

	it("drives attempt phase from normalized events", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const attempt = await controller.start({ taskId: "task-1", prompt: "a" })
		const sessionId = attempt.sessionId!

		controller.applyEvent({ kind: "turn.started", sessionId }, "task-1")
		expect(controller.list("task-1")[0]?.phase).toBe("executing")

		controller.applyEvent(
			{ kind: "permission.requested", sessionId, requestId: "p", action: "edit", resources: [] },
			"task-1",
		)
		expect(controller.list("task-1")[0]?.phase).toBe("awaiting_permission")

		controller.applyEvent({ kind: "permission.resolved", sessionId, requestId: "p", reply: "once" }, "task-1")
		expect(controller.list("task-1")[0]?.phase).toBe("executing")

		controller.applyEvent({ kind: "session.completed", sessionId }, "task-1")
		expect(controller.list("task-1")[0]?.phase).toBe("completed")
	})

	it("ignores events for other sessions and terminal attempts", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const attempt = await controller.start({ taskId: "task-1", prompt: "a" })
		const sessionId = attempt.sessionId!
		controller.applyEvent({ kind: "session.completed", sessionId }, "task-1")
		expect(controller.list("task-1")[0]?.phase).toBe("completed")
		// A late event must not resurrect a terminal attempt.
		controller.applyEvent({ kind: "turn.started", sessionId }, "task-1")
		expect(controller.list("task-1")[0]?.phase).toBe("completed")
		// Events for a different session are ignored.
		controller.applyEvent(
			{ kind: "session.failed", sessionId: "ses_other", error: "x", failureClass: "unknown" },
			"task-1",
		)
		expect(controller.list("task-1")[0]?.phase).toBe("completed")
	})

	it("cancels the latest attempt", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await controller.start({ taskId: "task-1", prompt: "a" })
		await controller.start({ taskId: "task-1", prompt: "b" })
		const cancelled = await controller.cancel("task-1", "operator stop")
		expect(cancelled?.attempt).toBe(2)
		expect(cancelled?.phase).toBe("cancelled")
		expect(cancelled?.cancelReason).toBe("operator stop")
		expect(backend.cancelled).toHaveLength(1)
		// The first attempt is untouched.
		expect(controller.list("task-1")[0]?.phase).toBe("starting")
	})

	it("cancel is idempotent on a terminal attempt", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const attempt = await controller.start({ taskId: "task-1", prompt: "a" })
		controller.applyEvent({ kind: "session.completed", sessionId: attempt.sessionId! }, "task-1")
		const result = await controller.cancel("task-1", "too late")
		expect(result?.phase).toBe("completed")
		expect(backend.cancelled).toHaveLength(0)
	})

	it("cancel of an unknown task returns undefined", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		expect(await controller.cancel("nope", "x")).toBeUndefined()
	})

	it("lists attempts across tasks", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await controller.start({ taskId: "a", prompt: "x" })
		await controller.start({ taskId: "b", prompt: "y" })
		expect(controller.list()).toHaveLength(2)
		expect(controller.list("a")).toHaveLength(1)
		expect(controller.list("b")).toHaveLength(1)
	})

	it("status delegates to the backend", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const attempt = await controller.start({ taskId: "task-1", prompt: "a" })
		const status = await controller.status("task-1")
		expect(status?.sessionId).toBe(attempt.sessionId!)
		expect(status?.phase).toBe("executing")
	})

	it("lists pending permission requests via the backend", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await controller.start({ taskId: "task-1", prompt: "a" })
		const requests = await controller.permissions("task-1")
		expect(requests).toHaveLength(1)
		expect(requests[0]).toMatchObject({ id: "per_1", action: "edit" })
	})

	it("forwards an approval decision via the backend", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		const attempt = await controller.start({ taskId: "task-1", prompt: "a" })
		await controller.reply("task-1", "per_1", "once")
		expect(backend.replies).toEqual([{ taskId: "task-1", sessionId: attempt.sessionId!, requestId: "per_1", decision: "once" }])
	})

	it("reply throws for an unknown task", async () => {
		const backend = new FakeBackend()
		const controller = new ExecutionController({ serverUrl: "http://test", backend })
		await expect(controller.reply("nope", "per_1", "once")).rejects.toThrow(/no attempt/)
	})
})

describe("ExecutionController durability (Phase 4)", () => {
	it("persists task + attempt to the store on start", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-ctrl-"))
		try {
			const store = new TaskStore({ dir, now: () => 1000 })
			const backend = new FakeBackend()
			const controller = new ExecutionController({ serverUrl: "http://test", backend, store })
			await controller.start({ taskId: "task-1", prompt: "do it" })
			expect(store.getTask("task-1")?.phase).toBe("starting")
			expect(store.getAttempt("task-1", 1)?.phase).toBe("starting")
			expect(store.getAttempt("task-1", 1)?.sessionId).toMatch(/^ses_/)
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("persists phase transitions from events", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-ctrl-"))
		try {
			const store = new TaskStore({ dir, now: () => 1000 })
			const backend = new FakeBackend()
			const controller = new ExecutionController({ serverUrl: "http://test", backend, store })
			const attempt = await controller.start({ taskId: "task-1", prompt: "a" })
			controller.applyEvent({ kind: "turn.started", sessionId: attempt.sessionId! }, "task-1")
			expect(store.getAttempt("task-1", 1)?.phase).toBe("executing")
			controller.applyEvent({ kind: "session.completed", sessionId: attempt.sessionId! }, "task-1")
			expect(store.getAttempt("task-1", 1)?.phase).toBe("completed")
			// The durable task phase settles with the attempt.
			expect(store.getTask("task-1")?.phase).toBe("completed")
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("persists cancellation", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-ctrl-"))
		try {
			const store = new TaskStore({ dir, now: () => 1000 })
			const backend = new FakeBackend()
			const controller = new ExecutionController({ serverUrl: "http://test", backend, store })
			await controller.start({ taskId: "task-1", prompt: "a" })
			await controller.cancel("task-1", "user asked")
			expect(store.getAttempt("task-1", 1)?.phase).toBe("cancelled")
			expect(store.getAttempt("task-1", 1)?.cancelReason).toBe("user asked")
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rehydrates attempt state from the store after a restart", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-ctrl-"))
		try {
			const store = new TaskStore({ dir, now: () => 1000 })
			const backend = new FakeBackend()
			// First "process": start an attempt, advance it, then "crash".
			const first = new ExecutionController({ serverUrl: "http://test", backend, store })
			const attempt = await first.start({ taskId: "task-1", prompt: "a" })
			first.applyEvent({ kind: "turn.started", sessionId: attempt.sessionId! }, "task-1")
			expect(store.getAttempt("task-1", 1)?.phase).toBe("executing")

			// Second "process": fresh controller over the same store.
			const second = new ExecutionController({ serverUrl: "http://test", backend, store })
			second.rehydrate()
			const restored = second.list("task-1")
			expect(restored).toHaveLength(1)
			expect(restored[0]?.phase).toBe("executing")
			expect(restored[0]?.sessionId).toBe(attempt.sessionId!)
			// Attempt counter is restored so the next start is attempt 2.
			const next = await second.start({ taskId: "task-1", prompt: "retry" })
			expect(next.attempt).toBe(2)
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rehydration keeps the more advanced phase", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-ctrl-"))
		try {
			const store = new TaskStore({ dir, now: () => 1000 })
			const backend = new FakeBackend()
			const controller = new ExecutionController({ serverUrl: "http://test", backend, store })
			const attempt = await controller.start({ taskId: "task-1", prompt: "a" })
			controller.applyEvent({ kind: "session.completed", sessionId: attempt.sessionId! }, "task-1")
			// A stale in-memory "executing" must not downgrade the durable "completed".
			const fresh = new ExecutionController({ serverUrl: "http://test", backend, store })
			fresh.rehydrate()
			expect(fresh.list("task-1")[0]?.phase).toBe("completed")
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})
})