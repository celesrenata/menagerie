/**
 * Menagerie engine — execution controller (Operation EXODUS Phase 2,
 * three-plane ADR §9 phase 2).
 *
 * Controlled execution: the control plane starts one OpenCode session per
 * task attempt through the backend-neutral `AgentExecutionBackend` contract,
 * tracks the attempt lifecycle from the observed event stream, and cancels
 * on demand. This is the first slice where Menagerie *controls* execution
 * rather than only observing it.
 *
 * Ownership (ADR §2): Menagerie owns task identity, attempt numbering,
 * cancellation policy, and the task↔session binding. The OpenCode server
 * owns prompt interpretation and tool execution. The controller owns neither
 * — it only translates between the two.
 *
 * Attempt mapping (ADR §3): task → execution attempt → OpenCode session.
 * Each `start` increments the attempt counter and creates a fresh session;
 * retries produce new attempts, never reuse a session.
 */

import {
	OpenCodeExecutionBackend,
	type AgentExecutionBackend,
	type CreateExecutionInput,
	type ExecutionHandle,
	type ExecutionStatus,
	type NormalizedAgentEvent,
	type PermissionDecision,
	type PermissionPolicy,
	type PermissionRequestInfo,
} from "@menagerie/opencode-events"
import type { TaskStore, DurableAttemptPhase, DurableTaskPhase } from "./task-store.js"

/** One task attempt as tracked by the controller. */
export interface ExecutionAttempt {
	readonly taskId: string
	readonly attempt: number
	/** Session binding. Undefined only for a durable record whose session
	 *  was never persisted (a crash between intent and session create). */
	readonly sessionId?: string
	/** Lifecycle phase derived from observed events. */
	readonly phase: AttemptPhase
	readonly startedAt: number
	readonly endedAt?: number
	readonly error?: string
	/** Cancellation reason, when cancelled. */
	readonly cancelReason?: string
}

/** Attempt lifecycle phase (Menagerie-side, derived from normalized events). */
export type AttemptPhase = "starting" | "executing" | "awaiting_permission" | "completed" | "failed" | "cancelled"

/** Options for the execution controller. */
export interface ExecutionControllerOptions {
	/** Base URL of the `opencode serve` instance to execute against. */
	readonly serverUrl: string
	/** Basic-auth password for the OpenCode server. */
	readonly password?: string
	/** Backend override (testing / alternative transports). */
	readonly backend?: AgentExecutionBackend
	/** Fetch implementation override (testing). */
	readonly fetch?: typeof fetch
	/** Current-time source (injectable for tests). */
	readonly now?: () => number
	/** Durable task store (Phase 4). When set, task/attempt state is persisted. */
	readonly store?: TaskStore
}

/** Input for starting one task attempt. */
export interface StartAttemptInput {
	readonly taskId: string
	readonly prompt: string
	readonly projectPath?: string
	readonly agent?: string
	readonly model?: string
	readonly permissions?: PermissionPolicy
}

export class ExecutionController {
	#backend: AgentExecutionBackend
	#attempts = new Map<string, ExecutionAttempt>()
	#attemptCounters = new Map<string, number>()
	#now: () => number
	#store: TaskStore | undefined

	constructor(options: ExecutionControllerOptions) {
		this.#backend =
			options.backend ??
			new OpenCodeExecutionBackend({
				serverUrl: options.serverUrl,
				password: options.password,
				fetch: options.fetch,
			})
		this.#now = options.now ?? Date.now
		this.#store = options.store
		this.#store?.load()
	}

	/**
	 * Starts one execution attempt for a task. Increments the attempt counter,
	 * creates a session through the backend, and tracks the binding.
	 */
	async start(input: StartAttemptInput): Promise<ExecutionAttempt> {
		const attempt = (this.#attemptCounters.get(input.taskId) ?? 0) + 1
		this.#attemptCounters.set(input.taskId, attempt)

		// Persist the task + attempt intent BEFORE creating the session, so a
		// crash between create and record still leaves a recoverable trace.
		this.#store?.putTask({
			taskId: input.taskId,
			prompt: input.prompt,
			latestAttempt: attempt,
			phase: "starting",
			...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
			...(input.agent !== undefined ? { agent: input.agent } : {}),
			...(input.model !== undefined ? { model: input.model } : {}),
		})

		const createInput: CreateExecutionInput = {
			taskId: input.taskId,
			attempt,
			prompt: input.prompt,
			...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
			...(input.agent !== undefined ? { agent: input.agent } : {}),
			...(input.model !== undefined ? { model: input.model } : {}),
			...(input.permissions !== undefined ? { permissions: input.permissions } : {}),
		}
		const handle: ExecutionHandle = await this.#backend.createExecution(createInput)

		const record: ExecutionAttempt = {
			taskId: input.taskId,
			attempt,
			sessionId: handle.sessionId,
			phase: "starting",
			startedAt: this.#now(),
		}
		this.#attempts.set(this.#key(input.taskId, attempt), record)
		this.#store?.putAttempt({
			taskId: input.taskId,
			attempt,
			sessionId: handle.sessionId,
			phase: "starting",
			startedAt: record.startedAt,
		})
		return record
	}

	/** Cancels one attempt by task id (latest attempt) or a specific attempt. */
	async cancel(taskId: string, reason: string, attempt?: number): Promise<ExecutionAttempt | undefined> {
		const record = attempt !== undefined ? this.#attempts.get(this.#key(taskId, attempt)) : this.#latest(taskId)
		if (record === undefined) return undefined
		if (isTerminal(record.phase)) return record
		// An attempt without a session binding was never started on the
		// backend; nothing to cancel.
		if (record.sessionId === undefined) return record

		const result = await this.#backend.cancel({ taskId, sessionId: record.sessionId, reason })
		const updated: ExecutionAttempt = {
			...record,
			phase: result.alreadySettled ? record.phase : "cancelled",
			endedAt: this.#now(),
			cancelReason: reason,
		}
		this.#attempts.set(this.#key(taskId, record.attempt), updated)
		this.#store?.putAttempt({
			taskId: record.taskId,
			attempt: record.attempt,
			sessionId: record.sessionId,
			phase: updated.phase,
			startedAt: record.startedAt,
			endedAt: updated.endedAt,
			...(updated.cancelReason !== undefined ? { cancelReason: updated.cancelReason } : {}),
		})
		return updated
	}

	/** Feeds one normalized event (from the observation stream) into attempt state. */
	applyEvent(event: NormalizedAgentEvent, taskId?: string): void {
		// Resolve the attempt by task id (the controller knows which task it
		// started); events without a task id are ignored for attempt tracking.
		if (taskId === undefined) return
		const record = this.#latest(taskId)
		if (record === undefined || isTerminal(record.phase)) return
		if (record.sessionId !== event["sessionId"]) return

		switch (event.kind) {
			case "turn.started":
			case "tool.started":
				this.#update(taskId, record.attempt, { phase: "executing" })
				break
			case "permission.requested":
				this.#update(taskId, record.attempt, { phase: "awaiting_permission" })
				break
			case "permission.resolved":
				this.#update(taskId, record.attempt, { phase: "executing" })
				break
			case "session.completed":
				this.#update(taskId, record.attempt, { phase: "completed", endedAt: this.#now() })
				this.#settleTaskPhase(taskId, "completed")
				break
			case "session.failed":
				this.#update(taskId, record.attempt, { phase: "failed", endedAt: this.#now(), error: event.error })
				this.#settleTaskPhase(taskId, "failed")
				break
			case "session.cancelled":
				this.#update(taskId, record.attempt, {
					phase: "cancelled",
					endedAt: this.#now(),
					cancelReason: event.reason,
				})
				this.#settleTaskPhase(taskId, "cancelled")
				break
			default:
				break
		}
		this.#persistAttempt(record.taskId, record.attempt)
	}

	/** Settles the durable task phase when an attempt reaches a terminal state. */
	#settleTaskPhase(taskId: string, phase: "completed" | "failed" | "cancelled"): void {
		if (this.#store === undefined) return
		const task = this.#store.getTask(taskId)
		if (task === undefined || isTerminalTaskPhase(task.phase)) return
		this.#store.putTask({ ...task, phase })
	}

	/** Persists the current state of one attempt to the durable store. */
	#persistAttempt(taskId: string, attempt: number): void {
		const record = this.#attempts.get(this.#key(taskId, attempt))
		if (record === undefined || this.#store === undefined) return
		this.#store.putAttempt({
			taskId: record.taskId,
			attempt: record.attempt,
			sessionId: record.sessionId,
			phase: record.phase,
			startedAt: record.startedAt,
			...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
			...(record.error !== undefined ? { error: record.error } : {}),
			...(record.cancelReason !== undefined ? { cancelReason: record.cancelReason } : {}),
		})
	}

	/**
	 * Rehydrates in-memory attempt state from the durable store (Phase 4
	 * crash recovery). Called after a restart to restore the controller's
	 * view of in-flight work before reconciliation runs.
	 */
	rehydrate(): void {
		if (this.#store === undefined) return
		for (const attempt of this.#store.listAttempts()) {
			const key = this.#key(attempt.taskId, attempt.attempt)
			const existing = this.#attempts.get(key)
			// Keep the more advanced of the in-memory and durable phases.
			const phase = existing !== undefined && phaseRank(existing.phase) > phaseRank(attempt.phase) ? existing.phase : attempt.phase
			this.#attempts.set(key, {
				taskId: attempt.taskId,
				attempt: attempt.attempt,
				sessionId: attempt.sessionId,
				phase,
				startedAt: attempt.startedAt,
				...(attempt.endedAt !== undefined ? { endedAt: attempt.endedAt } : {}),
				...(attempt.error !== undefined ? { error: attempt.error } : {}),
				...(attempt.cancelReason !== undefined ? { cancelReason: attempt.cancelReason } : {}),
			})
			this.#attemptCounters.set(
				attempt.taskId,
				Math.max(this.#attemptCounters.get(attempt.taskId) ?? 0, attempt.attempt),
			)
		}
	}

	/** The durable store backing this controller (Phase 4), if configured. */
	get store(): TaskStore | undefined {
		return this.#store
	}

	/** Status of one attempt (fresh from the backend). */
	async status(taskId: string, attempt?: number): Promise<ExecutionStatus | undefined> {
		const record = attempt !== undefined ? this.#attempts.get(this.#key(taskId, attempt)) : this.#latest(taskId)
		if (record === undefined || record.sessionId === undefined) return undefined
		return this.#backend.status({ taskId, sessionId: record.sessionId })
	}

	/**
	 * Lists pending permission requests for an attempt (Phase 3 approval
	 * relay). The server owns pending-request state; the controller only
	 * reads it and forwards decisions.
	 */
	async permissions(taskId: string, attempt?: number): Promise<ReadonlyArray<PermissionRequestInfo>> {
		const record = attempt !== undefined ? this.#attempts.get(this.#key(taskId, attempt)) : this.#latest(taskId)
		if (record === undefined || record.sessionId === undefined || this.#backend.permissions === undefined) return []
		return this.#backend.permissions({ taskId, sessionId: record.sessionId })
	}

	/**
	 * Forwards an approval decision for a pending permission request (Phase 3
	 * approval relay). The server settles the request and resumes the session.
	 */
	async reply(taskId: string, requestId: string, decision: PermissionDecision): Promise<void> {
		const record = this.#latest(taskId)
		if (record === undefined || record.sessionId === undefined || this.#backend.reply === undefined) {
			throw new Error(`ExecutionController: no attempt for task ${taskId}`)
		}
		await this.#backend.reply({ taskId, sessionId: record.sessionId, requestId, decision })
	}

	/** All attempts, optionally filtered to one task. */
	list(taskId?: string): ReadonlyArray<ExecutionAttempt> {
		const all = [...this.#attempts.values()]
		return taskId === undefined ? all : all.filter((a) => a.taskId === taskId)
	}

	#latest(taskId: string): ExecutionAttempt | undefined {
		const count = this.#attemptCounters.get(taskId) ?? 0
		return this.#attempts.get(this.#key(taskId, count))
	}

	#update(taskId: string, attempt: number, patch: Partial<ExecutionAttempt>): void {
		const existing = this.#attempts.get(this.#key(taskId, attempt))
		if (existing === undefined) return
		this.#attempts.set(this.#key(taskId, attempt), { ...existing, ...patch })
	}

	#key(taskId: string, attempt: number): string {
		return `${taskId}#${attempt}`
	}
}

/** Ranks attempt phases so rehydration keeps the more advanced one. */
function phaseRank(phase: AttemptPhase | DurableAttemptPhase): number {
	switch (phase) {
		case "starting":
			return 0
		case "executing":
			return 1
		case "awaiting_permission":
			return 2
		case "cancelled":
			return 3
		case "failed":
			return 4
		case "completed":
			return 5
		default:
			return 0
	}
}

function isTerminal(phase: AttemptPhase): boolean {
	return phase === "completed" || phase === "failed" || phase === "cancelled"
}

function isTerminalTaskPhase(phase: DurableTaskPhase): boolean {
	return phase === "completed" || phase === "failed" || phase === "cancelled"
}