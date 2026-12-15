import { describe, expect, it, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { TaskStore } from "../task-store.js"

const dirs: string[] = []

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-store-"))
	dirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true })
	}
})

describe("TaskStore", () => {
	it("persists tasks and reloads them from the journal", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir, now: () => 1000 })
		store.putTask({ taskId: "t1", prompt: "do it", latestAttempt: 1, phase: "executing" })
		store.putTask({ taskId: "t2", prompt: "other", latestAttempt: 1, phase: "queued" })

		// Fresh store over the same directory reloads the journal.
		const reloaded = new TaskStore({ dir })
		reloaded.load()
		expect(reloaded.getTask("t1")?.prompt).toBe("do it")
		expect(reloaded.getTask("t1")?.phase).toBe("executing")
		expect(reloaded.getTask("t2")?.phase).toBe("queued")
		expect(reloaded.listTasks()).toHaveLength(2)
	})

	it("last write wins for the same task id", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir, now: () => 1000 })
		store.putTask({ taskId: "t1", prompt: "v1", latestAttempt: 1, phase: "queued" })
		store.putTask({ taskId: "t1", prompt: "v2", latestAttempt: 1, phase: "executing" })
		expect(store.getTask("t1")?.prompt).toBe("v2")

		const reloaded = new TaskStore({ dir })
		reloaded.load()
		expect(reloaded.getTask("t1")?.prompt).toBe("v2")
	})

	it("persists attempts and reloads them", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir, now: () => 500 })
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "executing" })
		store.putAttempt({ taskId: "t1", attempt: 1, sessionId: "ses_1", phase: "completed", endedAt: 900 })

		const reloaded = new TaskStore({ dir })
		reloaded.load()
		expect(reloaded.getAttempt("t1", 1)?.phase).toBe("completed")
		expect(reloaded.getAttempt("t1", 1)?.endedAt).toBe(900)
	})

	it("keeps the first startedAt across updates", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir, now: () => 500 })
		const first = store.putAttempt({ taskId: "t1", attempt: 1, phase: "starting" })
		const later = store.putAttempt({ taskId: "t1", attempt: 1, phase: "executing" })
		expect(first.startedAt).toBe(500)
		expect(later.startedAt).toBe(500)
	})

	it("skips malformed journal lines (crash mid-write)", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir, now: () => 1000 })
		store.putTask({ taskId: "t1", prompt: "ok", latestAttempt: 1, phase: "queued" })
		// Append a corrupt line as if a crash happened mid-write.
		fs.appendFileSync(path.join(dir, "tasks.journal.jsonl"), '{"kind":"task","rec')
		store.putTask({ taskId: "t2", prompt: "after", latestAttempt: 1, phase: "queued" })

		const reloaded = new TaskStore({ dir })
		reloaded.load()
		expect(reloaded.getTask("t1")).toBeDefined()
		expect(reloaded.getTask("t2")).toBeDefined()
	})

	it("compacts the journal without losing state", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir, now: () => 1000, compactThreshold: 3 })
		for (let i = 0; i < 6; i++) {
			store.putTask({ taskId: `t${i}`, prompt: `p${i}`, latestAttempt: 1, phase: "queued" })
		}
		// Threshold reached ⇒ journal was compacted.
		expect(store.appendCount).toBeLessThan(6)
		const reloaded = new TaskStore({ dir })
		reloaded.load()
		expect(reloaded.listTasks()).toHaveLength(6)
	})

	it("lists attempts filtered by task", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir, now: () => 1000 })
		store.putAttempt({ taskId: "a", attempt: 1, phase: "completed" })
		store.putAttempt({ taskId: "a", attempt: 2, phase: "executing" })
		store.putAttempt({ taskId: "b", attempt: 1, phase: "executing" })
		expect(store.listAttempts("a")).toHaveLength(2)
		expect(store.listAttempts("b")).toHaveLength(1)
		expect(store.listAttempts()).toHaveLength(3)
	})

	it("survives an empty journal", () => {
		const dir = tempDir()
		const store = new TaskStore({ dir })
		store.load()
		expect(store.listTasks()).toHaveLength(0)
		expect(store.listAttempts()).toHaveLength(0)
	})
})