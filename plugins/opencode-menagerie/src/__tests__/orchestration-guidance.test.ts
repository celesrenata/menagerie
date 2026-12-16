import { describe, expect, it } from "vitest"
import { ORCHESTRATION_GUIDANCE, shouldInjectGuidance, guidanceSystemPart } from "../orchestration-guidance.js"

describe("orchestration guidance", () => {
	it("covers the eight delegation questions SYNAPSE §2 requires", () => {
		// When delegation is beneficial / when not to delegate.
		expect(ORCHESTRATION_GUIDANCE).toMatch(/When to delegate/i)
		expect(ORCHESTRATION_GUIDANCE).toMatch(/When NOT to delegate/i)
		// Parallelism.
		expect(ORCHESTRATION_GUIDANCE).toMatch(/parallel/i)
		// Independent verification.
		expect(ORCHESTRATION_GUIDANCE).toMatch(/verification/i)
		expect(ORCHESTRATION_GUIDANCE).toMatch(/verifier/i)
		// Decomposition + dependencies.
		expect(ORCHESTRATION_GUIDANCE).toMatch(/decompose|decomposition/i)
		expect(ORCHESTRATION_GUIDANCE).toMatch(/dependsOn|dependenc/i)
		// Specialized workers.
		expect(ORCHESTRATION_GUIDANCE).toMatch(/specialized workers/i)
		// Collecting/integrating results.
		expect(ORCHESTRATION_GUIDANCE).toMatch(/workflow_status/i)
		expect(ORCHESTRATION_GUIDANCE).toMatch(/integrat/i)
		// Repair/replan.
		expect(ORCHESTRATION_GUIDANCE).toMatch(/repair|replan/i)
		// Names the concrete tools.
		expect(ORCHESTRATION_GUIDANCE).toContain("parallel_tasks")
		expect(ORCHESTRATION_GUIDANCE).toContain("background_tasks")
	})

	it("warns against forcing orchestration on trivial requests", () => {
		expect(ORCHESTRATION_GUIDANCE).toMatch(/trivial/i)
		expect(ORCHESTRATION_GUIDANCE).toMatch(/when in doubt.*yourself|do it\s*yourself/i)
	})

	it("requires evidence-based acceptance criteria", () => {
		expect(ORCHESTRATION_GUIDANCE).toMatch(/acceptance criteria before/i)
		expect(ORCHESTRATION_GUIDANCE).toMatch(/evidence/i)
	})
})

describe("shouldInjectGuidance", () => {
	it("injects for the primary build agent", () => {
		expect(shouldInjectGuidance({ agent: "build" })).toBe(true)
	})

	it("injects when no agent is identified (default)", () => {
		expect(shouldInjectGuidance({})).toBe(true)
		expect(shouldInjectGuidance({ agent: "default" })).toBe(true)
	})

	it("does not inject for subagents/workers", () => {
		expect(shouldInjectGuidance({ agent: "general" })).toBe(false)
		expect(shouldInjectGuidance({ agent: "explore" })).toBe(false)
	})
})

describe("guidanceSystemPart", () => {
	it("returns a single text part carrying the guidance", () => {
		const part = guidanceSystemPart()
		expect(part.type).toBe("text")
		expect(part.text).toBe(ORCHESTRATION_GUIDANCE)
	})
})