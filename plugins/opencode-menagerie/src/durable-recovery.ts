/**
 * Menagerie OpenCode plugin — durable execution & recovery (Operation SYNAPSE
 * §1 / §5).
 *
 * Verifies that complete workflows — not just worker memories and handoff
 * artifacts — survive process and pod restarts, and reconciles stored task
 * identities with actual OpenCode sessions on startup so a restarted
 * orchestrator knows:
 *   - what was **completed** (and can be left alone),
 *   - what remains **valid** (completed work whose dependencies are intact),
 *   - what requires **investigation** (running/queued tasks whose session
 *     vanished, or whose outcome is unknown after an interruption).
 *
 * The workflow graph (workflow-graph.ts) is the durable record; this module
 * adds the recovery logic that reconciles the persisted graph against live
 * OpenCode sessions:
 *
 *   - **Reconcile.** For each persisted task with a recorded sessionId, check
 *     whether the session still exists. A completed task whose session is gone
 *     is still completed (its result is recorded). A running/queued task whose
 *     session is gone is **interrupted** — its outcome is unknown, so it is
 *     marked for investigation rather than silently re-run (avoiding duplicate
 *     execution of potentially non-idempotent side effects).
 *   - **Interrupted-during detection.** A task interrupted mid-execution (its
 *     session disappeared while it was running) is flagged `needs-investigation`
 *     rather than auto-retried, because re-running a non-idempotent task could
 *     duplicate side effects.
 *   - **Transaction-safe persistence.** The graph is persisted as a whole
 *     snapshot (save replaces the stored value atomically from the reader's
 *     perspective), so a crash mid-mutation never leaves a partially-written
 *     graph.
 *
 * This module is pure/testable: it takes a persisted graph + a session-existence
 * probe and returns a recovery plan, with no dependency on the runtime.
 */

import { WorkflowGraph, type TaskNode, type PersistedGraph, type GraphPersistence } from "./workflow-graph.js"

/** The recovery action decided for a persisted task. */
export type RecoveryAction =
	| "leave" // completed/cancelled/failed with a known outcome: leave alone
	| "re-investigate" // running/queued but session gone: outcome unknown, investigate
	| "re-queue" // pending/queued with deps intact and session present: re-admit
	| "blocked" // a dependency is unresolved: wait

/** The recovery decision for a single task. */
export interface RecoveryDecision {
	readonly taskId: string
	readonly action: RecoveryAction
	readonly reason: string
	/** The task's state as persisted. */
	readonly persistedState: string
	/** Whether the task's session still exists. */
	readonly sessionAlive: boolean
}

/** The full recovery plan for a workflow. */
export interface RecoveryPlan {
	readonly graphId: string
	readonly decisions: readonly RecoveryDecision[]
	/** Tasks that were completed and are left alone. */
	readonly completed: readonly string[]
	/** Tasks that require investigation (interrupted, outcome unknown). */
	readonly needsInvestigation: readonly string[]
	/** Tasks that can be re-admitted. */
	readonly reQueue: readonly string[]
	/** A human summary of the recovery. */
	readonly summary: string
}

/** A probe that reports whether an OpenCode session still exists. */
export type SessionProbe = (sessionId: string) => Promise<boolean>

/**
 * Reconcile a persisted graph against live OpenCode sessions and produce a
 * recovery plan. Pure: given the graph and a session-existence probe, it
 * decides what to leave, re-investigate, re-queue, or block.
 */
export async function reconcile(
	graph: WorkflowGraph,
	probe: SessionProbe,
): Promise<RecoveryPlan> {
	const decisions: RecoveryDecision[] = []
	const completed: string[] = []
	const needsInvestigation: string[] = []
	const reQueue: string[] = []

	// Which tasks are completed (their deps are satisfied).
	const completedIds = new Set<string>()
	for (const node of graph.nodes) {
		if (node.state === "completed") completedIds.add(node.id)
	}

	for (const node of graph.nodes) {
		const sessionAlive = node.sessionId ? await probe(node.sessionId) : false
		const decision = decideTaskRecovery(node, sessionAlive, completedIds)
		decisions.push(decision)
		if (decision.action === "leave") {
			if (node.state === "completed") completed.push(node.id)
		} else if (decision.action === "re-investigate") {
			needsInvestigation.push(node.id)
		} else if (decision.action === "re-queue") {
			reQueue.push(node.id)
		}
	}

	const summary =
		`Recovery for ${graph.id}: ${completed.length} completed (left alone), ` +
		`${needsInvestigation.length} need investigation, ${reQueue.length} re-queued.`
	return { graphId: graph.id, decisions, completed, needsInvestigation, reQueue, summary }
}

/**
 * Decide the recovery action for a single task, given whether its session is
 * still alive and whether its dependencies are satisfied.
 */
export function decideTaskRecovery(
	node: TaskNode,
	sessionAlive: boolean,
	completedIds: ReadonlySet<string>,
): RecoveryDecision {
	// Settled terminal states with a known outcome: leave alone.
	if (node.state === "completed" || node.state === "cancelled" || node.state === "failed") {
		return {
			taskId: node.id,
			action: "leave",
			reason: `Task is ${node.state}; outcome is recorded, leaving alone.`,
			persistedState: node.state,
			sessionAlive,
		}
	}
	// Invalidated: needs re-planning, not re-investigation of the session.
	if (node.state === "invalidated") {
		return {
			taskId: node.id,
			action: "re-investigate",
			reason: "Task was invalidated (assumption changed); requires re-planning.",
			persistedState: node.state,
			sessionAlive,
		}
	}
	// Running/queued/pending:
	//   - If the session is gone, the outcome is unknown (interrupted). Flag for
	//     investigation rather than auto-retry (non-idempotent side effects).
	if ((node.state === "running" || node.state === "queued") && !sessionAlive) {
		return {
			taskId: node.id,
			action: "re-investigate",
			reason: `Task was ${node.state} but its session is gone; outcome unknown after interruption — investigate rather than auto-retry.`,
			persistedState: node.state,
			sessionAlive,
		}
	}
	// Blocked: a dependency is not completed.
	const depsUnresolved = node.dependsOn.some((dep) => !completedIds.has(dep))
	if (depsUnresolved) {
		return {
			taskId: node.id,
			action: "blocked",
			reason: "A dependency is not completed; waiting.",
			persistedState: node.state,
			sessionAlive,
		}
	}
	// Re-queue: deps intact, session present (or none needed yet).
	return {
		taskId: node.id,
		action: "re-queue",
		reason: "Dependencies satisfied; re-admit.",
		persistedState: node.state,
		sessionAlive,
	}
}

/**
 * Apply a recovery plan to a graph: mark re-investigation tasks, reset
 * re-queue tasks to pending so they can be re-admitted. Returns the updated
 * graph. (The caller decides whether to actually re-run investigation.)
 */
export function applyRecoveryPlan(graph: WorkflowGraph, plan: RecoveryPlan): WorkflowGraph {
	for (const decision of plan.decisions) {
		if (decision.action === "re-queue") {
			graph.updateNode(decision.taskId, { state: "pending", error: undefined })
		}
		// re-investigate / leave / blocked: no state change here; the orchestrator
		// acts on needsInvestigation separately.
	}
	return graph
}

/**
 * A transactional persistence wrapper: saves the whole graph snapshot so a
 * reader never sees a partially-written graph. The underlying backend's save
 * replaces the stored value, which is atomic from the reader's perspective for
 * a single key. This is the "transactional state management" §5 requires.
 */
export function transactionalPersistence(backend: GraphPersistence): GraphPersistence {
	let writing = false
	let pending: PersistedGraph | undefined
	return {
		load: (id) => backend.load(id),
		remove: (id) => backend.remove(id),
		save: async (graph) => {
			// Serialise writes so a concurrent mutation does not interleave; the
			// latest snapshot wins. Each save is a whole-graph replacement.
			pending = graph
			if (writing) return
			writing = true
			try {
				while (pending) {
					const next = pending
					pending = undefined
					await backend.save(next)
				}
			} finally {
				writing = false
			}
		},
	}
}

/** Re-export types for callers. */
export type { PersistedGraph, GraphPersistence, TaskNode }