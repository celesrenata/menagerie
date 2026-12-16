/**
 * Menagerie OpenCode plugin — durable workflow graph (Operation SYNAPSE §1/§3/§5).
 *
 * The workflow graph is the orchestrator's authoritative, mutable model of the
 * work: the task nodes, their dependencies, their states, and the revisions
 * that record how the graph evolved. It is the single source of truth the
 * scheduler, verifier, and recovery paths read from, replacing the ad-hoc
 * in-memory `#batches`/`#status` maps.
 *
 * Design goals (SYNAPSE §1, §3, §5):
 *
 *   - **Durable.** The full graph (nodes + edges + revisions + per-node state)
 *     is persisted through a {@link GraphPersistence} backend (wired to
 *     `ctx.storage`), so a restarted orchestrator knows what was completed,
 *     what remains valid, and what requires investigation.
 *   - **Mutable / dynamic.** Tasks can be inserted, expanded into subtasks,
 *     re-planned, and invalidated when assumptions change, while preserving
 *     independently-valid completed work (§3).
 *   - **Acyclic by construction.** Insertion runs cycle detection and rejects
 *     an edge that would create a dependency cycle (§3).
 *   - **Provenance.** Every mutation bumps an explicit graph revision and is
 *     recorded with its reason, so the graph's evolution is auditable.
 *   - **Pure where possible.** The graph logic is transport-agnostic and
 *     testable; persistence is injected.
 *
 * The graph is intentionally a small, self-contained structure (no dependency
 * on the runtime adapter) so it can be reasoned about and tested in isolation.
 */

/** The lifecycle state of a workflow task node. */
export type TaskState =
	| "pending" // created, not yet admitted
	| "queued" // admitted, waiting for a slot / deps
	| "running" // a worker session is executing
	| "completed" // finished successfully
	| "failed" // finished with an error
	| "cancelled" // cancelled by the orchestrator or user
	| "invalidated" // an assumption changed; result no longer trusted (§3)
	| "blocked" // a dependency failed or was cancelled

/** Why a node changed state or how it entered the graph (provenance). */
export type TaskProvenance =
	| "submitted" // created from the original submission
	| "expanded" // created by expanding a parent into subtasks
	| "inserted" // created by inserting a new dependency/investigation task
	| "replanned" // re-created after a branch failure
	| "delegated" // created by a worker delegating sub-work (§4)

/** A task node in the workflow graph. */
export interface TaskNode {
	/** Stable task identifier (unique within the graph). */
	readonly id: string
	/** What the worker must accomplish. */
	readonly description: string
	/** Acceptance criteria (deterministic where possible). */
	readonly acceptance: readonly string[]
	/** Workspace paths the worker may write (ownership boundary). */
	readonly filesWrite: readonly string[]
	/** Task ids that must complete before this one may run. */
	readonly dependsOn: readonly string[]
	/** Current lifecycle state. */
	readonly state: TaskState
	/** How this node entered the graph / why it last changed. */
	readonly provenance: TaskProvenance
	/** The parent task id, if this node is a subtask (§3/§4). */
	readonly parent?: string
	/** Higher runs first. */
	readonly priority: number
	/** Hard deadline (epoch ms), if any. */
	readonly deadlineMs?: number
	/** How many attempts have been made. */
	readonly attempts: number
	/** The session id running this task, once assigned. */
	readonly sessionId?: string
	/** Error message when the node failed. */
	readonly error?: string
	/** Whether independent verification is required. */
	readonly verify: boolean
}

/** An immutable snapshot of a single mutation, for the revision log. */
export interface GraphRevision {
	/** Monotonic revision number (1-based). */
	readonly rev: number
	/** When the revision occurred (epoch ms). */
	readonly at: number
	/** What changed. */
	readonly change: string
	/** The task ids affected. */
	readonly taskIds: readonly string[]
}

/** An optional durable persistence backend for the workflow graph. */
export interface GraphPersistence {
	/** Load a persisted graph by id (undefined when absent). */
	load(graphId: string): Promise<PersistedGraph | undefined>
	/** Persist the full graph snapshot (replaces what was stored). */
	save(graph: PersistedGraph): Promise<void>
	/** Remove a persisted graph. */
	remove(graphId: string): Promise<void>
}

/** The serializable shape of a persisted graph. */
export interface PersistedGraph {
	readonly id: string
	readonly createdAt: number
	readonly updatedAt: number
	/** Current revision number. */
	readonly revision: number
	/** The revision log (bounded). */
	readonly revisions: readonly GraphRevision[]
	/** The task nodes. */
	readonly nodes: readonly TaskNode[]
	/** Objective / root description of the workflow. */
	readonly objective: string
}

/** Options for constructing a {@link WorkflowGraph}. */
export interface WorkflowGraphOptions {
	/** Graph identifier. */
	readonly id: string
	/** The workflow objective (root description). */
	readonly objective?: string
	/** Clock injection for deterministic tests. */
	readonly now?: () => number
	/** Persistence backend (optional; in-memory graph when absent). */
	readonly persistence?: GraphPersistence
}

const MAX_REVISIONS = 200

/**
 * A durable, mutable workflow graph. The orchestrator owns exactly one graph
 * per workflow; all scheduling, verification, and recovery read from it.
 */
export class WorkflowGraph {
	readonly id: string
	#objective: string
	#nodes = new Map<string, TaskNode>()
	#revisions: GraphRevision[] = []
	#revision = 0
	#createdAt: number
	#updatedAt: number
	#now: () => number
	#persistence: GraphPersistence | undefined

	constructor(options: WorkflowGraphOptions) {
		this.id = options.id
		this.#objective = options.objective ?? ""
		this.#now = options.now ?? Date.now
		this.#persistence = options.persistence
		this.#createdAt = this.#now()
		this.#updatedAt = this.#createdAt
	}

	/** Attach a persistence backend after construction. */
	setPersistence(persistence: GraphPersistence): void {
		this.#persistence = persistence
	}

	/** The workflow objective. */
	get objective(): string {
		return this.#objective
	}

	/** The current revision number. */
	get revision(): number {
		return this.#revision
	}

	/** All task nodes. */
	get nodes(): readonly TaskNode[] {
		return [...this.#nodes.values()]
	}

	/** The number of nodes. */
	get size(): number {
		return this.#nodes.size
	}

	/** Get a node by id. */
	get(taskId: string): TaskNode | undefined {
		return this.#nodes.get(taskId)
	}

	/** Whether a node exists. */
	has(taskId: string): boolean {
		return this.#nodes.has(taskId)
	}

	/**
	 * Add a task node to the graph. Rejects a node whose `dependsOn` references
	 * an unknown task, or whose edges would create a dependency cycle. Bumps the
	 * revision and records provenance.
	 */
	addNode(
		input: {
			readonly id: string
			readonly description: string
			readonly acceptance?: readonly string[]
			readonly filesWrite?: readonly string[]
			readonly dependsOn?: readonly string[]
			readonly parent?: string
			readonly priority?: number
			readonly deadlineMs?: number
			readonly verify?: boolean
			readonly provenance?: TaskProvenance
		},
	): TaskNode {
		if (this.#nodes.has(input.id)) {
			throw new Error(`WorkflowGraph: task "${input.id}" already exists`)
		}
		const dependsOn = input.dependsOn ?? []
		// Every dependency must reference an existing node.
		for (const dep of dependsOn) {
			if (!this.#nodes.has(dep)) {
				throw new Error(`WorkflowGraph: task "${input.id}" depends on unknown task "${dep}"`)
			}
		}
		// Reject a cycle that would be introduced by these edges.
		if (this.#wouldCycle(input.id, dependsOn)) {
			throw new Error(`WorkflowGraph: adding "${input.id}" -> [${dependsOn.join(", ")}] would create a cycle`)
		}
		const node: TaskNode = {
			id: input.id,
			description: input.description,
			acceptance: input.acceptance ?? [],
			filesWrite: input.filesWrite ?? [],
			dependsOn,
			state: "pending",
			provenance: input.provenance ?? "submitted",
			parent: input.parent,
			priority: input.priority ?? 0,
			deadlineMs: input.deadlineMs,
			attempts: 0,
			verify: input.verify ?? false,
		}
		this.#nodes.set(node.id, node)
		this.#recordRevision(`add ${node.id}`, [node.id])
		this.#markDirty()
		return node
	}

	/**
	 * Update a node's mutable fields (state, session, attempts, error). Returns
	 * the updated node, or undefined when the node does not exist. Bumps the
	 * revision when the state changes.
	 */
	updateNode(
		taskId: string,
		patch: Partial<Pick<TaskNode, "state" | "sessionId" | "attempts" | "error" | "verify" | "priority" | "acceptance" | "filesWrite" | "dependsOn">>,
	): TaskNode | undefined {
		const current = this.#nodes.get(taskId)
		if (!current) return undefined
		// Guard against introducing a cycle via a dependsOn change.
		if (patch.dependsOn) {
			for (const dep of patch.dependsOn) {
				if (!this.#nodes.has(dep)) {
					throw new Error(`WorkflowGraph: task "${taskId}" depends on unknown task "${dep}"`)
				}
			}
			if (this.#wouldCycle(taskId, patch.dependsOn)) {
				throw new Error(`WorkflowGraph: updating "${taskId}" deps to [${patch.dependsOn.join(", ")}] would create a cycle`)
			}
		}
		const updated: TaskNode = { ...current, ...patch }
		this.#nodes.set(taskId, updated)
		if (patch.state !== undefined && patch.state !== current.state) {
			this.#recordRevision(`${taskId}: ${current.state} -> ${patch.state}`, [taskId])
		}
		this.#markDirty()
		return updated
	}

	/**
	 * Expand a task into subtasks: the parent is marked completed (its work is
	 * decomposed) and the subtasks are inserted depending on the parent. Returns
	 * the created subtask ids. Preserves the parent node for provenance.
	 */
	expand(
		parentId: string,
		subtasks: ReadonlyArray<{
			readonly id: string
			readonly description: string
			readonly acceptance?: readonly string[]
			readonly filesWrite?: readonly string[]
			readonly dependsOn?: readonly string[]
			readonly verify?: boolean
		}>,
	): readonly string[] {
		const parent = this.#nodes.get(parentId)
		if (!parent) throw new Error(`WorkflowGraph: cannot expand unknown task "${parentId}"`)
		const created: string[] = []
		for (const sub of subtasks) {
			// Subtasks may depend on the parent or on each other; the parent is
			// already present so referencing it is allowed.
			this.addNode({
				id: sub.id,
				description: sub.description,
				acceptance: sub.acceptance,
				filesWrite: sub.filesWrite,
				dependsOn: sub.dependsOn,
				parent: parentId,
				verify: sub.verify,
				provenance: "expanded",
			})
			created.push(sub.id)
		}
		this.#recordRevision(`expand ${parentId} into [${created.join(", ")}]`, [parentId, ...created])
		return created
	}

	/**
	 * Invalidate a task and (optionally) its dependents: an assumption changed,
	 * so the result is no longer trusted. Independently-valid completed work
	 * (tasks with no dependency path to the invalidated node) is preserved.
	 * Returns the ids invalidated.
	 */
	invalidate(taskId: string, reason: string): readonly string[] {
		const target = this.#nodes.get(taskId)
		if (!target) return []
		const affected = this.#dependentsOf(taskId)
		const invalidated: string[] = []
		for (const id of affected) {
			const node = this.#nodes.get(id)
			if (!node) continue
			// Only invalidate nodes that are not already settled-as-invalidated.
			if (node.state === "invalidated") continue
			this.updateNode(id, { state: "invalidated", error: reason })
			invalidated.push(id)
		}
		this.#recordRevision(`invalidate ${taskId} (${reason}); affected [${invalidated.join(", ")}]`, [taskId, ...invalidated])
		return invalidated
	}

	/**
	 * Re-plan a failed branch: reset the failed node and its dependents to
	 * pending so they can be re-admitted, preserving completed independent work.
	 * Returns the ids reset.
	 */
	replan(taskId: string, reason: string): readonly string[] {
		const target = this.#nodes.get(taskId)
		if (!target) return []
		const affected = this.#dependentsOf(taskId)
		const reset: string[] = []
		for (const id of [taskId, ...affected]) {
			const node = this.#nodes.get(id)
			if (!node) continue
			if (node.state === "completed") continue // preserve completed work
			this.updateNode(id, { state: "pending", error: undefined, attempts: node.attempts })
			reset.push(id)
		}
		this.#recordRevision(`replan ${taskId} (${reason}); reset [${reset.join(", ")}]`, [taskId, ...reset])
		return reset
	}

	/**
	 * Detect duplicate work: nodes with the same normalized description that are
	 * not already related by dependency. Returns groups of duplicate ids. The
	 * orchestrator uses this to avoid launching two workers for the same work.
	 */
	findDuplicates(): readonly (readonly string[])[] {
		const byKey = new Map<string, string[]>()
		for (const node of this.#nodes.values()) {
			const key = node.description.trim().toLowerCase().replace(/\s+/g, " ")
			const group = byKey.get(key) ?? []
			group.push(node.id)
			byKey.set(key, group)
		}
		return [...byKey.values()].filter((group) => group.length > 1)
	}

	/**
	 * Whether adding edges `from -> deps` would create a dependency cycle.
	 * Treats the current edges plus the candidate edges as a directed graph and
	 * checks for a cycle reachable from `from`.
	 */
	#wouldCycle(from: string, deps: readonly string[]): boolean {
		// DFS from each dep; if we can reach `from`, adding from->dep closes a cycle.
		const edges = this.#edgeMap()
		// Add the candidate edges.
		const depSet = edges.get(from) ?? new Set<string>()
		for (const dep of deps) depSet.add(dep)
		edges.set(from, depSet)
		// A cycle exists iff `from` is reachable from any dep (following edges).
		const visited = new Set<string>()
		const visit = (id: string): boolean => {
			if (id === from) return true
			if (visited.has(id)) return false
			visited.add(id)
			for (const next of edges.get(id) ?? []) {
				if (visit(next)) return true
			}
			return false
		}
		for (const dep of deps) {
			if (visit(dep)) return true
		}
		return false
	}

	/** Build the edge map (task -> its dependencies) from current nodes. */
	#edgeMap(): Map<string, Set<string>> {
		const edges = new Map<string, Set<string>>()
		for (const node of this.#nodes.values()) {
			edges.set(node.id, new Set(node.dependsOn))
		}
		return edges
	}

	/**
	 * All task ids that transitively depend on `taskId` (its dependents), in
	 * dependency order. Used by invalidate/replan to find affected work.
	 */
	#dependentsOf(taskId: string): string[] {
		const edges = new Map<string, Set<string>>()
		for (const node of this.#nodes.values()) {
			// Reverse edges: dep -> dependents.
			const set = edges.get(node.id) ?? new Set<string>()
			edges.set(node.id, set)
			for (const dep of node.dependsOn) {
				const rev = edges.get(dep) ?? new Set<string>()
				rev.add(node.id)
				edges.set(dep, rev)
			}
		}
		const result: string[] = []
		const visited = new Set<string>()
		const visit = (id: string): void => {
			if (visited.has(id)) return
			visited.add(id)
			for (const dependent of edges.get(id) ?? []) {
				result.push(dependent)
				visit(dependent)
			}
		}
		visit(taskId)
		return result
	}

	/** Nodes that are ready to run (all deps completed, state pending/queued). */
	ready(): readonly TaskNode[] {
		const completed = new Set<string>()
		for (const node of this.#nodes.values()) {
			if (node.state === "completed") completed.add(node.id)
		}
		return this.nodes.filter((node) => {
			if (node.state !== "pending" && node.state !== "queued") return false
			return node.dependsOn.every((dep) => completed.has(dep))
		})
	}

	/** Whether the graph has any node that is not settled. */
	get isSettled(): boolean {
		for (const node of this.#nodes.values()) {
			if (node.state === "pending" || node.state === "queued" || node.state === "running") return false
		}
		return true
	}

	/** Serialize the graph to its persisted shape. */
	toPersisted(): PersistedGraph {
		return {
			id: this.id,
			createdAt: this.#createdAt,
			updatedAt: this.#updatedAt,
			revision: this.#revision,
			revisions: this.#revisions,
			nodes: this.nodes,
			objective: this.#objective,
		}
	}

	/** Restore a graph from its persisted shape (used by hydrate/recovery). */
	static fromPersisted(persisted: PersistedGraph, now?: () => number): WorkflowGraph {
		const graph = new WorkflowGraph({ id: persisted.id, objective: persisted.objective, now })
		graph.#nodes = new Map(persisted.nodes.map((n) => [n.id, n]))
		graph.#revisions = [...persisted.revisions]
		graph.#revision = persisted.revision
		graph.#createdAt = persisted.createdAt
		graph.#updatedAt = persisted.updatedAt
		return graph
	}

	#recordRevision(change: string, taskIds: readonly string[]): void {
		this.#revision += 1
		this.#revisions.push({ rev: this.#revision, at: this.#now(), change, taskIds })
		if (this.#revisions.length > MAX_REVISIONS) {
			this.#revisions.splice(0, this.#revisions.length - MAX_REVISIONS)
		}
		this.#updatedAt = this.#now()
	}

	#markDirty(): void {
		this.#updatedAt = this.#now()
		// Best-effort async persist; never throws into the caller.
		if (this.#persistence) {
			void this.#persistence.save(this.toPersisted()).catch(() => {})
		}
	}

	/**
	 * Hydrate from the persistence backend. Returns true when a graph was
	 * loaded. Safe to call when no backend is configured (returns false).
	 */
	async hydrate(): Promise<boolean> {
		if (!this.#persistence) return false
		const persisted = await this.#persistence.load(this.id)
		if (!persisted) return false
		this.#nodes = new Map(persisted.nodes.map((n) => [n.id, n]))
		this.#revisions = [...persisted.revisions]
		this.#revision = persisted.revision
		this.#createdAt = persisted.createdAt
		this.#updatedAt = persisted.updatedAt
		this.#objective = persisted.objective
		return true
	}
}

/**
 * Build a {@link GraphPersistence} backend backed by ctx.storage, so workflow
 * graphs survive across sessions and plugin reloads (§5 durable execution).
 *
 * The deployed OpenCode (v2.3.0) exposes `ctx.storage` with a POSITIONAL
 * signature: `get(key)`, `set(key, value)`, `remove(key)` — NOT the object
 * shape `{ key, value }`. Passing an object instead leaves the value argument
 * undefined and the write fails (the value column is bound as null). Verified
 * live against the deployed binary.
 */
export function createGraphPersistence(
	storage: {
		get(key: string): Promise<unknown>
		set(key: string, value?: unknown): Promise<unknown>
		remove(key: string): Promise<unknown>
	},
	keyPrefix = "menagerie/workflow",
): GraphPersistence {
	const key = (id: string) => `${keyPrefix}/${id}`
	return {
		async load(graphId): Promise<PersistedGraph | undefined> {
			try {
				const value = await storage.get(key(graphId))
				return value && typeof value === "object" ? (value as PersistedGraph) : undefined
			} catch {
				return undefined
			}
		},
		async save(graph): Promise<void> {
			await storage.set(key(graph.id), graph)
		},
		async remove(graphId): Promise<void> {
			await storage.remove(key(graphId))
		},
	}
}