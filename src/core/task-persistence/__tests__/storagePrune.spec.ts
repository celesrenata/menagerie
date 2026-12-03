import fs from "fs/promises"
import os from "os"
import * as path from "path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { HistoryItem } from "@roo-code/types"

import { executeStoragePrune, getStorageUsageSummary, planStoragePrune } from "../storagePrune"

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 3)

function item(id: string, ageDays: number, extra: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id,
		number: 1,
		ts: NOW - ageDays * DAY,
		task: `task ${id}`,
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		...extra,
	}
}

describe("storagePrune", () => {
	let base: string

	async function makeTask(id: string, checkpointBytes = 0, messageBytes = 10) {
		const dir = path.join(base, "tasks", id)
		await fs.mkdir(dir, { recursive: true })
		await fs.writeFile(path.join(dir, "ui_messages.json"), "x".repeat(messageBytes))
		if (checkpointBytes > 0) {
			await fs.mkdir(path.join(dir, "checkpoints"), { recursive: true })
			await fs.writeFile(path.join(dir, "checkpoints", "blob"), "c".repeat(checkpointBytes))
		}
	}
	const exists = (p: string) =>
		fs.access(p).then(
			() => true,
			() => false,
		)

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "storage-prune-"))
	})
	afterEach(async () => {
		await fs.rm(base, { recursive: true, force: true })
	})

	const baseInput = () => ({ storageBasePath: base, liveTaskIds: new Set<string>(), now: NOW })

	it("reports usage with checkpoint share", async () => {
		await makeTask("a", 20000)
		await makeTask("b")
		const usage = await getStorageUsageSummary(base)
		expect(usage.taskDirCount).toBe(2)
		expect(usage.taskDirsWithCheckpoints).toBe(1)
		expect(usage.checkpointBytes).toBeGreaterThanOrEqual(20000)
		expect(usage.totalBytes).toBeGreaterThanOrEqual(usage.checkpointBytes)
	})

	it("checkpoints mode honours age, keepRecent, live ids and active status", async () => {
		for (const id of ["old1", "old2", "fresh", "live", "running"]) {
			await makeTask(id, 8192)
		}
		const items = [
			item("old1", 40),
			item("old2", 50),
			item("fresh", 1),
			item("live", 90),
			item("running", 1, { status: "active" }),
		]
		const plan = await planStoragePrune({
			...baseInput(),
			historyItems: items,
			liveTaskIds: new Set(["live"]),
			mode: "checkpoints",
			olderThanDays: 30,
			keepRecent: 2,
		})
		// keepRecent=2 keeps the two newest candidates ("fresh", "old1"); live/running are protected.
		expect(plan.entries.map((e) => e.taskId)).toEqual(["old2"])
		expect(plan.protectedCount).toBe(2)
		expect(plan.bytesToFree).toBeGreaterThanOrEqual(8192)
	})

	it("does not let a stale active/delegated status pin an old tree", async () => {
		for (const id of ["root", "staleChild", "recentRoot"]) {
			await makeTask(id, 1024)
		}
		const items = [
			item("root", 40, { childIds: ["staleChild"] }),
			item("staleChild", 35, { parentTaskId: "root", status: "active" }),
			item("recentRoot", 5, { status: "delegated" }),
		]
		const plan = await planStoragePrune({
			...baseInput(),
			historyItems: items,
			mode: "tasks",
			olderThanDays: 10,
			keepRecent: 0,
		})
		expect(plan.entries.map((e) => e.taskId)).toEqual(["root"])
		expect(plan.protectedCount).toBe(1)
	})

	it("checkpoints mode includes orphan directories using mtime", async () => {
		await makeTask("orphan", 4096)
		const old = new Date(NOW - 100 * DAY)
		await fs.utimes(path.join(base, "tasks", "orphan"), old, old)
		const plan = await planStoragePrune({
			...baseInput(),
			historyItems: [],
			mode: "checkpoints",
			olderThanDays: 30,
			keepRecent: 0,
		})
		expect(plan.entries.map((e) => e.taskId)).toEqual(["orphan"])
	})

	it("executing a checkpoints plan removes only the checkpoints directory", async () => {
		await makeTask("old", 4096)
		const plan = await planStoragePrune({
			...baseInput(),
			historyItems: [item("old", 60)],
			mode: "checkpoints",
			olderThanDays: 30,
			keepRecent: 0,
		})
		const result = await executeStoragePrune({
			plan,
			storageBasePath: base,
			deleteTask: () => Promise.reject(new Error("must not delete tasks")),
		})
		expect(result.failedTaskIds).toEqual([])
		expect(result.freedBytes).toBe(plan.bytesToFree)
		expect(await exists(path.join(base, "tasks", "old", "checkpoints"))).toBe(false)
		expect(await exists(path.join(base, "tasks", "old", "ui_messages.json"))).toBe(true)
	})

	it("tasks mode plans roots only and skips trees with a protected descendant", async () => {
		for (const id of ["root", "child", "root2", "child2"]) {
			await makeTask(id, 1024)
		}
		const items = [
			item("root", 60, { childIds: ["child"] }),
			item("child", 60, { parentTaskId: "root" }),
			item("root2", 60, { childIds: ["child2"] }),
			item("child2", 1, { parentTaskId: "root2", status: "active" }),
		]
		const plan = await planStoragePrune({
			...baseInput(),
			historyItems: items,
			mode: "tasks",
			olderThanDays: 30,
			keepRecent: 0,
		})
		expect(plan.entries.map((e) => e.taskId)).toEqual(["root"])
		expect(plan.protectedCount).toBe(1)
		// Bytes include the subtask directory.
		expect(plan.entries[0]!.bytes).toBeGreaterThanOrEqual(2048)
	})

	it("executing a tasks plan delegates to deleteTask and records failures", async () => {
		const deleted: string[] = []
		const result = await executeStoragePrune({
			plan: {
				mode: "tasks",
				protectedCount: 0,
				bytesToFree: 30,
				entries: [
					{ taskId: "a", title: "a", ts: 0, bytes: 10 },
					{ taskId: "bad", title: "bad", ts: 0, bytes: 20 },
				],
			},
			storageBasePath: base,
			deleteTask: async (id) => {
				if (id === "bad") {
					throw new Error("boom")
				}
				deleted.push(id)
			},
		})
		expect(deleted).toEqual(["a"])
		expect(result).toEqual({ freedBytes: 10, failedTaskIds: ["bad"] })
	})
})
