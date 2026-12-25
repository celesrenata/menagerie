// npx vitest run core/task/__tests__/parallelPatchIntegration.spec.ts
import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execa } from "execa"

import {
	collectCandidatePatches,
	findUnintegratedWorkerPatches,
	patchAppliesCleanly,
} from "../parallelPatchIntegration"

describe("parallel patch integration audit", () => {
	let temporary: string
	let storageRoot: string
	let repo: string

	const git = (...args: string[]) => execa("git", args, { cwd: repo })

	beforeEach(async () => {
		temporary = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-patch-integration-"))
		storageRoot = path.join(temporary, "storage")
		repo = path.join(temporary, "repo")
		await fs.mkdir(storageRoot, { recursive: true })
		await fs.mkdir(repo, { recursive: true })
		await git("init", "-q")
		await git("config", "user.name", "Test")
		await git("config", "user.email", "test@localhost")
		await fs.writeFile(path.join(repo, "tracked.txt"), "base\n")
		await git("add", ".")
		await git("commit", "-qm", "base")
	})

	afterEach(async () => {
		await fs.rm(temporary, { recursive: true, force: true })
	})

	/** Write a batch manifest + worker record + patch file the way runParallelTasks does. */
	async function writeBatch(opts: {
		batchId: string
		parentTaskId: string
		workerName: string
		state: string
		patchContents: string
	}): Promise<string> {
		const directory = path.join(storageRoot, "parallel-tasks", opts.batchId)
		await fs.mkdir(directory, { recursive: true })
		const patchPath = path.join(directory, "worker-1.patch")
		await fs.writeFile(patchPath, opts.patchContents)
		await fs.writeFile(
			path.join(directory, "manifest.json"),
			JSON.stringify({
				parentTaskId: opts.parentTaskId,
				tasks: [{ name: opts.workerName, mode: "code", state: "queued" }],
			}),
		)
		await fs.writeFile(
			path.join(directory, "worker-1.json"),
			JSON.stringify({ name: opts.workerName, state: opts.state, patch: patchPath }),
		)
		return patchPath
	}

	describe("collectCandidatePatches", () => {
		it("lists a completed worker's non-empty patch as a candidate", async () => {
			await writeBatch({
				batchId: "b1",
				parentTaskId: "parent-1",
				workerName: "api",
				state: "completed",
				patchContents: "diff --git a/tracked.txt b/tracked.txt\n",
			})
			const candidates = await collectCandidatePatches({ storageRoot, parentTaskId: "parent-1" })
			expect(candidates).toHaveLength(1)
			expect(candidates[0]).toMatchObject({ batchId: "b1", workerName: "api" })
			expect(candidates[0]!.patchPath).toContain("worker-1.patch")
		})

		it("ignores workers that are not completed or failed", async () => {
			await writeBatch({ batchId: "b1", parentTaskId: "p", workerName: "cancel", state: "cancelled", patchContents: "x" })
			await writeBatch({ batchId: "b2", parentTaskId: "p", workerName: "queued", state: "queued", patchContents: "x" })
			await writeBatch({ batchId: "b3", parentTaskId: "p", workerName: "failed", state: "failed", patchContents: "x" })
			const candidates = await collectCandidatePatches({ storageRoot, parentTaskId: "p" })
			expect(candidates.map((c) => c.workerName)).toEqual(["failed"])
		})

		it("ignores an empty patch file (read-only worker exported nothing)", async () => {
			await writeBatch({ batchId: "b1", parentTaskId: "p", workerName: "reader", state: "completed", patchContents: "" })
			const candidates = await collectCandidatePatches({ storageRoot, parentTaskId: "p" })
			expect(candidates).toHaveLength(0)
		})

		it("ignores a missing patch file", async () => {
			const directory = path.join(storageRoot, "parallel-tasks", "b1")
			await fs.mkdir(directory, { recursive: true })
			await fs.writeFile(
				path.join(directory, "manifest.json"),
				JSON.stringify({ parentTaskId: "p", tasks: [{ name: "api", state: "completed" }] }),
			)
			await fs.writeFile(
				path.join(directory, "worker-1.json"),
				JSON.stringify({ name: "api", state: "completed", patch: path.join(directory, "absent.patch") }),
			)
			const candidates = await collectCandidatePatches({ storageRoot, parentTaskId: "p" })
			expect(candidates).toHaveLength(0)
		})

		it("ignores batches belonging to another parent and aged-out batches", async () => {
			await writeBatch({ batchId: "other", parentTaskId: "someone-else", workerName: "x", state: "completed", patchContents: "x" })
			await writeBatch({ batchId: "aged", parentTaskId: "p", workerName: "y", state: "completed", patchContents: "x" })
			const agedManifest = path.join(storageRoot, "parallel-tasks", "aged", "manifest.json")
			const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000
			await fs.utimes(agedManifest, eightDaysAgo, eightDaysAgo)
			const candidates = await collectCandidatePatches({ storageRoot, parentTaskId: "p" })
			expect(candidates).toHaveLength(0)
		})

		it("returns no candidates when the storage root does not exist", async () => {
			const candidates = await collectCandidatePatches({
				storageRoot: path.join(temporary, "absent-storage"),
				parentTaskId: "p",
			})
			expect(candidates).toHaveLength(0)
		})
	})

	describe("patchAppliesCleanly (the oracle)", () => {
		it("is true for a patch that still applies to the workspace", async () => {
			await git("checkout", "-qb", "worker")
			await fs.writeFile(path.join(repo, "tracked.txt"), "base\nworker change\n")
			await git("add", ".")
			await git("commit", "-qm", "worker change")
			const base = (await git("rev-parse", "worker~1")).stdout
			const { stdout: diff } = await git("diff", "--full-index", base, "worker")
			const patchPath = path.join(temporary, "worker.patch")
			await fs.writeFile(patchPath, diff + "\n")
			await git("checkout", "-q", "master").catch(() => git("checkout", "-q", "main"))

			expect(await patchAppliesCleanly(patchPath, repo)).toBe(true)
		})

		it("is false once the patch has been applied to the workspace", async () => {
			await git("checkout", "-qb", "worker")
			await fs.writeFile(path.join(repo, "tracked.txt"), "base\nworker change\n")
			await git("add", ".")
			await git("commit", "-qm", "worker change")
			const base = (await git("rev-parse", "worker~1")).stdout
			const { stdout: diff } = await git("diff", "--full-index", base, "worker")
			const patchPath = path.join(temporary, "worker.patch")
			await fs.writeFile(patchPath, diff + "\n")
			await git("checkout", "-q", "master").catch(() => git("checkout", "-q", "main"))

			await git("apply", patchPath)
			expect(await patchAppliesCleanly(patchPath, repo)).toBe(false)
		})

		it("fails open (false) outside a git repository", async () => {
			const notRepo = path.join(temporary, "not-a-repo")
			await fs.mkdir(notRepo, { recursive: true })
			const patchPath = path.join(temporary, "worker.patch")
			await fs.writeFile(patchPath, "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+hi\n")
			expect(await patchAppliesCleanly(patchPath, notRepo)).toBe(false)
		})

		it("fails open (false) for an empty patch", async () => {
			const patchPath = path.join(temporary, "empty.patch")
			await fs.writeFile(patchPath, "")
			expect(await patchAppliesCleanly(patchPath, repo)).toBe(false)
		})
	})

	describe("findUnintegratedWorkerPatches (end to end)", () => {
		it("reports a pending patch and clears it after the parent applies it", async () => {
			await git("checkout", "-qb", "worker")
			await fs.writeFile(path.join(repo, "tracked.txt"), "base\nworker change\n")
			await git("add", ".")
			await git("commit", "-qm", "worker change")
			const base = (await git("rev-parse", "worker~1")).stdout
			const { stdout: diff } = await git("diff", "--full-index", base, "worker")
			const patchPath = await writeBatch({
				batchId: "b1",
				parentTaskId: "parent-1",
				workerName: "api",
				state: "completed",
				patchContents: diff + "\n",
			})
			await git("checkout", "-q", "master").catch(() => git("checkout", "-q", "main"))

			const pending = await findUnintegratedWorkerPatches({
				storageRoot,
				parentTaskId: "parent-1",
				parentCwd: repo,
			})
			expect(pending).toHaveLength(1)
			expect(pending[0]).toMatchObject({ batchId: "b1", workerName: "api", patchPath })

			// The parent integrates the patch; the gate must now clear.
			await git("apply", patchPath)
			const afterIntegration = await findUnintegratedWorkerPatches({
				storageRoot,
				parentTaskId: "parent-1",
				parentCwd: repo,
			})
			expect(afterIntegration).toHaveLength(0)
		})

		it("reports nothing when no batch exists for the parent", async () => {
			const result = await findUnintegratedWorkerPatches({
				storageRoot,
				parentTaskId: "parent-1",
				parentCwd: repo,
			})
			expect(result).toHaveLength(0)
		})
	})
})