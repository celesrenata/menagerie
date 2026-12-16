/**
 * Menagerie OpenCode plugin — runtime adapter interface.
 *
 * The narrow seam through which the plugin delegates worker execution to
 * OpenCode sessions instead of running its own inference loop (Operation
 * EXODUS mandate: "Menagerie must delegate individual agent execution to
 * OpenCode rather than running a redundant coding-agent inference loop").
 *
 * Two implementations are planned:
 *
 * - `HttpRuntimeAdapter` — talks to a running `opencode serve` over the v2
 *   HTTP API (Basic auth). Used for remote servers, Palot, Desktop, and the
 *   headless deployment.
 * - `EmbeddedRuntimeAdapter` — uses `@opencode/sdk`'s in-process embedded
 *   host (fetch transport, no listener). Used for embedded/headless Menagerie
 *   without a separate server process.
 *
 * The adapter is deliberately async and transport-agnostic so the orchestration
 * core never depends on a concrete transport.
 */

/**
 * An independent-verification request for a task. When `required`, the
 * orchestrator schedules an independent verifier worker after the implementer
 * completes and gates the parent-visible PASS on the verifier's criteria; on a
 * verifier FAIL it schedules a fixer followed by a verifier re-run (the fixer
 * loop), bounded by `maxIterations`.
 */
export interface VerificationRequest {
	readonly required: boolean
	readonly criteria?: readonly string[]
	readonly mode?: string
	readonly maxIterations?: number
}

/** A worker task contract as the orchestration core understands it. */
export interface WorkerTask {
	readonly id: string
	readonly description: string
	readonly acceptance?: readonly string[]
	readonly filesWrite?: readonly string[]
	readonly dependsOn?: readonly string[]
	readonly deadlineMs?: number
	readonly priority?: number
	readonly route?: string
	readonly readOnly?: boolean
	readonly verification?: VerificationRequest
}

/** The state a worker task is in. Mirrors the Menagerie task reducer states. */
export type WorkerState =
	| "queued"
	| "approved"
	| "executing"
	| "verifying"
	| "rework"
	| "completed"
	| "failed"
	| "cancelled"
	| "unverified"

/** A worker's current status as reported by the runtime. */
export interface WorkerStatus {
	readonly id: string
	readonly state: WorkerState
	readonly route?: string
	readonly attempts: number
	readonly error?: string
	readonly sessionId?: string
}

/** A batch of workers submitted to the runtime. */
export interface BatchHandle {
	readonly batchId: string
}

/** Result of submitting a batch. */
export interface BatchSubmission {
	readonly batchId: string
	readonly accepted: ReadonlyArray<{ readonly id: string; readonly state: WorkerState }>
	readonly rejected: ReadonlyArray<{ readonly id: string; readonly reason: string }>
	/**
	 * Non-fatal advisories about the batch (e.g. parallel workers whose declared
	 * write boundaries overlap). Accepted tasks still run; the caller can surface
	 * these to the user. Empty when the batch is clean.
	 */
	readonly warnings?: ReadonlyArray<string>
}

/** Options for submitting a batch. */
export interface SubmitBatchOptions {
	readonly tasks: readonly WorkerTask[]
	/** Cap on concurrent workers; overrides the mode's ceiling when finite. */
	readonly maxConcurrent?: number
	/** Parallelism mode selecting the scheduler's concurrency ceilings. */
	readonly mode?: import("./scheduler.js").ParallelismMode
	readonly signal?: AbortSignal
	/**
	 * The session that initiated the batch. When provided, the adapter posts a
	 * synthetic notification into it as workers settle (in-chat status
	 * surfacing), so the user sees completions without polling.
	 */
	readonly notifySession?: string
}

/**
 * A structured orchestration lifecycle event. The adapter records these as
 * workers/batches/verifiers transition, giving the platform an observable
 * audit trail (METAMORPHOSIS Phase 6). Events are append-only and bounded.
 */
export interface OrchestrationEvent {
	/** Monotonic sequence number within the adapter. */
	readonly seq: number
	/** When the event occurred (epoch ms). */
	readonly at: number
	/** The event kind. */
	readonly kind:
		| "batch.submitted"
		| "batch.graph"
		| "worker.queued"
		| "worker.admitted"
		| "worker.executing"
		| "worker.isolated"
		| "worker.context"
		| "worker.completed"
		| "worker.failed"
		| "worker.cancelled"
		| "worker.unverified"
		| "worker.verifier"
		| "worker.fixer"
		| "batch.finished"
	readonly taskId?: string
	readonly batchId?: string
	/** Free-form detail (state, role, error message, counts). */
	readonly detail?: string
}

/** The runtime adapter contract. */
export interface RuntimeAdapter {
	/** Submit a batch of worker tasks for execution. */
	submitBatch(options: SubmitBatchOptions): Promise<BatchSubmission>
	/** Query the status of one or more workers. */
	status(query: { readonly batchId?: string; readonly taskId?: string }): Promise<ReadonlyArray<WorkerStatus>>
	/** Cancel one or more workers. Returns ids actually cancelled and those already settled. */
	cancel(query: { readonly batchId?: string; readonly taskId?: string; readonly reason?: string }): Promise<{
		readonly cancelled: readonly string[]
		readonly alreadySettled: readonly string[]
	}>
	/** Resume a cancelled/failed batch. */
	resume(batchId: string): Promise<{ readonly resumed: boolean; readonly taskIds: readonly string[] }>
	/** Route capacity as known to the runtime (OmniRoute catalog). */
	capacity(route?: string): Promise<ReadonlyArray<WorkerCapacity>>
	/**
	 * Recent orchestration lifecycle events, newest last. Bounded ring buffer;
	 * `limit` caps how many are returned (most recent). Observability only.
	 */
	events(query?: { readonly limit?: number; readonly taskId?: string }): Promise<ReadonlyArray<OrchestrationEvent>>
	/** Dispose of any resources (event subscriptions, etc.). */
	dispose(): Promise<void>
}

/** Capacity information for a route. */
export interface WorkerCapacity {
	readonly route: string
	readonly capability: string
	readonly available: number
	readonly total: number
	readonly source?: string
}

/** Options for constructing an adapter. */
export interface RuntimeAdapterOptions {
	/** Base URL of an `opencode serve` instance (HttpRuntimeAdapter). */
	readonly serverUrl?: string
	/** Basic-auth password (HttpRuntimeAdapter). */
	readonly password?: string
	/** Fetch implementation override (testing). */
	readonly fetch?: typeof fetch
}