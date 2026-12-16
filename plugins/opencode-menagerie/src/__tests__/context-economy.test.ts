import { describe, expect, it } from "vitest"
import {
	estimateTokens,
	buildEnvelope,
	renderEnvelope,
	renderSharedContext,
	renderEnvelopeDelta,
	aggregateTokenUsage,
	type ContextEnvelope,
} from "../context-economy.js"
import type { TaskContract } from "../schemas.js"
import type { HandoffArtifact } from "../handoff.js"

const task = (over: Partial<TaskContract> = {}): TaskContract => ({
	id: "t1",
	description: "do the thing",
	...over,
} as TaskContract)

const artifact = (over: Partial<HandoffArtifact> = {}): HandoffArtifact => ({
	id: "h1",
	taskId: "t0",
	sessionId: "s1",
	attempt: 1,
	summary: "did the prior work",
	filesChanged: [],
	decisions: [],
	followUps: [],
	state: "open",
	createdAt: 0,
	updatedAt: 0,
	...over,
} as HandoffArtifact)

describe("estimateTokens", () => {
	it("estimates tokens as chars/4", () => {
		const est = estimateTokens("x", "a".repeat(40))
		expect(est.chars).toBe(40)
		expect(est.tokens).toBe(10)
	})

	it("rounds up", () => {
		expect(estimateTokens("x", "a".repeat(5)).tokens).toBe(2)
	})
})

describe("buildEnvelope", () => {
	it("carries only the relevant task context", () => {
		const env = buildEnvelope(task({ acceptance: ["a", "b"], filesWrite: ["src/"] }), {
			objective: "the goal",
			sharedConstraints: ["be careful"],
			locations: ["/repo"],
		})
		expect(env.taskId).toBe("t1")
		expect(env.objective).toBe("the goal")
		expect(env.constraints).toContain("be careful")
		expect(env.locations).toEqual(["/repo"])
		expect(env.acceptance).toEqual(["a", "b"])
		expect(env.writeBoundary).toEqual(["src/"])
	})

	it("includes open dependency artifacts as compact references", () => {
		const env = buildEnvelope(task(), {}, { artifacts: [artifact({ summary: "prior summary" })] })
		expect(env.dependencyArtifacts.some((a) => a.includes("prior summary"))).toBe(true)
	})

	it("excludes superseded artifacts", () => {
		const env = buildEnvelope(task(), {}, { artifacts: [artifact({ state: "superseded" })] })
		expect(env.dependencyArtifacts).toHaveLength(0)
	})

	it("pulls prior findings from memory next actions", () => {
		const memory = {
			taskId: "t1",
			objective: "",
			constraints: [],
			decisions: ["use X"],
			assumptions: [],
			activeWork: [],
			completedWork: [],
			filesTouched: [],
			blockers: [],
			openQuestions: [],
			evidence: [],
			nextActions: ["verify Y"],
			updatedAt: 0,
		}
		const env = buildEnvelope(task(), {}, { memory })
		expect(env.priorFindings).toContain("verify Y")
		expect(env.decisions).toContain("use X")
	})
})

describe("renderEnvelope", () => {
	it("renders only non-empty sections", () => {
		const env: ContextEnvelope = {
			taskId: "t1",
			constraints: [],
			locations: [],
			decisions: [],
			dependencyArtifacts: [],
			acceptance: ["crit"],
			priorFindings: [],
			writeBoundary: [],
			readOnly: false,
		}
		const rendered = renderEnvelope(env)
		expect(rendered.text).toContain("Acceptance criteria")
		expect(rendered.text).not.toContain("Constraints")
		expect(rendered.estimate.tokens).toBeGreaterThan(0)
	})

	it("marks read-only tasks", () => {
		const env: ContextEnvelope = {
			taskId: "t1",
			constraints: [],
			locations: [],
			decisions: [],
			dependencyArtifacts: [],
			acceptance: [],
			priorFindings: [],
			writeBoundary: [],
			readOnly: true,
		}
		expect(renderEnvelope(env).text).toContain("Read-only")
	})
})

describe("renderSharedContext", () => {
	it("renders shared context once", () => {
		const rendered = renderSharedContext({
			objective: "the goal",
			sharedConstraints: ["c1"],
			sharedDecisions: ["d1"],
			locations: ["/repo"],
		})
		expect(rendered.text).toContain("Shared workflow context")
		expect(rendered.text).toContain("the goal")
		expect(rendered.text).toContain("c1")
		expect(rendered.text).toContain("d1")
		expect(rendered.text).toContain("/repo")
	})
})

describe("renderEnvelopeDelta", () => {
	it("renders only the changed fields", () => {
		const prev: ContextEnvelope = {
			taskId: "t1",
			constraints: ["a"],
			locations: [],
			decisions: ["d"],
			dependencyArtifacts: [],
			acceptance: ["x"],
			priorFindings: [],
			writeBoundary: [],
			readOnly: false,
		}
		const next: ContextEnvelope = { ...prev, constraints: ["a", "b"] }
		const delta = renderEnvelopeDelta(prev, next)
		expect(delta.text).toContain("Constraints (updated)")
		expect(delta.text).toContain("b")
		expect(delta.text).not.toContain("Acceptance criteria")
	})

	it("reports no changes when nothing changed", () => {
		const env: ContextEnvelope = {
			taskId: "t1",
			constraints: [],
			locations: [],
			decisions: [],
			dependencyArtifacts: [],
			acceptance: [],
			priorFindings: [],
			writeBoundary: [],
			readOnly: false,
		}
		const delta = renderEnvelopeDelta(env, env)
		expect(delta.text).toContain("no changes")
	})
})

describe("aggregateTokenUsage", () => {
	it("aggregates token estimates and computes per-task", () => {
		const envelopes = [
			renderEnvelope({
				taskId: "t1",
				constraints: ["a".repeat(40)],
				locations: [],
				decisions: [],
				dependencyArtifacts: [],
				acceptance: [],
				priorFindings: [],
				writeBoundary: [],
				readOnly: false,
			}),
		]
		const agg = aggregateTokenUsage(envelopes, 2)
		const first = envelopes[0]
		expect(first).toBeDefined()
		expect(agg.total.tokens).toBe(first!.estimate.tokens)
		expect(agg.perTask?.tokens).toBe(Math.ceil(first!.estimate.tokens / 2))
		expect(agg.breakdown).toHaveLength(1)
	})

	it("handles zero validated tasks", () => {
		const agg = aggregateTokenUsage([], 0)
		expect(agg.perTask).toBeUndefined()
		expect(agg.total.tokens).toBe(0)
	})
})