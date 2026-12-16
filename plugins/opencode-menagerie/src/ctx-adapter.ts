/**
 * Menagerie OpenCode plugin — in-process ctx runtime adapter.
 *
 * Uses the plugin context's `ctx.session` surface (the plugin context is
 * "essentially an OpenCode server client", per the OpenCode plugin docs) to run
 * worker sessions in-process. This is the transport for the OpenCode server
 * plugin entry: it needs no HTTP listener and, critically, no Basic-auth
 * password — OpenCode sanitizes the plugin's process.env, so the password is
 * not readable there, but the in-process ctx.session client is already
 * authenticated. (The HTTP adapter, by contrast, must POST /api/session with
 * Basic auth, which fails in the sanitized plugin environment.)
 *
 * The adapter is deliberately async and transport-agnostic so the orchestration
 * core never depends on a concrete transport.
 */

import type {
	BatchSubmission,
	RuntimeAdapter,
	SubmitBatchOptions,
	WorkerCapacity,
	WorkerState,
	WorkerStatus,
	WorkerTask,
} from "./runtime-adapter.js"

/** The slice of the plugin context this adapter uses (ctx.session). */
interface CtxSession {
	create(input?: Record<string, unknown>): Promise<{ id: string }>
	get(input: { sessionID: string }): Promise<Record<string, unknown>>
	prompt(input: { sessionID: string; text: string }): Promise<unknown>
	interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>
	wait(input: { sessionID: string }): Promise<unknown>
}

interface CtxLike {
	readonly session: CtxSession
}

export class CtxRuntimeAdapter implements RuntimeAdapter {
	#ctx: CtxLike
	#sessions = new Map<string, string>()
	#status = new Map<string, WorkerStatus>()
	#batches = new Map<string, Set<string>>()
	#prompts = new Map<string, Promise<void>>()

	constructor(ctx: CtxLike) {
		this.#ctx = ctx
	}

	async submitBatch(options: SubmitBatchOptions): Promise<BatchSubmission> {
		const batchId = `menagerie-${crypto.randomUUID()}`
		const accepted: Array<{ readonly id: string; readonly state: WorkerState }> = []
		const rejected: Array<{ readonly id: string; readonly reason: string }> = []
		const tasks = options.tasks

		// Deterministic validation: reject malformed contracts before touching the server.
		for (const task of tasks) {
			const problem = validateTask(task)
			if (problem) {
				rejected.push({ id: task.id, reason: problem })
			}
		}

		const valid = tasks.filter((task) => !validateTask(task))
		for (const task of valid) {
			try {
				const session = await this.#ctx.session.create({ title: `menagerie:${task.id}` })
				this.#sessions.set(task.id, session.id)
				this.#status.set(task.id, { id: task.id, state: "queued", route: task.route, attempts: 0, sessionId: session.id })
				accepted.push({ id: task.id, state: "queued" })
				// Kick off the prompt without awaiting completion (background execution).
				const running = this.#runWorker(task, session.id, batchId, options.signal)
				this.#prompts.set(task.id, running)
				void running.catch(() => {})
			} catch (error) {
				rejected.push({ id: task.id, reason: error instanceof Error ? error.message : String(error) })
			}
		}

		this.#batches.set(batchId, new Set(valid.map((task) => task.id)))
		return { batchId, accepted, rejected }
	}

	async #runWorker(task: WorkerTask, sessionId: string, batchId: string, signal?: AbortSignal): Promise<void> {
		try {
			this.#status.set(task.id, { ...this.get(task.id), state: "executing" })
			await this.#ctx.session.prompt({ sessionID: sessionId, text: buildWorkerPrompt(task) })
			// Wait for the session to finish. ctx.session.wait is the in-process
			// completion signal; fall back to polling get() if wait is unavailable.
			await this.#waitForCompletion(sessionId, signal)
			this.#status.set(task.id, { ...this.get(task.id), state: "completed", attempts: 1 })
		} catch (error) {
			const state = signal?.aborted ? "cancelled" : "failed"
			this.#status.set(task.id, {
				...this.get(task.id),
				state,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	}

	get(taskId: string): WorkerStatus {
		return (
			this.#status.get(taskId) ?? {
				id: taskId,
				state: "queued",
				attempts: 0,
			}
		)
	}

	async #waitForCompletion(sessionId: string, signal?: AbortSignal): Promise<void> {
		const deadline = Date.now() + 30 * 60 * 1000
		while (Date.now() < deadline) {
			if (signal?.aborted) {
				await this.#ctx.session.interrupt({ sessionID: sessionId, resume: false }).catch(() => {})
				throw new Error("worker cancelled")
			}
			// Prefer the in-process wait signal; fall back to polling time stability.
			if (typeof this.#ctx.session.wait === "function") {
				await this.#ctx.session.wait({ sessionID: sessionId }).catch(() => {})
				return
			}
			const session = await this.#ctx.session.get({ sessionID: sessionId }).catch(() => undefined)
			if (session && typeof session === "object" && "time" in session) {
				const time = session.time as Record<string, unknown>
				if ("completed" in time) return
			}
			await delay(1000)
		}
		throw new Error("worker timed out")
	}

	async status(query: { readonly batchId?: string; readonly taskId?: string }): Promise<ReadonlyArray<WorkerStatus>> {
		if (query.taskId) {
			const status = this.#status.get(query.taskId)
			return status ? [status] : []
		}
		if (query.batchId) {
			const ids = this.#batches.get(query.batchId)
			if (!ids) return []
			return [...ids].map((id) => this.get(id))
		}
		return [...this.#status.values()]
	}

	async cancel(query: {
		readonly batchId?: string
		readonly taskId?: string
		readonly reason?: string
	}): Promise<{ readonly cancelled: readonly string[]; readonly alreadySettled: readonly string[] }> {
		const cancelled: string[] = []
		const alreadySettled: string[] = []
		const targets = query.taskId
			? [query.taskId]
			: query.batchId
				? [...(this.#batches.get(query.batchId) ?? [])]
				: [...this.#status.keys()]

		for (const id of targets) {
			const status = this.get(id)
			if (isSettled(status.state)) {
				alreadySettled.push(id)
				continue
			}
			const sessionId = this.#sessions.get(id)
			if (sessionId) {
				await this.#ctx.session.interrupt({ sessionID: sessionId, resume: false }).catch(() => {})
			}
			this.#status.set(id, { ...status, state: "cancelled", error: query.reason })
			cancelled.push(id)
		}
		return { cancelled, alreadySettled }
	}

	async resume(batchId: string): Promise<{ readonly resumed: boolean; readonly taskIds: readonly string[] }> {
		const ids = this.#batches.get(batchId)
		if (!ids) return { resumed: false, taskIds: [] }
		const resumable: string[] = []
		for (const id of ids) {
			const status = this.get(id)
			if (status.state === "cancelled" || status.state === "failed") {
				this.#status.set(id, { ...status, state: "queued", error: undefined })
				resumable.push(id)
			}
		}
		return { resumed: resumable.length > 0, taskIds: resumable }
	}

	async capacity(route?: string): Promise<ReadonlyArray<WorkerCapacity>> {
		// Capacity is owned by the orchestration core (OmniRoute catalog); the
		// in-process adapter has no provider inventory to report.
		void route
		return []
	}

	async dispose(): Promise<void> {
		await Promise.allSettled([...this.#prompts.values()])
		this.#batches.clear()
		this.#status.clear()
		this.#sessions.clear()
		this.#prompts.clear()
	}
}

function isSettled(state: string): boolean {
	return state === "completed" || state === "failed" || state === "cancelled" || state === "unverified"
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function validateTask(task: WorkerTask): string | undefined {
	if (!task.id) return "task.id is required"
	if (!task.description) return "task.description is required"
	return undefined
}

function buildWorkerPrompt(task: WorkerTask): string {
	const lines = [
		`You are a Menagerie worker executing task ${task.id}.`,
		"",
		"## Task",
		task.description,
	]
	if (task.acceptance?.length) {
		lines.push("", "## Acceptance criteria")
		for (const criterion of task.acceptance) lines.push(`- ${criterion}`)
	}
	if (task.filesWrite?.length) {
		lines.push("", "## Write boundary", `You may only write: ${task.filesWrite.join(", ")}`)
	}
	if (task.readOnly) {
		lines.push("", "## Constraint", "This is a READ-ONLY worker. Do not modify any files.")
	}
	return lines.join("\n")
}