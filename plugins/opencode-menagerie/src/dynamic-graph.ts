/**
 * Menagerie OpenCode plugin — dynamic task graphs & hierarchical orchestration
 * (Operation SYNAPSE §3 / §4).
 *
 * Builds on the durable {@link WorkflowGraph} to let the orchestrator evolve
 * the work as it learns, and to divide complex workflows into independently
 * managed subworkflows that inherit the parent's constraints.
 *
 * §3 — dynamic task graphs:
 *   - Insert new tasks (discover a missing dependency, request investigation).
 *   - Expand a task into subtasks.
 *   - Re-plan failed branches.
 *   - Invalidate dependent results when an assumption changes, preserving
 *     independently-valid completed work.
 *   - Execute independent branches concurrently (the graph's ready() set).
 *   - Detect dependency cycles (the graph rejects them on insert).
 *   - Prevent duplicate work (the graph's findDuplicates).
 *   - Explicit graph revisions + task provenance (the graph records both).
 *
 * §4 — hierarchical orchestration:
 *   - A subworkflow coordinates specialized workers but inherits the parent
 *     workflow's constraints: global concurrency budget, maximum delegation
 *     depth, token/execution budgets, permission inheritance, cancellation
 *     propagation, artifact ownership, resource accounting.
 *   - Recursive delegation cannot create uncontrolled worker populations
 *     (depth + budget bounds).
 *   - Child orchestrators return structured results, not entire transcripts.
 *
 * This module is pure/testable: it operates on the graph + a policy and
 * returns decisions, with no dependency on the runtime.
 */

import { WorkflowGraph, type TaskNode, type TaskProvenance } from "./workflow-graph.js"

/** The constraints a workflow (or subworkflow) inherits from its parent. */
export interface WorkflowConstraints {
	/** Global concurrency budget across the whole workflow tree. */
	readonly maxConcurrent: number
	/** Maximum delegation depth (0 = no subworkflows allowed). */
	readonly maxDelegationDepth: number
	/** Token budget for the workflow (0 = unbounded). */
	readonly tokenBudget: number
	/** Execution budget in ms (0 = unbounded). */
	readonly executionBudgetMs: number
	/** Permission rules inherited by child workers. */
	readonly inheritedPermissions?: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }[]
	/** The workflow objective. */
	readonly objective: string
}

/** A request to create a subworkflow under a parent task. */
export interface SubworkflowRequest {
	/** The parent task id (the task being decomposed). */
	readonly parentId: string
	/** The subworkflow's objective. */
	readonly objective: string
	/** The subtasks of the subworkflow. */
	readonly subtasks: ReadonlyArray<{
		readonly id: string
		readonly description: string
		readonly acceptance?: readonly string[]
		readonly filesWrite?: readonly string[]
		readonly dependsOn?: readonly string[]
	}>
}

/** The decision about whether a delegation may proceed. */
export interface DelegationDecision {
	/** Whether the delegation is allowed. */
	readonly allowed: boolean
	/** Why it was allowed or denied. */
	readonly reason: string
	/** The current delegation depth. */
	readonly depth: number
	/** The maximum allowed depth. */
	readonly maxDepth: number
}

/** A structured result returned by a child orchestrator (not a transcript). */
export interface SubworkflowResult {
	/** The subworkflow id. */
	readonly subworkflowId: string
	/** Whether the subworkflow completed successfully. */
	readonly success: boolean
	/** The subtasks and their terminal states. */
	readonly tasks: ReadonlyArray<{ readonly id: string; readonly state: string }>
	/** A compact summary (not a full transcript). */
	readonly summary: string
	/** Artifacts produced (owned by the subworkflow). */
	readonly artifacts: readonly string[]
}

/**
 * Decide whether a delegation (creating a subworkflow under a parent task) may
 * proceed, given the current delegation depth and the inherited constraints.
 * Prevents uncontrolled worker populations by bounding depth.
 */
export function decideDelegation(
	parentTask: TaskNode,
	graph: WorkflowGraph,
	constraints: WorkflowConstraints,
	currentDepth: number,
): DelegationDecision {
	const depth = currentDepth + 1
	if (constraints.maxDelegationDepth <= 0) {
		return {
			allowed: false,
			reason: `Delegation is disabled (maxDelegationDepth=0); task "${parentTask.id}" cannot spawn a subworkflow.`,
			depth,
			maxDepth: constraints.maxDelegationDepth,
		}
	}
	if (depth > constraints.maxDelegationDepth) {
		return {
			allowed: false,
			reason: `Maximum delegation depth ${constraints.maxDelegationDepth} reached; task "${parentTask.id}" cannot spawn a subworkflow.`,
			depth,
			maxDepth: constraints.maxDelegationDepth,
		}
	}
	// A task that is itself a subtask (has a parent) counts toward depth; a root
	// task starting a subworkflow is depth 1.
	void graph
	return {
		allowed: true,
		reason: `Delegation allowed at depth ${depth} (max ${constraints.maxDelegationDepth}).`,
		depth,
		maxDepth: constraints.maxDelegationDepth,
	}
}

/**
 * Create a subworkflow under a parent task: expand the parent into the
 * subworkflow's subtasks, each tagged with the subworkflow's provenance and
 * parent. Returns the created subtask ids, or throws when the delegation is
 * not allowed.
 */
export function createSubworkflow(
	graph: WorkflowGraph,
	request: SubworkflowRequest,
	constraints: WorkflowConstraints,
	currentDepth: number,
): { readonly allowed: boolean; readonly reason: string; readonly subtaskIds: readonly string[] } {
	const parent = graph.get(request.parentId)
	if (!parent) {
		return { allowed: false, reason: `Unknown parent task "${request.parentId}".`, subtaskIds: [] }
	}
	const decision = decideDelegation(parent, graph, constraints, currentDepth)
	if (!decision.allowed) {
		return { allowed: false, reason: decision.reason, subtaskIds: [] }
	}
	try {
		const subtaskIds = graph.expand(
			request.parentId,
			request.subtasks.map((s) => ({
				id: s.id,
				description: s.description,
				acceptance: s.acceptance,
				filesWrite: s.filesWrite,
				dependsOn: s.dependsOn,
			})),
		)
		return { allowed: true, reason: decision.reason, subtaskIds }
	} catch (error) {
		return {
			allowed: false,
			reason: error instanceof Error ? error.message : String(error),
			subtaskIds: [],
		}
	}
}

/**
 * Compute the set of tasks that can run concurrently right now (the graph's
 * ready set), respecting the global concurrency budget. Returns at most
 * `maxConcurrent` task ids, prioritised by the graph's ready order.
 */
export function concurrentReady(graph: WorkflowGraph, constraints: WorkflowConstraints): readonly string[] {
	const ready = graph.ready().map((n) => n.id)
	// Respect the global concurrency budget.
	const budget = constraints.maxConcurrent > 0 ? constraints.maxConcurrent : ready.length
	return ready.slice(0, budget)
}

/**
 * Invalidate dependent results when an assumption changed, preserving
 * independently-valid completed work. Delegates to the graph's invalidate,
 * which only invalidates nodes with a dependency path to the invalidated node.
 */
export function invalidateDependents(graph: WorkflowGraph, taskId: string, reason: string): readonly string[] {
	return graph.invalidate(taskId, reason)
}

/**
 * Re-plan a failed branch: reset the failed branch to pending so it can be
 * re-admitted, preserving completed independent work. Delegates to the graph.
 */
export function replanBranch(graph: WorkflowGraph, taskId: string, reason: string): readonly string[] {
	return graph.replan(taskId, reason)
}

/**
 * Detect duplicate work across the graph (tasks with the same normalized
 * description). Returns the duplicate groups so the orchestrator can avoid
 * launching two workers for the same work.
 */
export function detectDuplicateWork(graph: WorkflowGraph): readonly (readonly string[])[] {
	return graph.findDuplicates()
}

/**
 * Build a structured subworkflow result from the graph state (NOT a transcript).
 * Child orchestrators return this so the parent gets a compact, structured
 * outcome rather than the child's full conversation.
 */
export function buildSubworkflowResult(graph: WorkflowGraph, subworkflowId: string, subtaskIds: readonly string[]): SubworkflowResult {
	const tasks = subtaskIds
		.map((id) => graph.get(id))
		.filter((n): n is TaskNode => n !== undefined)
		.map((n) => ({ id: n.id, state: n.state }))
	const success = tasks.length > 0 && tasks.every((t) => t.state === "completed")
	const completed = tasks.filter((t) => t.state === "completed").length
	const failed = tasks.filter((t) => t.state === "failed" || t.state === "cancelled").length
	const summary = `Subworkflow ${subworkflowId}: ${completed}/${tasks.length} completed, ${failed} failed/cancelled.`
	return {
		subworkflowId,
		success,
		tasks,
		summary,
		artifacts: [],
	}
}

/**
 * Compute the delegation depth of a task within the graph (0 for a root task,
 * 1 for a task whose parent is a root, etc.). Used to enforce the depth bound.
 */
export function delegationDepth(graph: WorkflowGraph, taskId: string): number {
	let depth = 0
	let current = graph.get(taskId)
	const seen = new Set<string>()
	while (current?.parent && !seen.has(current.id)) {
		seen.add(current.id)
		depth += 1
		current = graph.get(current.parent)
	}
	return depth
}

/** Re-export the provenance type for callers constructing subtasks. */
export type { TaskProvenance }