/**
 * Menagerie OpenCode plugin — handoff artifacts (Operation EXODUS Phase 6,
 * three-plane ADR §9 phase 6).
 *
 * A handoff artifact is a structured record of what a worker session produced
 * and what the next worker (or the control plane) needs to know to continue:
 * the task it worked on, the session that ran it, the files it changed, the
 * decisions it made, and any follow-ups it flagged. Handoff artifacts are the
 * mechanism by which Menagerie's control plane and the in-OpenCode plugin
 * exchange state without coupling task state to session metadata (ADR §10:
 * "Do not put the task graph inside OpenCode session metadata").
 *
 * Artifacts are plain data (JSON-serializable) so they can be persisted by
 * the control plane, transported over the RPC bridge, or written into a
 * worktree as a HANDOFF.md. This module is transport-agnostic.
 */

/** The lifecycle state of a handoff artifact. */
export type HandoffState = "open" | "accepted" | "superseded"

/** One file a worker changed, with the nature of the change. */
export interface HandoffFileChange {
	/** Workspace-relative path. */
	readonly path: string
	/** What happened: created, modified, or deleted. */
	readonly change: "created" | "modified" | "deleted"
}

/** A handoff artifact recording what a worker session produced. */
export interface HandoffArtifact {
	/** Stable artifact identifier. */
	readonly id: string
	/** The task this artifact belongs to. */
	readonly taskId: string
	/** The OpenCode session that produced it. */
	readonly sessionId: string
	/** Attempt number within the task. */
	readonly attempt: number
	/** Short human summary of what was done. */
	readonly summary: string
	/** Files changed by the worker. */
	readonly filesChanged: readonly HandoffFileChange[]
	/** Key decisions made (each a short statement). */
	readonly decisions: readonly string[]
	/** Follow-ups the worker flagged for the next worker or the control plane. */
	readonly followUps: readonly string[]
	/** Lifecycle state. */
	readonly state: HandoffState
	/** When the artifact was created (ms epoch). */
	readonly createdAt: number
}

/** Input for creating a handoff artifact. */
export interface CreateHandoffInput {
	readonly taskId: string
	readonly sessionId: string
	readonly attempt: number
	readonly summary: string
	readonly filesChanged?: readonly HandoffFileChange[]
	readonly decisions?: readonly string[]
	readonly followUps?: readonly string[]
}

/**
 * An optional durable persistence backend for a {@link HandoffStore}. When
 * provided, the store hydrates from it on {@link HandoffStore.hydrate} and
 * saves a snapshot on every mutation, so handoff artifacts survive across
 * worker sessions and plugin reloads. The OpenCode plugin wires this to
 * `ctx.storage`; tests and the embedded host can omit it (in-memory only).
 */
export interface HandoffPersistence {
	/** Load all previously persisted artifacts (empty when none). */
	load(): Promise<readonly HandoffArtifact[]>
	/** Persist the full current snapshot (replaces what was stored before). */
	save(artifacts: readonly HandoffArtifact[]): Promise<void>
}

/** A handoff store: in-memory by default, optionally durable via a backend. */
export class HandoffStore {
	#artifacts = new Map<string, HandoffArtifact>()
	#counter = 0
	#now: () => number
	#persistence: HandoffPersistence | undefined

	constructor(now: () => number = Date.now, persistence?: HandoffPersistence) {
		this.#now = now
		this.#persistence = persistence
	}

	/**
	 * Attach a persistence backend after construction (the plugin constructs the
	 * store before `ctx` is available, then wires `ctx.storage` here in setup).
	 * Does not hydrate; call {@link hydrate} after attaching.
	 */
	setPersistence(persistence: HandoffPersistence): void {
		this.#persistence = persistence
	}

	/**
	 * Load persisted artifacts from the backend into the in-memory map. Call
	 * once after construction when a persistence backend is configured. Idempotent
	 * and safe to skip when there is no backend.
	 */
	async hydrate(): Promise<void> {
		if (!this.#persistence) return
		const loaded = await this.#persistence.load()
		for (const artifact of loaded) {
			this.#artifacts.set(artifact.id, artifact)
			// Keep the id counter ahead of any hydrated handoff_N ids.
			const match = /^handoff_(\d+)$/.exec(artifact.id)
			if (match) {
				const n = Number.parseInt(match[1] as string, 10)
				if (n > this.#counter) this.#counter = n
			}
		}
	}

	/** Persists the current snapshot when a backend is configured. */
	#persist(): void {
		if (!this.#persistence) return
		// Fire-and-forget: persistence is best-effort and must never fail a mutation.
		void this.#persistence.save([...this.#artifacts.values()]).catch(() => {})
	}

	/** Creates a handoff artifact from a worker's report. */
	create(input: CreateHandoffInput): HandoffArtifact {
		this.#counter += 1
		const artifact: HandoffArtifact = {
			id: `handoff_${this.#counter}`,
			taskId: input.taskId,
			sessionId: input.sessionId,
			attempt: input.attempt,
			summary: input.summary,
			filesChanged: input.filesChanged ?? [],
			decisions: input.decisions ?? [],
			followUps: input.followUps ?? [],
			state: "open",
			createdAt: this.#now(),
		}
		this.#artifacts.set(artifact.id, artifact)
		this.#persist()
		return artifact
	}

	get(id: string): HandoffArtifact | undefined {
		return this.#artifacts.get(id)
	}

	/** Lists artifacts, optionally filtered by task. */
	list(taskId?: string): ReadonlyArray<HandoffArtifact> {
		const all = [...this.#artifacts.values()]
		return taskId === undefined ? all : all.filter((a) => a.taskId === taskId)
	}

	/** Marks an artifact accepted (the next worker acknowledged it). */
	accept(id: string): HandoffArtifact | undefined {
		const artifact = this.#artifacts.get(id)
		if (artifact === undefined) return undefined
		const updated = { ...artifact, state: "accepted" as const }
		this.#artifacts.set(id, updated)
		this.#persist()
		return updated
	}

	/** Marks an artifact superseded by a newer one. */
	supersede(id: string): HandoffArtifact | undefined {
		const artifact = this.#artifacts.get(id)
		if (artifact === undefined) return undefined
		const updated = { ...artifact, state: "superseded" as const }
		this.#artifacts.set(id, updated)
		this.#persist()
		return updated
	}

	/** Removes all artifacts (and persists the empty snapshot). */
	clear(): void {
		this.#artifacts.clear()
		this.#counter = 0
		this.#persist()
	}
}

/** Renders a handoff artifact as a Markdown HANDOFF.md document. */
export function renderHandoffMarkdown(artifact: HandoffArtifact): string {
	const lines: string[] = []
	lines.push(`# Handoff: ${artifact.taskId} (attempt ${artifact.attempt})`)
	lines.push("")
	lines.push(`Session: \`${artifact.sessionId}\``)
	lines.push(`State: ${artifact.state}`)
	lines.push(`Created: ${new Date(artifact.createdAt).toISOString()}`)
	lines.push("")
	lines.push("## Summary")
	lines.push("")
	lines.push(artifact.summary)
	if (artifact.filesChanged.length > 0) {
		lines.push("")
		lines.push("## Files changed")
		lines.push("")
		for (const file of artifact.filesChanged) {
			lines.push(`- \`${file.path}\` (${file.change})`)
		}
	}
	if (artifact.decisions.length > 0) {
		lines.push("")
		lines.push("## Decisions")
		lines.push("")
		for (const decision of artifact.decisions) {
			lines.push(`- ${decision}`)
		}
	}
	if (artifact.followUps.length > 0) {
		lines.push("")
		lines.push("## Follow-ups")
		lines.push("")
		for (const followUp of artifact.followUps) {
			lines.push(`- ${followUp}`)
		}
	}
	return `${lines.join("\n")}\n`
}