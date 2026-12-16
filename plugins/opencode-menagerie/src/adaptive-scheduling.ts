/**
 * Menagerie OpenCode plugin — adaptive scheduling (Operation SYNAPSE §9).
 *
 * Improves the policy scheduler (scheduler.ts) using **local, observable
 * execution behavior** — without requiring OmniRoute-aware model routing (which
 * was explicitly deferred and must not become a dependency).
 *
 * The policy scheduler decides *how many* workers may run (concurrency ceilings
 * + dependency order + capacity pressure). This module decides *which* ready
 * task to admit first, using signals observed from prior execution:
 *
 *   - **Worker duration** — tasks that historically take long are surfaced
 *     earlier so they do not become the tail of the critical path.
 *   - **Failure rate** — tasks (or routes) that fail often are not given the
 *     critical path without a retry budget; they are deprioritised or retried.
 *   - **Queue latency** — how long a task has waited; a long-waiting task is
 *     aged up so it is not starved.
 *   - **Task complexity** — a coarse signal (description length / declared
 *     acceptance criteria count) proxies expected effort.
 *   - **Dependency critical path** — tasks that unblock the most downstream
 *     work are prioritised (prioritise work that unblocks other tasks).
 *   - **Concurrency utilisation** — headroom under the ceiling modulates
 *     admission (already handled by the policy scheduler; this module orders).
 *   - **Fairness between workflows** — a per-workflow credit keeps one workflow
 *     from starving another's tasks.
 *
 * All of this is pure/testable: it takes observed signals and returns a
 * priority ordering, with no dependency on the runtime or OmniRoute.
 *
 * It also defines a {@link CapacityProvider} abstraction that can accommodate
 * future OmniRoute integration without this module depending on it.
 */

// ---------------------------------------------------------------------------
// Capacity-provider abstraction (future OmniRoute integration point)
// ---------------------------------------------------------------------------

/**
 * The capacity signal the scheduler consumes. Today it is backed by the
 * OpenCode provider inventory (no OmniRoute credentials needed); the interface
 * is deliberately shaped so a future OmniRoute-backed provider can be dropped
 * in without changing the scheduler. OmniRoute-aware *model routing* remains
 * out of scope (deferred); this is capacity *observation* only.
 */
export interface CapacitySignal {
	/** Available slots on the route (0 when unknown). */
	readonly available: number
	/** Total slots on the route. */
	readonly total: number
	/** Sustained pressure 0..1 (0 when unknown). */
	readonly pressure: number
	/** Where the signal came from. */
	readonly source: string
}

/** A capacity provider the scheduler can query. */
export interface CapacityProviderLike {
	/** Current capacity for a route (undefined when unknown). */
	capacity(route?: string): CapacitySignal | undefined
}

// ---------------------------------------------------------------------------
// Observed execution signals
// ---------------------------------------------------------------------------

/** Observed execution statistics for a task (or task class), per workflow. */
export interface TaskObservation {
	/** The task id (or a stable task-class key). */
	readonly taskId: string
	/** Mean duration in ms of prior runs (0 when unobserved). */
	readonly meanDurationMs: number
	/** Failure rate 0..1 (0 when unobserved). */
	readonly failureRate: number
	/** Number of prior runs observed. */
	readonly runs: number
}

/** A ready task awaiting admission, with its scheduling-relevant attributes. */
export interface AdmissibleTask {
	/** Task id. */
	readonly id: string
	/** The workflow (batch) this task belongs to, for fairness. */
	readonly workflowId: string
	/** How long the task has been waiting (ms). */
	readonly waitedMs: number
	/** Coarse complexity proxy (e.g. description length + criteria count). */
	readonly complexity: number
	/** The ids of tasks that depend on this one (downstream blockers). */
	readonly unblocks: readonly string[]
	/** Declared priority (higher first), if any. */
	readonly priority?: number
}

/** A scored task: the input plus the computed admission priority. */
export interface ScoredTask {
	readonly id: string
	/** Higher admits first. */	readonly score: number
	/** Why this score (for the event log / debugging). */
	readonly reason: string
}

/** Options for the adaptive scheduler. */
export interface AdaptiveSchedulerOptions {
	/** Observed task statistics keyed by task id. */
	readonly observations?: ReadonlyMap<string, TaskObservation>
	/** Per-workflow admission credit (fairness): workflows with more credit go first. */
	readonly workflowCredit?: ReadonlyMap<string, number>
	/** Weight of the critical-path (unblocks) signal. */
	readonly unblocksWeight?: number
	/** Weight of the queue-latency (age) signal. */
	readonly ageWeight?: number
	/** Weight of the complexity signal. */
	readonly complexityWeight?: number
	/** Weight of the long-task (duration) signal. */
	readonly durationWeight?: number
	/** Penalty per unit of failure rate. */
	readonly failureWeight?: number
	/** Weight of the declared priority. */
	readonly priorityWeight?: number
}

const DEFAULTS = {
	unblocksWeight: 10,
	ageWeight: 0.001,
	complexityWeight: 0.05,
	durationWeight: 0.002,
	failureWeight: 5,
	priorityWeight: 1,
}

/**
 * Score and order admissible tasks so the most valuable work runs first:
 * prioritise work that unblocks others, age out starving tasks, surface
 * long/complex tasks early, and deprioritise historically-flaky tasks. Fairness
 * between workflows is applied via per-workflow credit.
 *
 * Returns the task ids in admission order (highest score first).
 */
export function orderAdmissible(
	tasks: readonly AdmissibleTask[],
	options: AdaptiveSchedulerOptions = {},
): readonly string[] {
	if (tasks.length === 0) return []
	const o = { ...DEFAULTS, ...options }
	const observations = options.observations ?? new Map()
	const credit = options.workflowCredit ?? new Map()

	const scored: ScoredTask[] = tasks.map((task) => {
		const obs = observations.get(task.id)
		// Critical path: each task this one unblocks contributes.
		const unblocksScore = task.unblocks.length * o.unblocksWeight
		// Queue latency: age the task up so it is not starved.
		const ageScore = task.waitedMs * o.ageWeight
		// Complexity proxy.
		const complexityScore = task.complexity * o.complexityWeight
		// Long-task signal: surface historically-long tasks early.
		const durationScore = (obs?.meanDurationMs ?? 0) * o.durationWeight
		// Failure penalty: deprioritise historically-flaky tasks.
		const failurePenalty = (obs?.failureRate ?? 0) * o.failureWeight
		// Declared priority.
		const priorityScore = (task.priority ?? 0) * o.priorityWeight
		// Fairness: workflows with more credit go first.
		const creditScore = (credit.get(task.workflowId) ?? 0) * 2

		const score =
			unblocksScore + ageScore + complexityScore + durationScore + priorityScore + creditScore - failurePenalty

		const reasons: string[] = []
		if (task.unblocks.length > 0) reasons.push(`unblocks ${task.unblocks.length}`)
		if (task.waitedMs > 0) reasons.push(`waited ${Math.round(task.waitedMs / 1000)}s`)
		if ((obs?.failureRate ?? 0) > 0.5) reasons.push(`flaky (${Math.round((obs?.failureRate ?? 0) * 100)}%)`)
		if ((credit.get(task.workflowId) ?? 0) > 0) reasons.push("workflow credit")

		return { id: task.id, score, reason: reasons.join(", ") || "baseline" }
	})

	// Deterministic tie-break by id so ordering is stable.
	scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
	return scored.map((s) => s.id)
}

/**
 * Score a single task (for logging/debugging the admission decision).
 */
export function scoreTask(task: AdmissibleTask, options: AdaptiveSchedulerOptions = {}): ScoredTask {
	const ordered = orderAdmissible([task], options)
	const score = ordered[0] === task.id ? computeScore(task, options) : 0
	return { id: task.id, score, reason: "scored" }
}

function computeScore(task: AdmissibleTask, options: AdaptiveSchedulerOptions): number {
	const o = { ...DEFAULTS, ...options }
	const obs = options.observations?.get(task.id)
	return (
		task.unblocks.length * o.unblocksWeight +
		task.waitedMs * o.ageWeight +
		task.complexity * o.complexityWeight +
		(obs?.meanDurationMs ?? 0) * o.durationWeight +
		(task.priority ?? 0) * o.priorityWeight +
		(options.workflowCredit?.get(task.workflowId) ?? 0) * 2 -
		(obs?.failureRate ?? 0) * o.failureWeight
	)
}

/**
 * Record an execution outcome for a task, updating its observed statistics
 * (mean duration, failure rate). Returns the updated observation. Used by the
 * orchestrator to feed real execution behavior back into scheduling.
 */
export function recordOutcome(
	observations: Map<string, TaskObservation>,
	taskId: string,
	outcome: { readonly durationMs: number; readonly failed: boolean },
): TaskObservation {
	const prev = observations.get(taskId)
	const runs = (prev?.runs ?? 0) + 1
	const meanDurationMs = prev
		? (prev.meanDurationMs * prev.runs + outcome.durationMs) / runs
		: outcome.durationMs
	const failures = (prev?.failureRate ?? 0) * (prev?.runs ?? 0) + (outcome.failed ? 1 : 0)
	const failureRate = failures / runs
	const next: TaskObservation = { taskId, meanDurationMs, failureRate, runs }
	observations.set(taskId, next)
	return next
}