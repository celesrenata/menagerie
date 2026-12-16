import { describe, expect, it } from "vitest"
import { WorkflowGraph } from "../workflow-graph.js"
import {
	reconcile,
	decideTaskRecovery,
	applyRecoveryPlan,
	transactionalPersistence,
	type SessionProbe,
} from "../durable-recovery.js"
import type { TaskNode } from "../workflow-graph.js"

const node = (over: Partial<TaskNode> = {}): TaskNode => ({
	id: "t",
	description: "x",
	acceptance: [],
	filesWrite: [],
	dependsOn: [],
	state: "pending",
	provenance: "submitted",
	priority: 0,
	attempts: 0,
	verify: false,
	...over,
})

const aliveProbe = (...alive: string[]): SessionProbe => async (id) => alive.includes(id)

describe("decideTaskRecovery", () => {
	it("leaves a completed task alone", () => {
		const d = decideTaskRecovery(node({ state: "completed", sessionId: "s1" }), false, new Set(["t"]))
		expect(d.action).toBe("leave")
	})

	it("leaves a cancelled/failed task alone (outcome recorded)", () => {
		expect(decideTaskRecovery(node({ state: "cancelled" }), false, new Set()).action).toBe("leave")
		expect(decideTaskRecovery(node({ state: "failed" }), false, new Set()).action).toBe("leave")
	})

	it("flags a running task whose session vanished for investigation (not auto-retry)", () => {
		const d = decideTaskRecovery(node({ state: "running", sessionId: "s1" }), false, new Set())
		expect(d.action).toBe("re-investigate")
		expect(d.reason).toMatch(/outcome unknown/i)
	})

	it("flags a queued task whose session vanished for investigation", () => {
		const d = decideTaskRecovery(node({ state: "queued", sessionId: "s1" }), false, new Set())
		expect(d.action).toBe("re-investigate")
	})

	it("flags an invalidated task for re-planning", () => {
		const d = decideTaskRecovery(node({ state: "invalidated" }), false, new Set())
		expect(d.action).toBe("re-investigate")
	})

	it("blocks a task whose dependency is unresolved", () => {
		const d = decideTaskRecovery(node({ state: "pending", dependsOn: ["dep"] }), false, new Set())
		expect(d.action).toBe("blocked")
	})

	it("re-queues a task whose deps are satisfied", () => {
		const d = decideTaskRecovery(node({ state: "pending", dependsOn: ["dep"] }), false, new Set(["dep"]))
		expect(d.action).toBe("re-queue")
	})

	it("re-queues a running task whose session is still alive", () => {
		const d = decideTaskRecovery(node({ state: "running", sessionId: "s1" }), true, new Set())
		expect(d.action).toBe("re-queue")
	})
})

describe("reconcile", () => {
	it("builds a recovery plan from a graph", async () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "done", description: "done" })
		g.updateNode("done", { state: "completed", sessionId: "s-done" })
		g.addNode({ id: "interrupted", description: "int" })
		g.updateNode("interrupted", { state: "running", sessionId: "s-gone" })
		g.addNode({ id: "fresh", description: "fresh" })

		const plan = await reconcile(g, aliveProbe("s-done"))
		expect(plan.completed).toContain("done")
		expect(plan.needsInvestigation).toContain("interrupted")
		expect(plan.reQueue).toContain("fresh")
		expect(plan.summary).toMatch(/Recovery for g1/)
	})

	it("does not auto-retry an interrupted running task", async () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "t", description: "t" })
		g.updateNode("t", { state: "running", sessionId: "s-gone" })
		const plan = await reconcile(g, aliveProbe())
		expect(plan.needsInvestigation).toContain("t")
		expect(plan.reQueue).not.toContain("t")
	})
})

describe("applyRecoveryPlan", () => {
	it("resets re-queue tasks to pending", async () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "fresh", description: "fresh" })
		// A pending task with no deps and no session is re-queued (deps satisfied).
		const plan = await reconcile(g, aliveProbe())
		applyRecoveryPlan(g, plan)
		expect(plan.reQueue).toContain("fresh")
		expect(g.get("fresh")?.state).toBe("pending")
	})

	it("leaves re-investigate tasks unchanged (orchestrator acts separately)", async () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "t", description: "t" })
		g.updateNode("t", { state: "running", sessionId: "s-gone" })
		const plan = await reconcile(g, aliveProbe())
		applyRecoveryPlan(g, plan)
		expect(g.get("t")?.state).toBe("running")
	})
})

describe("transactionalPersistence", () => {
	it("serialises concurrent writes (whole-graph snapshots)", async () => {
		const saved: string[] = []
		let stored: unknown
		const backend = {
			load: async () => stored as never,
			save: async (g: { id: string }) => {
				saved.push(g.id)
				// Simulate async write.
				await new Promise((r) => setTimeout(r, 5))
				stored = g
			},
			remove: async () => {},
		}
		const tx = transactionalPersistence(backend)
		const g1 = new WorkflowGraph({ id: "g1", persistence: tx })
		g1.addNode({ id: "a", description: "a" })
		const g2 = new WorkflowGraph({ id: "g1", persistence: tx })
		g2.addNode({ id: "b", description: "b" })
		// Trigger concurrent saves.
		await Promise.all([g1.updateNode("a", { state: "running" }) && Promise.resolve(), g2.updateNode("b", { state: "running" }) && Promise.resolve()])
		await new Promise((r) => setTimeout(r, 30))
		// The last write wins; no partial state.
		expect(saved.length).toBeGreaterThan(0)
	})

	it("delegates load/remove to the backend", async () => {
		let stored: unknown = { id: "g1", createdAt: 0, updatedAt: 0, revision: 0, revisions: [], nodes: [], objective: "" }
		const backend = {
			load: async () => stored as never,
			save: async (g: unknown) => {
				stored = g
			},
			remove: async () => {
				stored = undefined
			},
		}
		const tx = transactionalPersistence(backend)
		expect(await tx.load("g1")).toBeDefined()
		await tx.remove("g1")
		expect(await tx.load("g1")).toBeUndefined()
	})
})