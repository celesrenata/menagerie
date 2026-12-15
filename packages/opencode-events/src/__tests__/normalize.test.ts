import { describe, expect, it } from "vitest"
import { CompletionGate, OpenCodeEventNormalizer, type NormalizedAgentEvent } from "../normalize.js"
import type { RawEvent } from "../events.js"

let seq = 0
function raw(type: string, data: Record<string, unknown>, metadata?: Record<string, unknown>): RawEvent {
	seq += 1
	return {
		id: `evt_${seq}`,
		type,
		created: 1_700_000_000_000 + seq,
		data,
		durable: { aggregateID: String(data["sessionID"] ?? "none"), seq, version: 1 },
		...(metadata !== undefined ? { metadata } : {}),
	}
}

describe("OpenCodeEventNormalizer", () => {
	const normalizer = new OpenCodeEventNormalizer()

	it("normalizes session lifecycle events", () => {
		const created = normalizer.normalize(raw("session.created", { sessionID: "ses_1", title: "t" }))
		expect(created.events).toEqual([{ kind: "session.created", sessionId: "ses_1" }])

		const started = normalizer.normalize(raw("session.execution.started", { sessionID: "ses_1" }))
		expect(started.events).toEqual([{ kind: "turn.started", sessionId: "ses_1" }])

		const succeeded = normalizer.normalize(raw("session.execution.succeeded", { sessionID: "ses_1" }))
		expect(succeeded.events).toEqual([{ kind: "session.completed", sessionId: "ses_1" }])
	})

	it("normalizes tool events and remembers the tool name for terminal events", () => {
		normalizer.normalize(raw("session.tool.input.started", { sessionID: "ses_1", id: "call_1", name: "bash" }))
		const success = normalizer.normalize(raw("session.tool.success", { sessionID: "ses_1", id: "call_1", executed: true }))
		expect(success.events).toEqual([{ kind: "tool.completed", sessionId: "ses_1", callId: "call_1", tool: "bash" }])

		normalizer.normalize(raw("session.tool.input.started", { sessionID: "ses_1", id: "call_2", name: "edit" }))
		const failed = normalizer.normalize(
			raw("session.tool.failed", { sessionID: "ses_1", id: "call_2", error: { message: "nope", type: "ToolError" } }),
		)
		expect(failed.events).toEqual([{ kind: "tool.failed", sessionId: "ses_1", callId: "call_2", tool: "edit", error: "nope" }])
	})

	it("normalizes permission requests and replies", () => {
		const asked = normalizer.normalize(
			raw("permission.asked", { sessionID: "ses_1", id: "per_1", action: "edit", resources: ["/work/a.ts"] }),
		)
		expect(asked.events).toEqual([
			{ kind: "permission.requested", sessionId: "ses_1", requestId: "per_1", action: "edit", resources: ["/work/a.ts"] },
		])
		const replied = normalizer.normalize(raw("permission.replied", { sessionID: "ses_1", requestID: "per_1", reply: "once" }))
		expect(replied.events).toEqual([{ kind: "permission.resolved", sessionId: "ses_1", requestId: "per_1", reply: "once" }])
	})

	it("normalizes status idle and execution outcomes", () => {
		expect(normalizer.normalize(raw("session.status", { sessionID: "ses_1", status: { type: "idle" } })).events).toEqual([
			{ kind: "session.idle", sessionId: "ses_1" },
		])
		// Deprecated bare session.idle still normalizes.
		expect(normalizer.normalize(raw("session.idle", { sessionID: "ses_1" })).events).toEqual([
			{ kind: "session.idle", sessionId: "ses_1" },
		])
		const interrupted = normalizer.normalize(raw("session.execution.interrupted", { sessionID: "ses_1", reason: "user" }))
		expect(interrupted.events).toEqual([{ kind: "session.cancelled", sessionId: "ses_1", reason: "user" }])
	})

	it("classifies structured execution failures", () => {
		const failed = normalizer.normalize(
			raw("session.execution.failed", {
				sessionID: "ses_1",
				error: { message: "context window overflow", type: "ContextOverflow" },
			}),
		)
		expect(failed.events).toEqual([
			{ kind: "session.failed", sessionId: "ses_1", error: "context window overflow", failureClass: "context_limit" },
		])
	})

	it("ignores unknown event types without throwing", () => {
		const result = normalizer.normalize(raw("session.something.new", { sessionID: "ses_1" }))
		expect(result.events).toEqual([])
	})

	it("correlates sessions to tasks via session.created metadata and envelope metadata", () => {
		const fresh = new OpenCodeEventNormalizer()
		const created = fresh.normalize(
			raw("session.created", { sessionID: "ses_9", metadata: { menagerieTaskId: "task-42" } }),
		)
		expect(created.correlated).toBe(true)
		expect(created.taskId).toBe("task-42")

		// Later events for the same session correlate via the captured binding.
		const idle = fresh.normalize(raw("session.status", { sessionID: "ses_9", status: { type: "idle" } }))
		expect(idle.correlated).toBe(true)
		expect(idle.taskId).toBe("task-42")

		// Envelope metadata wins when present.
		const enveloped = fresh.normalize(raw("session.execution.started", { sessionID: "ses_9" }, { menagerieTaskId: "task-other" }))
		expect(enveloped.taskId).toBe("task-other")
	})

	it("reports uncorrelated sessions", () => {
		const fresh = new OpenCodeEventNormalizer()
		const result = fresh.normalize(raw("session.execution.started", { sessionID: "ses_x" }))
		expect(result.correlated).toBe(false)
		expect(result.taskId).toBeUndefined()
	})
})

describe("CompletionGate", () => {
	it("does not complete a session with open tool calls", () => {
		const gate = new CompletionGate()
		gate.apply({ kind: "tool.started", sessionId: "s", callId: "c1", tool: "bash" })
		expect(gate.onSessionIdle("s")).toBe("idle")
		gate.apply({ kind: "tool.completed", sessionId: "s", callId: "c1", tool: "bash" })
		expect(gate.onSessionIdle("s")).toBe("completed")
	})

	it("does not complete a session with unresolved permissions", () => {
		const gate = new CompletionGate()
		gate.apply({ kind: "permission.requested", sessionId: "s", requestId: "p1", action: "edit", resources: [] })
		expect(gate.onSessionIdle("s")).toBe("awaiting_permission")
		gate.apply({ kind: "permission.resolved", sessionId: "s", requestId: "p1", reply: "once" })
		expect(gate.onSessionIdle("s")).toBe("completed")
	})

	it("tracks open tools and pending permissions per session independently", () => {
		const gate = new CompletionGate()
		gate.apply({ kind: "tool.started", sessionId: "a", callId: "c1", tool: "bash" })
		gate.apply({ kind: "tool.started", sessionId: "b", callId: "c2", tool: "edit" })
		expect(gate.hasOpenTools("a")).toBe(true)
		expect(gate.hasOpenTools("b")).toBe(true)
		gate.apply({ kind: "tool.failed", sessionId: "a", callId: "c1", tool: "bash", error: "x" })
		expect(gate.hasOpenTools("a")).toBe(false)
		expect(gate.hasOpenTools("b")).toBe(true)
		gate.clear("b")
		expect(gate.hasOpenTools("b")).toBe(false)
	})

	it("completion never depends on assistant text", () => {
		const gate = new CompletionGate()
		// An assistant message alone must not satisfy any gate condition.
		gate.apply({ kind: "assistant.message", sessionId: "s", text: "done!" })
		expect(gate.onSessionIdle("s")).toBe("completed") // idle + nothing open = completed, but
		// the point: an assistant message never *opens* anything, and a session
		// with an open tool never completes on text alone.
		gate.apply({ kind: "tool.started", sessionId: "s", callId: "c", tool: "bash" })
		gate.apply({ kind: "assistant.message", sessionId: "s", text: "all done" })
		expect(gate.onSessionIdle("s")).toBe("idle")
	})
})

describe("normalized event stream end-to-end", () => {
	it("derives executing → awaiting_permission → idle → completed", () => {
		const normalizer = new OpenCodeEventNormalizer()
		const gate = new CompletionGate()
		const phases: NormalizedAgentEvent["kind"][] = []

		const feed = [
			raw("session.execution.started", { sessionID: "s" }),
			raw("session.tool.input.started", { sessionID: "s", id: "c1", name: "bash" }),
			raw("permission.asked", { sessionID: "s", id: "p1", action: "bash", resources: [] }),
			raw("permission.replied", { sessionID: "s", requestID: "p1", reply: "once" }),
			raw("session.tool.success", { sessionID: "s", id: "c1", executed: true }),
			raw("session.status", { sessionID: "s", status: { type: "idle" } }),
		]
		for (const event of feed) {
			for (const normalized of normalizer.normalize(event).events) {
				gate.apply(normalized)
				phases.push(normalized.kind)
			}
		}
		expect(phases).toEqual([
			"turn.started",
			"tool.started",
			"permission.requested",
			"permission.resolved",
			"tool.completed",
			"session.idle",
		])
		expect(gate.onSessionIdle("s")).toBe("completed")
	})
})