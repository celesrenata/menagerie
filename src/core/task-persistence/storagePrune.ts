import { execFile } from "child_process"
import fs from "fs/promises"
import * as path from "path"
import { promisify } from "util"

import type {
	HistoryItem,
	StoragePruneEntry,
	StoragePruneMode,
	StoragePrunePlan,
	StorageUsageSummary,
} from "@roo-code/types"

const execFileAsync = promisify(execFile)
const DAY_MS = 24 * 60 * 60 * 1000
const CHECKPOINTS_DIR = "checkpoints"

/** Statuses that mean a task may still be doing work or waiting on a child. */
const PROTECTED_STATUSES: ReadonlySet<string> = new Set(["active", "delegated"])

export interface PlanStoragePruneInput {
	/** Resolved base storage path (the directory that contains `tasks/`). */
	storageBasePath: string
	historyItems: HistoryItem[]
	/** Task ids that are loaded in memory right now (task stack, parallel workers). */
	liveTaskIds: ReadonlySet<string>
	mode: StoragePruneMode
	olderThanDays: number
	keepRecent: number
	now?: number
}

/** Size of a directory tree in bytes. Uses `du` where available, otherwise walks the tree. */
export async function directorySizeBytes(dir: string): Promise<number> {
	if (process.platform !== "win32") {
		try {
			const { stdout } = await execFileAsync("du", ["-sk", dir], { maxBuffer: 1024 * 1024 })
			const kb = Number.parseInt(stdout.split(/\s+/)[0] ?? "", 10)
			if (Number.isFinite(kb)) {
				return kb * 1024
			}
		} catch {
			// Fall through to the manual walk.
		}
	}
	return walkSize(dir)
}

async function walkSize(dir: string): Promise<number> {
	let total = 0
	let entries
	try {
		entries = await fs.readdir(dir, { withFileTypes: true })
	} catch {
		return 0
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name)
		try {
			if (entry.isDirectory()) {
				total += await walkSize(full)
			} else {
				total += (await fs.lstat(full)).size
			}
		} catch {
			// File vanished mid-walk; ignore.
		}
	}
	return total
}

async function listTaskDirs(storageBasePath: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(path.join(storageBasePath, "tasks"), { withFileTypes: true })
		return entries.filter((e) => e.isDirectory()).map((e) => e.name)
	} catch {
		return []
	}
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.access(p)
		return true
	} catch {
		return false
	}
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array<R>(items.length)
	let next = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++
			results[i] = await fn(items[i]!)
		}
	})
	await Promise.all(workers)
	return results
}

export async function getStorageUsageSummary(storageBasePath: string): Promise<StorageUsageSummary> {
	const ids = await listTaskDirs(storageBasePath)
	const sizes = await mapLimit(ids, 8, async (id) => {
		const taskDir = path.join(storageBasePath, "tasks", id)
		const cpDir = path.join(taskDir, CHECKPOINTS_DIR)
		const hasCheckpoints = await pathExists(cpDir)
		const [total, checkpoints] = await Promise.all([
			directorySizeBytes(taskDir),
			hasCheckpoints ? directorySizeBytes(cpDir) : Promise.resolve(0),
		])
		return { total, checkpoints, hasCheckpoints }
	})
	return {
		totalBytes: sizes.reduce((a, s) => a + s.total, 0),
		checkpointBytes: sizes.reduce((a, s) => a + s.checkpoints, 0),
		taskDirCount: ids.length,
		taskDirsWithCheckpoints: sizes.filter((s) => s.hasCheckpoints).length,
	}
}

function titleOf(item: HistoryItem | undefined, fallback: string): string {
	const text = item?.task?.trim()
	return text ? text.slice(0, 120) : fallback
}

/**
 * Compute which tasks a prune would touch and how many bytes it would free. Read-only.
 *
 * - `checkpoints`: removes `tasks/<id>/checkpoints` only; conversation history is kept.
 *   Directories with no history entry are included, using the directory mtime as their age.
 * - `tasks`: deletes whole task trees. Only root tasks are candidates; their subtasks go with
 *   them. A tree is skipped when any task in it is live or in an active/delegated state.
 *
 * In both modes the `keepRecent` newest candidates and anything newer than `olderThanDays`
 * are kept. Live tasks are never touched; active/delegated tasks are protected only while
 * they are newer than `olderThanDays` (older ones are stale leftovers of ended sessions).
 */
export async function planStoragePrune(input: PlanStoragePruneInput): Promise<StoragePrunePlan> {
	const now = input.now ?? Date.now()
	const cutoff = now - Math.max(0, input.olderThanDays) * DAY_MS
	const keepRecent = Math.max(0, Math.floor(input.keepRecent))
	const byId = new Map(input.historyItems.map((item) => [item.id, item]))
	// A task loaded in memory is always protected. A persisted active/delegated status only
	// protects a task touched inside the age window: sessions that end abruptly leave tasks
	// marked active forever, and trusting that alone pinned whole stale trees (tens of GB).
	const isProtectedItem = (id: string) => {
		if (input.liveTaskIds.has(id)) {
			return true
		}
		const item = byId.get(id)
		return PROTECTED_STATUSES.has(item?.status ?? "") && (item?.ts ?? 0) >= cutoff
	}

	interface Candidate {
		taskId: string
		ts: number
		/** Directories whose bytes would be freed. */
		dirs: string[]
		title: string
	}
	const candidates: Candidate[] = []
	let protectedCount = 0

	if (input.mode === "checkpoints") {
		const ids = await listTaskDirs(input.storageBasePath)
		for (const id of ids) {
			const taskDir = path.join(input.storageBasePath, "tasks", id)
			const cpDir = path.join(taskDir, CHECKPOINTS_DIR)
			if (!(await pathExists(cpDir))) {
				continue
			}
			if (isProtectedItem(id)) {
				protectedCount++
				continue
			}
			const item = byId.get(id)
			let ts = item?.ts
			if (ts === undefined) {
				try {
					ts = (await fs.stat(taskDir)).mtimeMs
				} catch {
					continue
				}
			}
			candidates.push({ taskId: id, ts, dirs: [cpDir], title: titleOf(item, id) })
		}
	} else {
		const descendants = (id: string, seen = new Set<string>()): string[] => {
			const out: string[] = []
			for (const childId of byId.get(id)?.childIds ?? []) {
				if (seen.has(childId)) {
					continue
				}
				seen.add(childId)
				out.push(childId, ...descendants(childId, seen))
			}
			return out
		}
		for (const item of input.historyItems) {
			if (item.parentTaskId && byId.has(item.parentTaskId)) {
				continue // Subtasks are handled with their root.
			}
			const group = [item.id, ...descendants(item.id)]
			if (group.some(isProtectedItem)) {
				protectedCount++
				continue
			}
			const newest = Math.max(...group.map((id) => byId.get(id)?.ts ?? 0))
			candidates.push({
				taskId: item.id,
				ts: newest,
				dirs: group.map((id) => path.join(input.storageBasePath, "tasks", id)),
				title: titleOf(item, item.id),
			})
		}
	}

	candidates.sort((a, b) => b.ts - a.ts)
	const eligible = candidates.slice(keepRecent).filter((c) => c.ts < cutoff)
	const entries: StoragePruneEntry[] = await mapLimit(eligible, 8, async (c) => {
		const sizes = await Promise.all(c.dirs.map((d) => directorySizeBytes(d)))
		return { taskId: c.taskId, title: c.title, ts: c.ts, bytes: sizes.reduce((a, b) => a + b, 0) }
	})
	entries.sort((a, b) => b.bytes - a.bytes)
	return {
		mode: input.mode,
		entries,
		bytesToFree: entries.reduce((a, e) => a + e.bytes, 0),
		protectedCount,
	}
}

export interface ExecuteStoragePruneInput {
	plan: StoragePrunePlan
	storageBasePath: string
	/** Deletes a whole task (and its subtasks) including history state. */
	deleteTask: (taskId: string) => Promise<void>
}

export interface StoragePruneResult {
	freedBytes: number
	failedTaskIds: string[]
}

/** Carry out a plan. Failures are collected per task; one failure never stops the rest. */
export async function executeStoragePrune(input: ExecuteStoragePruneInput): Promise<StoragePruneResult> {
	let freedBytes = 0
	const failedTaskIds: string[] = []
	for (const entry of input.plan.entries) {
		try {
			if (input.plan.mode === "checkpoints") {
				await fs.rm(path.join(input.storageBasePath, "tasks", entry.taskId, CHECKPOINTS_DIR), {
					recursive: true,
					force: true,
				})
			} else {
				await input.deleteTask(entry.taskId)
			}
			freedBytes += entry.bytes
		} catch {
			failedTaskIds.push(entry.taskId)
		}
	}
	return { freedBytes, failedTaskIds }
}
