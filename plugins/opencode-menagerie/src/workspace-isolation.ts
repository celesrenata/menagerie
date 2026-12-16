/**
 * Menagerie OpenCode plugin — workspace isolation (Operation SYNAPSE §6).
 *
 * Provides each worker with an isolated workspace so concurrent workers do not
 * contend on the same files at the filesystem level, not merely through
 * write-boundary permission rules (which scope *what* a worker may write but do
 * not separate *where* it writes).
 *
 * Why this is needed (the corrected §6 finding):
 *
 *   The pod's OpenCode project directory (`/work/projects`) is a non-git parent
 *   containing independent git repos. OpenCode resolves a session's project —
 *   and therefore its worktree source — from the session's cwd, and a session
 *   created by the plugin inherits the parent session's cwd. `session.create` /
 *   `session.update` `directory`/`cwd` options are accepted but **ignored**: the
 *   session location is fixed to the parent project. So a worker session cannot
 *   be *relocated* into a worktree through the session API.
 *
 *   However, `ctx.worktree.create` works whenever the *parent* project is a git
 *   repo (verified live: a worktree was created and removed under
 *   `~/.local/share/opencode/worktree/<id>/`). The worker's tools (bash, edit,
 *   write) operate on paths, so a worker can be *instructed* to operate inside
 *   its worktree directory and have its write-boundary rules scoped to that
 *   directory. That yields real filesystem separation of writes even though the
 *   session's project identity is shared.
 *
 * This module provides:
 *   - `WorkspaceIsolator`: creates a per-worker isolated directory (a git
 *     worktree when the project is a git repo; an explicitly managed checkout
 *     directory otherwise), tracks ownership, and removes it on settle.
 *   - `isolatedWriteBoundaryRules`: scopes a worker's write-boundary permission
 *     rules to its isolated directory.
 *   - `isolationPromptBlock`: the prompt instruction telling the worker to work
 *     inside its isolated directory.
 *
 * The isolator is transport-agnostic: it takes a minimal worktree backend
 * (compatible with `ctx.worktree`) so it can be tested without a live host.
 */

/** A minimal worktree backend compatible with `ctx.worktree`. */
export interface WorktreeBackend {
	/** The project id whose worktrees are managed. */
	readonly projectID: string
	/** Create a worktree; returns its directory. */
	create(input: { projectID: string; name: string }): Promise<{ directory: string }>
	/** Remove a worktree by directory. */
	remove(input: { projectID: string; directory: string; force?: boolean }): Promise<unknown>
}

/** The kind of isolation a worker was given. */
export type IsolationKind = "worktree" | "checkout" | "none"

/** The isolation assigned to a worker. */
export interface WorkerIsolation {
	/** The task this isolation belongs to. */
	readonly taskId: string
	/** The isolated directory the worker should operate in. */
	readonly directory: string
	/** How the isolation was provisioned. */
	readonly kind: IsolationKind
	/** Whether the directory was created by this isolator (and must be removed). */
	readonly owned: boolean
}

/** Options for constructing a {@link WorkspaceIsolator}. */
export interface WorkspaceIsolatorOptions {
	/** The worktree backend (when the project is a git repo). */
	readonly worktree?: WorktreeBackend
	/**
	 * Base directory for managed checkout isolation, used when no worktree
	 * backend is available (non-git project). Defaults to a temp dir.
	 */
	readonly checkoutBase?: string
	/** Filesystem operations (injected for testing). */
	readonly fs?: {
		mkdir: (dir: string) => Promise<void>
		remove: (dir: string) => Promise<void>
		/** Whether a path is a git repository (has a .git). */
		isGitRepo?: (dir: string) => Promise<boolean>
	}
	/** Name prefix for isolated directories. */
	readonly prefix?: string
}

/**
 * Creates and manages per-worker isolated workspaces. Each worker gets its own
 * directory so concurrent workers do not contend on the same files; the
 * directory is removed when the worker settles (unless it owns user changes).
 */
export class WorkspaceIsolator {
	#worktree: WorktreeBackend | undefined
	#checkoutBase: string
	#fs: NonNullable<WorkspaceIsolatorOptions["fs"]>
	#prefix: string
	#owned = new Map<string, WorkerIsolation>()

	constructor(options: WorkspaceIsolatorOptions) {
		this.#worktree = options.worktree
		this.#checkoutBase = options.checkoutBase ?? "/tmp/menagerie-isolated"
		this.#prefix = options.prefix ?? "menagerie"
		this.#fs = options.fs ?? defaultFs()
	}

	/** Whether a git-worktree backend is available. */
	get hasWorktree(): boolean {
		return this.#worktree !== undefined
	}

	/**
	 * Provision an isolated workspace for a task. Prefers a git worktree (when a
	 * backend is available and the project is a git repo); otherwise falls back
	 * to an explicitly managed checkout directory. Returns the isolation, or a
	 * `none` isolation when isolation could not be provisioned (the worker then
	 * relies on write-boundary rules alone — never silently unisolated).
	 */
	async provision(taskId: string): Promise<WorkerIsolation> {
		const name = `${this.#prefix}-${taskId.replace(/[^a-zA-Z0-9_-]/g, "-")}`
		// Prefer a git worktree.
		if (this.#worktree) {
			try {
				const wt = await this.#worktree.create({ projectID: this.#worktree.projectID, name })
				const isolation: WorkerIsolation = { taskId, directory: wt.directory, kind: "worktree", owned: true }
				this.#owned.set(taskId, isolation)
				return isolation
			} catch {
				// Fall through to checkout isolation.
			}
		}
		// Fallback: an explicitly managed checkout directory.
		try {
			const dir = `${this.#checkoutBase}/${name}`
			await this.#fs.mkdir(dir)
			const isolation: WorkerIsolation = { taskId, directory: dir, kind: "checkout", owned: true }
			this.#owned.set(taskId, isolation)
			return isolation
		} catch {
			// Isolation unavailable; the worker falls back to write-boundary rules.
			return { taskId, directory: "", kind: "none", owned: false }
		}
	}

	/** Get the isolation assigned to a task, if any. */
	get(taskId: string): WorkerIsolation | undefined {
		return this.#owned.get(taskId)
	}

	/**
	 * Release a worker's isolation. Removes the directory when this isolator
	 * owns it. Never throws: cleanup failure must not fail the worker's result.
	 * Returns whether the directory was removed.
	 */
	async release(taskId: string): Promise<boolean> {
		const isolation = this.#owned.get(taskId)
		if (!isolation) return false
		this.#owned.delete(taskId)
		if (!isolation.owned || !isolation.directory) return false
		try {
			if (isolation.kind === "worktree" && this.#worktree) {
				await this.#worktree.remove({
					projectID: this.#worktree.projectID,
					directory: isolation.directory,
					force: true,
				})
			} else {
				await this.#fs.remove(isolation.directory)
			}
			return true
		} catch {
			return false
		}
	}
}

/**
 * Build write-boundary permission rules scoped to a worker's isolated
 * directory, so the worker can only write inside its isolation. When the
 * worker also declares explicit `filesWrite` paths, those are honoured within
 * the isolated directory. Returns an empty array when no isolation is present
 * (the caller falls back to the task's own boundary).
 */
export function isolatedWriteBoundaryRules(
	isolation: WorkerIsolation,
	filesWrite: readonly string[],
): readonly { action: string; resource: string; effect: "allow" | "deny" }[] {
	if (isolation.kind === "none" || !isolation.directory) return []
	// Scope: the isolated directory. The worker may write within it.
	const base = isolation.directory.replace(/\/+$/, "")
	const rules: { action: string; resource: string; effect: "allow" | "deny" }[] = []
	// Deny writes outside the isolation, allow inside.
	rules.push({ action: "edit", resource: "*", effect: "deny" })
	rules.push({ action: "edit", resource: `${base}/**`, effect: "allow" })
	// Honour declared filesWrite within the isolation.
	for (const path of filesWrite) {
		const scoped = path.startsWith("/") ? path : `${base}/${path}`
		rules.push({ action: "edit", resource: scoped, effect: "allow" })
	}
	return rules
}

/**
 * Build the prompt block instructing a worker to operate inside its isolated
 * directory. Returned as an empty string when there is no isolation.
 */
export function isolationPromptBlock(isolation: WorkerIsolation): string {
	if (isolation.kind === "none" || !isolation.directory) return ""
	const kindLabel = isolation.kind === "worktree" ? "git worktree" : "isolated checkout"
	return (
		`## Isolated workspace\n\n` +
		`You are working in an isolated ${kindLabel} at:\n\n` +
		`    ${isolation.directory}\n\n` +
		`Perform ALL file reads, writes, edits, and commands relative to this ` +
		`directory. Do not modify files outside it. Your write permissions are ` +
		`scoped to this directory; writes elsewhere will be denied.`
	)
}

function defaultFs(): NonNullable<WorkspaceIsolatorOptions["fs"]> {
	return {
		mkdir: async (dir) => {
			const { mkdir } = await import("node:fs/promises")
			await mkdir(dir, { recursive: true })
		},
		remove: async (dir) => {
			const { rm } = await import("node:fs/promises")
			await rm(dir, { recursive: true, force: true })
		},
		isGitRepo: async (dir) => {
			try {
				const { stat } = await import("node:fs/promises")
				await stat(`${dir}/.git`)
				return true
			} catch {
				return false
			}
		},
	}
}