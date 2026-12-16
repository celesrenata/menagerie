import { describe, expect, it } from "vitest"
import {
	selectVerificationMethods,
	isCriterionVerified,
	decideVerification,
	classifyFailure,
	repairStrategyFor,
	verifierMethodInstructions,
	type TrackedCriterion,
	type VerificationReport,
	type CriterionEvidence,
	type VerificationMethod,
} from "../verification-intelligence.js"

const ev = (supportsPass: boolean, method: VerificationMethod = "unit-tests"): CriterionEvidence => ({
	method,
	description: "ran tests",
	supportsPass,
})

const crit = (text: string, status: TrackedCriterion["status"], evidence: readonly CriterionEvidence[] = []): TrackedCriterion => ({
	text,
	status,
	evidence,
})

describe("selectVerificationMethods", () => {
	it("honours an explicit mode", () => {
		const methods = selectVerificationMethods({
			description: "x",
			verification: { mode: "compilation" },
		})
		expect(methods).toEqual(["compilation"])
	})

	it("always includes independent review as a baseline", () => {
		const methods = selectVerificationMethods({ description: "refactor the parser" })
		expect(methods).toContain("independent-review")
	})

	it("infers compilation + unit tests for code-shaped tasks", () => {
		const methods = selectVerificationMethods({ description: "fix the build error in the parser" })
		expect(methods).toContain("compilation")
		expect(methods).toContain("unit-tests")
	})

	it("infers security analysis for security-shaped tasks", () => {
		const methods = selectVerificationMethods({ description: "check for security vulnerabilities in auth" })
		expect(methods).toContain("security-analysis")
	})

	it("infers performance for performance tasks", () => {
		const methods = selectVerificationMethods({ description: "improve the benchmark latency" })
		expect(methods).toContain("performance")
	})

	it("infers schema validation", () => {
		const methods = selectVerificationMethods({ description: "validate the zod schema" })
		expect(methods).toContain("schema-validation")
	})
})

describe("isCriterionVerified", () => {
	it("is verified when passed with supporting evidence", () => {
		expect(isCriterionVerified(crit("c", "passed", [ev(true)]))).toBe(true)
	})

	it("is NOT verified when passed without evidence (no worker assertion)", () => {
		expect(isCriterionVerified(crit("c", "passed", []))).toBe(false)
	})

	it("is NOT verified when passed with only non-supporting evidence", () => {
		expect(isCriterionVerified(crit("c", "passed", [ev(false)]))).toBe(false)
	})

	it("is NOT verified when failed", () => {
		expect(isCriterionVerified(crit("c", "failed", [ev(true)]))).toBe(false)
	})
})

describe("decideVerification", () => {
	it("passes when every criterion passed with evidence", () => {
		const report: VerificationReport = {
			criteria: [crit("a", "passed", [ev(true)]), crit("b", "passed", [ev(true, "compilation")])],
			methodsRun: ["unit-tests", "compilation"],
		}
		const decision = decideVerification(report)
		expect(decision.verdict).toBe("pass")
	})

	it("fails when a criterion failed", () => {
		const report: VerificationReport = {
			criteria: [crit("a", "passed", [ev(true)]), crit("b", "failed", [ev(false)])],
			methodsRun: ["unit-tests"],
		}
		const decision = decideVerification(report)
		expect(decision.verdict).toBe("fail")
		expect(decision.failureClass).toBe("implementation-defect")
		expect(decision.repair).toBe("re-delegate-fix")
	})

	it("is incomplete when a criterion passed without evidence", () => {
		const report: VerificationReport = {
			criteria: [crit("a", "passed", [])],
			methodsRun: [],
		}
		const decision = decideVerification(report)
		expect(decision.verdict).toBe("incomplete")
	})

	it("is incomplete when there are no criteria", () => {
		const decision = decideVerification({ criteria: [], methodsRun: [] })
		expect(decision.verdict).toBe("incomplete")
	})
})

describe("classifyFailure", () => {
	it("classifies an infrastructure failure", () => {
		const report: VerificationReport = { criteria: [], methodsRun: [], notes: "the test runner crashed / timeout" }
		expect(classifyFailure(report, [crit("a", "failed")])).toBe("infrastructure-failure")
	})

	it("classifies a flaky test", () => {
		const report: VerificationReport = { criteria: [], methodsRun: [], notes: "flaky intermittent race condition" }
		expect(classifyFailure(report, [crit("a", "failed")])).toBe("flaky-test")
	})

	it("classifies a model limitation", () => {
		const report: VerificationReport = { criteria: [], methodsRun: [], notes: "I cannot assess this change" }
		expect(classifyFailure(report, [crit("a", "failed")])).toBe("model-limitation")
	})

	it("classifies an incomplete requirement", () => {
		const report: VerificationReport = { criteria: [], methodsRun: [], notes: "the requirement is unclear / missing" }
		expect(classifyFailure(report, [crit("a", "failed")])).toBe("incomplete-requirement")
	})

	it("defaults to an implementation defect", () => {
		const report: VerificationReport = { criteria: [], methodsRun: [], notes: "the output is wrong" }
		expect(classifyFailure(report, [crit("a", "failed")])).toBe("implementation-defect")
	})
})

describe("repairStrategyFor", () => {
	it("maps each failure class to a repair strategy", () => {
		expect(repairStrategyFor("implementation-defect")).toBe("re-delegate-fix")
		expect(repairStrategyFor("incorrect-assumption")).toBe("re-plan")
		expect(repairStrategyFor("incomplete-requirement")).toBe("re-plan")
		expect(repairStrategyFor("flaky-test")).toBe("retry")
		expect(repairStrategyFor("infrastructure-failure")).toBe("retry")
		expect(repairStrategyFor("model-limitation")).toBe("escalate")
		expect(repairStrategyFor("unknown")).toBe("escalate")
	})
})

describe("verifierMethodInstructions", () => {
	it("lists the methods and demands evidence", () => {
		const instructions = verifierMethodInstructions(["compilation", "unit-tests"])
		expect(instructions).toContain("Compilation")
		expect(instructions).toContain("Unit Tests")
		expect(instructions).toMatch(/evidence/i)
		expect(instructions).toMatch(/Do not assert correctness without evidence/i)
	})

	it("returns empty for no methods", () => {
		expect(verifierMethodInstructions([])).toBe("")
	})
})