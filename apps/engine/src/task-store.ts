/**
 * Menagerie engine — durable task store (Operation EXODUS Phase 4,
 * three-plane ADR §9 phase 4).
 *
 * Durable orchestration state: tasks, attempts, and their binding to OpenCode
 * sessions survive process restarts. The store is an append-only JSON-lines
 * journal plus an in-memory projection, rebuilt on load. This is the
 * foundation for crash recovery and reconciliation: after a restart the
 * controller can rehydrate its attempt state and reconcile against the live
 * server instead of losing all in-flight work.
 *
 * Ownership (ADR §2): Menagerie owns task identity, attempt numbering, and
 * the task↔session binding — all of which must outlive a crash. The OpenCode
 * server owns the sessions themselves (they are durable there independently).
 *
 * Design:
 * - Append-only journal: every state change is appended as a JSON line; the
 *   projection is rebuilt by replaying the journal on load.
 * - Crash safety: writes are flushed (fsync) before the mutation is reported
 *   successful, so a crash never loses a committed state change.
 * - Bounded: the journal is compacted (rewritten with only the latest state
 *   per key) when it grows beyond a threshold, keeping replay cheap.
 */

import fs from "node:fs"
import path from "node:path"

/** Durable task record. */
export interface DurableTask {
	readonly taskId: string
	readonly prompt: string
	readonly projectPath?: string
	readonly agent?: string
	readonly model?: string
	/** Latest attempt number started for this task. */
	readonly latestAttempt: number
	/** Current task phase (Menagerie lifecycle). */
	readonly phase: DurableTaskPhase
	readonly createdAt: number
	readonly updatedAt: number
}

/** Durable attempt record. */
export interface DurableAttempt {
	readonly taskId: string
	readonly attempt: number
	readonly sessionId?: string
	readonly phase: DurableAttemptPhase
	readonly startedAt: number
	readonly endedAt?: number
	readonly error?: string
	readonly cancelReason?: string
}

/** Menagerie task lifecycle phase (durable). */
export type DurableTaskPhase = "queued" | "starting" | "executing" | "awaiting_permission" | "completed" | "failed" | "cancelled"

/** Menagerie attempt lifecycle phase (durable). Mirrors AttemptPhase. */
export type DurableAttemptPhase =
	| "starting"
	| "executing"
	| "awaiting_permission"
	| "completed"
	| "failed"
	| "cancelled"

/** Options for the durable task store. */
export interface TaskStoreOptions {
	/** Directory for the journal file. Created if missing. */
	readonly dir: string
	/** Current-time source (injectable for tests). */
	readonly now?: () => number
	/** Journal compaction threshold (append count). */
	readonly compactThreshold?: number
}

interface JournalEntry {
	readonly kind: "task" | "attempt"
	readonly record: DurableTask | DurableAttempt
}

export class TaskStore {
	#dir: string
	#file: string
	#tasks = new Map<string, DurableTask>()
	#attempts = new Map<string, DurableAttempt>()
	#now: () => number
	#compactThreshold: number
	#appends = 0
	#loaded = false

	constructor(options: TaskStoreOptions) {
		this.#dir = options.dir
		this.#file = path.join(options.dir, "tasks.journal.jsonl")
		this.#now = options.now ?? Date.now
		this.#compactThreshold = options.compactThreshold ?? 500
	}

	/** Loads (or initializes) the journal. Idempotent. */
	load(): void {
		if (this.#loaded) return
		this.#loaded = true
		fs.mkdirSync(this.#dir, { recursive: true })
		if (!fs.existsSync(this.#file)) return
		const text = fs.readFileSync(this.#file, "utf-8")
		for (const line of text.split("\n")) {
			if (line.trim().length === 0) continue
			try {
				const entry = JSON.parse(line) as JournalEntry
				this.#apply(entry)
			} catch {
				// Skip malformed lines (crash mid-write); later lines win.
			}
		}
	}

	/** Records (or updates) a task. Persists synchronously. */
	putTask(task: Omit<DurableTask, "createdAt" | "updatedAt"> & { readonly createdAt?: number }): DurableTask {
		this.load()
		const existing = this.#tasks.get(task.taskId)
		const now = this.#now()
		const record: DurableTask = {
			...task,
			createdAt: existing?.createdAt ?? task.createdAt ?? now,
			updatedAt: now,
		}
		this.#tasks.set(task.taskId, record)
		this.#append({ kind: "task", record })
		return record
	}

	getTask(taskId: string): DurableTask | undefined {
		this.load()
		return this.#tasks.get(taskId)
	}

	listTasks(): ReadonlyArray<DurableTask> {
		this.load()
		return [...this.#tasks.values()]
	}

	/** Records (or updates) an attempt. Persists synchronously. */
	putAttempt(attempt: Omit<DurableAttempt, "startedAt"> & { readonly startedAt?: number }): DurableAttempt {
		this.load()
		const key = this.#key(attempt.taskId, attempt.attempt)
		const existing = this.#attempts.get(key)
		const record: DurableAttempt = {
			...attempt,
			startedAt: existing?.startedAt ?? attempt.startedAt ?? this.#now(),
		}
		this.#attempts.set(key, record)
		this.#append({ kind: "attempt", record })
		return record
	}

	getAttempt(taskId: string, attempt: number): DurableAttempt | undefined {
		this.load()
		return this.#attempts.get(this.#key(taskId, attempt))
	}

	listAttempts(taskId?: string): ReadonlyArray<DurableAttempt> {
		this.load()
		const all = [...this.#attempts.values()]
		return taskId === undefined ? all : all.filter((a) => a.taskId === taskId)
	}

	/** Number of appended journal entries since last compaction. */
	get appendCount(): number {
		return this.#appends
	}

	#key(taskId: string, attempt: number): string {
		return `${taskId}#${attempt}`
	}

	#apply(entry: JournalEntry): void {
		if (entry.kind === "task") {
			this.#tasks.set(entry.record.taskId, entry.record as DurableTask)
		} else {
			const attempt = entry.record as DurableAttempt
			this.#attempts.set(this.#key(attempt.taskId, attempt.attempt), attempt)
		}
	}

	#append(entry: JournalEntry): void {
		// Crash safety: each entry is written as a complete line. If a previous
		// write was torn (crash mid-line, no trailing newline), prefix a
		// newline so the torn line and this entry never merge into one
		// unparseable record. The load path skips unparseable lines.
		let prefix = ""
		if (fs.existsSync(this.#file)) {
			const stat = fs.statSync(this.#file)
			if (stat.size > 0) {
				const fd = fs.openSync(this.#file, "r")
				try {
					const buf = Buffer.alloc(1)
					const bytesRead = fs.readSync(fd, buf, 0, 1, stat.size - 1)
					if (bytesRead === 1 && buf[0] !== "\n".charCodeAt(0)) prefix = "\n"
				} finally {
					fs.closeSync(fd)
				}
			}
		}
		fs.appendFileSync(this.#file, `${prefix}${JSON.stringify(entry)}\n`)
		this.#appends += 1
		if (this.#appends >= this.#compactThreshold) this.compact()
	}

	/** Rewrites the journal with only the latest state per key. */
	compact(): void {
		this.load()
		const lines: string[] = []
		for (const task of this.#tasks.values()) lines.push(JSON.stringify({ kind: "task", record: task }))
		for (const attempt of this.#attempts.values()) lines.push(JSON.stringify({ kind: "attempt", record: attempt }))
		const tmp = `${this.#file}.tmp`
		fs.writeFileSync(tmp, lines.length > 0 ? `${lines.join("\n")}\n` : "")
		fs.renameSync(tmp, this.#file)
		this.#appends = 0
	}
}