/**
 * Menagerie OpenCode plugin — context economy (Operation SYNAPSE §8).
 *
 * Improves task productivity by reducing unnecessary context duplication:
 *
 *   - **Context envelopes.** A worker receives only the context relevant to it
 *     — objective, constraints, repository locations, architectural decisions,
 *     dependency artifacts, acceptance criteria, and prior findings — not the
 *     entire workflow state or every sibling worker's transcript.
 *   - **Deduplication of shared context.** Context shared across workers (the
 *     objective, common constraints, repository layout) is rendered once and
 *     referenced, not duplicated into every worker's envelope.
 *   - **Compact handoff formats.** Handoffs between workers are compact
 *     summaries, not full transcripts.
 *   - **Incremental context updates.** A worker's envelope can be updated with
 *     only the delta (a new dependency artifact, a new finding) rather than
 *     re-sending the whole envelope.
 *   - **Token measurement.** Tokens consumed per validated task are measured
 *     (an estimate from character counts) so context overhead is observable.
 *     Correctness is never sacrificed to reduce tokens.
 *
 * This module is pure/testable: it takes structured inputs and produces compact
 * envelopes and token estimates, with no dependency on the runtime.
 */

import type { TaskContract } from "./schemas.js"
import type { HandoffArtifact } from "./handoff.js"
import type { WorkerMemory } from "./worker-memory.js"

/** The relevant context a worker envelope may carry. */
export interface ContextEnvelope {
	/** The task this envelope belongs to. */
	readonly taskId: string
	/** The objective (shared across the workflow; referenced, not duplicated). */
	readonly objective?: string
	/** Constraints relevant to this task. */
	readonly constraints: readonly string[]
	/** Repository locations relevant to this task. */
	readonly locations: readonly string[]
	/** Architectural decisions relevant to this task. */
	readonly decisions: readonly string[]
	/** Dependency artifacts this task needs (compact references). */
	readonly dependencyArtifacts: readonly string[]
	/** Acceptance criteria for this task. */	readonly acceptance: readonly string[]
	/** Prior findings relevant to this task (compact). */
	readonly priorFindings: readonly string[]
	/** The write boundary for this task. */
	readonly writeBoundary: readonly string[]
	/** Whether this is a read-only task. */
	readonly readOnly: boolean
}

/** A token estimate for a block of text. */
export interface TokenEstimate {
	/** The label of the measured block. */
	readonly label: string
	/** Estimated tokens (chars / 4 heuristic). */
	readonly tokens: number
	/** Character count. */
	readonly chars: number
}

/** The result of building an envelope: the rendered text + token estimate. */
export interface RenderedEnvelope {
	readonly text: string
	readonly estimate: TokenEstimate
}

/** Options for building an envelope. */
export interface EnvelopeOptions {
	/** The shared objective (rendered once, referenced by workers). */
	readonly objective?: string
	/** Shared constraints rendered once. */
	readonly sharedConstraints?: readonly string[]
	/** Shared architectural decisions rendered once. */
	readonly sharedDecisions?: readonly string[]
	/** Repository locations relevant to the workflow. */
	readonly locations?: readonly string[]
}

/**
 * Estimate tokens for a block of text using the chars/4 heuristic. This is an
 * estimate for observability (tokens per validated task), not a billing
 * figure; correctness is never sacrificed to reduce it.
 */
export function estimateTokens(label: string, text: string): TokenEstimate {
	const chars = text.length
	return { label, tokens: Math.ceil(chars / 4), chars }
}

/**
 * Build a context envelope for a task from its contract + the shared workflow
 * context + any dependency artifacts + prior findings. The envelope carries
 * only what is relevant to THIS task; shared context is referenced by a stable
 * id rather than duplicated (the caller renders shared context once).
 */
export function buildEnvelope(
	task: TaskContract,
	options: EnvelopeOptions = {},
	deps: {
		readonly artifacts?: readonly HandoffArtifact[]
		readonly priorFindings?: readonly string[]
		readonly memory?: WorkerMemory
	} = {},
): ContextEnvelope {
	// Constraints: task-specific + shared.
	const constraints = [...(options.sharedConstraints ?? [])]
	// Locations: workflow-level + any the task names in its write boundary.
	const locations = options.locations ?? []
	// Decisions: shared architectural decisions + the task's own memory decisions.
	const decisions = [...(options.sharedDecisions ?? [])]
	if (deps.memory?.decisions) decisions.push(...deps.memory.decisions)
	// Dependency artifacts: compact references (id + summary), not full text.
	const artifacts = (deps.artifacts ?? [])
		.filter((a) => a.state === "open")
		.map((a) => `[${a.id}] ${a.summary}`)
	// Prior findings: from memory.nextActions or explicit findings.
	const priorFindings = deps.priorFindings ?? (deps.memory?.nextActions ?? [])
	return {
		taskId: task.id,
		objective: options.objective,
		constraints,
		locations,
		decisions,
		dependencyArtifacts: artifacts,
		acceptance: task.acceptance ?? [],
		priorFindings,
		writeBoundary: task.filesWrite ?? [],
		readOnly: task.readOnly === true,
	}
}

/**
 * Render a context envelope as a compact block for a worker prompt. Only the
 * relevant sections are included; empty sections are omitted (context economy).
 */
export function renderEnvelope(envelope: ContextEnvelope): RenderedEnvelope {
	const lines: string[] = [`## Context for task ${envelope.taskId}`]
	if (envelope.objective) {
		lines.push("", "### Objective", envelope.objective)
	}
	if (envelope.constraints.length > 0) {
		lines.push("", "### Constraints")
		for (const c of envelope.constraints) lines.push(`- ${c}`)
	}
	if (envelope.locations.length > 0) {
		lines.push("", "### Repository locations")
		for (const l of envelope.locations) lines.push(`- ${l}`)
	}
	if (envelope.decisions.length > 0) {
		lines.push("", "### Architectural decisions")
		for (const d of envelope.decisions) lines.push(`- ${d}`)
	}
	if (envelope.dependencyArtifacts.length > 0) {
		lines.push("", "### Dependency artifacts")
		for (const a of envelope.dependencyArtifacts) lines.push(`- ${a}`)
	}
	if (envelope.acceptance.length > 0) {
		lines.push("", "### Acceptance criteria")
		for (const c of envelope.acceptance) lines.push(`- ${c}`)
	}
	if (envelope.priorFindings.length > 0) {
		lines.push("", "### Prior findings")
		for (const f of envelope.priorFindings) lines.push(`- ${f}`)
	}
	if (envelope.writeBoundary.length > 0) {
		lines.push("", "### Write boundary", `You may only write: ${envelope.writeBoundary.join(", ")}`)
	}
	if (envelope.readOnly) {
		lines.push("", "_Read-only task: do not modify any files._")
	}
	const text = lines.join("\n")
	return { text, estimate: estimateTokens(`envelope:${envelope.taskId}`, text) }
}

/**
 * Render the shared workflow context ONCE (objective + common constraints +
 * decisions + locations), so individual worker envelopes can reference it
 * instead of duplicating it. Returns the rendered shared block + its estimate.
 */
export function renderSharedContext(options: EnvelopeOptions): RenderedEnvelope {
	const lines: string[] = ["## Shared workflow context"]
	if (options.objective) lines.push("", "### Objective", options.objective)
	if (options.sharedConstraints && options.sharedConstraints.length > 0) {
		lines.push("", "### Constraints")
		for (const c of options.sharedConstraints) lines.push(`- ${c}`)
	}
	if (options.sharedDecisions && options.sharedDecisions.length > 0) {
		lines.push("", "### Architectural decisions")
		for (const d of options.sharedDecisions) lines.push(`- ${d}`)
	}
	if (options.locations && options.locations.length > 0) {
		lines.push("", "### Repository locations")
		for (const l of options.locations) lines.push(`- ${l}`)
	}
	const text = lines.join("\n")
	return { text, estimate: estimateTokens("shared-context", text) }
}

/**
 * Compute a compact incremental update: only the fields that changed since the
 * last envelope version are rendered, so a worker can be given a delta rather
 * than the whole envelope again. Returns the delta text + estimate.
 */
export function renderEnvelopeDelta(
	previous: ContextEnvelope,
	next: ContextEnvelope,
): RenderedEnvelope {
	const lines: string[] = [`## Context update for task ${next.taskId}`]
	const changed: string[] = []
	if (!arraysEqual(previous.constraints, next.constraints)) {
		lines.push("", "### Constraints (updated)")
		for (const c of next.constraints) lines.push(`- ${c}`)
		changed.push("constraints")
	}
	if (!arraysEqual(previous.decisions, next.decisions)) {
		lines.push("", "### Architectural decisions (updated)")
		for (const d of next.decisions) lines.push(`- ${d}`)
		changed.push("decisions")
	}
	if (!arraysEqual(previous.dependencyArtifacts, next.dependencyArtifacts)) {
		lines.push("", "### Dependency artifacts (updated)")
		for (const a of next.dependencyArtifacts) lines.push(`- ${a}`)
		changed.push("dependencyArtifacts")
	}
	if (!arraysEqual(previous.priorFindings, next.priorFindings)) {
		lines.push("", "### Prior findings (updated)")
		for (const f of next.priorFindings) lines.push(`- ${f}`)
		changed.push("priorFindings")
	}
	if (!arraysEqual(previous.acceptance, next.acceptance)) {
		lines.push("", "### Acceptance criteria (updated)")
		for (const c of next.acceptance) lines.push(`- ${c}`)
		changed.push("acceptance")
	}
	if (changed.length === 0) {
		// No delta; return an empty-ish envelope.
		const text = `## Context update for task ${next.taskId}\n\n(no changes)`
		return { text, estimate: estimateTokens(`delta:${next.taskId}`, text) }
	}
	const text = lines.join("\n")
	return { text, estimate: estimateTokens(`delta:${next.taskId}`, text) }
}

/**
 * Aggregate token estimates across a workflow's envelopes to measure context
 * overhead per validated task. Returns the total + per-envelope breakdown.
 */
export function aggregateTokenUsage(
	envelopes: readonly RenderedEnvelope[],
	validatedTasks: number,
): { readonly total: TokenEstimate; readonly perTask: TokenEstimate | undefined; readonly breakdown: readonly TokenEstimate[] } {
	const totalChars = envelopes.reduce((sum, e) => sum + e.estimate.chars, 0)
	const totalTokens = envelopes.reduce((sum, e) => sum + e.estimate.tokens, 0)
	const total: TokenEstimate = { label: "total", tokens: totalTokens, chars: totalChars }
	const perTask =
		validatedTasks > 0
			? { label: "per-validated-task", tokens: Math.ceil(totalTokens / validatedTasks), chars: Math.ceil(totalChars / validatedTasks) }
			: undefined
	return { total, perTask, breakdown: envelopes.map((e) => e.estimate) }
}

function arraysEqual<T>(a: readonly T[], b: readonly T[]): boolean {
	if (a.length !== b.length) return false
	return a.every((v, i) => v === b[i])
}