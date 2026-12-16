import { describe, expect, it } from "vitest"
import {
	WorkspaceIsolator,
	isolatedWriteBoundaryRules,
	isolationPromptBlock,
	type WorktreeBackend,
} from "../workspace-isolation.js"

function fakeWorktree(): WorktreeBackend & { created: string[]; removed: string[] } {
	const created: string[] = []
	const removed: string[] = []
	let n = 0
	return {
		projectID: "proj-1",
		created,
		removed,
		create: async ({ name }) => {
			const directory = `/worktrees/${name}-${n++}`
			created.push(directory)
			return { directory }
		},
		remove: async ({ directory }) => {
			removed.push(directory)
		},
	}
}

function fakeFs() {
	const dirs = new Set<string>()
	return {
		dirs,
		mkdir: async (dir: string) => {
			dirs.add(dir)
		},
		remove: async (dir: string) => {
			dirs.delete(dir)
		},
		isGitRepo: async () => false,
	}
}

describe("WorkspaceIsolator (worktree backend)", () => {
	it("provisions a worktree isolation when a backend is available", async () => {
		const wt = fakeWorktree()
		const isolator = new WorkspaceIsolator({ worktree: wt })
		const isolation = await isolator.provision("task-1")
		expect(isolation.kind).toBe("worktree")
		expect(isolation.owned).toBe(true)
		expect(isolation.directory).toContain("menagerie-task-1")
		expect(wt.created).toHaveLength(1)
		expect(isolator.get("task-1")).toBe(isolation)
	})

	it("releases a worktree isolation (removes it)", async () => {
		const wt = fakeWorktree()
		const isolator = new WorkspaceIsolator({ worktree: wt })
		const isolation = await isolator.provision("task-1")
		const removed = await isolator.release("task-1")
		expect(removed).toBe(true)
		expect(wt.removed).toEqual([isolation.directory])
		expect(isolator.get("task-1")).toBeUndefined()
	})

	it("sanitizes the task id into the directory name", async () => {
		const wt = fakeWorktree()
		const isolator = new WorkspaceIsolator({ worktree: wt })
		const isolation = await isolator.provision("task/with:chars")
		expect(isolation.directory).toContain("menagerie-task-with-chars")
	})
})

describe("WorkspaceIsolator (checkout fallback)", () => {
	it("falls back to a managed checkout directory without a worktree backend", async () => {
		const fs = fakeFs()
		const isolator = new WorkspaceIsolator({ checkoutBase: "/iso", fs })
		const isolation = await isolator.provision("task-1")
		expect(isolation.kind).toBe("checkout")
		expect(isolation.directory).toBe("/iso/menagerie-task-1")
		expect(fs.dirs.has("/iso/menagerie-task-1")).toBe(true)
	})

	it("releases a checkout isolation (removes the directory)", async () => {
		const fs = fakeFs()
		const isolator = new WorkspaceIsolator({ checkoutBase: "/iso", fs })
		await isolator.provision("task-1")
		const removed = await isolator.release("task-1")
		expect(removed).toBe(true)
		expect(fs.dirs.has("/iso/menagerie-task-1")).toBe(false)
	})

	it("falls back to a worktree when worktree creation fails", async () => {
		const fs = fakeFs()
		const isolator = new WorkspaceIsolator({
			worktree: {
				projectID: "p",
				create: async () => {
					throw new Error("no git")
				},
				remove: async () => {},
			},
			checkoutBase: "/iso",
			fs,
		})
		const isolation = await isolator.provision("task-1")
		expect(isolation.kind).toBe("checkout")
	})

	it("returns a none isolation when provisioning fails entirely", async () => {
		const isolator = new WorkspaceIsolator({
			checkoutBase: "/iso",
			fs: {
				mkdir: async () => {
					throw new Error("no fs")
				},
				remove: async () => {},
			},
		})
		const isolation = await isolator.provision("task-1")
		expect(isolation.kind).toBe("none")
		expect(isolation.owned).toBe(false)
	})
})

describe("isolatedWriteBoundaryRules", () => {
	it("scopes writes to the isolated directory", () => {
		const isolation = { taskId: "t", directory: "/iso/wt-1", kind: "worktree" as const, owned: true }
		const rules = isolatedWriteBoundaryRules(isolation, ["src/a.ts"])
		expect(rules).toContainEqual({ action: "edit", resource: "*", effect: "deny" })
		expect(rules).toContainEqual({ action: "edit", resource: "/iso/wt-1/**", effect: "allow" })
		expect(rules).toContainEqual({ action: "edit", resource: "/iso/wt-1/src/a.ts", effect: "allow" })
	})

	it("honours absolute filesWrite paths", () => {
		const isolation = { taskId: "t", directory: "/iso/wt-1", kind: "worktree" as const, owned: true }
		const rules = isolatedWriteBoundaryRules(isolation, ["/abs/path.ts"])
		expect(rules).toContainEqual({ action: "edit", resource: "/abs/path.ts", effect: "allow" })
	})

	it("returns no rules when there is no isolation", () => {
		const isolation = { taskId: "t", directory: "", kind: "none" as const, owned: false }
		expect(isolatedWriteBoundaryRules(isolation, ["a"])).toEqual([])
	})
})

describe("isolationPromptBlock", () => {
	it("instructs the worker to work inside the isolation", () => {
		const isolation = { taskId: "t", directory: "/iso/wt-1", kind: "worktree" as const, owned: true }
		const block = isolationPromptBlock(isolation)
		expect(block).toContain("git worktree")
		expect(block).toContain("/iso/wt-1")
		expect(block).toContain("Do not modify files outside it")
	})

	it("labels a checkout isolation", () => {
		const isolation = { taskId: "t", directory: "/iso/co-1", kind: "checkout" as const, owned: true }
		expect(isolationPromptBlock(isolation)).toContain("isolated checkout")
	})

	it("returns empty for no isolation", () => {
		const isolation = { taskId: "t", directory: "", kind: "none" as const, owned: false }
		expect(isolationPromptBlock(isolation)).toBe("")
	})
})