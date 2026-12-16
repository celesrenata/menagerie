/**
 * Menagerie OpenCode plugin — embedded runtime adapter.
 *
 * Uses `@opencode/sdk`'s in-process embedded host (fetch transport, no HTTP
 * listener) to run OpenCode sessions directly inside the Menagerie process.
 * This is the transport for headless/embedded Menagerie without a separate
 * server process (Operation EXODUS mandate: "Native OpenCode runtime ...
 * headless execution").
 *
 * The SDK's embedded host is verified to run under Node (Phase II probe):
 * `OpenCode.create()` returns a promise-based client with the full session
 * API (create/prompt/interrupt/background/wait/...).
 */

import { OpenCode } from "@opencode/sdk"
import type {
	BatchSubmission,
	OrchestrationEvent,
	RuntimeAdapter,
	SubmitBatchOptions,
	WorkerCapacity,
	WorkerState,
	WorkerStatus,
	WorkerTask,
} from "./runtime-adapter.js"

interface SdkSession {
	readonly id: string
}

interface SdkClient {
	readonly session: {
		create(input: Record<string, unknown>): Promise<SdkSession | { id: string }>
		prompt(input: Record<string, unknown>): Promise<unknown>
		interrupt(input: Record<string, unknown>): Promise<unknown>
		remove(input: Record<string, unknown>): Promise<unknown>
		get(input: Record<string, unknown>): Promise<unknown>
		list?(input?: Record<string, unknown>): Promise<unknown>
	}
	readonly close: () => Promise<void>
}

export class EmbeddedRuntimeAdapter implements RuntimeAdapter {
	#sdk: SdkClient | undefined
	#sessions = new Map<string, string>()
	#status = new Map<string, WorkerStatus>()
	#batches = new Map<string, Set<string>>()
	#prompts = new Map<string, Promise<void>>()

	async #client(): Promise<SdkClient> {
		if (!this.#sdk) {
			this.#sdk = (await OpenCode.create()) as unknown as SdkClient
		}
		return this.#sdk
	}

	async submitBatch(options: SubmitBatchOptions): Promise<BatchSubmission> {
		const sdk = await this.#client()
		const batchId = `menagerie-${crypto.randomUUID()}`
		const accepted: Array<{ readonly id: string; readonly state: WorkerState }> = []
		const rejected: Array<{ readonly id: string; readonly reason: string }> = []

		for (const task of options.tasks) {
			const problem = validateTask(task)
			if (problem) {
				rejected.push({ id: task.id, reason: problem })
				continue
			}
			try {
				const session = await sdk.session.create({ title: `menagerie:${task.id}` })
				const sessionId = session.id
				this.#sessions.set(task.id, sessionId)
				this.#status.set(task.id, { id: task.id, state: "queued", route: task.route, attempts: 0, sessionId })
				accepted.push({ id: task.id, state: "queued" })
				// Kick off the prompt without awaiting completion (background execution).
				const promise = this.#runWorker(task, sessionId, options.signal)
				this.#prompts.set(task.id, promise)
				void promise.catch(() => {})
			} catch (error) {
				rejected.push({ id: task.id, reason: error instanceof Error ? error.message : String(error) })
			}
		}

		this.#batches.set(batchId, new Set(validTaskIds(options.tasks)))
		return { batchId, accepted, rejected }
	}

	async #runWorker(task: WorkerTask, sessionId: string, signal?: AbortSignal): Promise<void> {
		const sdk = await this.#client()
		try {
			this.#status.set(task.id, { ...this.get(task.id), state: "executing" })
			await sdk.session.prompt({ sessionID: sessionId, text: buildWorkerPrompt(task) })
			// Wait for the session to settle via the wait API.
			await (sdk.session as { wait?: (input: Record<string, unknown>) => Promise<unknown> }).wait?.({ sessionID: sessionId }).catch(() => {})
			this.#status.set(task.id, { ...this.get(task.id), state: "completed", attempts: 1 })
		} catch (error) {
			const state: WorkerState = signal?.aborted ? "cancelled" : "failed"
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

	async status(query: { readonly batchId?: string; readonly taskId?: string }): Promise<ReadonlyArray<WorkerStatus>> {
		if (query.taskId) {
			const status = this.#status.get(query.taskId)
			return status ? [status] : []
		}
		const ids = query.batchId ? this.#batches.get(query.batchId) : undefined
		if (ids) {
			return [...ids].map((id) => this.get(id))
		}
		return [...this.#status.values()]
	}

	async cancel(query: {
		readonly batchId?: string
		readonly taskId?: string
		readonly reason?: string
	}): Promise<{ readonly cancelled: readonly string[]; readonly alreadySettled: readonly string[] }> {
		const sdk = await this.#client()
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
				await sdk.session.interrupt({ sessionID: sessionId }).catch(() => {})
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
		// Capacity is owned by the orchestration core (OmniRoute catalog); the embedded
		// host has no provider inventory of its own, so report nothing.
		void route
		return []
	}

	async events(query?: {
		readonly limit?: number
		readonly taskId?: string
	}): Promise<ReadonlyArray<OrchestrationEvent>> {
		// The embedded adapter does not maintain an event ring buffer (it is a
		// thin SDK wrapper); report no events rather than invent them.
		void query
		return []
	}

	async dispose(): Promise<void> {
		await Promise.allSettled([...this.#prompts.values()])
		this.#prompts.clear()
		await this.#sdk?.close().catch(() => {})
		this.#sdk = undefined
		this.#sessions.clear()
		this.#status.clear()
		this.#batches.clear()
	}
}

function validTaskIds(tasks: readonly WorkerTask[]): string[] {
	return tasks.filter((task) => !validateTask(task)).map((task) => task.id)
}

function isSettled(state: string): boolean {
	return state === "completed" || state === "failed" || state === "cancelled" || state === "unverified"
}

function validateTask(task: WorkerTask): string | undefined {
	if (!task.id || typeof task.id !== "string") return "task.id must be a non-empty string"
	if (!task.description || typeof task.description !== "string") return "task.description must be a non-empty string"
	if (task.dependsOn && !Array.isArray(task.dependsOn)) return "task.dependsOn must be an array"
	if (task.filesWrite && !Array.isArray(task.filesWrite)) return "task.filesWrite must be an array"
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