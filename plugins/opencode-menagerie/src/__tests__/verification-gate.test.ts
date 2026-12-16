import { describe, expect, it } from "vitest"
import {
	verificationIsRequired,
	decideVerifierScheduling,
	verifierIsDistinctFromImplementer,
	verifierPassed,
	gateParentOutcome,
	decideFixerLoop,
	type VerificationPolicy,
} from "../verification-gate.js"

const requiredPolicy: VerificationPolicy = { required: true, criteria: ["works", "tested"] }
const optionalPolicy: VerificationPolicy = { required: false }

describe("verificationIsRequired", () => {
	it("is false when no policy is supplied", () => {
		expect(verificationIsRequired(undefined)).toBe(false)
	})
	it("is false when required is false", () => {
		expect(verificationIsRequired(optionalPolicy)).toBe(false)
	})
	it("is true when required is true", () => {
		expect(verificationIsRequired(requiredPolicy)).toBe(true)
	})
})

describe("decideVerifierScheduling", () => {
	it("does not schedule when verification is not required", () => {
		const d = decideVerifierScheduling({ policy: optionalPolicy, implementerState: "completed" })
		expect(d.schedule).toBe(false)
	})
	it("does not schedule when the implementer did not complete", () => {
		const d = decideVerifierScheduling({ policy: requiredPolicy, implementerState: "failed" })
		expect(d.schedule).toBe(false)
	})
	it("schedules a verifier when required and the implementer completed", () => {
		const d = decideVerifierScheduling({ policy: requiredPolicy, implementerState: "completed" })
		expect(d.schedule).toBe(true)
		if (d.schedule) {
			expect(d.role).toBe("verifier")
			expect(d.criteria).toEqual(["works", "tested"])
		}
	})
	it("schedules a verifier with empty criteria when none supplied", () => {
		const d = decideVerifierScheduling({ policy: { required: true }, implementerState: "completed" })
		expect(d.schedule).toBe(true)
		if (d.schedule) expect(d.criteria).toEqual([])
	})
})

describe("verifierIsDistinctFromImplementer", () => {
	it("is true for verifier vs implementer", () => {
		expect(verifierIsDistinctFromImplementer("implementer", "verifier")).toBe(true)
	})
	it("is false for the same role", () => {
		expect(verifierIsDistinctFromImplementer("implementer", "implementer")).toBe(false)
	})
})

describe("verifierPassed", () => {
	it("is false when the verifier did not complete", () => {
		expect(verifierPassed("failed")).toBe(false)
		expect(verifierPassed(undefined)).toBe(false)
	})
	it("is false when the verifier result is failed/blocked", () => {
		expect(verifierPassed("completed", { status: "failed" })).toBe(false)
		expect(verifierPassed("completed", { status: "blocked" })).toBe(false)
	})
	it("is true when the verifier completed with a non-failed result", () => {
		expect(verifierPassed("completed", { status: "completed" })).toBe(true)
		expect(verifierPassed("completed")).toBe(true)
	})
})

describe("gateParentOutcome", () => {
	it("passes when verification is not required and the implementer completed", () => {
		const r = gateParentOutcome({ policy: undefined, implementerState: "completed" })
		expect(r.kind).toBe("pass")
	})
	it("fails when the implementer did not complete", () => {
		const r = gateParentOutcome({ policy: requiredPolicy, implementerState: "failed" })
		expect(r.kind).toBe("failed")
	})
	it("is not-successfully-verified when verification is required but has not run", () => {
		const r = gateParentOutcome({ policy: requiredPolicy, implementerState: "completed" })
		expect(r.kind).toBe("not-successfully-verified")
	})
	it("passes when the verifier passed", () => {
		const r = gateParentOutcome({
			policy: requiredPolicy,
			implementerState: "completed",
			verifierState: "completed",
			verifierResult: { status: "completed" },
		})
		expect(r.kind).toBe("pass")
	})
	it("is not-successfully-verified when the verifier ran but failed", () => {
		const r = gateParentOutcome({
			policy: requiredPolicy,
			implementerState: "completed",
			verifierState: "completed",
			verifierResult: { status: "failed" },
		})
		expect(r.kind).toBe("not-successfully-verified")
	})
})

describe("decideFixerLoop", () => {
	it("stops on a pass", () => {
		const d = decideFixerLoop({
			policy: requiredPolicy,
			implementerState: "completed",
			verifierState: "completed",
			verifierResult: { status: "completed" },
		})
		expect(d.schedule).toBe(false)
	})
	it("stops when the implementer did not complete", () => {
		const d = decideFixerLoop({ policy: requiredPolicy, implementerState: "failed" })
		expect(d.schedule).toBe(false)
	})
	it("stops when verification has not run yet", () => {
		const d = decideFixerLoop({ policy: requiredPolicy, implementerState: "completed" })
		expect(d.schedule).toBe(false)
	})
	it("schedules a fixer + verifier re-run on a verifier FAIL", () => {
		const d = decideFixerLoop({
			policy: requiredPolicy,
			implementerState: "completed",
			verifierState: "completed",
			verifierResult: { status: "failed" },
		})
		expect(d.schedule).toBe(true)
		if (d.schedule) expect(d.roles).toEqual(["fixer", "verifier"])
	})
	it("stops at the iteration bound", () => {
		const d = decideFixerLoop({
			policy: requiredPolicy,
			implementerState: "completed",
			verifierState: "completed",
			verifierResult: { status: "failed" },
			maxIterations: 2,
			iteration: 2,
		})
		expect(d.schedule).toBe(false)
	})
})