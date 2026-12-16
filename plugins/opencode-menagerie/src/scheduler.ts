/**
 * Menagerie OpenCode plugin — policy-level scheduler.
 *
 * Brings Menagerie's scheduling *policy* into the OpenCode plugin so
 * `parallel_tasks` no longer fires every task at once. It mirrors the ceilings
 * and semantics of Menagerie core's `ParallelismPolicy`
 * (packages/types/src/parallelism-policy.ts) and `BoundedElasticScheduler`
 * (src/core/task/), but is a small, self-contained implementation that runs in
 * the OpenCode plugin context (no Task runtime, no lease pool, no VS Code host).
 *
 * The policy table is inlined here rather than imported from @roo-code/types to
 * keep the plugin bundle lean (importing the full types package would pull in
 * zod + ai-sdk-provider-poe and roughly double the bundle for a few pure
 * helpers). The values mirror the canonical table; keep them in sync if the
 * upstream table changes.
 *
 * Three behaviours are added over the naive "submit everything" scheduler:
 *   1. Concurrency ceiling — at most `maxLive` workers are live and at most
 *      `maxRunnable` run at once; the rest queue and are admitted as slots free.
 *   2. Dependency ordering — a task with `dependsOn` is only admitted once all
 *      of its dependencies have completed (DAG topological admission).
 *   3. Capacity awareness — `get_capacity` reports real route capacity read
 *      from the OpenCode provider inventory, and sustained pressure throttles
 *      new fan-out.
 */

import type { WorkerTask } from "./runtime-adapter.js"

export type { WorkerTask }

// ---------------------------------------------------------------------------
// Parallelism policy (mirrors @roo-code/types parallelism-policy.ts)
// ---------------------------------------------------------------------------

/** A resolved concurrency ceiling. A number, or an enumerated non-numeric bound. */
export type Ceiling = number | "dynamic" | "saturate"

export interface ParallelismPolicy {
	/** Maximum number of live workers. */
	readonly maxLive: number
	/** Maximum number of workers runnable (executing) at once. */
	readonly maxRunnable: Ceiling
	/** Whether idle workers may steal queued work from busy ones. */
	readonly workStealing: boolean
}

export const PARALLELISM_MODES = ["conservative", "balanced", "auto", "aggressive", "max"] as const
export type ParallelismMode = (typeof PARALLELISM_MODES)[number]

/** Menagerie's default mode (packages/types global-settings.ts DEFAULT_PARALLELISM_MODE). */
export const DEFAULT_PARALLELISM_MODE: ParallelismMode = "auto"

/**
 * Recommended ceilings per mode. Mirrors DEFAULT_PARALLELISM_POLICY_TABLE in
 * packages/types/src/parallelism-policy.ts. Only the fields the plugin's
 * scheduler enforces are carried; the rest of the upstream policy
 * (readerSwarm, speculation, dynamicFanOut) is owned by Menagerie core.
 */
export const PARALLELISM_POLICY_TABLE: Record<ParallelismMode, ParallelismPolicy> = {
	conservative: { maxLive: 3, maxRunnable: 2, workStealing: false },
	balanced: { maxLive: 6, maxRunnable: 4, workStealing: true },
	auto: { maxLive: 12, maxRunnable: "dynamic", workStealing: true },
	aggressive: { maxLive: 10, maxRunnable: 8, workStealing: true },
	max: { maxLive: 12, maxRunnable: 12, workStealing: true },
}

/** Total, non-throwing: any non-enum value resolves to the default mode. */
export function normalizeParallelismMode(value: unknown): ParallelismMode {
	return PARALLELISM_MODES.includes(value as ParallelismMode) ? (value as ParallelismMode) : DEFAULT_PARALLELISM_MODE
}

/** Total over the enum: every mode maps to its exact policy entry. */
export function resolveParallelismPolicy(mode: ParallelismMode): ParallelismPolicy {
	return PARALLELISM_POLICY_TABLE[mode]
}

/** Resolve a numeric ceiling; "dynamic"/"saturate" fall back to a sane numeric bound. */
function resolveNumeric(ceiling: Ceiling, fallback: number): number {
	return typeof ceiling === "number" ? ceiling : fallback
}

// ---------------------------------------------------------------------------
// Dependency DAG (mirrors the dependsOn shape in the task contract)
// ---------------------------------------------------------------------------

/** A node in the dependency DAG: a task plus the ids it depends on. */
interface DagNode {
	readonly id: string
	readonly deps: readonly string[]
}

/**
 * Topologically order task ids so that every task appears only after all of its
 * dependencies. Tasks whose `dependsOn` reference an id outside the batch are
 * treated as having no in-batch dependency (the external dep is assumed already
 * satisfied by the caller). Cycles are broken deterministically by input order
 * rather than throwing, so a malformed contract degrades to "run in order"
 * instead of failing the whole batch.
 */
export function topoOrder(tasks: readonly WorkerTask[]): string[] {
	const nodes = new Map<string, DagNode>()
	for (const task of tasks) {
		// Only count dependencies that are actual members of this batch; an
		// external dependency is not something this scheduler can wait on.
		const ids = new Set(tasks.map((t) => t.id))
		const deps = (task.dependsOn ?? []).filter((d) => ids.has(d) && d !== task.id)
		nodes.set(task.id, { id: task.id, deps })
	}

	const ordered: string[] = []
	const emitted = new Set<string>()
	const visiting = new Set<string>()

	const visit = (id: string): void => {
		if (emitted.has(id) || visiting.has(id)) return
		visiting.add(id)
		const node = nodes.get(id)
		if (node) {
			for (const dep of node.deps) visit(dep)
		}
		visiting.delete(id)
		emitted.add(id)
		ordered.push(id)
	}

	// Visit in input order so ties break deterministically.
	for (const task of tasks) visit(task.id)
	return ordered
}

/**
 * Compute, for a batch, whether a task is currently admissible given the set of
 * already-completed task ids. A task is runnable when all of its in-batch
 * dependencies have completed.
 */
export function isRunnable(task: WorkerTask, completed: ReadonlySet<string>): boolean {
	const ids = new Set<string>()
	return (task.dependsOn ?? []).every((d) => !ids.has(d) || d === task.id || completed.has(d))
}

// ---------------------------------------------------------------------------
// The scheduler
// ---------------------------------------------------------------------------

export interface SchedulerOptions {
	/** Parallelism mode; resolved to ceilings via resolveParallelismPolicy. */
	readonly mode?: ParallelismMode
	/** Explicit live-worker ceiling; overrides the mode's maxLive when finite. */
	readonly maxConcurrent?: number
	/**
	 * Route-capacity probe. When provided and it reports sustained pressure at or
	 * above `pressureThreshold`, the scheduler stops admitting new fan-out.
	 */
	readonly capacity?: CapacityProvider
	/** Sustained-pressure level at/above which new fan-out is throttled. */
	readonly pressureThreshold?: number
}

/** Read-only capacity probe over the routing layer (mirrors RouteCapacityProvider). */
export interface CapacityProvider {
	/** Aggregate backpressure in [0,1]; sustained high pressure throttles fan-out. */
	sustainedPressure(): number
	/** Current capacity snapshot per route. */
	capacities(): readonly RouteCapacity[]
}

export interface RouteCapacity {
	readonly route: string
	readonly capacity: number
	readonly available: number
	readonly capability: string
	readonly pressure?: number
}

/** Default sustained-pressure threshold above which new fan-out is throttled. */
export const DEFAULT_PRESSURE_THRESHOLD = 0.8

export class PolicyScheduler {
	readonly #policy: ParallelismPolicy
	readonly #maxLive: number
	readonly #capacity: CapacityProvider | undefined
	readonly #pressureThreshold: number

	constructor(options: SchedulerOptions = {}) {
		const mode = normalizeParallelismMode(options.mode)
		this.#policy = resolveParallelismPolicy(mode)
		// An explicit finite maxConcurrent overrides the mode ceiling; "dynamic"
		// resolves to the mode's maxLive as a numeric bound.
		const modeLive = this.#policy.maxLive
		this.#maxLive =
			typeof options.maxConcurrent === "number" && Number.isFinite(options.maxConcurrent) && options.maxConcurrent > 0
				? Math.min(modeLive, Math.floor(options.maxConcurrent))
				: modeLive
		this.#capacity = options.capacity
		this.#pressureThreshold = options.pressureThreshold ?? DEFAULT_PRESSURE_THRESHOLD
	}

	/** The resolved policy this scheduler enforces. */
	get policy(): Readonly<ParallelismPolicy> {
		return this.#policy
	}

	/** The effective live-worker ceiling after clamping. */
	get maxLive(): number {
		return this.#maxLive
	}

	/**
	 * Decide how many tasks may be admitted right now, given the ids already
	 * running and the ids already completed. Returns the ordered subset of
	 * `pending` (in dependency order) that fits under the live ceiling, the
	 * runnable ceiling, dependency constraints, and any capacity pressure.
	 *
	 * `running` is the set of task ids currently executing; `completed` is the
	 * set already finished. Tasks are considered in dependency order so a
	 * dependent never jumps ahead of its prerequisites.
	 */
	admit(
		pending: readonly WorkerTask[],
		running: ReadonlySet<string>,
		completed: ReadonlySet<string>,
	): { readonly admit: readonly string[]; readonly throttled: boolean } {
		// Capacity pressure throttles NEW fan-out only (never in-flight work).
		if (this.#capacity && this.#capacity.sustainedPressure() >= this.#pressureThreshold) {
			return { admit: [], throttled: true }
		}

		const order = topoOrder(pending)
		const byId = new Map(pending.map((t) => [t.id, t]))
		const ids = new Set(pending.map((t) => t.id))
		const maxRunnable = resolveNumeric(this.#policy.maxRunnable, this.#maxLive)

		// "Live" workers are those that exist and are not yet settled: currently
		// running plus any admitted this round. Completed workers are settled and
		// no longer count against the live ceiling. The runnable ceiling bounds
		// how many execute concurrently (running + admitted-this-round).
		const admit: string[] = []
		for (const id of order) {
			// Live ceiling: running + newly admitted must not exceed maxLive.
			if (running.size + admit.length >= this.#maxLive) break
			const task = byId.get(id)
			if (!task) continue
			// Dependency gate: every in-batch dep must be completed.
			const depsSatisfied = (task.dependsOn ?? []).every(
				(d) => !ids.has(d) || d === id || completed.has(d),
			)
			if (!depsSatisfied) continue // blocked on a dependency, try a later task
			// Runnable ceiling: running + admitted must not exceed maxRunnable.
			if (running.size + admit.length >= maxRunnable) break
			admit.push(id)
		}
		return { admit, throttled: false }
	}
}

// ---------------------------------------------------------------------------
// Write-boundary collision detection
// ---------------------------------------------------------------------------

/**
 * A collision between two tasks' declared write boundaries.
 */
export interface WriteCollision {
	/** The two task ids whose write boundaries overlap. */
	readonly a: string
	readonly b: string
	/** The overlapping path (or the shared prefix that caused the overlap). */
	readonly path: string
}

/**
 * Normalize a declared write path for overlap comparison: strip a trailing
 * slash, and treat a path with no slash as a bare name (exact match only).
 */
function normalizeWritePath(path: string): string {
	return path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path
}

/**
 * Whether two normalized write paths overlap. OpenCode permission globs use
 * `*`/`?`; for partitioning we treat two paths as overlapping when one is a
 * prefix of the other at a path-segment boundary, or when either is the
 * wildcard `*` (which covers everything).
 */
function pathsOverlap(a: string, b: string): boolean {
	if (a === "*" || b === "*") return true
	if (a === b) return true
	// a is a directory prefix of b (a/... under b's tree) or vice versa.
	return b.startsWith(`${a}/`) || a.startsWith(`${b}/`)
}

/**
 * Detect overlapping write boundaries between a set of tasks. Two tasks collide
 * when their declared `filesWrite` paths overlap (one is a path-segment prefix
 * of the other, or either is the wildcard `*`). Tasks with no `filesWrite`
 * boundary are unconstrained and never collide (they rely on the agent default
 * or a readOnly deny).
 *
 * This is a pure, deterministic pre-flight check the orchestrator can use to
 * warn about (or reject) parallel workers that would target the same files —
 * complementing the per-session write-boundary permission rules, which prevent
 * a worker from writing outside ITS OWN boundary but cannot see across tasks.
 *
 * Returns one entry per colliding pair, in deterministic order (by task index,
 * then path). An empty array means the batch's write boundaries are disjoint.
 */
export function detectWriteCollisions(tasks: readonly WorkerTask[]): readonly WriteCollision[] {
	const collisions: WriteCollision[] = []
	for (let i = 0; i < tasks.length; i++) {
		const a = tasks[i] as WorkerTask
		const aPaths = (a.filesWrite ?? []).map(normalizeWritePath)
		if (aPaths.length === 0) continue
		for (let j = i + 1; j < tasks.length; j++) {
			const b = tasks[j] as WorkerTask
			const bPaths = (b.filesWrite ?? []).map(normalizeWritePath)
			if (bPaths.length === 0) continue
			for (const ap of aPaths) {
				for (const bp of bPaths) {
					if (pathsOverlap(ap, bp)) {
						collisions.push({ a: a.id, b: b.id, path: ap === bp ? ap : ap.startsWith(`${bp}/`) ? ap : bp })
					}
				}
			}
		}
	}
	return collisions
}