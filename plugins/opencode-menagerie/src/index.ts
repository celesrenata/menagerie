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
	MenagerieEventsOutput,
	ParallelTasksInput,
	ParallelTasksOutput,
	ResumeWorkflowInput,
	ResumeWorkflowOutput,
	WorkflowStatusInput,
	WorkflowStatusOutput,
} from "./schemas.js"
import type { RuntimeAdapter } from "./runtime-adapter.js"
import { HttpRuntimeAdapter } from "./http-adapter.js"
import { CtxRuntimeAdapter } from "./ctx-adapter.js"
import {
	HandoffStore,
	renderHandoffMarkdown,
	type CreateHandoffInput,
	type HandoffArtifact,
	type HandoffPersistence,
} from "./handoff.js"
import { MemoryStore, renderWorkerMemory, type WorkerMemory, type MemoryPersistence } from "./worker-memory.js"
import { createRpcBridge, type RpcBridgeMethods, type RpcBridgeTarget } from "./rpc-bridge.js"
import { shouldInjectGuidance, guidanceSystemPart } from "./orchestration-guidance.js"
import { WorkflowGraph, createGraphPersistence } from "./workflow-graph.js"
import { reconcile, applyRecoveryPlan, transactionalPersistence, type RecoveryPlan } from "./durable-recovery.js"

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

/** Input schema for the handoff_record tool. */
interface HandoffRecordInput {
	readonly taskId: string
	readonly summary: string
	readonly filesChanged?: ReadonlyArray<{ readonly path: string; readonly change: "created" | "modified" | "deleted" }>
	readonly decisions?: readonly string[]
	readonly followUps?: readonly string[]
}

/** Output schema for the handoff_record tool. */
interface HandoffRecordOutput {
	readonly artifactId: string
	readonly taskId: string
	readonly state: string
}

/** Build the Menagerie plugin definition. */
export function defineMenageriePlugin(options: MenageriePluginOptions = {}) {
	// The server plugin entry runs worker sessions through the plugin context's
	// in-process ctx.session client (the plugin context is "essentially an
	// OpenCode server client"). This needs no HTTP listener and, critically, no
	// Basic-auth password: OpenCode sanitizes the plugin's process.env, so
	// OPENCODE_PASSWORD is not readable there, but the in-process ctx.session
	// client is already authenticated. (The HTTP adapter would POST /api/session
	// with Basic auth, which fails in the sanitized plugin environment.) An
	// explicit options.adapter (e.g. the embedded @opencode/sdk transport for
	// headless Menagerie) still wins.
	let adapter: RuntimeAdapter | undefined = options.adapter

	const resolveAdapter = (ctx?: PluginContext): RuntimeAdapter => {
		if (adapter) return adapter
		if (ctx) {
			adapter = new CtxRuntimeAdapter(ctx as unknown as ConstructorParameters<typeof CtxRuntimeAdapter>[0])
		} else {
			// No ctx available (e.g. rpc used before setup): fall back to HTTP with
			// whatever the environment provides, preserving prior behaviour.
			adapter = new HttpRuntimeAdapter({
				serverUrl: options.serverUrl ?? process.env.OPENCODE_SERVER_URL,
				password: options.password ?? process.env.OPENCODE_PASSWORD,
			})
		}
		return adapter
	}

	// Phase 6 (ADR §9.6): handoff artifacts + RPC bridge. The handoff store is
	// backed by ctx.storage when available (durable across sessions/reloads);
	// otherwise it is in-memory. The RPC bridge exposes the orchestration surface
	// to the OpenCode host. The adapter is resolved lazily via a getter: the
	// bridge reads `target.adapter` only when its methods are invoked (after
	// setup has resolved the adapter with ctx), so no call can observe an
	// unresolved adapter.
	const handoffs = new HandoffStore()
	// Worker memory: structured per-task state (objective, decisions, work, files
	// touched, blockers, evidence, next actions) kept out-of-band from the
	// transcript so a successor worker/verifier/fixer can resume. Durable via
	// ctx.storage when available (METAMORPHOSIS Phase 3).
	const memory = new MemoryStore()
	const rpcBridge: RpcBridgeMethods = createRpcBridge({
		get adapter(): RuntimeAdapter {
			return resolveAdapter(setupCtx)
		},
		handoffs,
	} as RpcBridgeTarget)
	// Captured in setup() so the lazily-resolved adapter (and the rpc getter)
	// can build the in-process ctx adapter once ctx is available.
	let setupCtx: PluginContext | undefined

	return {
		id: "menagerie",
		/** The RPC bridge, exposed for host wiring and testing. */
		rpc: rpcBridge,
		async setup(ctx: PluginContext) {
			// Resolve the in-process ctx adapter now that ctx is available, and
			// capture a non-nullable reference for the tool closures below.
			setupCtx = ctx
			const adapter = resolveAdapter(ctx)

			// Make handoff artifacts durable via ctx.storage when available, so they
			// survive across worker sessions and plugin reloads. Best-effort: a
			// storage backend that is absent or throws leaves the store in-memory.
			const storage = (ctx as { storage?: PluginStorage }).storage
			if (storage) {
				handoffs.setPersistence(createStoragePersistence(storage))
				await handoffs.hydrate().catch(() => {})
				memory.setPersistence(createMemoryPersistence(storage))
				await memory.hydrate().catch(() => {})
				// Durable recovery (SYNAPSE §5 / CONVERGENCE §8): reconcile persisted
				// workflow graphs against live OpenCode sessions on startup, so a
				// restarted orchestrator knows what was completed, what remains valid,
				// and what requires investigation. Best-effort: a storage backend that
				// is absent or throws leaves recovery as a no-op.
				await recoverWorkflows(ctx, storage).catch(() => {})
			}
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
					execute: async (input: ParallelTasksInput, context: ToolContext) => {
						const submission = await adapter.submitBatch({
							tasks: input.tasks.map(toWorkerTask),
							maxConcurrent: input.maxConcurrent,
							mode: input.mode,
							// Surface worker/batch status in-chat: the adapter posts a
							// synthetic notification into the initiating session as
							// workers settle (delivery:queue, so it never interrupts).
							notifySession: context.sessionID,
						})
						const warningText =
							submission.warnings && submission.warnings.length > 0
								? `\n\nWarnings:\n${submission.warnings.map((w) => `- ${w}`).join("\n")}`
								: ""
						return {
							output: {
								batchId: submission.batchId,
								accepted: submission.accepted,
								rejected: submission.rejected,
							} satisfies ParallelTasksOutput,
							content: `Batch ${submission.batchId}: ${submission.accepted.length} accepted, ${submission.rejected.length} rejected.${warningText}`,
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
					execute: async (input: BackgroundTasksInput, context: ToolContext) => {
						const submission = await adapter.submitBatch({
							tasks: [toWorkerTask(input.contract)],
							// Surface worker status in-chat via a synthetic notification
							// into the initiating session when the worker settles.
							notifySession: context.sessionID,
						})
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

				// --- handoff_record (Phase 6) ------------------------------------
				// Workers record what they produced so the next worker (or the
				// control plane) can continue without re-deriving context. This is
				// the "handoff artifacts" piece of ADR §9.6.
				tools.add({
					name: "handoff_record",
					description:
						"Record a handoff artifact for the current task: what was done, which files " +
						"changed, decisions made, and follow-ups for the next worker. Returns the " +
						"artifact id and a Markdown HANDOFF document.",
					input: {
						type: "object",
						properties: {
							taskId: { type: "string", description: "The task this handoff belongs to" },
							summary: { type: "string", description: "Short summary of what was done" },
							filesChanged: {
								type: "array",
								description: "Files changed (path + change kind)",
								items: {
									type: "object",
									properties: {
										path: { type: "string" },
										change: { type: "string", enum: ["created", "modified", "deleted"] },
									},
									required: ["path", "change"],
								},
							},
							decisions: { type: "array", items: { type: "string" }, description: "Key decisions made" },
							followUps: { type: "array", items: { type: "string" }, description: "Follow-ups for the next worker" },
						},
						required: ["taskId", "summary"],
					} as never,
					execute: async (input: HandoffRecordInput, context: ToolContext) => {
						const artifact = handoffs.create({
							taskId: input.taskId,
							sessionId: context.sessionID,
							attempt: 1,
							summary: input.summary,
							...(input.filesChanged !== undefined ? { filesChanged: input.filesChanged } : {}),
							...(input.decisions !== undefined ? { decisions: input.decisions } : {}),
							...(input.followUps !== undefined ? { followUps: input.followUps } : {}),
						} satisfies CreateHandoffInput)
						const markdown = renderHandoffMarkdown(artifact)
						return {
							output: {
								artifactId: artifact.id,
								taskId: artifact.taskId,
								state: artifact.state,
							} satisfies HandoffRecordOutput,
							content: markdown,
						}
					},
				})

				// --- worker_memory (METAMORPHOSIS Phase 3) ----------------------
				// Structured per-task worker memory (objective, decisions, work,
				// files touched, blockers, evidence, next actions) kept out-of-band
				// from the transcript, so a successor worker/verifier/fixer can
				// resume without re-deriving context. Durable via ctx.storage.
				tools.add({
					name: "worker_memory",
					description:
						"Read or update the structured memory for a task: objective, constraints, " +
						"decisions, assumptions, active/completed work, files touched, blockers, " +
						"open questions, evidence, and next actions. Use it to record progress a " +
						"successor worker can resume from, or to read prior context before continuing.",
					input: {
						type: "object",
						properties: {
							taskId: { type: "string", description: "The task this memory belongs to" },
							objective: { type: "string", description: "The task objective" },
							decisions: { type: "array", items: { type: "string" }, description: "Key decisions" },
							activeWork: { type: "array", items: { type: "string" }, description: "Work in progress" },
							completedWork: { type: "array", items: { type: "string" }, description: "Completed work" },
							filesTouched: { type: "array", items: { type: "string" }, description: "Files touched" },
							blockers: { type: "array", items: { type: "string" }, description: "Current blockers" },
							nextActions: { type: "array", items: { type: "string" }, description: "Next actions" },
							read: { type: "boolean", description: "When true, only read (do not update)" },
						},
						required: ["taskId"],
					} as never,
					execute: async (input: Record<string, unknown>) => {
						const taskId = String(input.taskId ?? "")
						if (input.read === true) {
							const existing = memory.get(taskId)
							const content = existing
								? renderWorkerMemory(existing)
								: `No worker memory recorded for task ${taskId} yet.`
							return { output: { taskId, found: existing !== undefined }, content }
						}
						const patch: Record<string, unknown> = {}
						for (const key of [
							"objective",
							"decisions",
							"activeWork",
							"completedWork",
							"filesTouched",
							"blockers",
							"nextActions",
						]) {
							if (input[key] !== undefined) patch[key] = input[key]
						}
						const updated = memory.update(taskId, patch)
						return {
							output: { taskId, updatedAt: updated.updatedAt },
							content: renderWorkerMemory(updated),
						}
					},
				})

				// --- menagerie_events (METAMORPHOSIS Phase 6) --------------------
				// Expose the orchestration lifecycle event log so the user (or a
				// worker) can audit what the orchestrator did: batch submission,
				// worker state transitions, verifier/fixer runs, and batch
				// completion. Bounded ring buffer; observability only.
				tools.add({
					name: "menagerie_events",
					description:
						"Audit the Menagerie orchestration lifecycle: batch submission, worker state " +
						"transitions, verifier/fixer runs, and batch completion. Filter by task or limit " +
						"to the most recent events.",
					input: {
						type: "object",
						properties: {
							taskId: { type: "string", description: "Only events for this task" },
							limit: { type: "number", description: "Return only the most recent N events" },
						},
					} as never,
					output: MenagerieEventsOutput as never,
					execute: async (input: Record<string, unknown>) => {
						const events = await adapter.events({
							taskId: input.taskId !== undefined ? String(input.taskId) : undefined,
							limit: input.limit !== undefined ? Number(input.limit) : undefined,
						})
						const text =
							events.length === 0
								? "No orchestration events recorded yet."
								: events
										.map(
											(e) =>
												`#${e.seq} ${e.kind}${e.taskId ? ` [${e.taskId}]` : ""}${e.batchId ? ` (${e.batchId})` : ""}${e.detail ? ` — ${e.detail}` : ""}`,
										)
										.join("\n")
						// The structured `output` carries the event list so Code Mode (which
						// only exposes the structured output, discarding `content`) can read
						// it; `content` carries the same list as human-readable text.
						return {
							output: {
								count: events.length,
								events: events.map((e) => ({
									seq: e.seq,
									at: e.at,
									kind: e.kind,
									taskId: e.taskId,
									batchId: e.batchId,
									detail: e.detail,
								})),
							} satisfies MenagerieEventsOutput,
							content: `Menagerie events:\n${text}`,
						}
					},
				})
			})

			// --- native commands (METAMORPHOSIS Phase 4) ------------------------
			// Register Menagerie orchestration commands via ctx.command.transform.
			// Commands are user-invokable (/name) and complement the tool surface:
			// they give the user first-class, discoverable entry points for the
			// orchestration actions that are otherwise only tools. NOTE: in the
			// deployed OpenCode build, command.add persists (verified), while
			// agent.add / skill.add do not (documented limitation), so commands are
			// the reliable native-integration surface here.
			const ctxAny = ctx as unknown as {
				command?: { transform?: (fn: (editor: CommandEditorLike) => void) => Promise<void> }
				session?: { prompt?: (input: Record<string, unknown>) => Promise<unknown> }
			}
			const commandCtx = ctxAny.command
			const sessionCtx = ctxAny.session
			if (commandCtx?.transform && sessionCtx?.prompt) {
				await commandCtx.transform((editor) => {
					editor.add({
						name: "menagerie-status",
						description: "Show Menagerie worker/batch status for the current session",
						execute: async ({ sessionID }) => {
							const statuses = await adapter.status({})
							const relevant = statuses.filter((s) => s.state !== "queued")
							const text =
								relevant.length === 0
									? "No Menagerie workers are active."
									: relevant.map((s) => `- ${s.id}: ${s.state}${s.error ? ` (${s.error})` : ""}`).join("\n")
							await sessionCtx.prompt?.({ sessionID, text: `Menagerie status:\n${text}` })
						},
					})
					editor.add({
						name: "menagerie-capacity",
						description: "Show Menagerie route capacity (provider inventory)",
						execute: async ({ sessionID }) => {
							const capacities = await adapter.capacity()
							const text =
								capacities.length === 0
									? "No route capacity information available."
									: capacities.map((c) => `- ${c.route}: ${c.available}/${c.total} (${c.capability})`).join("\n")
							await sessionCtx.prompt?.({ sessionID, text: `Menagerie capacity:\n${text}` })
						},
					})
				})
			}

			// --- context injection + compaction awareness (Phase 6) --------------
			// Inject task context into the session, and make worker memory survive
			// context compaction. The hooks are optional (the embedded host may not
			// expose them), so this is defensive.
			//
			// The core insight (mirroring Menagerie's autonomousTaskState design):
			// structured task state is kept OUT-OF-BAND from the transcript, so when
			// OpenCode compacts/condenses the conversation, the structured state
			// (worker memory) is preserved and can be re-injected. We hook:
			//   - "context": inject the worker-memory block for the session's task
			//     (when one is bound) into the assembled context.
			//   - "compaction": record the worker memory into the compaction summary
			//     so a post-compaction read returns the preserved state.
			const sessionHook = (ctx as {
				session?: {
					hook?: (
						name: string,
						cb: (event: {
							system?: Array<{ type: string; text?: string }>
							messages?: unknown[]
							sessionID?: string
							result?: Record<string, unknown>
							[key: string]: unknown
						}) => void | Promise<void>,
					) => unknown
				}
			}).session?.hook
			if (sessionHook !== undefined) {
				// context: inject (a) the orchestration guidance for the primary
				// agent so it can decide to delegate without being asked (SYNAPSE
				// §2), and (b) the worker-memory block when a task is bound to the
				// session (so structured state survives into the assembled context).
				sessionHook("context", (event) => {
					if (!Array.isArray(event.system)) return
					// (a) Orchestration guidance for the primary agent only. Worker
					// sessions already receive a focused task contract; injecting
					// delegation instructions into them would confuse the worker.
					const agent = typeof event.agent === "string" ? event.agent : undefined
					if (shouldInjectGuidance({ agent })) {
						event.system.push(guidanceSystemPart())
					}
					// (b) Worker memory for a bound task.
					const taskId = extractBoundTaskId(event)
					if (taskId === undefined) return
					const mem = memory.get(taskId)
					if (mem === undefined) return
					const block = renderWorkerMemory(mem)
					event.system.push({ type: "text", text: block })
				})
				// compaction: fold the worker memory into the compaction summary so
				// the structured state survives condensation (out-of-band from the
				// transcript being summarized).
				sessionHook("compaction", (event) => {
					const taskId = extractBoundTaskId(event)
					if (taskId === undefined) return
					const mem = memory.get(taskId)
					if (mem === undefined) return
					const block = renderWorkerMemory(mem)
					// Append the memory block to the transcript being summarized so
					// the summary preserves it. We do not set event.result (which
					// would skip the model call); instead we ensure the structured
					// state is part of what gets summarized.
					if (Array.isArray(event.messages)) {
						event.messages.push({
							role: "system",
							content: `Menagerie worker memory (preserve through compaction):\n${block}`,
						})
					}
				})
			}

			return () => adapter.dispose()
		},
	}
}

/**
 * Extract the task id bound to a session from a context/compaction hook event.
 * The control plane binds task context via session metadata; we read it
 * defensively from the common shapes (metadata.taskId, or a menagerie task id
 * on the session). Returns undefined when no task is bound.
 */
function extractBoundTaskId(event: { sessionID?: string; [key: string]: unknown }): string | undefined {
	const metadata = event.metadata as { taskId?: unknown } | undefined
	if (metadata && typeof metadata.taskId === "string") return metadata.taskId
	const session = event.session as { metadata?: { taskId?: unknown } } | undefined
	if (session?.metadata && typeof session.metadata.taskId === "string") return session.metadata.taskId
	return undefined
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

/** The slice of the command transform editor the plugin uses. */
interface CommandEditorLike {
	add: (definition: {
		name: string
		description?: string
		execute: (input: { sessionID: string; prompt?: unknown; delivery?: unknown }) => Promise<void>
	}) => void
}

/** The slice of ctx.storage the handoff persistence backend uses.
 *
 *  The deployed OpenCode (v2.3.0) exposes `ctx.storage` with a POSITIONAL
 *  signature: `get(key)`, `set(key, value)`, `remove(key)`, `scan(options)` —
 *  NOT the object shape `{ key, value }`. Passing an object instead leaves the
 *  value argument undefined and the write fails (the value column is bound as
 *  null). Verified live against the deployed binary.
 */
interface PluginStorage {
	get(key: string): Promise<unknown>
	set(key: string, value?: unknown): Promise<unknown>
	scan(options?: { prefix?: string; limit?: number }): Promise<{ entries?: readonly unknown[]; next?: string } | readonly unknown[]>
	remove(key: string): Promise<unknown>
}

/** Storage key under which the handoff snapshot is persisted. */
const HANDOFF_STORAGE_KEY = "menagerie/handoffs"

/**
 * Build a {@link HandoffPersistence} backend backed by ctx.storage, so handoff
 * artifacts survive across worker sessions and plugin reloads. The whole
 * snapshot is stored under a single key (simple and atomic enough for the
 * plugin's scale); a missing/corrupt value hydrates to empty.
 */
function createStoragePersistence(storage: PluginStorage): HandoffPersistence {
	return {
		async load(): Promise<readonly HandoffArtifact[]> {
			try {
				const value = await storage.get(HANDOFF_STORAGE_KEY)
				return Array.isArray(value) ? (value as HandoffArtifact[]) : []
			} catch {
				return []
			}
		},
		async save(artifacts: readonly HandoffArtifact[]): Promise<void> {
			await storage.set(HANDOFF_STORAGE_KEY, artifacts)
		},
	}
}

/** Storage key under which the worker-memory snapshot is persisted. */
const MEMORY_STORAGE_KEY = "menagerie/worker-memory"

/**
 * Build a {@link MemoryPersistence} backend backed by ctx.storage, so worker
 * memory survives across worker sessions and plugin reloads. The whole
 * snapshot is stored under a single key; a missing/corrupt value hydrates to
 * empty.
 */
function createMemoryPersistence(storage: PluginStorage): MemoryPersistence {
	return {
		async load(): Promise<readonly WorkerMemory[]> {
			try {
				const value = await storage.get(MEMORY_STORAGE_KEY)
				return Array.isArray(value) ? (value as WorkerMemory[]) : []
			} catch {
				return []
			}
		},
		async save(memories: readonly WorkerMemory[]): Promise<void> {
			await storage.set(MEMORY_STORAGE_KEY, memories)
		},
	}
}

function toWorkerTask(contract: Record<string, unknown>) {
	const verification =
		contract.verification && typeof contract.verification === "object"
			? (contract.verification as {
					required?: unknown
					criteria?: unknown
					mode?: unknown
					maxIterations?: unknown
				})
			: undefined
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
		verification: verification
			? {
					required: verification.required === true,
					criteria: Array.isArray(verification.criteria) ? (verification.criteria as string[]) : undefined,
					mode: typeof verification.mode === "string" ? verification.mode : undefined,
					maxIterations:
						typeof verification.maxIterations === "number" ? verification.maxIterations : undefined,
				}
			: undefined,
	}
}

/**
 * Durable recovery (SYNAPSE §5 / CONVERGENCE §8): on plugin startup, load any
 * persisted workflow graphs and reconcile them against live OpenCode sessions,
 * so a restarted orchestrator knows what was completed, what remains valid, and
 * what requires investigation. Best-effort: a storage backend that is absent or
 * throws leaves recovery as a no-op (the workflow simply starts fresh).
 *
 * Returns the recovery plans for reporting; the caller (setup) logs them.
 */
async function recoverWorkflows(
	ctx: PluginContext,
	storage: PluginStorage,
): Promise<readonly RecoveryPlan[]> {
	const persistence = transactionalPersistence(createGraphPersistence(storage))
	// Probe whether a session still exists. ctx.session.get throws/returns undefined
	// for a vanished session; treat any error as "not alive".
	const sessionGet = (ctx as unknown as { session?: { get?: (input: { sessionID: string }) => Promise<unknown> } }).session
		?.get
	const probe = async (sessionId: string): Promise<boolean> => {
		if (!sessionGet) return false
		try {
			await sessionGet({ sessionID: sessionId })
			return true
		} catch {
			return false
		}
	}
	// Load persisted workflow graphs. We scan the workflow-graph key prefix.
	const plans: RecoveryPlan[] = []
	const scanResult = await storage.scan({ prefix: "menagerie/workflow/" }).catch(() => undefined)
	const entries = extractScanEntries(scanResult)
	for (const entry of entries) {
		const graphId = entry.key.replace("menagerie/workflow/", "")
		const graph = new WorkflowGraph({ id: graphId, persistence })
		const hydrated = await graph.hydrate().catch(() => false)
		if (!hydrated) continue
		const plan = await reconcile(graph, probe).catch(() => undefined)
		if (!plan) continue
		// Apply the recovery plan: reset re-queue tasks so they can be re-admitted;
		// re-investigate tasks are left for the orchestrator to act on.
		applyRecoveryPlan(graph, plan)
		plans.push(plan)
	}
	return plans
}

/** Extract scan entries from the various scan-result shapes ctx.storage returns. */
function extractScanEntries(result: unknown): readonly { key: string }[] {
	if (!result) return []
	if (Array.isArray(result)) {
		return result.filter((e): e is { key: string } => typeof e === "object" && e !== null && "key" in e)
	}
	if (typeof result === "object" && "entries" in result && Array.isArray((result as { entries?: unknown }).entries)) {
		return ((result as { entries: unknown[] }).entries).filter(
			(e): e is { key: string } => typeof e === "object" && e !== null && "key" in e,
		)
	}
	return []
}

export default defineMenageriePlugin()