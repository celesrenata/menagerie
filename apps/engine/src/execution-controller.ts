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

/** One task attempt as tracked by the controller. */
export interface ExecutionAttempt {
	readonly taskId: string
	readonly attempt: number
	readonly sessionId: string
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

	constructor(options: ExecutionControllerOptions) {
		this.#backend =
			options.backend ??
			new OpenCodeExecutionBackend({
				serverUrl: options.serverUrl,
				password: options.password,
				fetch: options.fetch,
			})
		this.#now = options.now ?? Date.now
	}

	/**
	 * Starts one execution attempt for a task. Increments the attempt counter,
	 * creates a session through the backend, and tracks the binding.
	 */
	async start(input: StartAttemptInput): Promise<ExecutionAttempt> {
		const attempt = (this.#attemptCounters.get(input.taskId) ?? 0) + 1
		this.#attemptCounters.set(input.taskId, attempt)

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
		return record
	}

	/** Cancels one attempt by task id (latest attempt) or a specific attempt. */
	async cancel(taskId: string, reason: string, attempt?: number): Promise<ExecutionAttempt | undefined> {
		const record = attempt !== undefined ? this.#attempts.get(this.#key(taskId, attempt)) : this.#latest(taskId)
		if (record === undefined) return undefined
		if (isTerminal(record.phase)) return record

		const result = await this.#backend.cancel({ taskId, sessionId: record.sessionId, reason })
		const updated: ExecutionAttempt = {
			...record,
			phase: result.alreadySettled ? record.phase : "cancelled",
			endedAt: this.#now(),
			cancelReason: reason,
		}
		this.#attempts.set(this.#key(taskId, record.attempt), updated)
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
				break
			case "session.failed":
				this.#update(taskId, record.attempt, { phase: "failed", endedAt: this.#now(), error: event.error })
				break
			case "session.cancelled":
				this.#update(taskId, record.attempt, {
					phase: "cancelled",
					endedAt: this.#now(),
					cancelReason: event.reason,
				})
				break
			default:
				break
		}
	}

	/** Status of one attempt (fresh from the backend). */
	async status(taskId: string, attempt?: number): Promise<ExecutionStatus | undefined> {
		const record = attempt !== undefined ? this.#attempts.get(this.#key(taskId, attempt)) : this.#latest(taskId)
		if (record === undefined) return undefined
		return this.#backend.status({ taskId, sessionId: record.sessionId })
	}

	/**
	 * Lists pending permission requests for an attempt (Phase 3 approval
	 * relay). The server owns pending-request state; the controller only
	 * reads it and forwards decisions.
	 */
	async permissions(taskId: string, attempt?: number): Promise<ReadonlyArray<PermissionRequestInfo>> {
		const record = attempt !== undefined ? this.#attempts.get(this.#key(taskId, attempt)) : this.#latest(taskId)
		if (record === undefined || this.#backend.permissions === undefined) return []
		return this.#backend.permissions({ taskId, sessionId: record.sessionId })
	}

	/**
	 * Forwards an approval decision for a pending permission request (Phase 3
	 * approval relay). The server settles the request and resumes the session.
	 */
	async reply(taskId: string, requestId: string, decision: PermissionDecision): Promise<void> {
		const record = this.#latest(taskId)
		if (record === undefined || this.#backend.reply === undefined) {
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

function isTerminal(phase: AttemptPhase): boolean {
	return phase === "completed" || phase === "failed" || phase === "cancelled"
}