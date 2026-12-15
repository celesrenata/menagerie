import { describe, expect, it, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Reconciler } from "../reconciler.js"
import { TaskStore } from "../task-store.js"
import type {
	AgentExecutionBackend,
	CreateExecutionInput,
	ExecutionHandle,
	ExecutionStatus,
	CancelResult,
	NormalizedAgentEvent,
} from "@menagerie/opencode-events"

const dirs: string[] = []

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-recon-"))
	dirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true })
	}
})

/** A fake backend whose status responses are scripted per session. */
class ScriptedBackend implements AgentExecutionBackend {
	#statuses = new Map<string, ExecutionStatus>()
	setStatus(sessionId: string, status: ExecutionStatus): void {
		this.#statuses.set(sessionId, status)
	}
	async createExecution(input: CreateExecutionInput): Promise<ExecutionHandle> {
		return { taskId: input.taskId, attempt: input.attempt, sessionId: `ses_${input.taskId}_${input.attempt}` }
	}
	async send(): Promise<void> {}
	async cancel(): Promise<CancelResult> {
		return { cancelled: true, alreadySettled: false }
	}
	async status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus> {
		const scripted = this.#statuses.get(input.sessionId)
		return scripted ?? { taskId: input.taskId, sessionId: input.sessionId, phase: "unknown", running: false }
	}
	async *events(): AsyncGenerator<NormalizedAgentEvent> {}
	async dispose(): Promise<void> {}
}

function setup() {
	const dir = tempDir()
	const store = new TaskStore({ dir, now: () => 1000 })
	const backend = new ScriptedBackend()
	const reconciler = new Reconciler({ store, backend, now: () => 2000 })
	return { store, backend, reconciler }
}

describe("Reconciler", () => {
	it("settles a running attempt as still executing", async () => {
		const { store, backend, reconciler } = setup()
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "executing" })
		backend.setStatus("ses_1", { taskId: "t1", sessionId: "ses_1", phase: "executing", running: true })
		const results = await reconciler.reconcileAll()
		expect(results).toHaveLength(1)
		expect(results[0]).toMatchObject({ taskId: "t1", after: "executing", changed: false })
	})

	it("corrects a stuck executing attempt to completed", async () => {
		const { store, backend, reconciler } = setup()
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "executing" })
		store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 1, phase: "executing" })
		backend.setStatus("ses_1", { taskId: "t1", sessionId: "ses_1", phase: "completed", running: false })
		const results = await reconciler.reconcileAll()
		expect(results[0]).toMatchObject({ after: "completed", changed: true })
		expect(store.getAttempt("t1", 1)?.phase).toBe("completed")
		expect(store.getTask("t1")?.phase).toBe("completed")
	})

	it("marks an attempt failed when the session no longer exists", async () => {
		const { store, reconciler } = setup()
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_gone", phase: "executing" })
		store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 1, phase: "executing" })
		// Scripted backend returns unknown for unset sessions.
		const results = await reconciler.reconcileAll()
		expect(results[0]).toMatchObject({ after: "failed", changed: true, note: "session missing" })
		expect(store.getAttempt("t1", 1)?.phase).toBe("failed")
		expect(store.getTask("t1")?.phase).toBe("failed")
	})

	it("skips terminal attempts", async () => {
		const { store, backend, reconciler } = setup()
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "completed" })
		backend.setStatus("ses_1", { taskId: "t1", sessionId: "ses_1", phase: "failed", running: false })
		const results = await reconciler.reconcileAll()
		expect(results).toHaveLength(0)
		expect(store.getAttempt("t1", 1)?.phase).toBe("completed")
	})

	it("leaves attempts without a session id alone", async () => {
		const { store, reconciler } = setup()
		store.putAttempt({ taskId: "t1", attempt: 1, phase: "starting" })
		const results = await reconciler.reconcileAll()
		expect(results[0]).toMatchObject({ changed: false })
		expect(store.getAttempt("t1", 1)?.phase).toBe("starting")
	})

	it("does not settle an already-terminal task", async () => {
		const { store, backend, reconciler } = setup()
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "executing" })
		store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 1, phase: "cancelled" })
		backend.setStatus("ses_1", { taskId: "t1", sessionId: "ses_1", phase: "completed", running: false })
		await reconciler.reconcileAll()
		// The task stays cancelled even though the attempt completed.
		expect(store.getTask("t1")?.phase).toBe("cancelled")
		expect(store.getAttempt("t1", 1)?.phase).toBe("completed")
	})

	it("canRetry respects the max-retries bound", () => {
		const { store, reconciler } = setup()
		store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 1, phase: "failed" })
		expect(reconciler.canRetry("t1")).toBe(true)
		// Two failed attempts = 2 retries used; with maxRetries 2 a third is allowed.
		store.putAttempt({ taskId: "t1", attempt: 1, phase: "failed" })
		store.putAttempt({ taskId: "t1", attempt: 2, phase: "failed" })
		expect(reconciler.canRetry("t1")).toBe(true)
		store.putAttempt({ taskId: "t1", attempt: 3, phase: "failed" })
		expect(reconciler.canRetry("t1")).toBe(false)
	})

	it("canRetry is false for a completed task", () => {
		const { store, reconciler } = setup()
		store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 1, phase: "completed" })
		expect(reconciler.canRetry("t1")).toBe(false)
	})

	it("recordRetry moves a failed task back to queued", () => {
		const { store, reconciler } = setup()
		store.putTask({ taskId: "t1", prompt: "p", latestAttempt: 2, phase: "failed" })
		const updated = reconciler.recordRetry("t1")
		expect(updated?.phase).toBe("queued")
		expect(store.getTask("t1")?.phase).toBe("queued")
	})

	it("reconcileAttempt handles a single attempt", async () => {
		const { store, backend, reconciler } = setup()
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "executing" })
		backend.setStatus("ses_1", { taskId: "t1", sessionId: "ses_1", phase: "failed", running: false })
		const result = await reconciler.reconcileAttempt("t1", 1)
		expect(result).toMatchObject({ after: "failed", changed: true })
	})

	it("reconcileAttempt returns undefined for an unknown attempt", async () => {
		const { reconciler } = setup()
		expect(await reconciler.reconcileAttempt("nope", 1)).toBeUndefined()
	})
})