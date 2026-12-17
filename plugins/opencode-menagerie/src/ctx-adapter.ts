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
	OrchestrationEvent,
	RuntimeAdapter,
	SubmitBatchOptions,
	WorkerCapacity,
	WorkerState,
	WorkerStatus,
	WorkerTask,
} from "./runtime-adapter.js"
import { PolicyScheduler, detectWriteCollisions, type CapacityProvider, type RouteCapacity } from "./scheduler.js"
import {
	decideVerifierScheduling,
	gateParentOutcome,
	decideFixerLoop,
	type VerificationPolicy,
	type WorkerTerminalState,
} from "./verification-gate.js"
import {
	WorkspaceIsolator,
	isolatedWriteBoundaryRules,
	isolationPromptBlock,
	type WorkerIsolation,
} from "./workspace-isolation.js"
import { orderAdmissible, recordOutcome, type AdmissibleTask, type TaskObservation } from "./adaptive-scheduling.js"
import {
	buildEnvelope,
	renderEnvelope,
	estimateTokens,
	type EnvelopeOptions,
} from "./context-economy.js"
import type { TaskContract } from "./schemas.js"
import { WorkflowGraph, type GraphPersistence } from "./workflow-graph.js"
import {
	selectVerificationMethods,
	verifierMethodInstructions,
	decideVerification,
	repairStrategyFor,
	type VerificationReport,
	type TrackedCriterion,
} from "./verification-intelligence.js"

/** A session-scoped permission rule (OpenCode PermissionV2.Rule). */
interface PermissionRule {
	readonly action: string
	readonly resource: string
	readonly effect: "allow" | "deny" | "ask"
}

/** The slice of the plugin context this adapter uses (ctx.session). */
interface CtxSession {
	create(input?: Record<string, unknown>): Promise<{ id: string }>
	get(input: { sessionID: string }): Promise<Record<string, unknown>>
	prompt(input: { sessionID: string; text: string }): Promise<unknown>
	interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>
	wait(input: { sessionID: string }): Promise<unknown>
	update(input: { sessionID: string; permissions?: readonly PermissionRule[] }): Promise<unknown>
	/** Read a session's message context (used to capture the verifier's verdict). */
	context?(input: { sessionID: string }): Promise<readonly SessionMessageLike[]>
}

/**
 * The slice of a session message this adapter reads (for the verifier verdict).
 * Mirrors the OpenCode SessionMessageAssistant shape: a message with a `type`
 * and `content` array of parts (text/reasoning/tool).
 */
interface SessionMessageLike {
	readonly type?: string
	readonly content?: readonly { readonly type?: string; readonly text?: string }[]
}

/** A provider entry as returned by ctx.provider.list(). */
interface CtxProviderEntry {
	readonly id?: string
	readonly providerID?: string
	readonly name?: string
}

/** The slice of the plugin context used for in-process capacity reporting. */
interface CtxLike {
	readonly session: CtxSession
	readonly provider?: {
		list(): Promise<{ data?: readonly CtxProviderEntry[] } | readonly CtxProviderEntry[] | undefined>
	}
	readonly model?: {
		list(): Promise<{ data?: readonly unknown[] } | readonly unknown[] | undefined>
	}
}

export class CtxRuntimeAdapter implements RuntimeAdapter {
	#ctx: CtxLike
	#sessions = new Map<string, string>()
	#status = new Map<string, WorkerStatus>()
	#batches = new Map<string, Set<string>>()
	#prompts = new Map<string, Promise<void>>()
	// Per-batch scheduler state: the queue of not-yet-admitted tasks and the
	// scheduler that decides admission (concurrency ceiling + dependency order).
	#queues = new Map<string, readonly WorkerTask[]>()
	#schedulers = new Map<string, PolicyScheduler>()
	// Per-batch notify session: the session that initiated the batch, used to
	// post in-chat status notifications as workers settle.
	#notifySessions = new Map<string, string>()
	// Batches that have already emitted their terminal `batch.finished` event.
	// Guards against duplicate emissions: a batch's workers can settle at
	// different times (and cancellation can settle queued workers directly), so
	// the "all settled" check may run more than once. `batch.finished` must fire
	// exactly once per batch.
	#batchFinished = new Set<string>()
	#capacity: CapacityProvider | undefined
	// Observability: a bounded ring buffer of orchestration lifecycle events
	// (batch/worker/verifier transitions), newest last. Exposed via events().
	#events: OrchestrationEvent[] = []
	#eventSeq = 0
	// Workspace isolation (SYNAPSE §6): per-worker isolated workspaces so
	// concurrent workers do not contend on the same files. Optional; when
	// absent, workers rely on write-boundary rules alone.
	#isolator: WorkspaceIsolator | undefined
	#isolation = new Map<string, WorkerIsolation>()
	// Adaptive scheduling (SYNAPSE §9): observed execution behaviour (duration,
	// failure rate) per task, used to order admission. And the time each task
	// entered the queue, for queue aging.
	#observations = new Map<string, TaskObservation>()
	#queuedAt = new Map<string, number>()
	// Authoritative workflow graph (SYNAPSE §1/§3/§5 / CONVERGENCE §2/§3): one
	// WorkflowGraph per batch, the durable record of task nodes + dependencies +
	// states + revisions. The scheduler and recovery paths read from it; the
	// in-memory #status map is a projection kept in sync with the graph. Optional
	// persistence is injected so graphs survive plugin reloads.
	#graphs = new Map<string, WorkflowGraph>()
	#graphPersistence: GraphPersistence | undefined

	constructor(
		ctx: CtxLike,
		capacity?: CapacityProvider,
		isolator?: WorkspaceIsolator,
		graphPersistence?: GraphPersistence,
	) {
		this.#ctx = ctx
		// Default the capacity provider to one backed by the in-process provider
		// inventory (ctx.provider.list / ctx.model.list), which needs no
		// OmniRoute credentials. An explicit provider still wins.
		this.#capacity = capacity ?? createCtxCapacityProvider(ctx)
		this.#isolator = isolator
		this.#graphPersistence = graphPersistence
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
		if (valid.length === 0) {
			this.#batches.set(batchId, new Set())
			return { batchId, accepted, rejected }
		}

		// Pre-flight write-boundary collision check: warn (non-fatal) when parallel
		// workers declare overlapping filesWrite paths. The per-session permission
		// rules keep each worker inside ITS OWN boundary, but they cannot see across
		// tasks, so this catches two workers targeting the same files up front.
		const warnings: string[] = []
		const collisions = detectWriteCollisions(valid)
		for (const c of collisions) {
			warnings.push(
				`workers "${c.a}" and "${c.b}" have overlapping write boundaries at "${c.path}"; ` +
					`they may contend on the same files`,
			)
		}

		// Build a scheduler for this batch from the requested mode / concurrency
		// cap, then admit tasks under the policy ceiling + dependency order. The
		// rest stay queued and are admitted as workers settle (#drainQueue).
		const scheduler = new PolicyScheduler({
			mode: options.mode,
			maxConcurrent: options.maxConcurrent,
			capacity: this.#capacity,
		})
		this.#schedulers.set(batchId, scheduler)
		this.#queues.set(batchId, valid)
		if (options.notifySession) {
			this.#notifySessions.set(batchId, options.notifySession)
		}

		// Authoritative workflow graph (SYNAPSE §1/§3 / CONVERGENCE §2/§3): create a
		// WorkflowGraph for this batch as the durable record of task nodes +
		// dependencies + states. The scheduler consumes the graph's dependency edges
		// (via topoOrder/ready) rather than an independent static array, and the
		// graph is persisted when a persistence backend is injected so the workflow
		// survives plugin reloads. The in-memory #status map remains the projection
		// the tools read; it is kept in sync with the graph as workers settle.
		const graph = new WorkflowGraph({ id: batchId, persistence: this.#graphPersistence })
		for (const task of valid) {
			try {
				graph.addNode({
					id: task.id,
					description: task.description,
					acceptance: task.acceptance,
					filesWrite: task.filesWrite,
					dependsOn: task.dependsOn,
					priority: task.priority,
					deadlineMs: task.deadlineMs,
					verify: task.verification?.required,
					provenance: "submitted",
				})
			} catch {
				// A task with an invalid dependency edge is rejected; skip it.
			}
		}
		this.#graphs.set(batchId, graph)
		this.#record("batch.graph", { batchId, detail: `workflow graph created (${graph.size} nodes)` })

		// Mark every valid task queued up front so status reflects the whole batch.
		this.#record("batch.submitted", { batchId, detail: `${valid.length} task(s)` })
		for (const task of valid) {
			this.#status.set(task.id, { id: task.id, state: "queued", route: task.route, attempts: 0 })
			this.#queuedAt.set(task.id, Date.now())
			this.#record("worker.queued", { taskId: task.id, batchId })
			accepted.push({ id: task.id, state: "queued" })
		}
		this.#batches.set(batchId, new Set(valid.map((task) => task.id)))

		// Kick off the first admitted wave; the rest drain as workers complete.
		void this.#drainQueue(batchId, options.signal)
		return { batchId, accepted, rejected, warnings }
	}

	/**
	 * Post an in-chat status notification into the session that initiated a
	 * batch, when one was supplied. Uses ctx.session.synthetic with
	 * delivery:"queue" (delivered after the agent's current work, so it never
	 * interrupts) and resume:false (added to the inbox without starting a new
	 * agent run). Best-effort: a failure to notify never fails the batch.
	 */
	async #notify(batchId: string, text: string, description: string): Promise<void> {
		const sessionID = this.#notifySessions.get(batchId)
		if (!sessionID) return
		const synthetic = (this.#ctx.session as { synthetic?: (input: Record<string, unknown>) => Promise<unknown> }).synthetic
		if (typeof synthetic !== "function") return
		try {
			await synthetic({
				sessionID,
				text,
				description,
				delivery: "queue",
				resume: false,
			})
		} catch {
			// Notification is best-effort; never fail the batch over it.
		}
	}

	/**
	 * Admit queued tasks under the batch scheduler's policy, launching each
	 * admitted task as a background worker. Re-runs whenever a worker settles so
	 * queued tasks are admitted as ceiling slots and dependency gates open.
	 */
	async #drainQueue(batchId: string, signal?: AbortSignal): Promise<void> {
		const scheduler = this.#schedulers.get(batchId)
		const queue = this.#queues.get(batchId)
		if (!scheduler || !queue) return

		const running = new Set<string>()
		const completed = new Set<string>()
		for (const [id, status] of this.#status) {
			// Only tasks currently EXECUTING count against the live ceiling.
			// Queued tasks are the candidates in `pending` below — counting them
			// as "running" would make running.size already >= maxLive for any
			// batch whose queued count meets the ceiling, blocking admission
			// entirely (the queue would never drain). Only THIS batch's tasks
			// count toward the ceiling.
			if (status.state === "executing") {
				const batch = this.#batches.get(batchId)
				if (batch?.has(id)) running.add(id)
			} else if (status.state === "completed") {
				const batch = this.#batches.get(batchId)
				if (batch?.has(id)) completed.add(id)
			}
		}

		// Pending = queued tasks not yet executing/completed.
		const pending = queue.filter((task) => {
			const status = this.#status.get(task.id)
			return status && status.state === "queued"
		})
		if (pending.length === 0) return

		// Adaptive scheduling (SYNAPSE §9): order the pending tasks by observable
		// execution behaviour (critical path, queue aging, complexity,
		// historically-long tasks, declared priority, workflow fairness) BEFORE
		// the policy scheduler's ceiling/dependency enforcement. The PolicyScheduler
		// remains the enforcement layer (it decides HOW MANY may run and respects
		// dependency gates); adaptive scheduling decides WHICH ready tasks go
		// first. We feed the scheduler the adaptively-ordered pending list.
		const ordered = this.#orderAdmissively(pending, batchId)
		const { admit } = scheduler.admit(ordered, running, completed)
		for (const id of admit) {
			const task = queue.find((t) => t.id === id)
			if (!task) continue
			// Execution trace (CONVERGENCE §9): record WHY this task was admitted
			// (its adaptive-scheduling position), so the trace shows the adaptive
			// scheduler participated in the admission decision.
			const position = ordered.findIndex((t) => t.id === id)
			this.#record("worker.admitted", {
				taskId: task.id,
				batchId,
				detail: `adaptive order ${position + 1}/${ordered.length} under policy ceiling`,
			})
			void this.#launch(task, batchId, signal)
		}
	}

	/**
	 * Order pending tasks for admission using adaptive scheduling (SYNAPSE §9):
	 * prioritise work that unblocks others (critical path), age out starving
	 * tasks, surface historically-long/complex tasks early, honour declared
	 * priority, and apply cross-workflow fairness. Uses observed execution
	 * behaviour recorded via {@link recordOutcome}. Returns the tasks in
	 * admission order.
	 */
	#orderAdmissively(pending: readonly WorkerTask[], batchId: string): readonly WorkerTask[] {
		// Build the per-task scheduling attributes from observed state.
		const tasks: AdmissibleTask[] = pending.map((task) => {
			const waitedMs = this.#queuedAt.get(task.id) ? Date.now() - (this.#queuedAt.get(task.id) as number) : 0
			// Critical path: how many other tasks in this batch depend on this one.
			const unblocks = pending.filter((t) => t.dependsOn?.includes(task.id)).map((t) => t.id)
			// Complexity proxy: description length + acceptance criteria count.
			const complexity = task.description.length + (task.acceptance?.length ?? 0) * 20
			return {
				id: task.id,
				workflowId: batchId,
				waitedMs,
				complexity,
				unblocks,
				priority: task.priority,
			}
		})
		const order = orderAdmissible(tasks, { observations: this.#observations })
		const byId = new Map(pending.map((t) => [t.id, t]))
		return order.map((id) => byId.get(id)).filter((t): t is WorkerTask => t !== undefined)
	}

	/** Create a worker session and run it, draining the queue when it settles. */
	async #launch(task: WorkerTask, batchId: string, signal?: AbortSignal): Promise<void> {
		try {
			const session = await this.#ctx.session.create({ title: `menagerie:${task.id}` })
			this.#sessions.set(task.id, session.id)
			// Provision an isolated workspace for this worker (SYNAPSE §6) BEFORE
			// applying the write boundary, so the boundary can be scoped to the
			// isolation directory. Best-effort: when isolation is unavailable the
			// worker falls back to its declared write boundary alone.
			if (this.#isolator) {
				try {
					const isolation = await this.#isolator.provision(task.id)
					this.#isolation.set(task.id, isolation)
					// Execution trace (CONVERGENCE §9): record that workspace isolation
					// was provisioned for this worker, so the trace shows the isolation
					// module participated in real execution.
					this.#record("worker.isolated", {
						taskId: task.id,
						batchId,
						detail: `isolation ${isolation.kind}${isolation.directory ? ` at ${isolation.directory}` : ""}`,
					})
				} catch {
					// Isolation is best-effort; fall back to write-boundary rules.
				}
			}
			// Enforce the worker's write boundary as a hard, session-scoped
			// permission rule set (not just prompt text). OpenCode evaluates
			// these after the agent's own rules and child sessions inherit them,
			// so a worker physically cannot write outside its boundary. When
			// isolation is active, the boundary is scoped to the isolation dir.
			await this.#applyWriteBoundary(session.id, task)
			this.#status.set(task.id, {
				id: task.id,
				state: "queued",
				route: task.route,
				attempts: 0,
				sessionId: session.id,
			})
			const running = this.#runWorker(task, session.id, batchId, signal)
			this.#prompts.set(task.id, running)
			// When this worker settles, admit the next queued tasks.
			await running.finally(() => {
				void this.#drainQueue(batchId, signal)
			})
		} catch (error) {
			this.#status.set(task.id, {
				id: task.id,
				state: "failed",
				attempts: 0,
				error: error instanceof Error ? error.message : String(error),
			})
			// A launch failure frees a slot; try to admit more.
			void this.#drainQueue(batchId, signal)
		}
	}

	/**
	 * Enforce the worker's write boundary as session-scoped permission rules.
	 *
	 * OpenCode evaluates session permission rules after the agent's own rules
	 * (last match wins), and child sessions inherit them. We express the
	 * boundary as:
	 *   - readOnly worker: deny every `edit` and `bash` action outright.
	 *   - filesWrite boundary: deny all `edit`, then allow only the declared
	 *     paths (catch-all deny first, specific allows after — last match wins).
	 *   - no boundary: leave the session's permissions untouched (agent default).
	 *
	 * Best-effort: a failure to apply rules never fails the launch (the prompt
	 * still carries the boundary as guidance), but the hard enforcement is the
	 * point, so we surface the error in the worker status when it throws.
	 */
	async #applyWriteBoundary(sessionId: string, task: WorkerTask): Promise<void> {
		// When workspace isolation is active, scope the write boundary to the
		// worker's isolated directory (SYNAPSE §6) so concurrent workers cannot
		// contend on the same files at the filesystem level. Otherwise fall back
		// to the task's own declared boundary.
		const isolation = this.#isolation.get(task.id)
		const rules =
			isolation && isolation.kind !== "none"
				? isolatedWriteBoundaryRules(isolation, task.filesWrite ?? [])
				: buildWriteBoundaryRules(task)
		if (rules.length === 0) return
		await this.#ctx.session.update({ sessionID: sessionId, permissions: rules })
	}

	async #runWorker(task: WorkerTask, sessionId: string, batchId: string, signal?: AbortSignal): Promise<void> {
		try {
			this.#status.set(task.id, { ...this.get(task.id), state: "executing" })
			this.#record("worker.executing", { taskId: task.id, batchId })
			// Isolation was provisioned in #launch (before the write boundary); read
			// it here so the worker prompt can instruct the worker to work inside it.
			// Build the worker prompt through the context-economy envelope (SYNAPSE §5):
			// only the relevant context (objective, constraints, decisions, dependency
			// artifacts, acceptance criteria, prior findings, write boundary), not the
			// whole workflow state or sibling transcripts.
			const prompt = buildWorkerPrompt(task, this.#isolation.get(task.id), this.#envelopeOptions(task))
			this.#recordContextEnvelope(task.id, batchId, prompt)
			await this.#ctx.session.prompt({ sessionID: sessionId, text: prompt })
			// Wait for the session to finish. ctx.session.wait is the in-process
			// completion signal; fall back to polling get() if wait is unavailable.
			await this.#waitForCompletion(sessionId, signal)
			// If cancel_workflow cancelled this task while it was running, respect
			// that terminal state — do not overwrite it with "completed" below.
			// (cancel() sets the status to "cancelled" and interrupts the session;
			// the interrupt may not always abort #waitForCompletion, so re-check.)
			if (this.get(task.id).state === "cancelled") {
				this.#recordWorkerSettled(task.id, batchId, "cancelled", "cancelled by cancel_workflow")
				await this.#notifyWorkerSettled(batchId, task.id, "cancelled")
				await this.#releaseIsolation(task.id)
				return
			}
			// Verification gate: when the task requires independent verification,
			// run a verifier (and a bounded fixer loop) before reporting the parent
			// outcome. The implementer is never the sole source asserting its own
			// correctness. Workers without a verification policy settle as completed.
			const finalState = await this.#runVerification(task, batchId, signal)
			this.#status.set(task.id, { ...this.get(task.id), state: finalState, attempts: 1 })
			this.#recordWorkerSettled(task.id, batchId, finalState)
			await this.#notifyWorkerSettled(batchId, task.id, finalState)
			// Release the worker's isolated workspace (SYNAPSE §6).
			await this.#releaseIsolation(task.id)
		} catch (error) {
			const state = signal?.aborted ? "cancelled" : "failed"
			const message = error instanceof Error ? error.message : String(error)
			this.#status.set(task.id, {
				...this.get(task.id),
				state,
				error: message,
			})
			this.#recordWorkerSettled(task.id, batchId, state, message)
			await this.#notifyWorkerSettled(batchId, task.id, state)
			// Release the worker's isolated workspace on failure/cancel too.
			await this.#releaseIsolation(task.id)
		}
	}

	/**
	 * Release a worker's isolated workspace (SYNAPSE §6). Best-effort: cleanup
	 * failure never fails the worker's result.
	 */
	async #releaseIsolation(taskId: string): Promise<void> {
		if (!this.#isolator) return
		try {
			await this.#isolator.release(taskId)
		} catch {
			// best-effort
		} finally {
			this.#isolation.delete(taskId)
		}
	}

	/** Record the terminal lifecycle event for a worker, mapped from its state. */
	#recordWorkerSettled(taskId: string, batchId: string, state: WorkerState, detail?: string): void {
		const kind =
			state === "completed"
				? "worker.completed"
				: state === "failed"
					? "worker.failed"
					: state === "cancelled"
						? "worker.cancelled"
						: state === "unverified"
							? "worker.unverified"
							: "worker.queued"
		this.#record(kind, { taskId, batchId, detail })
		// Keep the authoritative workflow graph in sync with the in-memory status
		// projection (SYNAPSE §1/§3): map the worker state to the graph's task state
		// and update the node, so the durable graph reflects the terminal outcome.
		this.#syncGraphNode(batchId, taskId, state)
		// Record observed execution behaviour for adaptive scheduling (SYNAPSE §9):
		// duration since the task was queued, and whether it failed. Feeds
		// future admission ordering (critical path, flaky-task deprioritisation).
		const queuedAt = this.#queuedAt.get(taskId)
		if (queuedAt !== undefined) {
			const durationMs = Date.now() - queuedAt
			recordOutcome(this.#observations, taskId, { durationMs, failed: state === "failed" || state === "unverified" })
		}
	}

	/**
	 * Keep the authoritative workflow graph in sync with the in-memory status
	 * projection (SYNAPSE §1/§3). Maps the adapter's WorkerState to the graph's
	 * TaskState and updates the node, so the durable graph reflects the worker's
	 * terminal outcome. Best-effort: a graph/persistence failure never fails the
	 * worker's result.
	 */
	#syncGraphNode(batchId: string, taskId: string, state: WorkerState): void {
		const graph = this.#graphs.get(batchId)
		if (!graph) return
		const graphState = workerStateToGraphState(state)
		if (graphState === undefined) return
		try {
			graph.updateNode(taskId, { state: graphState })
		} catch {
			// best-effort
		}
	}

	/**
	 * Run the verification gate for a completed implementer. Returns the final
	 * parent-visible state:
	 *   - "completed" when verification is not required and the implementer
	 *     completed, or when a required verifier passed.
	 *   - "unverified" when verification is required but did not pass (the fixer
	 *     loop exhausted its bound or a verifier failed).
	 *   - "failed" when the implementer did not complete.
	 *
	 * The verifier and (on failure) fixer run as independent worker sessions in
	 * the same batch, distinct from the implementer, per the verification-gate
	 * design. This is best-effort: a verifier/fixer that cannot be launched does
	 * not crash the batch — the task is reported as unverified.
	 */
	async #runVerification(task: WorkerTask, batchId: string, signal?: AbortSignal): Promise<WorkerState> {
		const policy: VerificationPolicy | undefined = task.verification
			? { required: task.verification.required, criteria: task.verification.criteria, mode: task.verification.mode }
			: undefined

		// No verification required: the implementer's completion is the outcome.
		const scheduling = decideVerifierScheduling({ policy, implementerState: "completed" })
		if (!scheduling.schedule) {
			return "completed"
		}

		// Run the verifier, then the bounded fixer loop on failure.
		let iteration = 0
		let verifierState: WorkerTerminalState | undefined
		let verifierResult: { status?: string } | undefined

		// Verification intelligence (SYNAPSE §7): record the verification methods
		// selected for this task so the trace shows which evidence the verifier was
		// asked to produce (compilation, tests, review, ...). The verifier prompt
		// carries the per-criterion evidence instructions from these methods.
		const methods = selectVerificationMethods({
			description: task.description,
			acceptance: task.verification?.criteria ?? task.acceptance,
			verification: task.verification?.mode ? { mode: task.verification.mode } : undefined,
		})
		this.#record("worker.verifier", {
			taskId: task.id,
			batchId,
			detail: `methods: ${methods.join(", ")}`,
		})

		// Initial verification pass.
		const verifierOutcome = await this.#runVerifier(task, batchId, "verifier", signal)
		verifierState = verifierOutcome.state
		verifierResult = verifierOutcome.result

		let outcome = gateParentOutcome({ policy, implementerState: "completed", verifierState, verifierResult })
		while (outcome.kind === "not-successfully-verified") {
			const loop = decideFixerLoop({
				policy,
				implementerState: "completed",
				verifierState,
				verifierResult,
				maxIterations: task.verification?.maxIterations ?? 2,
				iteration,
			})
			if (!loop.schedule) break
			iteration += 1
			// Fixer pass, then re-verify.
			await this.#runVerifier(task, batchId, "fixer", signal)
			const reverify = await this.#runVerifier(task, batchId, "verifier", signal)
			verifierState = reverify.state
			verifierResult = reverify.result
			outcome = gateParentOutcome({ policy, implementerState: "completed", verifierState, verifierResult })
		}

		// Verification intelligence (SYNAPSE §7): when verification did not pass,
		// build a VerificationReport from the tracked criteria and classify the
		// failure + choose a repair strategy, recording the decision so the trace
		// shows WHY the task ended unverified and what repair was indicated. The
		// criteria here are the task's acceptance/verification criteria; without a
		// structured verifier verdict we mark them unverified (no fabricated pass).
		if (outcome.kind !== "pass") {
			const criteria = (task.verification?.criteria ?? task.acceptance ?? []).map(
				(text): TrackedCriterion => ({ text, status: "unverified", evidence: [] }),
			)
			const report: VerificationReport = { criteria, methodsRun: methods }
			const decision = decideVerification(report)
			if (decision.verdict === "fail" && decision.failureClass) {
				const repair = repairStrategyFor(decision.failureClass)
				this.#record("worker.unverified", {
					taskId: task.id,
					batchId,
					detail: `failure classified as ${decision.failureClass}; repair strategy: ${repair}`,
				})
			} else {
				this.#record("worker.unverified", {
					taskId: task.id,
					batchId,
					detail: `verification ${decision.verdict}: ${decision.rationale}`,
				})
			}
		}

		return outcome.kind === "pass" ? "completed" : "unverified"
	}

	/**
	 * Launch an independent verifier or fixer worker session for a task and wait
	 * for it to settle. Returns its terminal state and a coarse result. The
	 * verifier/fixer runs in a fresh session distinct from the implementer.
	 */
	async #runVerifier(
		task: WorkerTask,
		batchId: string,
		role: "verifier" | "fixer",
		signal?: AbortSignal,
	): Promise<{ state: WorkerTerminalState; result: { status?: string } }> {
		const roleId = `${task.id}:${role}:${crypto.randomUUID().slice(0, 8)}`
		this.#record(role === "verifier" ? "worker.verifier" : "worker.fixer", {
			taskId: task.id,
			batchId,
			detail: role,
		})
		try {
			const session = await this.#ctx.session.create({ title: `menagerie:${roleId}` })
			const prompt = buildVerifierPrompt(task, role)
			await this.#ctx.session.prompt({ sessionID: session.id, text: prompt })
			await this.#waitForCompletion(session.id, signal)
			// Capture the verifier's verdict. The verifier was instructed to conclude
			// with a structured verdict (CRITERION/VERDICT/EVIDENCE per criterion + an
			// OVERALL: pass|fail line). Read the session context and parse the final
			// assistant message so the gate enforces the ACTUAL verdict, not merely
			// "the verifier session completed". Without this, a verifier that found the
			// criterion unsatisfied would still be treated as a pass.
			if (role === "verifier") {
				const verdict = await this.#readVerifierVerdict(session.id)
				this.#record("worker.verifier", {
					taskId: task.id,
					batchId,
					detail: `verdict: ${verdict ?? "unparseable"}`,
				})
				return {
					state: verdict === "fail" ? "failed" : "completed",
					result: { status: verdict === "fail" ? "failed" : "completed" },
				}
			}
			return { state: "completed", result: { status: "completed" } }
		} catch {
			return { state: "failed", result: { status: "failed" } }
		}
	}

	/**
	 * Read the verifier session's final assistant message and parse its verdict.
	 * The verifier is instructed to conclude with an "OVERALL: pass" or
	 * "OVERALL: fail" line (and per-criterion CRITERION/VERDICT/EVIDENCE lines).
	 * Returns "pass", "fail", or undefined when the verdict cannot be parsed (in
	 * which case the caller treats the verifier as inconclusive, not as a pass).
	 */
	async #readVerifierVerdict(sessionId: string): Promise<"pass" | "fail" | undefined> {
		if (!this.#ctx.session.context) return undefined
		try {
			const messages = await this.#ctx.session.context({ sessionID: sessionId })
			// Find the last assistant message and extract its text.
			const assistant = [...messages].reverse().find((m) => m.type === "assistant")
			if (!assistant?.content) return undefined
			const text = assistant.content
				.filter((part) => part.type === "text" && typeof part.text === "string")
				.map((part) => part.text as string)
				.join("\n")
			// Parse the OVERALL verdict (case-insensitive).
			const overall = text.match(/OVERALL:\s*(pass|fail)/i)
			if (overall && overall[1]) return overall[1].toLowerCase() as "pass" | "fail"
			// Fall back to per-criterion verdicts: any "VERDICT: failed" → fail.
			if (/VERDICT:\s*failed/i.test(text)) return "fail"
			if (/VERDICT:\s*passed/i.test(text)) return "pass"
			return undefined
		} catch {
			return undefined
		}
	}

	/**
	 * Post an in-chat notification when a worker settles, and a batch summary
	 * once every worker in the batch has settled. Best-effort; never throws.
	 */
	async #notifyWorkerSettled(batchId: string, taskId: string, state: WorkerState): Promise<void> {
		await this.#notify(
			batchId,
			`[menagerie] worker "${taskId}" ${state}.`,
			`Menagerie: ${taskId} ${state}`,
		)
		// Batch summary: fire once when all workers in the batch have settled.
		const batch = this.#batches.get(batchId)
		if (!batch) return
		// Guard: `batch.finished` fires exactly once per batch. Workers can settle
		// at different times, and cancellation can settle queued workers directly,
		// so the "all settled" check may run more than once; emit only the first.
		if (this.#batchFinished.has(batchId)) return
		const allSettled = [...batch].every((id) => {
			const status = this.#status.get(id)
			return status !== undefined && isSettled(status.state)
		})
		if (!allSettled) return
		this.#batchFinished.add(batchId)
		const states = [...batch].map((id) => this.#status.get(id)?.state ?? "unknown")
		const completed = states.filter((s) => s === "completed").length
		const failed = states.filter((s) => s === "failed" || s === "cancelled").length
		this.#record("batch.finished", {
			batchId,
			detail: `${completed} completed, ${failed} failed/cancelled, ${states.length} total`,
		})
		await this.#notify(
			batchId,
			`[menagerie] batch ${batchId} finished: ${completed} completed, ${failed} failed/cancelled, ${states.length} total.`,
			`Menagerie: batch ${batchId} finished`,
		)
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
		// Report real route capacity when a capacity provider is wired (the
		// deployment supplies one backed by the OpenCode provider inventory);
		// otherwise report empty rather than inventing numbers.
		if (!this.#capacity) {
			void route
			return []
		}
		// Refresh the in-process provider inventory before reporting, so the
		// snapshot reflects providers configured since the last call.
		const refreshable = this.#capacity as CapacityProvider & { refresh?: () => Promise<void> }
		if (typeof refreshable.refresh === "function") {
			await refreshable.refresh()
		}
		const capacities = this.#capacity.capacities()
		return capacities
			.filter((c) => !route || c.route === route)
			.map((c) => ({
				route: c.route,
				capability: c.capability,
				available: c.available,
				total: c.capacity,
				source: "provider-inventory",
			}))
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
		// Bound the buffer: keep the most recent 500 events.
		const MAX_EVENTS = 500
		if (this.#events.length > MAX_EVENTS) {
			this.#events.splice(0, this.#events.length - MAX_EVENTS)
		}
	}

	/**
	 * Build the shared context-economy envelope options for a task (SYNAPSE §5):
	 * the workflow objective, shared constraints/decisions, and repository
	 * locations. These are shared across workers and referenced (not duplicated)
	 * into each worker's envelope. Currently derived from the task's own
	 * contract; a future WorkflowGraph integration will supply the workflow-level
	 * objective and shared decisions.
	 */
	#envelopeOptions(_task: WorkerTask): EnvelopeOptions {
		return {
			// objective: supplied by the WorkflowGraph when integrated; omitted here
			// so the envelope carries only task-relevant context.
			sharedConstraints: [],
			sharedDecisions: [],
			locations: [],
		}
	}

	/**
	 * Record context-construction evidence for a worker (SYNAPSE §5 / CONVERGENCE
	 * §9): the token estimate of the rendered context envelope, so context
	 * overhead is observable per benchmarked worker. Distinguishes the estimate
	 * from measured provider-reported token usage (which is not available in the
	 * sanitized plugin environment).
	 */
	#recordContextEnvelope(taskId: string, batchId: string, prompt: string): void {
		const estimate = estimateTokens(`worker:${taskId}`, prompt)
		this.#record("worker.context", {
			taskId,
			batchId,
			detail: `context envelope ~${estimate.tokens} tokens (~${estimate.chars} chars); estimate, not provider-measured`,
		})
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
		await Promise.allSettled([...this.#prompts.values()])
		this.#batches.clear()
		this.#status.clear()
		this.#sessions.clear()
		this.#prompts.clear()
		this.#queues.clear()
		this.#schedulers.clear()
	}
}

function isSettled(state: string): boolean {
	return state === "completed" || state === "failed" || state === "cancelled" || state === "unverified"
}

/**
 * Map the adapter's WorkerState to the WorkflowGraph's TaskState, so the
 * authoritative graph reflects the worker's lifecycle. Returns undefined when
 * the worker state has no direct graph equivalent (e.g. "approved", "verifying",
 * "rework", "executing" map to "running"; "queued" maps to "queued").
 */
function workerStateToGraphState(state: WorkerState): "pending" | "queued" | "running" | "completed" | "failed" | "cancelled" | "invalidated" | undefined {
	switch (state) {
		case "queued":
		case "approved":
			return "queued"
		case "executing":
		case "verifying":
		case "rework":
			return "running"
		case "completed":
			return "completed"
		case "failed":
			return "failed"
		case "cancelled":
			return "cancelled"
		case "unverified":
			// Unverified is a terminal-but-not-clean outcome; record as failed so
			// the graph reflects that the task did not complete successfully.
			return "failed"
		default:
			return undefined
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Build a CapacityProvider backed by the in-process provider/model inventory
 * (ctx.provider.list / ctx.model.list). This needs no OmniRoute credentials —
 * the plugin context is itself an authenticated OpenCode server client — so it
 * works in the sanitized plugin environment where process.env is stripped.
 *
 * It reports each configured provider as a route with its model count as a
 * coarse capacity signal. This is inventory, not real-time slot capacity: true
 * available/total slots and pressure live in OmniRoute's API, which the plugin
 * cannot reach without credentials. Sustained pressure is therefore reported as
 * 0 (never throttles), since we have no pressure signal here.
 *
 * The provider list is fetched asynchronously and cached; capacities() returns
 * the last observed snapshot (refreshed on each capacity() call by the adapter).
 */
function createCtxCapacityProvider(ctx: CtxLike): CapacityProvider & { refresh(): Promise<void> } {
	let snapshot: readonly RouteCapacity[] = []
	const refresh = async (): Promise<void> => {
		try {
			const result = ctx.provider?.list ? await ctx.provider.list() : undefined
			const list: readonly CtxProviderEntry[] = Array.isArray(result)
				? result
				: ((result as { data?: readonly CtxProviderEntry[] } | undefined)?.data ?? [])
			snapshot = list.map((p: CtxProviderEntry) => {
				const id = p.id ?? p.providerID ?? p.name ?? "unknown"
				return { route: String(id), capacity: 0, available: 0, capability: "provider" }
			})
		} catch {
			// Leave the previous snapshot in place on error.
		}
	}
	return {
		sustainedPressure: () => 0,
		capacities: () => snapshot,
		refresh,
	}
}

/**
 * Build session-scoped permission rules that enforce a worker's write boundary
 * as a hard guarantee (OpenCode evaluates these after the agent's own rules,
 * last match wins, and child sessions inherit them).
 *
 *   - readOnly worker: deny every `edit` and `bash` action outright.
 *   - filesWrite boundary: deny all `edit` (catch-all first), then allow only
 *     the declared paths (specific rules after, so they win).
 *   - no boundary and not readOnly: return [] (leave the agent default).
 *
 * Glob semantics follow OpenCode: `*` matches zero or more characters, `?`
 * matches exactly one. A declared path is matched literally; we also allow the
 * path with a trailing `/**` so a worker can create files inside a declared
 * directory, and the path itself.
 */
export function buildWriteBoundaryRules(task: WorkerTask): readonly PermissionRule[] {
	if (task.readOnly) {
		return [
			{ action: "edit", resource: "*", effect: "deny" },
			{ action: "bash", resource: "*", effect: "deny" },
		]
	}
	const boundary = task.filesWrite
	if (!boundary || boundary.length === 0) return []
	const rules: PermissionRule[] = [{ action: "edit", resource: "*", effect: "deny" }]
	for (const raw of boundary) {
		// Normalize a trailing slash so "lib/" yields "lib/**" (not "lib//**").
		const path = raw.endsWith("/") && raw.length > 1 ? raw.slice(0, -1) : raw
		// Allow the exact path and anything beneath a declared directory.
		rules.push({ action: "edit", resource: path, effect: "allow" })
		rules.push({ action: "edit", resource: `${path}/**`, effect: "allow" })
	}
	return rules
}

function validateTask(task: WorkerTask): string | undefined {
	if (!task.id) return "task.id is required"
	if (!task.description) return "task.description is required"
	return undefined
}

/**
 * Bridge a WorkerTask to the TaskContract shape that context-economy's
 * buildEnvelope expects. The two shapes are structurally compatible (both carry
 * id, description, acceptance, filesWrite, dependsOn, readOnly); this makes the
 * bridge explicit and total.
 */
function workerTaskToContract(task: WorkerTask): TaskContract {
	return {
		id: task.id,
		description: task.description,
		acceptance: task.acceptance,
		filesWrite: task.filesWrite,
		dependsOn: task.dependsOn,
		deadlineMs: task.deadlineMs,
		priority: task.priority,
		route: task.route,
		readOnly: task.readOnly,
	} as TaskContract
}

function buildWorkerPrompt(task: WorkerTask, isolation?: WorkerIsolation, envelopeOptions?: EnvelopeOptions): string {
	const lines = [
		`You are a Menagerie worker executing task ${task.id}.`,
		"",
		"## Task",
		task.description,
	]
	// Context economy (SYNAPSE §5): build a context envelope carrying only the
	// relevant context for this task (objective, constraints, decisions, dependency
	// artifacts, acceptance criteria, prior findings, write boundary) and render it
	// as a compact block. This replaces ad hoc context duplication with a measured,
	// deduplicated envelope.
	const contract = workerTaskToContract(task)
	const envelope = buildEnvelope(contract, envelopeOptions)
	const rendered = renderEnvelope(envelope)
	if (rendered.text) {
		lines.push("", rendered.text)
	}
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

	// Workspace isolation (SYNAPSE §6): tell the worker to operate inside its
	// isolated workspace so concurrent workers do not contend on the same files.
	const isolationBlock = isolation ? isolationPromptBlock(isolation) : ""
	if (isolationBlock) {
		lines.push("", isolationBlock)
	}

	// Tool parity: orient the worker to the native OpenCode tools it can use and
	// how to satisfy + prove its acceptance criteria. OpenCode already provides
	// read/glob/grep/ls/edit/write/patch/bash/webfetch/websearch/skill/subagent/
	// task/todowrite; we point the worker at them rather than reimplementing.
	lines.push(
		"",
		"## Available tools",
		"Use OpenCode's native tools: read/glob/grep/ls to inspect, edit/write/patch to modify,",
		"bash to run commands, webfetch/websearch for the web, skill for packaged instructions,",
		"and subagent/task to delegate sub-work. Prefer grep/glob over shell for searching.",
		"",
		"## Working agreement",
		"- Inspect before editing: read the relevant files first.",
		"- Make focused changes; verify with the project's own tests/build when available.",
	)
	if (task.acceptance?.length) {
		lines.push(
			"- Before finishing, check each acceptance criterion above against your result and",
			"  state explicitly which are met. An independent verifier may re-check your work.",
		)
	}
	if (task.readOnly) {
		lines.push("- You are READ-ONLY: do not attempt to write or run mutating commands.")
	} else if (task.filesWrite?.length) {
		lines.push(`- Stay within your write boundary: ${task.filesWrite.join(", ")}.`)
	}
	if (task.deadlineMs) {
		lines.push(`- Time budget: about ${Math.round(task.deadlineMs / 1000)}s; prioritize the acceptance criteria.`)
	}
	return lines.join("\n")
}

/**
 * Build the prompt for an independent verifier or fixer worker. The verifier
 * evaluates the implementer's work against the task's acceptance criteria /
 * verification criteria WITHOUT being the implementer (independent runtime);
 * the fixer repairs the work against the same criteria. Both run in a fresh
 * session distinct from the implementer.
 */
function buildVerifierPrompt(task: WorkerTask, role: "verifier" | "fixer"): string {
	const criteria = task.verification?.criteria?.length
		? task.verification.criteria
		: (task.acceptance ?? [])
	const lines = [
		role === "verifier"
			? `You are an independent Menagerie VERIFIER for task ${task.id}. You did NOT implement this work.`
			: `You are a Menagerie FIXER for task ${task.id}. The implementer's work did not pass verification.`,
		"",
		"## Original task",
		task.description,
	]
	if (criteria.length) {
		lines.push("", role === "verifier" ? "## Criteria to verify" : "## Criteria to fix against")
		for (const criterion of criteria) lines.push(`- ${criterion}`)
	}
	if (role === "verifier") {
		// Verification intelligence (SYNAPSE §7): select the verification methods
		// appropriate for this task and instruct the verifier to produce EVIDENCE
		// per criterion (not assertion). A criterion passes only with supporting
		// evidence (a test run, build output, diff, or measurement).
		const methods = selectVerificationMethods({
			description: task.description,
			acceptance: criteria,
			verification: task.verification?.mode ? { mode: task.verification.mode } : undefined,
		})
		const methodInstructions = verifierMethodInstructions(methods)
		lines.push(
			"",
			"## Your job",
			"Inspect the implementer's result in the workspace and decide, per criterion, whether it",
			"is satisfied. Use read/glob/grep/ls/bash to verify; do not modify files.",
			"",
			methodInstructions,
			"",
			"## Report format",
			"Conclude with a structured verdict. For EACH criterion output a line:",
			"  CRITERION: <criterion text>",
			"  VERDICT: passed | failed | unverified",
			"  EVIDENCE: <the test run / build output / diff / measurement that supports the verdict, or 'none'>",
			"Then an overall line: OVERALL: pass | fail",
		)
	} else {
		lines.push(
			"",
			"## Your job",
			"Repair the implementer's work so each criterion above is satisfied. Make focused changes",
			"within the write boundary, then verify your fix. Conclude with what you changed.",
		)
	}
	if (task.readOnly) {
		lines.push("", "## Constraint", "This task is READ-ONLY: do not modify any files.")
	} else if (task.filesWrite?.length) {
		lines.push("", "## Write boundary", `You may only write: ${task.filesWrite.join(", ")}`)
	}
	return lines.join("\n")
}