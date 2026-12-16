import { describe, expect, it } from "vitest"
import { WorkflowGraph } from "../workflow-graph.js"
import {
	decideDelegation,
	createSubworkflow,
	concurrentReady,
	invalidateDependents,
	replanBranch,
	detectDuplicateWork,
	buildSubworkflowResult,
	delegationDepth,
	type WorkflowConstraints,
} from "../dynamic-graph.js"

const constraints = (over: Partial<WorkflowConstraints> = {}): WorkflowConstraints => ({
	maxConcurrent: 4,
	maxDelegationDepth: 2,
	tokenBudget: 0,
	executionBudgetMs: 0,
	objective: "the goal",
	...over,
})

function graphWithRoot(): WorkflowGraph {
	const g = new WorkflowGraph({ id: "g1", objective: "the goal" })
	g.addNode({ id: "root", description: "root task" })
	return g
}

describe("decideDelegation", () => {
	it("allows delegation when under the depth bound", () => {
		const g = graphWithRoot()
		const root = g.get("root")!
		const decision = decideDelegation(root, g, constraints(), 0)
		expect(decision.allowed).toBe(true)
		expect(decision.depth).toBe(1)
	})

	it("denies delegation when delegation is disabled", () => {
		const g = graphWithRoot()
		const root = g.get("root")!
		const decision = decideDelegation(root, g, constraints({ maxDelegationDepth: 0 }), 0)
		expect(decision.allowed).toBe(false)
		expect(decision.reason).toMatch(/disabled/)
	})

	it("denies delegation when the depth bound is reached", () => {
		const g = graphWithRoot()
		const root = g.get("root")!
		const decision = decideDelegation(root, g, constraints({ maxDelegationDepth: 2 }), 2)
		expect(decision.allowed).toBe(false)
		expect(decision.reason).toMatch(/depth/i)
	})
})

describe("createSubworkflow", () => {
	it("expands the parent into subtasks when allowed", () => {
		const g = graphWithRoot()
		const result = createSubworkflow(
			g,
			{
				parentId: "root",
				objective: "sub goal",
				subtasks: [
					{ id: "sub1", description: "sub 1" },
					{ id: "sub2", description: "sub 2", dependsOn: ["sub1"] },
				],
			},
			constraints(),
			0,
		)
		expect(result.allowed).toBe(true)
		expect(result.subtaskIds).toEqual(["sub1", "sub2"])
		expect(g.get("sub1")?.parent).toBe("root")
		expect(g.get("sub1")?.provenance).toBe("expanded")
	})

	it("denies when the parent is unknown", () => {
		const g = graphWithRoot()
		const result = createSubworkflow(
			g,
			{ parentId: "nope", objective: "x", subtasks: [{ id: "s", description: "s" }] },
			constraints(),
			0,
		)
		expect(result.allowed).toBe(false)
		expect(result.reason).toMatch(/Unknown parent/)
	})

	it("denies when delegation is disabled", () => {
		const g = graphWithRoot()
		const result = createSubworkflow(
			g,
			{ parentId: "root", objective: "x", subtasks: [{ id: "s", description: "s" }] },
			constraints({ maxDelegationDepth: 0 }),
			0,
		)
		expect(result.allowed).toBe(false)
	})

	it("denies when the depth bound is reached", () => {
		const g = graphWithRoot()
		const result = createSubworkflow(
			g,
			{ parentId: "root", objective: "x", subtasks: [{ id: "s", description: "s" }] },
			constraints({ maxDelegationDepth: 1 }),
			1,
		)
		expect(result.allowed).toBe(false)
	})
})

describe("concurrentReady", () => {
	it("returns the ready set capped by the concurrency budget", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b" })
		g.addNode({ id: "c", description: "c" })
		const ready = concurrentReady(g, constraints({ maxConcurrent: 2 }))
		expect(ready).toHaveLength(2)
	})

	it("returns all ready when budget is unbounded", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b" })
		expect(concurrentReady(g, constraints({ maxConcurrent: 0 }))).toHaveLength(2)
	})

	it("excludes tasks whose deps are not complete", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b", dependsOn: ["a"] })
		expect(concurrentReady(g, constraints())).toEqual(["a"])
	})
})

describe("invalidateDependents / replanBranch", () => {
	it("invalidates dependents, preserving unrelated work", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.addNode({ id: "b", description: "b", dependsOn: ["a"] })
		g.addNode({ id: "unrelated", description: "u" })
		g.updateNode("b", { state: "completed" })
		const invalidated = invalidateDependents(g, "a", "assumption changed")
		expect(invalidated).toContain("b")
		expect(g.get("unrelated")?.state).toBe("pending")
	})

	it("replans a failed branch", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "a" })
		g.updateNode("a", { state: "failed", error: "boom" })
		replanBranch(g, "a", "retry")
		expect(g.get("a")?.state).toBe("pending")
	})
})

describe("detectDuplicateWork", () => {
	it("finds duplicate tasks", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "a", description: "Fix parser" })
		g.addNode({ id: "b", description: "fix parser" })
		expect(detectDuplicateWork(g)).toHaveLength(1)
	})
})

describe("buildSubworkflowResult", () => {
	it("returns a structured result, not a transcript", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "root", description: "root" })
		g.expand("root", [
			{ id: "s1", description: "s1" },
			{ id: "s2", description: "s2" },
		])
		g.updateNode("s1", { state: "completed" })
		g.updateNode("s2", { state: "completed" })
		const result = buildSubworkflowResult(g, "sub-1", ["s1", "s2"])
		expect(result.success).toBe(true)
		expect(result.tasks).toHaveLength(2)
		expect(result.summary).toMatch(/2\/2 completed/)
	})

	it("reports failure when a subtask failed", () => {
		const g = new WorkflowGraph({ id: "g1" })
		g.addNode({ id: "root", description: "root" })
		g.expand("root", [{ id: "s1", description: "s1" }])
		g.updateNode("s1", { state: "failed" })
		const result = buildSubworkflowResult(g, "sub-1", ["s1"])
		expect(result.success).toBe(false)
	})
})

describe("delegationDepth", () => {
	it("is 0 for a root task", () => {
		const g = graphWithRoot()
		expect(delegationDepth(g, "root")).toBe(0)
	})

	it("increases with nesting", () => {
		const g = graphWithRoot()
		g.expand("root", [{ id: "sub", description: "sub" }])
		expect(delegationDepth(g, "sub")).toBe(1)
	})
})