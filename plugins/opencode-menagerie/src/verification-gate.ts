/**
 * Menagerie OpenCode plugin — verification / rework gate.
 *
 * Ports the pure decision logic from Menagerie core's `verificationGate`
 * (src/core/task/verificationGate.ts) into the plugin so autonomous workers can
 * be verified by an independent verifier role and, on failure, repaired by a
 * fixer followed by a verifier re-run (the "fixer loop").
 *
 * Verification is expressed as **orchestration sequencing** layered over the
 * worker-terminal states, NOT as a new lifecycle status:
 *
 *   - A task with `verification.required` schedules an independent verifier
 *     worker (a distinct runtime from the implementer) after the implementer
 *     completes.
 *   - The parent-visible PASS is gated on the verifier's criteria passing;
 *     otherwise the task is reported as `not-successfully-verified`.
 *   - The implementer is never the sole source asserting its own correctness.
 *   - On a verifier FAIL, a fixer worker is scheduled followed by a verifier
 *     re-run; the loop repeats until the verifier passes or a bound stops it.
 *
 * These functions are pure/testable by construction: they take a
 * {@link VerificationPolicy} and terminal states and return decisions without
 * touching the scheduler, filesystem, or runtime. The orchestrator (ctx-adapter)
 * turns a {@link VerifierSchedulingDecision} into an actual worker and feeds the
 * verifier's result back through {@link gateParentOutcome} / {@link decideFixerLoop}.
 */

/** The cognition roles sequenced by the gate. Each maps to an ordinary worker. */
export type WorkerRole = "implementer" | "verifier" | "fixer"

/** The terminal state of a worker run. */
export type WorkerTerminalState = "completed" | "failed" | "cancelled"

/** A parent-visible outcome kind. */
export type ParentOutcomeKind = "pass" | "not-successfully-verified" | "failed"

/** A parent-visible outcome plus a short human-readable reason. */
export interface ParentOutcome {
	readonly kind: ParentOutcomeKind
	readonly reason: string
}

/** The mastermind's request for independent verification on a task. */
export interface VerificationPolicy {
	readonly required: boolean
	readonly mode?: string
	readonly criteria?: readonly string[]
}

/**
 * Whether a verifier should be scheduled, and (when it should) the role metadata
 * the caller needs to construct an independent verifier worker distinct from the
 * implementer.
 */
export type VerifierSchedulingDecision =
	| {
			readonly schedule: false
			readonly reason: string
	  }
	| {
			readonly schedule: true
			readonly role: "verifier"
			/** Criteria the verifier must evaluate, in order. */
			readonly criteria: readonly string[]
			readonly mode?: string
	  }

/**
 * Returns whether a given policy requires an independent verifier. A task omitting
 * the `verification` field (policy `undefined`) is treated as not requiring it.
 */
export function verificationIsRequired(policy: VerificationPolicy | undefined): boolean {
	return policy?.required === true
}

/**
 * Decides whether to schedule an independent verifier after the implementer
 * terminates. A verifier is scheduled only when verification is required AND the
 * implementer reached `completed`. An implementer that failed or was cancelled
 * has nothing to verify.
 */
export function decideVerifierScheduling(args: {
	policy: VerificationPolicy | undefined
	implementerState: WorkerTerminalState
}): VerifierSchedulingDecision {
	const { policy, implementerState } = args
	if (!verificationIsRequired(policy)) {
		return { schedule: false, reason: "Verification is not required for this task." }
	}
	if (implementerState !== "completed") {
		return {
			schedule: false,
			reason: `Implementer did not complete (state: ${implementerState}); nothing to verify.`,
		}
	}
	return {
		schedule: true,
		role: "verifier",
		criteria: policy?.criteria ?? [],
		mode: policy?.mode,
	}
}

/** Whether the verifier role is distinct from the implementer role. */
export function verifierIsDistinctFromImplementer(
	implementerRole: WorkerRole,
	verifierRole: WorkerRole,
): boolean {
	return implementerRole !== verifierRole
}

/**
 * Whether the verifier passed. A verifier passes only when it reached `completed`
 * and (when a structured result is available) its status is not `failed`/`blocked`.
 * Detailed per-criterion evaluation is supplied by the verifier worker's report.
 */
export function verifierPassed(
	verifierState: WorkerTerminalState | undefined,
	verifierResult?: { readonly status?: string } | undefined,
): boolean {
	if (verifierState !== "completed") return false
	if (verifierResult && (verifierResult.status === "failed" || verifierResult.status === "blocked")) {
		return false
	}
	return true
}

/**
 * Gates the parent-visible outcome on the verifier. Returns `pass` only when the
 * implementer completed AND (verification required → ) the verifier passed.
 */
export function gateParentOutcome(args: {
	policy: VerificationPolicy | undefined
	implementerState: WorkerTerminalState
	verifierState?: WorkerTerminalState
	verifierResult?: { readonly status?: string } | undefined
}): ParentOutcome {
	const { policy, implementerState, verifierState, verifierResult } = args

	if (!verificationIsRequired(policy)) {
		return implementerState === "completed"
			? { kind: "pass", reason: "Implementer completed; verification not required." }
			: { kind: "failed", reason: `Implementer did not complete (state: ${implementerState}).` }
	}

	if (implementerState !== "completed") {
		return {
			kind: "failed",
			reason: `Implementer did not complete (state: ${implementerState}); nothing to verify.`,
		}
	}

	if (verifierState === undefined) {
		return {
			kind: "not-successfully-verified",
			reason: "Required verification has not run yet; a verifier must pass before reporting PASS.",
		}
	}

	if (verifierPassed(verifierState, verifierResult)) {
		return { kind: "pass", reason: "Verifier criteria passed." }
	}

	return {
		kind: "not-successfully-verified",
		reason:
			verifierState === "completed"
				? "Verifier ran but its criteria did not pass."
				: `Verifier did not complete (state: ${verifierState}).`,
	}
}

/** The next step of the fixer loop, decided from the gate outcome. */
export type FixerLoopDecision =
	| {
			readonly schedule: false
			readonly reason: string
	  }
	| {
			readonly schedule: true
			/** Roles to schedule in sequence: a fixer followed by a verifier re-run. */
			readonly roles: readonly ["fixer", "verifier"]
			readonly reason: string
	  }

/**
 * Decides the next step of the fixer loop. The loop fires on exactly one
 * condition: a `not-successfully-verified` outcome caused by a verifier FAIL (the
 * implementer completed and a verifier ran but its criteria did not pass). In
 * that case it sequences a fixer followed by a verifier re-run. Every other
 * outcome stops the loop.
 */
export function decideFixerLoop(args: {
	policy: VerificationPolicy | undefined
	implementerState: WorkerTerminalState
	verifierState?: WorkerTerminalState
	verifierResult?: { readonly status?: string } | undefined
	maxIterations?: number
	iteration?: number
}): FixerLoopDecision {
	const { policy, implementerState, verifierState, verifierResult, maxIterations, iteration } = args

	const gate = gateParentOutcome({ policy, implementerState, verifierState, verifierResult })
	if (gate.kind === "pass") {
		return { schedule: false, reason: "Verifier passed; no fix needed." }
	}
	if (gate.kind === "failed") {
		return {
			schedule: false,
			reason: `Implementer did not complete; a fixer cannot repair a non-completion.`,
		}
	}

	// not-successfully-verified: schedule a fixer + re-verify only on a verifier FAIL.
	if (verifierState === undefined) {
		return {
			schedule: false,
			reason: "Verification has not run yet; schedule the verifier before any fixer.",
		}
	}
	if (verifierPassed(verifierState, verifierResult)) {
		return { schedule: false, reason: "Verifier passed; no fix needed." }
	}
	if (maxIterations !== undefined && iteration !== undefined && iteration >= maxIterations) {
		return {
			schedule: false,
			reason: `Fixer loop reached its bound of ${maxIterations} iteration(s); stopping.`,
		}
	}

	return {
		schedule: true,
		roles: ["fixer", "verifier"],
		reason:
			verifierState === "completed"
				? "Verifier FAIL: scheduling a fixer followed by a verifier re-run."
				: `Verifier did not complete (state: ${verifierState}): scheduling a fixer followed by a verifier re-run.`,
	}
}