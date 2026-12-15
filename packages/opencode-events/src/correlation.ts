/**
 * Menagerie OpenCode events — session↔task correlation registry.
 *
 * Per the three-plane ADR (§3), the mapping is task → execution attempt →
 * OpenCode session, not 1:1: one task may have many sessions (retries, model
 * changes, review passes). This registry records the bindings observed on the
 * event stream so the control plane can answer "which sessions belong to this
 * task" and "which task does this session serve".
 *
 * Bindings arrive from two sources:
 * 1. `session.created` events carrying Menagerie's task-id metadata (the
 *    adapter stamps `menagerieTaskId` when it creates sessions).
 * 2. Explicit `bind()` calls from the control plane when it creates sessions
 *    through the execution backend.
 *
 * Read-only phase scope: the registry is observational. It never mutates
 * task state, schedules work, or writes to the OpenCode server.
 */

import type { NormalizedAgentEvent } from "./normalize.js"

/** One observed session, correlated (or not) to a Menagerie task. */
export interface ObservedSession {
	readonly sessionId: string
	/** The Menagerie task id, when correlated. */
	readonly taskId?: string
	/** The execution attempt number, when known. */
	readonly attempt?: number
	/** Lifecycle phase derived from normalized events. */
	readonly phase: ObservedPhase
	/** When the session was first seen on the stream. */
	readonly firstSeenAt: number
	/** When the last normalized event for this session was seen. */
	readonly lastEventAt: number
	/** Durable-log cursor of the last event seen (for replay/resume). */
	readonly lastSeq?: number
}

/** Observed lifecycle phase (mirrors SessionPhase plus an unbound state). */
export type ObservedPhase =
	| "unbound"
	| "executing"
	| "awaiting_permission"
	| "idle"
	| "completed"
	| "failed"
	| "cancelled"

/** Options for the registry. */
export interface CorrelationRegistryOptions {
	/** How many normalized events to retain per session (ring buffer). */
	readonly retentionPerSession?: number
	/** Current-time source (injectable for tests). */
	readonly now?: () => number
}

const DEFAULT_RETENTION = 200

export class CorrelationRegistry {
	#sessions = new Map<string, ObservedSession>()
	#byTask = new Map<string, Set<string>>()
	#events = new Map<string, NormalizedAgentEvent[]>()
	#retention: number
	#now: () => number

	constructor(options?: CorrelationRegistryOptions) {
		this.#retention = options?.retentionPerSession ?? DEFAULT_RETENTION
		this.#now = options?.now ?? Date.now
	}

	/**
	 * Records a binding observed from a `session.created` event with Menagerie
	 * task metadata. Idempotent: re-observing a session does not reset its
	 * phase or event history.
	 */
	bind(sessionId: string, taskId: string, attempt?: number): void {
		const now = this.#now()
		const existing = this.#sessions.get(sessionId)
		if (existing !== undefined) {
			this.#sessions.set(sessionId, { ...existing, taskId, ...(attempt !== undefined ? { attempt } : {}) })
		} else {
			this.#sessions.set(sessionId, {
				sessionId,
				taskId,
				...(attempt !== undefined ? { attempt } : {}),
				phase: "unbound",
				firstSeenAt: now,
				lastEventAt: now,
			})
		}
		const tasks = this.#byTask.get(taskId) ?? new Set<string>()
		tasks.add(sessionId)
		this.#byTask.set(taskId, tasks)
	}

	/** Registers an uncorrelated session (observed but not yet bound). */
	observe(sessionId: string): ObservedSession {
		const now = this.#now()
		const existing = this.#sessions.get(sessionId)
		if (existing !== undefined) return existing
		const fresh: ObservedSession = {
			sessionId,
			phase: "unbound",
			firstSeenAt: now,
			lastEventAt: now,
		}
		this.#sessions.set(sessionId, fresh)
		return fresh
	}

	/** Applies a normalized event, updating phase and the ring buffer. */
	record(event: NormalizedAgentEvent, seq?: number): ObservedSession | undefined {
		const sessionId = event["sessionId"]
		if (typeof sessionId !== "string") return undefined
		const now = this.#now()
		const session = this.observe(sessionId)
		const phase = phaseFor(event, session.phase)
		const updated: ObservedSession = {
			...session,
			phase,
			lastEventAt: now,
			...(seq !== undefined ? { lastSeq: seq } : {}),
		}
		this.#sessions.set(sessionId, updated)

		const buffer = this.#events.get(sessionId) ?? []
		buffer.push(event)
		if (buffer.length > this.#retention) buffer.splice(0, buffer.length - this.#retention)
		this.#events.set(sessionId, buffer)
		return updated
	}

	/** All observed sessions, optionally filtered to one task. */
	list(taskId?: string): ReadonlyArray<ObservedSession> {
		if (taskId !== undefined) {
			const ids = this.#byTask.get(taskId)
			if (ids === undefined) return []
			return [...ids].map((id) => this.#sessions.get(id)).filter((s): s is ObservedSession => s !== undefined)
		}
		return [...this.#sessions.values()]
	}

	/** Recent normalized events for one session, oldest first. */
	events(sessionId: string): ReadonlyArray<NormalizedAgentEvent> {
		return [...(this.#events.get(sessionId) ?? [])]
	}

	/** Whether a session is bound to a task. */
	isBound(sessionId: string): boolean {
		return this.#sessions.get(sessionId)?.taskId !== undefined
	}

	/** Drops all state (used on shutdown). */
	clear(): void {
		this.#sessions.clear()
		this.#byTask.clear()
		this.#events.clear()
	}
}

/** Derives the observed phase from a normalized event. */
function phaseFor(event: NormalizedAgentEvent, current: ObservedPhase): ObservedPhase {
	switch (event.kind) {
		case "turn.started":
			return "executing"
		case "tool.started":
			return "executing"
		case "assistant.message":
			return "executing"
		case "permission.requested":
			return "awaiting_permission"
		case "permission.resolved":
			return current === "awaiting_permission" ? "executing" : current
		case "session.idle":
			return "idle"
		case "session.completed":
			return "completed"
		case "session.failed":
			return "failed"
		case "session.cancelled":
			return "cancelled"
		case "session.created":
			return current === "unbound" ? "executing" : current
		default:
			return current
	}
}