/**
 * Menagerie OpenCode plugin — worker memory (structured task state).
 *
 * Ports the shape of Menagerie core's `AutonomousTaskState`
 * (packages/types/src/model.ts) into the plugin so a worker's structured state
 * — objective, constraints, decisions, assumptions, active/completed work,
 * files touched, blockers, open questions, evidence, next actions — is kept
 * out-of-band from the conversational transcript and survives context
 * condensation. A successor worker (or a verifier/fixer, or a resumed task)
 * can read the state and continue without re-deriving context from the
 * transcript.
 *
 * The state is held in-memory per task and optionally persisted durably via a
 * {@link MemoryPersistence} backend (wired to `ctx.storage` by the plugin), so
 * it survives across worker sessions and plugin reloads. Like the handoff
 * store, it is transport-agnostic and pure where possible.
 *
 * _Mirrors the `autonomousTaskStateSchema` shape and the autonomousTaskState
 * out-of-band-store design (Requirements 13.1, 14.3)._
 */

/** A pointer to verifiable support for a piece of work (mirrors EvidenceReference). */
export interface EvidenceReference {
	/** What kind of evidence this is. */
	readonly type: "file" | "test" | "command" | "url" | "screenshot"
	/** The reference (path, command, URL, etc.). */
	readonly reference: string
	/** Optional [start, end] line range. */
	readonly lines?: readonly [number, number]
	/** Optional outcome string. */
	readonly result?: string
}

/**
 * The authoritative, structured task-state object maintained out-of-band from
 * the conversational transcript. Mirrors Menagerie's AutonomousTaskState.
 */
export interface WorkerMemory {
	/** The task this memory belongs to. */
	readonly taskId: string
	/** The task objective. */
	readonly objective: string
	readonly constraints: readonly string[]
	readonly decisions: readonly string[]
	readonly assumptions: readonly string[]
	readonly activeWork: readonly string[]
	readonly completedWork: readonly string[]
	readonly filesTouched: readonly string[]
	readonly blockers: readonly string[]
	readonly openQuestions: readonly string[]
	readonly evidence: readonly EvidenceReference[]
	readonly nextActions: readonly string[]
	/** When this memory was last updated. */
	readonly updatedAt: number
}

/** An optional durable persistence backend for worker memory. */
export interface MemoryPersistence {
	/** Load all previously persisted memories (empty when none). */
	load(): Promise<readonly WorkerMemory[]>
	/** Persist the full current snapshot (replaces what was stored before). */
	save(memories: readonly WorkerMemory[]): Promise<void>
}

/** Builds a fresh, empty worker memory for a task. */
export function createWorkerMemory(taskId: string, objective = "", now: () => number = Date.now): WorkerMemory {
	return {
		taskId,
		objective,
		constraints: [],
		decisions: [],
		assumptions: [],
		activeWork: [],
		completedWork: [],
		filesTouched: [],
		blockers: [],
		openQuestions: [],
		evidence: [],
		nextActions: [],
		updatedAt: now(),
	}
}

/**
 * An in-memory store of per-task worker memory, optionally durable via a
 * backend. Mirrors the HandoffStore's hydrate/save-on-mutate design.
 */
export class MemoryStore {
	#memories = new Map<string, WorkerMemory>()
	#now: () => number
	#persistence: MemoryPersistence | undefined

	constructor(now: () => number = Date.now, persistence?: MemoryPersistence) {
		this.#now = now
		this.#persistence = persistence
	}

	/** Attach a persistence backend after construction. */
	setPersistence(persistence: MemoryPersistence): void {
		this.#persistence = persistence
	}

	/** Load persisted memories from the backend. Idempotent; no-op without a backend. */
	async hydrate(): Promise<void> {
		if (!this.#persistence) return
		const loaded = await this.#persistence.load()
		for (const memory of loaded) {
			this.#memories.set(memory.taskId, memory)
		}
	}

	#persist(): void {
		if (!this.#persistence) return
		void this.#persistence.save([...this.#memories.values()]).catch(() => {})
	}

	/** Get the memory for a task, creating an empty one if absent. */
	getOrCreate(taskId: string): WorkerMemory {
		const existing = this.#memories.get(taskId)
		if (existing) return existing
		const fresh = createWorkerMemory(taskId, "", this.#now)
		this.#memories.set(taskId, fresh)
		return fresh
	}

	/** Get the memory for a task, if any. */
	get(taskId: string): WorkerMemory | undefined {
		return this.#memories.get(taskId)
	}

	/**
	 * Update a task's memory with a partial patch. Returns the updated memory.
	 * Array fields are replaced (not merged) to keep the update deterministic.
	 */
	update(taskId: string, patch: Partial<Omit<WorkerMemory, "taskId" | "updatedAt">>): WorkerMemory {
		const current = this.getOrCreate(taskId)
		const updated: WorkerMemory = {
			...current,
			...patch,
			taskId,
			updatedAt: this.#now(),
		}
		this.#memories.set(taskId, updated)
		this.#persist()
		return updated
	}

	/** List all stored memories. */
	list(): ReadonlyArray<WorkerMemory> {
		return [...this.#memories.values()]
	}

	/** Remove all memories (and persist the empty snapshot). */
	clear(): void {
		this.#memories.clear()
		this.#persist()
	}
}

/**
 * Render a worker memory as a Markdown block suitable for injection into a
 * worker/verifier/fixer prompt, so a successor can resume without re-deriving
 * context from the transcript.
 */
export function renderWorkerMemory(memory: WorkerMemory): string {
	const lines: string[] = []
	lines.push(`## Worker memory: ${memory.taskId}`)
	lines.push("")
	if (memory.objective) {
		lines.push(`**Objective:** ${memory.objective}`)
		lines.push("")
	}
	const section = (title: string, items: readonly string[]) => {
		if (items.length > 0) {
			lines.push(`### ${title}`)
			for (const item of items) lines.push(`- ${item}`)
			lines.push("")
		}
	}
	section("Constraints", memory.constraints)
	section("Decisions", memory.decisions)
	section("Assumptions", memory.assumptions)
	section("Active work", memory.activeWork)
	section("Completed work", memory.completedWork)
	section("Files touched", memory.filesTouched)
	section("Blockers", memory.blockers)
	section("Open questions", memory.openQuestions)
	section("Next actions", memory.nextActions)
	if (memory.evidence.length > 0) {
		lines.push("### Evidence")
		for (const e of memory.evidence) {
			const range = e.lines ? `:${e.lines[0]}-${e.lines[1]}` : ""
			const result = e.result ? ` — ${e.result}` : ""
			lines.push(`- [${e.type}] ${e.reference}${range}${result}`)
		}
		lines.push("")
	}
	return lines.join("\n")
}