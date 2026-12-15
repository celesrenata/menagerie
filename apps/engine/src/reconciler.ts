/**
 * Menagerie engine — recovery & reconciliation (Operation EXODUS Phase 4,
 * three-plane ADR §9 phase 4).
 *
 * After a crash or restart, the control plane must not lose in-flight work.
 * The OpenCode server owns sessions independently (they are durable there),
 * so recovery is a reconciliation problem: rehydrate the durable attempt
 * state from the task store, then ask the live server what actually happened
 * to each recorded session, and settle the difference.
 *
 * Reconciliation rules (conservative, server is the source of truth):
 * - Session still running on the server → attempt stays executing.
 * - Session settled on the server (outcome succeeded/failed/interrupted) →
 *   attempt phase is corrected to match; the task phase follows.
 * - Session no longer exists on the server (deleted/expired) → attempt is
 *   marked failed with a reconciliation error.
 * - Attempts with no recorded session → left as-is (they were never started
 *   or the session id was never persisted).
 *
 * Retry policy (ADR §9 phase 4): a task whose latest attempt failed or was
 * cancelled may be retried up to `maxRetries` times; each retry is a NEW
 * attempt (new session), never a reuse. Retries are explicit — the controller
 * decides when to retry, the store only records.
 */

import type { AgentExecutionBackend, ExecutionStatus } from "@menagerie/opencode-events"
import type { TaskStore, DurableAttempt, DurableTask } from "./task-store.js"

/** Outcome of reconciling one attempt against the live server. */
export interface ReconcileResult {
	readonly taskId: string
	readonly attempt: number
	readonly sessionId?: string
	/** The phase before reconciliation. */
	readonly before: string
	/** The phase after reconciliation. */
	readonly after: string
	/** Whether the store was updated. */
	readonly changed: boolean
	/** Reconciliation note (e.g. session missing). */
	readonly note?: string
}

/** Options for the reconciler. */
export interface ReconcilerOptions {
	readonly store: TaskStore
	readonly backend: AgentExecutionBackend
	/** Maximum retries allowed per task (default 2). */
	readonly maxRetries?: number
	/** Current-time source (injectable for tests). */
	readonly now?: () => number
}

export class Reconciler {
	#store: TaskStore
	#backend: AgentExecutionBackend
	#maxRetries: number
	#now: () => number

	constructor(options: ReconcilerOptions) {
		this.#store = options.store
		this.#backend = options.backend
		this.#maxRetries = options.maxRetries ?? 2
		this.#now = options.now ?? Date.now
	}

	/**
	 * Reconciles every attempt that is not in a terminal phase. Settles each
	 * against the live server and updates the store. Returns one result per
	 * reconciled attempt.
	 */
	async reconcileAll(): Promise<ReconcileResult[]> {
		this.#store.load()
		const results: ReconcileResult[] = []
		for (const attempt of this.#store.listAttempts()) {
			if (isTerminalAttempt(attempt.phase)) continue
			const result = await this.#reconcileAttempt(attempt)
			results.push(result)
		}
		return results
	}

	/** Reconciles one attempt against the live server. */
	async reconcileAttempt(taskId: string, attempt: number): Promise<ReconcileResult | undefined> {
		this.#store.load()
		const record = this.#store.getAttempt(taskId, attempt)
		if (record === undefined) return undefined
		return this.#reconcileAttempt(record)
	}

	async #reconcileAttempt(attempt: DurableAttempt): Promise<ReconcileResult> {
		const before = attempt.phase
		if (attempt.sessionId === undefined) {
			// Never started or session id never persisted; leave as-is.
			return { taskId: attempt.taskId, attempt: attempt.attempt, before, after: before, changed: false }
		}

		let status: ExecutionStatus
		try {
			status = await this.#backend.status({ taskId: attempt.taskId, sessionId: attempt.sessionId })
		} catch {
			// Server unreachable: cannot settle; leave as-is (retry later).
			return { taskId: attempt.taskId, attempt: attempt.attempt, sessionId: attempt.sessionId, before, after: before, changed: false, note: "server unreachable" }
		}

		if (status.phase === "unknown") {
			// Session no longer exists on the server.
			const updated = this.#store.putAttempt({
				taskId: attempt.taskId,
				attempt: attempt.attempt,
				sessionId: attempt.sessionId,
				phase: "failed",
				endedAt: this.#now(),
				error: "session no longer exists on the server (reconciled)",
			})
			this.#settleTask(attempt.taskId, "failed")
			return { taskId: attempt.taskId, attempt: attempt.attempt, sessionId: attempt.sessionId, before, after: updated.phase, changed: true, note: "session missing" }
		}

		// Map the server phase onto the attempt phase.
		const mapped = mapServerPhase(status.phase)
		if (mapped === before) {
			return { taskId: attempt.taskId, attempt: attempt.attempt, sessionId: attempt.sessionId, before, after: before, changed: false }
		}
		const updated = this.#store.putAttempt({
			taskId: attempt.taskId,
			attempt: attempt.attempt,
			sessionId: attempt.sessionId,
			phase: mapped,
			endedAt: isTerminalAttempt(mapped) ? this.#now() : attempt.endedAt,
			...(status.error !== undefined ? { error: status.error } : {}),
		})
		this.#settleTask(attempt.taskId, mapped)
		return { taskId: attempt.taskId, attempt: attempt.attempt, sessionId: attempt.sessionId, before, after: updated.phase, changed: true }
	}

	/** Whether a task is eligible for another retry. */
	canRetry(taskId: string): boolean {
		this.#store.load()
		const task = this.#store.getTask(taskId)
		if (task === undefined) return false
		const attempts = this.#store.listAttempts(taskId)
		const failed = attempts.filter((a) => a.phase === "failed" || a.phase === "cancelled").length
		return failed <= this.#maxRetries && task.phase !== "completed"
	}

	/** Records a retry decision: bumps the task's phase back to queued. */
	recordRetry(taskId: string): DurableTask | undefined {
		this.#store.load()
		const task = this.#store.getTask(taskId)
		if (task === undefined) return undefined
		return this.#store.putTask({ ...task, phase: "queued" })
	}

	#settleTask(taskId: string, attemptPhase: DurableAttempt["phase"]): void {
		const task = this.#store.getTask(taskId)
		if (task === undefined) return
		// Only settle the task if it is not already terminal.
		if (isTerminalTask(task.phase)) return
		const taskPhase = mapServerPhaseToTask(attemptPhase)
		if (taskPhase !== undefined && taskPhase !== task.phase) {
			this.#store.putTask({ ...task, phase: taskPhase })
		}
	}
}

function mapServerPhase(phase: ExecutionStatus["phase"]): DurableAttempt["phase"] {
	switch (phase) {
		case "executing":
			return "executing"
		case "awaiting_permission":
			return "awaiting_permission"
		case "completed":
			return "completed"
		case "failed":
			return "failed"
		case "cancelled":
			return "cancelled"
		default:
			return "executing"
	}
}

function mapServerPhaseToTask(phase: DurableAttempt["phase"]): DurableTask["phase"] | undefined {
	switch (phase) {
		case "completed":
			return "completed"
		case "failed":
			return "failed"
		case "cancelled":
			return "cancelled"
		default:
			return undefined
	}
}

function isTerminalAttempt(phase: DurableAttempt["phase"]): boolean {
	return phase === "completed" || phase === "failed" || phase === "cancelled"
}

function isTerminalTask(phase: DurableTask["phase"]): boolean {
	return phase === "completed" || phase === "failed" || phase === "cancelled"
}