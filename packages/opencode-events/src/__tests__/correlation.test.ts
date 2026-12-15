import { describe, expect, it } from "vitest"
import { CorrelationRegistry } from "../correlation.js"
import type { NormalizedAgentEvent } from "../normalize.js"

describe("CorrelationRegistry", () => {
	it("binds sessions to tasks from session.created metadata", () => {
		const registry = new CorrelationRegistry()
		registry.bind("ses_1", "task-42")
		expect(registry.isBound("ses_1")).toBe(true)
		expect(registry.list("task-42")).toHaveLength(1)
		expect(registry.list("task-42")[0]?.sessionId).toBe("ses_1")
	})

	it("tracks one task with many sessions (attempt mapping)", () => {
		const registry = new CorrelationRegistry()
		registry.bind("ses_1", "task-7", 1)
		registry.bind("ses_2", "task-7", 2)
		registry.bind("ses_3", "task-8", 1)
		expect(registry.list("task-7")).toHaveLength(2)
		expect(registry.list("task-8")).toHaveLength(1)
		expect(registry.list()).toHaveLength(3)
	})

	it("records phases from normalized events", () => {
		const registry = new CorrelationRegistry()
		registry.bind("ses_1", "task-1")
		registry.observe("ses_1")
		const executing: NormalizedAgentEvent = { kind: "turn.started", sessionId: "ses_1" }
		registry.record(executing)
		expect(registry.list("task-1")[0]?.phase).toBe("executing")

		const asked: NormalizedAgentEvent = { kind: "permission.requested", sessionId: "ses_1", requestId: "p", action: "edit", resources: [] }
		registry.record(asked)
		expect(registry.list("task-1")[0]?.phase).toBe("awaiting_permission")

		const idle: NormalizedAgentEvent = { kind: "session.idle", sessionId: "ses_1" }
		registry.record(idle)
		expect(registry.list("task-1")[0]?.phase).toBe("idle")

		const done: NormalizedAgentEvent = { kind: "session.completed", sessionId: "ses_1" }
		registry.record(done)
		expect(registry.list("task-1")[0]?.phase).toBe("completed")
	})

	it("observes unbound sessions", () => {
		const registry = new CorrelationRegistry()
		registry.observe("ses_x")
		expect(registry.isBound("ses_x")).toBe(false)
		expect(registry.list()).toHaveLength(1)
		expect(registry.list("task-none")).toHaveLength(0)
	})

	it("retains a bounded event ring buffer per session", () => {
		const registry = new CorrelationRegistry({ retentionPerSession: 2 })
		const e1: NormalizedAgentEvent = { kind: "turn.started", sessionId: "s" }
		const e2: NormalizedAgentEvent = { kind: "assistant.message", sessionId: "s", text: "a" }
		const e3: NormalizedAgentEvent = { kind: "assistant.message", sessionId: "s", text: "b" }
		registry.record(e1)
		registry.record(e2)
		registry.record(e3)
		expect(registry.events("s")).toEqual([e2, e3])
	})

	it("records the durable seq cursor when provided", () => {
		const registry = new CorrelationRegistry()
		registry.record({ kind: "turn.started", sessionId: "s" }, 42)
		expect(registry.list()[0]?.lastSeq).toBe(42)
	})
})