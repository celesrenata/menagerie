/**
 * Menagerie OpenCode events — the backend-neutral agent execution backend
 * contract (three-plane ADR §4).
 *
 * The contract is the stability boundary between the Menagerie control plane
 * and any execution runtime. Implementations:
 * - `OpenCodeExecutionBackend` (HTTP, `opencode serve` v2 API) — this package.
 * - Future: CLI backend, direct-provider backend.
 *
 * The control plane depends only on this interface, never on a transport.
 */

import type { NormalizedAgentEvent } from "./normalize.js"

/** Permission policy as Menagerie expresses it (translated per-backend). */
export interface PermissionPolicy {
	/** Tool actions denied for this execution (e.g. readOnly workers). */
	readonly deny?: readonly string[]
	/** Tool actions requiring approval before execution. */
	readonly ask?: readonly string[]
	/** Tool actions allowed without prompting. */
	readonly allow?: readonly string[]
	/**
	 * Path prefixes the role may edit/read. When set, path actions outside
	 * these prefixes are denied (translated to path-scoped rules).
	 */
	readonly allowPaths?: readonly string[]
}

/** Worktree policy as Menagerie expresses it (translated per-backend). */
export interface WorktreePolicy {
	/** Absolute path of the project/worktree the execution runs in. */
	readonly projectPath: string
	/** Whether the runtime may create/reuse physical worktrees. */
	readonly allowWorktrees?: boolean
}

/** Input for creating one execution (one task attempt). */
export interface CreateExecutionInput {
	readonly taskId: string
	readonly attempt: number
	readonly prompt: string
	readonly projectPath?: string
	readonly agent?: string
	readonly model?: string
	readonly permissions?: PermissionPolicy
	readonly worktree?: WorktreePolicy
	/** Extra session metadata stamped for correlation/observability. */
	readonly metadata?: Record<string, unknown>
}

/** A live execution handle returned by `createExecution`. */
export interface ExecutionHandle {
	readonly taskId: string
	readonly attempt: number
	readonly sessionId: string
}

/** Execution status as the backend reports it. */
export interface ExecutionStatus {
	readonly taskId: string
	readonly sessionId: string
	/** Lifecycle phase derived from normalized events. */
	readonly phase: "executing" | "awaiting_permission" | "idle" | "completed" | "failed" | "cancelled" | "unknown"
	/** Whether the session is still believed to be running. */
	readonly running: boolean
	/** Last observed error, when failed. */
	readonly error?: string
}

/** Options for the `events` read. */
export interface EventsInput {
	readonly taskId: string
	readonly sessionId: string
	/** Replay events after this durable sequence number. */
	readonly after?: number
}

/** Result of cancelling an execution. */
export interface CancelResult {
	readonly cancelled: boolean
	/** Whether the session had already settled (terminal phase). */
	readonly alreadySettled: boolean
}

/** A pending permission request on an execution's session. */
export interface PermissionRequestInfo {
	readonly id: string
	readonly sessionId: string
	readonly action: string
	readonly resources: readonly string[]
	readonly message?: string
}

/** An approval decision for a pending permission request. */
export type PermissionDecision = "once" | "always" | "reject"

/** The backend-neutral execution contract (ADR §4). */
export interface AgentExecutionBackend {
	/** Create one execution for a task attempt. */
	createExecution(input: CreateExecutionInput): Promise<ExecutionHandle>
	/** Send a follow-up prompt into an existing execution's session. */
	send(input: { taskId: string; sessionId: string; prompt: string; metadata?: Record<string, unknown> }): Promise<void>
	/** Cancel an execution. Idempotent. */
	cancel(input: { taskId: string; sessionId: string; reason: string }): Promise<CancelResult>
	/** Query the current status of an execution. */
	status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus>
	/** Stream normalized events for an execution. */
	events(input: EventsInput): AsyncIterable<NormalizedAgentEvent>
	/** List pending permission requests on an execution's session (Phase 3). */
	permissions?(input: { taskId: string; sessionId: string }): Promise<ReadonlyArray<PermissionRequestInfo>>
	/** Approve or reject a pending permission request (Phase 3 approval relay). */
	reply?(input: { taskId: string; sessionId: string; requestId: string; decision: PermissionDecision }): Promise<void>
	/** Dispose resources associated with an execution. */
	dispose(input: { taskId: string; sessionId: string }): Promise<void>
}