import { describe, expect, it } from "vitest"
import {
	aggregateMetrics,
	computeConfigMetrics,
	buildSummary,
	taskCategories,
	configs,
	type BenchmarkRun,
	type RunOutcome,
	type BenchmarkConfig,
	type TaskCategory,
} from "../benchmark.js"

const outcome = (over: Partial<RunOutcome> = {}): RunOutcome => ({
	config: "synapse",
	category: "new-feature",
	completed: true,
	validated: true,
	durationMs: 1000,
	tokens: 100,
	firstAttemptSuccess: true,
	repaired: false,
	repairSucceeded: false,
	humanInterventions: 0,
	duplicateWork: 0,
	contextOverheadTokens: 10,
	...over,
} as RunOutcome)

describe("taskCategories / configs", () => {
	it("exposes the ten §10 categories", () => {
		expect(taskCategories()).toHaveLength(10)
		expect(taskCategories()).toContain("large-repo-investigation")
		expect(taskCategories()).toContain("interruption-recovery")
		expect(taskCategories()).toContain("recursive-delegation")
	})

	it("exposes the three §10 configurations", () => {
		expect(configs()).toEqual(["native", "metamorphosis", "synapse"])
	})
})

describe("computeConfigMetrics", () => {
	it("returns zeroed metrics for no runs", () => {
		const m = computeConfigMetrics("synapse", [])
		expect(m.sampleSize).toBe(0)
		expect(m.preliminary).toBe(true)
		expect(m.completionRate).toBe(0)
	})

	it("computes completion and validated rates", () => {
		const runs: BenchmarkRun[] = [
			{ config: "synapse", category: "new-feature", outcome: outcome({ completed: true, validated: true }) },
			{ config: "synapse", category: "bug-repair", outcome: outcome({ completed: true, validated: false }) },
			{ config: "synapse", category: "multi-file-refactoring", outcome: outcome({ completed: false, validated: false }) },
		]
		const m = computeConfigMetrics("synapse", runs.map((r) => r.outcome))
		expect(m.completionRate).toBeCloseTo(2 / 3)
		expect(m.validatedRate).toBeCloseTo(1 / 3)
		expect(m.sampleSize).toBe(3)
		expect(m.preliminary).toBe(true)
	})

	it("computes tokens per validated task", () => {
		const runs = [
			outcome({ tokens: 100, validated: true }),
			outcome({ tokens: 200, validated: true }),
			outcome({ tokens: 50, validated: false }),
		]
		const m = computeConfigMetrics("synapse", runs)
		// total 350 tokens, 2 validated => 175 per validated task.
		expect(m.tokensPerValidatedTask).toBe(175)
	})

	it("computes first-attempt and repair success rates", () => {
		const runs = [
			outcome({ firstAttemptSuccess: true, repaired: false }),
			outcome({ firstAttemptSuccess: false, repaired: true, repairSucceeded: true }),
			outcome({ firstAttemptSuccess: false, repaired: true, repairSucceeded: false }),
		]
		const m = computeConfigMetrics("synapse", runs)
		expect(m.firstAttemptSuccessRate).toBeCloseTo(1 / 3)
		expect(m.repairSuccessRate).toBe(0.5)
	})

	it("computes recovery correctness over interruption-recovery runs", () => {
		const runs = [
			outcome({ category: "interruption-recovery", recoveryCorrect: true }),
			outcome({ category: "interruption-recovery", recoveryCorrect: false }),
			outcome({ category: "new-feature", recoveryCorrect: true }),
		]
		const m = computeConfigMetrics("synapse", runs)
		expect(m.recoveryCorrectnessRate).toBe(0.5)
	})

	it("marks a large sample as not preliminary", () => {
		const runs = Array.from({ length: 30 }, () => outcome())
		const m = computeConfigMetrics("synapse", runs)
		expect(m.sampleSize).toBe(30)
		expect(m.preliminary).toBe(false)
	})

	it("handles zero validated tasks without division by zero", () => {
		const runs = [outcome({ validated: false, tokens: 100 })]
		const m = computeConfigMetrics("synapse", runs)
		expect(m.tokensPerValidatedTask).toBe(0)
	})
})

describe("aggregateMetrics", () => {
	it("aggregates across configs and categories", () => {
		const runs: BenchmarkRun[] = [
			{ config: "native", category: "new-feature", outcome: outcome({ config: "native", completed: true, validated: true }) },
			{ config: "metamorphosis", category: "new-feature", outcome: outcome({ config: "metamorphosis", completed: true, validated: true }) },
			{ config: "synapse", category: "new-feature", outcome: outcome({ config: "synapse", completed: true, validated: true }) },
		]
		const report = aggregateMetrics(runs)
		expect(report.perConfig.native.sampleSize).toBe(1)
		expect(report.perConfig.synapse.sampleSize).toBe(1)
		expect(report.byCategory["new-feature"].synapse).toBeDefined()
		expect(report.summary).toMatch(/Benchmark summary/)
	})

	it("produces a summary for all three configs", () => {
		const report = aggregateMetrics([])
		expect(report.summary).toContain("native")
		expect(report.summary).toContain("metamorphosis")
		expect(report.summary).toContain("synapse")
	})
})

describe("buildSummary", () => {
	it("labels small samples as preliminary", () => {
		const m = computeConfigMetrics("synapse", [outcome()])
		const summary = buildSummary({
			native: computeConfigMetrics("native", []),
			metamorphosis: computeConfigMetrics("metamorphosis", []),
			synapse: m,
		})
		expect(summary).toContain("preliminary")
	})
})