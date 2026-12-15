/**
 * Menagerie OpenCode plugin — context injection (Operation EXODUS Phase 6,
 * three-plane ADR §9 phase 6).
 *
 * Context injection lets Menagerie surface the right context into a worker
 * session at the moment it matters: the task contract, the acceptance
 * criteria, the write boundary, and any open handoff artifacts from prior
 * attempts. This is the "context injection" piece of ADR §9 phase 6.
 *
 * The injector is transport-agnostic and pure: it takes a task contract and
 * the current handoff artifacts and produces the context block to inject. The
 * plugin wires it into the session lifecycle (before the first prompt); the
 * control plane can also render the same block for its own prompts.
 */

import type { TaskContract } from "./schemas.js"
import type { HandoffArtifact } from "./handoff.js"

/** The context block to inject into a worker session. */
export interface InjectedContext {
	/** The task contract rendered for the worker. */
	readonly task: string
	/** Open handoff artifacts from prior attempts (if any). */
	readonly handoffs: readonly string[]
	/** The full injection block (task + handoffs), ready to prepend. */
	readonly block: string
}

/** Renders a task contract as a context block. */
export function renderTaskContract(task: TaskContract): string {
	const lines: string[] = []
	lines.push(`## Task: ${task.id}`)
	lines.push("")
	lines.push(task.description)
	if (task.acceptance !== undefined && task.acceptance.length > 0) {
		lines.push("")
		lines.push("### Acceptance criteria")
		lines.push("")
		for (const criterion of task.acceptance) {
			lines.push(`- ${criterion}`)
		}
	}
	if (task.filesWrite !== undefined && task.filesWrite.length > 0) {
		lines.push("")
		lines.push("### Write boundary")
		lines.push("")
		for (const path of task.filesWrite) {
			lines.push(`- ${path}`)
		}
	}
	if (task.readOnly === true) {
		lines.push("")
		lines.push("_Read-only task: do not modify any files._")
	}
	return lines.join("\n")
}

/** Renders open handoff artifacts as context lines. */
export function renderHandoffs(artifacts: readonly HandoffArtifact[]): readonly string[] {
	return artifacts
		.filter((artifact) => artifact.state === "open")
		.map((artifact) => `[${artifact.id}] ${artifact.summary}${artifact.followUps.length > 0 ? ` (follow-ups: ${artifact.followUps.join("; ")})` : ""}`)
}

/** Builds the context block for a task + its open handoff artifacts. */
export function buildInjectedContext(task: TaskContract, handoffs: readonly HandoffArtifact[]): InjectedContext {
	const taskBlock = renderTaskContract(task)
	const handoffLines = renderHandoffs(handoffs)
	const parts: string[] = [taskBlock]
	if (handoffLines.length > 0) {
		parts.push("")
		parts.push("## Handoffs from prior attempts")
		parts.push("")
		for (const line of handoffLines) {
			parts.push(`- ${line}`)
		}
	}
	return {
		task: taskBlock,
		handoffs: handoffLines,
		block: parts.join("\n"),
	}
}