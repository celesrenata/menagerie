/**
 * Tracks real task state from engine events and produces the `/status`
 * payload that the codehub reaper polls. State comes from the task loop's own
 * events, never from file mtimes.
 */

export type TrackedTaskStatus = "active" | "interactive" | "idle" | "resumable" | "completed" | "aborted"

export interface TrackedTask {
	id: string
	status: TrackedTaskStatus
	updatedAt: number
	project?: string
}

export interface StatusPayload {
	state: "running" | "idle"
	tasks: Array<{ id: string; status: TrackedTaskStatus; updatedAt: string; project?: string }>
}

const TERMINAL: ReadonlySet<TrackedTaskStatus> = new Set(["completed", "aborted"])

export class StatusTracker {
	private readonly tasks = new Map<string, TrackedTask>()

	constructor(
		private readonly project?: string,
		private readonly now: () => number = Date.now,
	) {}

	set(id: string, status: TrackedTaskStatus): void {
		this.tasks.set(id, { id, status, updatedAt: this.now(), project: this.project })
	}

	/** Terminal tasks stay listed until pruned, so a client can see the last outcome. */
	prune(maxAgeMs: number): void {
		const cutoff = this.now() - maxAgeMs
		for (const [id, task] of this.tasks) {
			if (TERMINAL.has(task.status) && task.updatedAt < cutoff) this.tasks.delete(id)
		}
	}

	/** "running" means at least one task loop is actively executing. */
	snapshot(): StatusPayload {
		const tasks = [...this.tasks.values()]
		return {
			state: tasks.some((t) => t.status === "active") ? "running" : "idle",
			tasks: tasks.map((t) => ({
				id: t.id,
				status: t.status,
				updatedAt: new Date(t.updatedAt).toISOString(),
				...(t.project ? { project: t.project } : {}),
			})),
		}
	}
}
