/**
 * Menagerie OpenCode server plugin.
 *
 * Registers Menagerie's orchestration tool surface (parallel_tasks,
 * background_tasks, workflow_status, cancel_workflow, resume_workflow,
 * get_capacity) as native OpenCode tools, delegating worker execution to an
 * OpenCode runtime adapter (Operation EXODUS Phase II/III).
 *
 * The plugin is transport-agnostic: it talks to the orchestration core through
 * a RuntimeAdapter, which is either an HTTP adapter (remote/server/Palot) or
 * an embedded SDK adapter (headless). This keeps the orchestration logic
 * independent of any particular client, per the mandate's "One orchestration
 * engine" principle.
 *
 * Pin: @opencode/plugin 2.5.1 (verified compatible by Phase II probes).
 */

import {
	BackgroundTasksInput,
	BackgroundTasksOutput,
	CancelWorkflowInput,
	CancelWorkflowOutput,
	GetCapacityInput,
	GetCapacityOutput,
	ParallelTasksInput,
	ParallelTasksOutput,
	ResumeWorkflowInput,
	ResumeWorkflowOutput,
	WorkflowStatusInput,
	WorkflowStatusOutput,
} from "./schemas.js"
import type { RuntimeAdapter } from "./runtime-adapter.js"
import { HttpRuntimeAdapter } from "./http-adapter.js"

export interface MenageriePluginOptions {
	/** Base URL of an `opencode serve` instance (HTTP transport). */
	readonly serverUrl?: string
	/** Basic-auth password for the server (HTTP transport). */
	readonly password?: string
	/**
	 * Inject a runtime adapter. The server plugin entry defaults to the HTTP
	 * adapter (talks to a running `opencode serve`). The embedded adapter
	 * (@opencode/sdk, no server process) runs in Menagerie's own process and is
	 * injected here by the host app; it is deliberately NOT imported by this
	 * entry point because the OpenCode host forbids plugins from resolving
	 * @opencode/plugin / effect from their own node_modules.
	 */
	readonly adapter?: RuntimeAdapter
}

interface ToolContext {
	readonly sessionID: string
	readonly agent: string
	readonly messageID: string
	readonly id: string
	readonly signal: AbortSignal
	readonly progress: (update: unknown) => Promise<void>
}

/** Build the Menagerie plugin definition. */
export function defineMenageriePlugin(options: MenageriePluginOptions = {}) {
	// The server plugin entry uses the HTTP transport only. The embedded
	// transport (@opencode/sdk) runs in Menagerie's own process and is injected
	// via `options.adapter`; importing it here would pull @opencode/plugin into
	// the server's plugin node_modules, which the OpenCode host forbids.
	const adapter: RuntimeAdapter =
		options.adapter ??
		new HttpRuntimeAdapter({
			serverUrl: options.serverUrl,
			password: options.password,
		})

	return {
		id: "menagerie",
		async setup(ctx: PluginContext) {
			// --- parallel_tasks -------------------------------------------------
			await ctx.tool.transform((tools: ToolEditor) => {
				tools.add({
					name: "parallel_tasks",
					description:
						"Run multiple task contracts in parallel through Menagerie's scheduler. " +
						"Each contract declares its acceptance criteria, write boundary, dependencies, " +
						"and optional route. Returns a batch id for status queries.",
					input: ParallelTasksInput as never,
					output: ParallelTasksOutput as never,
					execute: async (input: ParallelTasksInput, _context: ToolContext) => {
						const submission = await adapter.submitBatch({
							tasks: input.tasks.map(toWorkerTask),
							maxConcurrent: input.maxConcurrent,
						})
						return {
							output: {
								batchId: submission.batchId,
								accepted: submission.accepted,
								rejected: submission.rejected,
							} satisfies ParallelTasksOutput,
							content: `Batch ${submission.batchId}: ${submission.accepted.length} accepted, ${submission.rejected.length} rejected.`,
						}
					},
				})

				// --- background_tasks -------------------------------------------
				tools.add({
					name: "background_tasks",
					description:
						"Run a single task contract as a background worker that outlives this turn. " +
						"The worker continues independently and its result is delivered when complete.",
					input: BackgroundTasksInput as never,
					output: BackgroundTasksOutput as never,
					execute: async (input: BackgroundTasksInput, _context: ToolContext) => {
						const submission = await adapter.submitBatch({ tasks: [toWorkerTask(input.contract)] })
						const accepted = submission.accepted[0]
						return {
							output: {
								taskId: input.contract.id,
								state: accepted?.state ?? "failed",
								sessionId: undefined,
							} satisfies BackgroundTasksOutput,
							content: `Background task ${input.contract.id} ${accepted?.state ?? "rejected"}.`,
						}
					},
				})

				// --- workflow_status --------------------------------------------
				tools.add({
					name: "workflow_status",
					description:
						"Query the status of Menagerie batches and tasks: state, route assignment, " +
						"attempts, and errors.",
					input: WorkflowStatusInput as never,
					output: WorkflowStatusOutput as never,
					execute: async (input: WorkflowStatusInput, _context: ToolContext) => {
						const statuses = await adapter.status({ batchId: input.batchId, taskId: input.taskId })
						type BatchEntry = { readonly batchId: string; readonly tasks: Array<Record<string, unknown>> }
						const byBatch = new Map<string, BatchEntry>()
						for (const status of statuses) {
							const batchId = input.batchId ?? "current"
							const batch = byBatch.get(batchId) ?? { batchId, tasks: [] }
							batch.tasks.push({
								id: status.id,
								state: status.state,
								route: status.route,
								attempts: status.attempts,
								error: status.error,
							})
							byBatch.set(batchId, batch)
						}
						const batches = [...byBatch.values()].map((batch) => ({
							batchId: batch.batchId,
							tasks: batch.tasks as unknown as WorkflowStatusOutput["batches"][number]["tasks"],
						}))
						return {
							output: { batches } satisfies WorkflowStatusOutput,
							content: `${statuses.length} task(s) reported.`,
						}
					},
				})

				// --- cancel_workflow --------------------------------------------
				tools.add({
					name: "cancel_workflow",
					description: "Cancel one or more Menagerie workers by batch or task id.",
					input: CancelWorkflowInput as never,
					output: CancelWorkflowOutput as never,
					execute: async (input: CancelWorkflowInput, _context: ToolContext) => {
						const result = await adapter.cancel({ batchId: input.batchId, taskId: input.taskId, reason: input.reason })
						return {
							output: result satisfies CancelWorkflowOutput,
							content: `Cancelled ${result.cancelled.length}, already settled ${result.alreadySettled.length}.`,
						}
					},
				})

				// --- resume_workflow --------------------------------------------
				tools.add({
					name: "resume_workflow",
					description: "Resume a cancelled or failed Menagerie batch.",
					input: ResumeWorkflowInput as never,
					output: ResumeWorkflowOutput as never,
					execute: async (input: ResumeWorkflowInput, _context: ToolContext) => {
						const result = await adapter.resume(input.batchId)
						return {
							output: result satisfies ResumeWorkflowOutput,
							content: result.resumed ? `Resumed ${result.taskIds.length} task(s).` : "Nothing to resume.",
						}
					},
				})

				// --- get_capacity ----------------------------------------------
				tools.add({
					name: "get_capacity",
					description: "Query route capacity (available/total slots) for Menagerie scheduling.",
					input: GetCapacityInput as never,
					output: GetCapacityOutput as never,
					execute: async (input: GetCapacityInput, _context: ToolContext) => {
						const routes = await adapter.capacity(input.route)
						return {
							output: { routes } satisfies GetCapacityOutput,
							content: `${routes.length} route(s) reported.`,
						}
					},
				})
			})

			return () => adapter.dispose()
		},
	}
}

interface PluginContext {
	readonly tool: {
		transform: (fn: (editor: ToolEditor) => void | Promise<void>) => Promise<void>
	}
	readonly [key: string]: unknown
}

interface ToolEditor {
	add: (tool: Record<string, unknown>) => void
	[key: string]: unknown
}

function toWorkerTask(contract: Record<string, unknown>) {
	return {
		id: String(contract.id ?? ""),
		description: String(contract.description ?? ""),
		acceptance: Array.isArray(contract.acceptance) ? (contract.acceptance as string[]) : undefined,
		filesWrite: Array.isArray(contract.filesWrite) ? (contract.filesWrite as string[]) : undefined,
		dependsOn: Array.isArray(contract.dependsOn) ? (contract.dependsOn as string[]) : undefined,
		deadlineMs: typeof contract.deadlineMs === "number" ? contract.deadlineMs : undefined,
		priority: typeof contract.priority === "number" ? contract.priority : undefined,
		route: typeof contract.route === "string" ? contract.route : undefined,
		readOnly: contract.readOnly === true,
	}
}

export default defineMenageriePlugin()