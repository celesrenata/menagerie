/**
 * Menagerie OpenCode plugin — verification intelligence (Operation SYNAPSE §7).
 *
 * Expands the existing implementer → verifier → fixer loop (verification-gate)
 * into an **evidence-driven** verification engine:
 *
 *   - **Method selection.** The verification method is chosen from the task
 *     (compilation, unit tests, integration tests, static analysis, schema
 *     validation, runtime testing, independent review, security analysis,
 *     performance measurement) rather than assuming a single binary check.
 *   - **Acceptance criteria generated before implementation.** Each criterion
 *     is tracked as passed / failed / unverified, with evidence.
 *   - **Evidence required, not worker assertions.** A criterion only passes
 *     when backed by evidence (a test run, a build, a diff, a measurement);
 *     an unbacked "it works" is not a pass.
 *   - **Failure classification.** On failure, the engine distinguishes an
 *     implementation defect, an incorrect assumption, an incomplete
 *     requirement, an infrastructure failure, a flaky test, or a model
 *     capability limitation, and selects a repair strategy appropriate to the
 *     classification.
 *
 * This module is pure/testable: it takes a task + verifier report and returns
 * decisions (which methods to run, per-criterion status, repair strategy)
 * without touching the scheduler, filesystem, or runtime. The orchestrator
 * turns those decisions into actual verifier/fixer workers.
 */

/** A verification method the engine can select for a task. */
export type VerificationMethod =
	| "compilation"
	| "unit-tests"
	| "integration-tests"
	| "static-analysis"
	| "schema-validation"
	| "runtime-testing"
	| "independent-review"
	| "security-analysis"
	| "performance"

/** The per-criterion verification status. */
export type CriterionStatus = "passed" | "failed" | "unverified"

/** Evidence backing a criterion verdict. */
export interface CriterionEvidence {
	/** The method that produced the evidence. */
	readonly method: VerificationMethod
	/** A short description of what was run/observed. */
	readonly description: string
	/** Whether the evidence supports a pass. */
	readonly supportsPass: boolean
	/** Optional reference (test name, file, command, metric). */
	readonly reference?: string
}

/** A tracked acceptance criterion and its verification verdict. */
export interface TrackedCriterion {
	/** The criterion text. */
	readonly text: string
	/** Current verdict. */
	readonly status: CriterionStatus
	/** Evidence backing the verdict (empty when unverified). */
	readonly evidence: readonly CriterionEvidence[]
}

/** The classification of a verification failure. */
export type FailureClass =
	| "implementation-defect"
	| "incorrect-assumption"
	| "incomplete-requirement"
	| "infrastructure-failure"
	| "flaky-test"
	| "model-limitation"
	| "unknown"

/** The repair strategy chosen for a failure class. */
export type RepairStrategy =
	| "re-delegate-fix" // implementation defect: fix the code
	| "re-plan" // incorrect assumption / incomplete requirement: re-plan the task
	| "clarify" // incomplete requirement: ask for clarification
	| "retry" // flaky test / transient infra: retry the same work
	| "escalate" // model limitation / unresolvable: escalate to the user
	| "none" // not a repairable failure

/** A verifier's report on a task: per-criterion verdicts with evidence. */
export interface VerificationReport {
	/** Per-criterion verdicts. */
	readonly criteria: readonly TrackedCriterion[]
	/** Methods that were run. */
	readonly methodsRun: readonly VerificationMethod[]
	/** Free-form verifier notes. */
	readonly notes?: string
}

/** The decision the engine makes about a verification report. */
export interface VerificationDecision {
	/** Overall verdict: pass only when every criterion passed with evidence. */
	readonly verdict: "pass" | "fail" | "incomplete"
	/** Per-criterion statuses. */
	readonly criteria: readonly TrackedCriterion[]
	/** Failure classification (when not a pass). */
	readonly failureClass?: FailureClass
	/** Repair strategy (when not a pass). */
	readonly repair?: RepairStrategy
	/** Why the decision was made. */
	readonly rationale: string
}

/**
 * Select the verification methods appropriate for a task, based on its
 * description, acceptance criteria, and declared verification mode. Returns a
 * method list; the orchestrator runs each as part of verification.
 */
export function selectVerificationMethods(task: {
	readonly description: string
	readonly acceptance?: readonly string[]
	readonly verification?: { readonly mode?: string }
}): readonly VerificationMethod[] {
	// An explicit mode wins.
	const mode = task.verification?.mode
	if (mode) {
		const known = (["compilation", "unit-tests", "integration-tests", "static-analysis", "schema-validation", "runtime-testing", "independent-review", "security-analysis", "performance"] as const).find(
			(m) => m === mode,
		)
		if (known) return [known]
	}
	const text = `${task.description} ${(task.acceptance ?? []).join(" ")}`.toLowerCase()
	const methods = new Set<VerificationMethod>()
	// Always include an independent review as a baseline.
	methods.add("independent-review")
	// Infer methods from the task wording.
	if (/\bcompil|build|typecheck|type-check|tsc\b/.test(text)) methods.add("compilation")
	if (/\bunit test|unit-test|vitest|jest\b/.test(text)) methods.add("unit-tests")
	if (/\bintegration test|e2e|end-to-end\b/.test(text)) methods.add("integration-tests")
	if (/\blint|static analysis|type\b/.test(text)) methods.add("static-analysis")
	if (/\bschema|validate|zod\b/.test(text)) methods.add("schema-validation")
	if (/\bruntime|run the app|serve|start the server|manual test\b/.test(text)) methods.add("runtime-testing")
	if (/\bsecurit|vulnerab|auth|credential|injection\b/.test(text)) methods.add("security-analysis")
	if (/\bperformance|benchmark|latency|throughput\b/.test(text)) methods.add("performance")
	// Default to compilation + tests for code-shaped tasks: when the task
	// matches code-change wording (or nothing specific beyond the baseline
	// review), compilation and unit tests are the sensible default verification.
	const codeShaped =
		methods.has("compilation") ||
		methods.has("unit-tests") ||
		methods.has("integration-tests") ||
		methods.size === 1 // only the baseline review matched
	if (codeShaped) {
		methods.add("compilation")
		methods.add("unit-tests")
	}
	return [...methods]
}

/**
 * Whether a criterion is verified by the report: it passed AND has at least one
 * piece of evidence that supports the pass. An unbacked "passed" is treated as
 * unverified (evidence required, not worker assertion).
 */
export function isCriterionVerified(criterion: TrackedCriterion): boolean {
	if (criterion.status !== "passed") return false
	return criterion.evidence.some((e) => e.supportsPass)
}

/**
 * Decide the verification outcome from a report. Pass requires every criterion
 * to be verified (passed with evidence). Any failed criterion → fail. Any
 * unverified criterion (no verdict, or passed without evidence) → incomplete.
 */
export function decideVerification(report: VerificationReport): VerificationDecision {
	const criteria = report.criteria
	if (criteria.length === 0) {
		return {
			verdict: "incomplete",
			criteria,
			rationale: "No acceptance criteria were tracked; cannot verify.",
		}
	}
	const failed = criteria.filter((c) => c.status === "failed")
	if (failed.length > 0) {
		const failureClass = classifyFailure(report, failed)
		return {
			verdict: "fail",
			criteria,
			failureClass,
			repair: repairStrategyFor(failureClass),
			rationale: `${failed.length} criterion(ies) failed: ${failed.map((c) => c.text).join("; ")}`,
		}
	}
	const unverified = criteria.filter((c) => !isCriterionVerified(c))
	if (unverified.length > 0) {
		return {
			verdict: "incomplete",
			criteria,
			rationale: `${unverified.length} criterion(ies) lack supporting evidence: ${unverified.map((c) => c.text).join("; ")}`,
		}
	}
	return {
		verdict: "pass",
		criteria,
		rationale: "All criteria passed with supporting evidence.",
	}
}

/**
 * Classify a verification failure from the report's evidence and notes, so a
 * repair strategy appropriate to the cause can be chosen. Heuristic, but
 * grounded in the evidence rather than a blind retry.
 */
export function classifyFailure(report: VerificationReport, failed: readonly TrackedCriterion[]): FailureClass {
	const notes = (report.notes ?? "").toLowerCase()
	// Infrastructure failure: the verifier could not run (env/tooling error).
	if (/infrastructure|environment|tooling|cannot run|could not run|timeout|crash/.test(notes)) {
		return "infrastructure-failure"
	}
	// Flaky test: a test that fails intermittently / passes on retry.
	if (/flaky|intermittent|race|non-deterministic|passes on retry/.test(notes)) {
		return "flaky-test"
	}
	// Model limitation: the verifier reports it cannot assess / out of ability.
	if (/cannot (assess|verify|determine)|out of (my )?ability|not equipped|no capability/.test(notes)) {
		return "model-limitation"
	}
	// Incomplete requirement: criteria reference missing/ambiguous requirements.
	if (/missing requirement|unclear|ambiguous|not specified|requirement (missing|unclear)/.test(notes)) {
		return "incomplete-requirement"
	}
	// Incorrect assumption: evidence contradicts a stated assumption.
	if (/assumption|premise|wrong assumption|invalid assumption/.test(notes)) {
		return "incorrect-assumption"
	}
	// Default: an implementation defect (the code does not meet the criteria).
	void failed
	return "implementation-defect"
}

/** Map a failure class to the repair strategy appropriate to its cause. */
export function repairStrategyFor(failureClass: FailureClass): RepairStrategy {
	switch (failureClass) {
		case "implementation-defect":
			return "re-delegate-fix"
		case "incorrect-assumption":
		case "incomplete-requirement":
			return "re-plan"
		case "flaky-test":
		case "infrastructure-failure":
			return "retry"
		case "model-limitation":
			return "escalate"
		case "unknown":
			return "escalate"
	}
}

/**
 * Build the verifier prompt instructions for a given set of methods, so the
 * verifier knows what evidence to produce per criterion.
 */
export function verifierMethodInstructions(methods: readonly VerificationMethod[]): string {
	if (methods.length === 0) return ""
	const lines = ["## Verification methods", "Produce evidence for EACH acceptance criterion using:"]
	for (const m of methods) {
		lines.push(`- ${methodLabel(m)}: ${methodDescription(m)}`)
	}
	lines.push(
		"",
		"A criterion passes ONLY with supporting evidence (a test run, build output,",
		"diff, or measurement). Report each criterion as passed/failed/unverified",
		"with the evidence. Do not assert correctness without evidence.",
	)
	return lines.join("\n")
}

function methodLabel(method: VerificationMethod): string {
	return method
		.split("-")
		.map((w) => (w[0] ? w[0].toUpperCase() + w.slice(1) : w))
		.join(" ")
}

function methodDescription(method: VerificationMethod): string {
	switch (method) {
		case "compilation":
			return "the project compiles / type-checks cleanly"
		case "unit-tests":
			return "relevant unit tests pass"
		case "integration-tests":
			return "relevant integration tests pass"
		case "static-analysis":
			return "static analysis / lint reports no new issues"
		case "schema-validation":
			return "schemas validate against the expected shapes"
		case "runtime-testing":
			return "the change works at runtime (run/observe it)"
		case "independent-review":
			return "an independent review finds the change correct"
		case "security-analysis":
			return "no new security issues introduced"
		case "performance":
			return "performance meets the stated target"
	}
}