import path from "node:path"
import * as fs from "node:fs/promises"

import { execa } from "execa"

import { MAX_BATCH_AGE_MS } from "./parallelTaskRetention"

/**
 * Patch-integration audit for a parallel_tasks parent.
 *
 * `runParallelTasks` exports every settled worker's diff to
 * `<globalStorage>/parallel-tasks/<batchId>/worker-N.patch` and hands the path to
 * the parent, but nothing in the runtime applies it: integration is the parent
 * orchestrator's job ("The parent must review and integrate the returned patches;
 * no changes are automatically applied"). A parent that hallucinates the
 * integration step can then call `attempt_completion` while the worker work sits
 * untouched in its worktree — the exact SM89 failure this module closes.
 *
 * The oracle is deliberately conservative. `git apply --check <patch>` in the
 * parent workspace exits 0 only when the patch still applies cleanly, which is
 * proof the parent has NOT applied it (applying a patch twice fails the second
 * time). Any other outcome — already applied, later drift, empty patch, missing
 * file, non-repo workspace — fails open so the gate never deadlocks a parent that
 * already reconciled the work or never had work to reconcile. `--3way` is
 * deliberately NOT used: a three-way reverse check reports success even for a
 * never-applied patch, which would make the oracle unsound.
 */

/** A worker whose saved patch is still applicable to the parent workspace. */
export interface UnintegratedPatch {
	readonly batchId: string
	readonly workerName: string
	readonly patchPath: string
}

type SavedWorker = {
	name?: string
	state?: string
	patch?: string
}

type SavedBatch = {
	parentTaskId?: string
	tasks?: SavedWorker[]
}

// Real manifests are a few KB; anything past this is not a batch record and is
// skipped without reading (same bound as parallelTaskRecovery).
const MAX_MANIFEST_BYTES = 1024 * 1024

async function readJson<T>(file: string): Promise<T | undefined> {
	try {
		if ((await fs.stat(file)).size > MAX_MANIFEST_BYTES) return undefined
		return JSON.parse(await fs.readFile(file, "utf8")) as T
	} catch {
		return undefined
	}
}

/** True when the worker's state expects its patch to be reconciled by the parent. */
function expectsIntegration(state: string | undefined): boolean {
	// `completed` and `failed` workers both leave a patch the parent owns. A
	// `cancelled` worker is an explicit discard; queued/running workers have not
	// exported a patch yet.
	return state === "completed" || state === "failed"
}

/**
 * Enumerate this parent's saved worker patches that belong in the workspace but
 * may not have been applied. Pure filesystem work: it reports every candidate
 * (settled worker with a non-empty patch file); the caller decides which still
 * apply via {@link patchAppliesCleanly}.
 */
export async function collectCandidatePatches(opts: {
	storageRoot: string
	parentTaskId: string
}): Promise<UnintegratedPatch[]> {
	const root = path.join(opts.storageRoot, "parallel-tasks")
	let entries: string[]
	try {
		entries = await fs.readdir(root)
	} catch {
		return []
	}
	const oldestAllowed = Date.now() - MAX_BATCH_AGE_MS
	const candidates: UnintegratedPatch[] = []
	for (const entry of entries) {
		const directory = path.join(root, entry)
		const manifestPath = path.join(directory, "manifest.json")
		// Age-bound before reading so a stale batch cannot shadow a current one.
		let modified: number
		try {
			modified = (await fs.stat(manifestPath)).mtimeMs
		} catch {
			continue
		}
		if (modified < oldestAllowed) continue
		const manifest = await readJson<SavedBatch>(manifestPath)
		if (manifest?.parentTaskId !== opts.parentTaskId || !Array.isArray(manifest.tasks)) continue
		const tasks = manifest.tasks
		for (let index = 0; index < tasks.length; index++) {
			// The worker record is authoritative for the patch path; the manifest
			// task carries the state. Merge saved-over-manifest like the recovery
			// reminder does (same index alignment).
			const saved = await readJson<SavedWorker>(path.join(directory, `worker-${index + 1}.json`))
			const worker = { ...tasks[index], ...saved }
			if (!expectsIntegration(worker.state)) continue
			const patchPath = worker.patch
			if (!patchPath) continue
			try {
				if ((await fs.stat(patchPath)).size === 0) continue
			} catch {
				continue
			}
			candidates.push({ batchId: entry, workerName: worker.name ?? `worker-${index + 1}`, patchPath })
		}
	}
	return candidates
}

/**
 * `git apply --check` in the parent workspace. Exit 0 means the patch still
 * applies cleanly (not yet integrated); every other exit code — including the
 * "No valid patches in input" code for an empty patch and fatal errors outside a
 * repository — fails open. Never throws.
 */
export async function patchAppliesCleanly(patchPath: string, parentCwd: string): Promise<boolean> {
	try {
		const result = await execa("git", ["apply", "--check", patchPath], {
			cwd: parentCwd,
			reject: false,
		})
		return result.exitCode === 0
	} catch {
		return false
	}
}

/**
 * The parent's unintegrated worker patches: settled workers whose saved diff
 * still applies cleanly to the workspace. An empty array means every patch is
 * either applied, drifted, empty, or absent — safe to complete.
 */
export async function findUnintegratedWorkerPatches(opts: {
	storageRoot: string
	parentTaskId: string
	parentCwd: string
}): Promise<UnintegratedPatch[]> {
	const candidates = await collectCandidatePatches({
		storageRoot: opts.storageRoot,
		parentTaskId: opts.parentTaskId,
	})
	const unintegrated: UnintegratedPatch[] = []
	for (const candidate of candidates) {
		if (await patchAppliesCleanly(candidate.patchPath, opts.parentCwd)) {
			unintegrated.push(candidate)
		}
	}
	return unintegrated
}