/**
 * Menagerie OpenCode plugin — HTTP runtime adapter.
 *
 * Talks to a running `opencode serve` over the v2 HTTP API (Basic auth). This
 * is the transport used for remote servers, Palot, Desktop, and headless
 * deployment. The API shapes below were verified against a live server by the
 * Operation EXODUS Phase II probes (see
 * .kiro/specs/operation-exodus/phase2-opencode-compatibility.md).
 */

import type {
	BatchSubmission,
	OrchestrationEvent,
	RuntimeAdapter,
	RuntimeAdapterOptions,
	SubmitBatchOptions,
	WorkerCapacity,
	WorkerState,
	WorkerStatus,
	WorkerTask,
} from "./runtime-adapter.js"

interface ApiEnvelope<T> {
	readonly data: T
}

interface ServerSession {
	readonly id: string
	readonly parentID?: string
	readonly title?: string
}

/** Parse the `{ data: ... }` envelope the v2 API wraps successful responses in. */
function unwrap<T>(body: unknown): T {
	if (body && typeof body === "object" && !Array.isArray(body) && "data" in body) {
		return (body as ApiEnvelope<T>).data
	}
	return body as T
}

export class HttpRuntimeAdapter implements RuntimeAdapter {
	#baseUrl: string
	#password: string | undefined
	#fetch: typeof fetch
	#batches = new Map<string, Set<string>>()
	#status = new Map<string, WorkerStatus>()
	#eventController: AbortController | undefined
	// Observability: bounded ring buffer of orchestration lifecycle events.
	#events: OrchestrationEvent[] = []
	#eventSeq = 0

	constructor(options: RuntimeAdapterOptions) {
		this.#baseUrl = options.serverUrl ?? "http://127.0.0.1:4096"
		this.#password = options.password
		this.#fetch = options.fetch ?? globalThis.fetch
	}

	#headers(): Record<string, string> {
		const headers: Record<string, string> = { "Content-Type": "application/json" }
		if (this.#password) {
			headers.Authorization = `Basic ${Buffer.from(`opencode:${this.#password}`).toString("base64")}`
		}
		return headers
	}

	async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
		const res = await this.#fetch(`${this.#baseUrl}${path}`, {
			method,
			headers: this.#headers(),
			body: body === undefined ? undefined : JSON.stringify(body),
		})
		const text = await res.text()
		let parsed: unknown
		try {
			parsed = text ? JSON.parse(text) : undefined
		} catch {
			parsed = text
		}
		if (!res.ok) {
			const message =
				parsed && typeof parsed === "object" && "message" in parsed
					? String((parsed as { message?: unknown }).message)
					: text.slice(0, 200)
			throw new Error(`OpenCode API ${method} ${path} failed (${res.status}): ${message}`)
		}
		return unwrap<T>(parsed)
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
		this.#record("batch.submitted", { batchId, detail: `${valid.length} task(s)` })
		for (const task of valid) {
			try {
				const session = await this.#request<ServerSession>("POST", "/api/session", {
					title: `menagerie:${task.id}`,
					parentID: undefined,
					permissions: task.readOnly ? readOnlyPermissions() : undefined,
				})
				this.#status.set(task.id, { id: task.id, state: "queued", route: task.route, attempts: 0, sessionId: session.id })
				this.#record("worker.queued", { taskId: task.id, batchId })
				accepted.push({ id: task.id, state: "queued" })
				// Kick off the prompt without awaiting completion (background execution).
				void this.#runWorker(task, session.id, batchId, options.signal)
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
			this.#record("worker.executing", { taskId: task.id, batchId })
			await this.#request("POST", `/api/session/${sessionId}/prompt`, {
				text: buildWorkerPrompt(task),
			})
			// Wait for the session to finish by polling status; the event stream is the
			// better signal but polling is transport-independent and adequate for the adapter.
			await this.#waitForCompletion(sessionId, signal)
			this.#status.set(task.id, { ...this.get(task.id), state: "completed", attempts: 1 })
			this.#record("worker.completed", { taskId: task.id, batchId })
		} catch (error) {
			const state = signal?.aborted ? "cancelled" : "failed"
			const message = error instanceof Error ? error.message : String(error)
			this.#status.set(task.id, {
				...this.get(task.id),
				state,
				error: message,
			})
			this.#record(state === "cancelled" ? "worker.cancelled" : "worker.failed", {
				taskId: task.id,
				batchId,
				detail: message,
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
				await this.#request("POST", `/api/session/${sessionId}/interrupt`).catch(() => {})
				throw new Error("worker cancelled")
			}
			const session = await this.#request<ServerSession & { time?: { completed?: number } }>(
				"GET",
				`/api/session/${sessionId}`,
			).catch(() => undefined)
			// A session with a completed timestamp and no busy marker is done. The exact
			// busy signal is session.execution.* events; polling `time.updated` stability
			// is a conservative fallback.
			if (session && session.time && "completed" in session.time) return
			await delay(1000)
		}
		throw new Error("worker timed out")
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
			if (status.sessionId) {
				await this.#request("POST", `/api/session/${status.sessionId}/interrupt`).catch(() => {})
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
		// Capacity is owned by the orchestration core (OmniRoute catalog); the adapter
		// reports what the server knows about providers as a fallback.
		try {
			const providers = await this.#request<ReadonlyArray<{ id: string }>>("GET", "/api/provider")
			return providers
				.filter((provider) => !route || provider.id === route)
				.map((provider) => ({
					route: provider.id,
					capability: "provider",
					available: 0,
					total: 0,
					source: "provider-inventory",
				}))
		} catch {
			return []
		}
	}

	/**
	 * Record an orchestration lifecycle event into the bounded ring buffer.
	 * Never throws: observability must not fail the orchestration it observes.
	 */
	#record(kind: OrchestrationEvent["kind"], detail?: { taskId?: string; batchId?: string; detail?: string }): void {
		this.#eventSeq += 1
		this.#events.push({
			seq: this.#eventSeq,
			at: Date.now(),
			kind,
			taskId: detail?.taskId,
			batchId: detail?.batchId,
			detail: detail?.detail,
		})
		const MAX_EVENTS = 500
		if (this.#events.length > MAX_EVENTS) {
			this.#events.splice(0, this.#events.length - MAX_EVENTS)
		}
	}

	async events(query?: {
		readonly limit?: number
		readonly taskId?: string
	}): Promise<ReadonlyArray<OrchestrationEvent>> {
		let events = this.#events
		if (query?.taskId) {
			events = events.filter((e) => e.taskId === query.taskId)
		}
		if (query?.limit !== undefined && query.limit >= 0) {
			events = events.slice(-query.limit)
		}
		return events
	}

	async dispose(): Promise<void> {
		this.#eventController?.abort()
		this.#batches.clear()
		this.#status.clear()
	}
}

function isSettled(state: string): boolean {
	return state === "completed" || state === "failed" || state === "cancelled" || state === "unverified"
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function validateTask(task: WorkerTask): string | undefined {
	if (!task.id || typeof task.id !== "string") return "task.id must be a non-empty string"
	if (!task.description || typeof task.description !== "string") return "task.description must be a non-empty string"
	if (task.dependsOn && !Array.isArray(task.dependsOn)) return "task.dependsOn must be an array"
	if (task.filesWrite && !Array.isArray(task.filesWrite)) return "task.filesWrite must be an array"
	return undefined
}

function readOnlyPermissions(): Record<string, unknown> {
	// Read-only workers get deny rules for write/edit actions; the exact rule shape
	// follows the OpenCode permission ruleset schema.
	return {
		edit: { effect: "deny" },
		bash: { effect: "deny" },
	}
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