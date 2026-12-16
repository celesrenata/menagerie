import { describe, expect, it } from "vitest"
import { WorkflowGraph, createGraphPersistence, type PersistedGraph, type GraphPersistence } from "../workflow-graph.js"

describe("WorkflowGraph", () => {
	it("adds nodes and tracks them", () => {
		const g = new WorkflowGraph({ id: "g1", objective: "build x" })
		g.addNode({ id: "a", description: "do a" })
		g.addNode({ id: "b", description: "do b", dependsOn: ["a"] })
		expect(g.size).toBe(2)
		expect(g.get("a")?.state).toBe("pending")
		expect(g.get("b")?.dependsOn).toEqual(["a"])
		expect(g.objective).toBe("build x")
	})

	it("rejects a node depending on an unknown task", () => {
		const g = new WorkflowGraph({ id: "g1" })
		expect(() => g.addNode({ id: "a", description: "x", dependsOn: ["nope"] })).toThrow(/unknown task/)
	})

	it("rejects a dependency cycle", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b", dependsOn: ["a"] })
		// a2 depends on b (b depends on a) — no cycle yet.
		g.addNode({ id: "a2", description: "a2", dependsOn: ["b"] })
		// Now making a depend on a2 (a2 -> b -> a) would close a cycle.
		expect(() => g.updateNode("a", { dependsOn: ["a2"] })).toThrow(/cycle/)
	})

	it("detects a self-cycle", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		expect(() => g.updateNode("a", { dependsOn: ["a"] })).toThrow(/cycle/)
	})

	it("updates node state and bumps revisions", () => {
		const g = new WorkflowGraph({ id: "g1", now: () => 1000 })
		g.addNode({ id: "a", description: "a" })
		const rev0 = g.revision
		g.updateNode("a", { state: "running" })
		expect(g.get("a")?.state).toBe("running")
		expect(g.revision).toBe(rev0 + 1)
		g.updateNode("a", { state: "completed" })
		expect(g.get("a")?.state).toBe("completed")
	})

	it("returns ready nodes whose deps are completed", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b", dependsOn: ["a"] })
		g.addNode({ id: "c", description: "c" })
		expect(g.ready().map((n) => n.id).sort()).toEqual(["a", "c"])
		g.updateNode("a", { state: "completed" })
		expect(g.ready().map((n) => n.id).sort()).toEqual(["b", "c"])
	})

	it("expands a task into subtasks preserving the parent", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "parent", description: "parent" })
		const created = g.expand("parent", [
			{ id: "sub1", description: "sub 1" },
			{ id: "sub2", description: "sub 2", dependsOn: ["sub1"] },
		])
		expect(created).toEqual(["sub1", "sub2"])
		expect(g.get("sub1")?.parent).toBe("parent")
		expect(g.get("sub1")?.provenance).toBe("expanded")
		expect(g.get("sub2")?.dependsOn).toEqual(["sub1"])
	})

	it("invalidates a node and its dependents, preserving unrelated work", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b", dependsOn: ["a"] })
		g.addNode({ id: "unrelated", description: "unrelated" })
		g.updateNode("b", { state: "completed" })
		const invalidated = g.invalidate("a", "assumption changed")
		expect(invalidated).toContain("b")
		expect(g.get("b")?.state).toBe("invalidated")
		expect(g.get("unrelated")?.state).toBe("pending")
	})

	it("replans a failed branch, preserving completed work", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b", dependsOn: ["a"] })
		g.updateNode("a", { state: "failed", error: "boom" })
		const reset = g.replan("a", "retry")
		expect(reset).toContain("a")
		expect(g.get("a")?.state).toBe("pending")
	})

	it("finds duplicate tasks by description", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "Fix the parser bug" })
		g.addNode({ id: "b", description: "fix  the   parser bug" })
		g.addNode({ id: "c", description: "different" })
		const dups = g.findDuplicates()
		expect(dups).toHaveLength(1)
		expect(dups[0]).toEqual(["a", "b"])
	})

	it("reports isSettled correctly", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		expect(g.isSettled).toBe(false)
		g.updateNode("a", { state: "completed" })
		expect(g.isSettled).toBe(true)
	})
})

describe("WorkflowGraph persistence", () => {
	it("round-trips through a persistence backend", async () => {
		let stored: PersistedGraph | undefined
		const persistence: GraphPersistence = {
			load: async () => stored,
			save: async (g) => {
				stored = g
			},
			remove: async () => {
				stored = undefined
			},
		}
		const g = new WorkflowGraph({ id: "g1", objective: "obj", now: () => 1000, persistence })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b", dependsOn: ["a"] })
		g.updateNode("a", { state: "completed" })
		await new Promise((r) => setTimeout(r, 10))

		const restored = new WorkflowGraph({ id: "g1", persistence })
		const loaded = await restored.hydrate()
		expect(loaded).toBe(true)
		expect(restored.size).toBe(2)
		expect(restored.get("a")?.state).toBe("completed")
		expect(restored.revision).toBe(g.revision)
	})

	it("hydrate returns false without a backend", async () => {
		const g = new WorkflowGraph({ id: "g1" })
		expect(await g.hydrate()).toBe(false)
	})

	it("createGraphPersistence reads/writes via a storage stub", async () => {
		const store = new Map<string, unknown>()
		// The deployed OpenCode ctx.storage uses a POSITIONAL signature.
		const storage = {
			get: async (key: string) => store.get(key),
			set: async (key: string, value?: unknown) => {
				store.set(key, value)
			},
			remove: async (key: string) => {
				store.delete(key)
			},
		}
		const persistence = createGraphPersistence(storage)
		const g = new WorkflowGraph({ id: "g9", objective: "o", persistence })
		g.addNode({ id: "a", description: "a" })
		await new Promise((r) => setTimeout(r, 10))
		expect(store.has("menagerie/workflow/g9")).toBe(true)
		const restored = new WorkflowGraph({ id: "g9", persistence })
		expect(await restored.hydrate()).toBe(true)
		expect(restored.get("a")).toBeDefined()
	})
})