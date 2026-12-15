/**
 * Menagerie OpenCode events — the normalizer and completion gate.
 *
 * OpenCode's raw events are normalized into Menagerie's task lifecycle. Two
 * rules from the three-plane ADR govern this module:
 *
 * 1. **Raw OpenCode events are never exposed directly to users** — every
 *    consumer sees only `NormalizedAgentEvent`s (ADR §10).
 * 2. **Completion is never inferred from the last assistant message** (ADR §5).
 *    A session reaching `idle` is necessary but not sufficient; the
 *    `CompletionGate` additionally requires that no tool call is still open
 *    and no permission request is unresolved before a session may count as
 *    completed. The final Menagerie-verified acceptance check happens in the
 *    control plane (Phase 4); this gate is the runtime-side half.
 *
 * Wire shapes were verified against upstream OpenCode source
 * (packages/schema/src/session-event.ts, session-status-event.ts,
 * permission.ts, session-error.ts) and live servers (Phase II probes).
 */

import type { RawEvent } from "./events.js"

/** The Menagerie session lifecycle as derived from OpenCode events. */
export type SessionPhase =
	| "created"
	| "executing"
	| "awaiting_permission"
	| "idle"
	| "completed"
	| "failed"
	| "cancelled"

/**
 * Normalized events — the only event surface consumers (UI, task store,
 * approval state) are allowed to see.
 */
export type NormalizedAgentEvent =
	| { readonly kind: "session.created"; readonly sessionId: string; readonly parentSessionId?: string }
	| { readonly kind: "turn.started"; readonly sessionId: string }
	| { readonly kind: "assistant.message"; readonly sessionId: string; readonly text: string }
	| { readonly kind: "tool.started"; readonly sessionId: string; readonly callId: string; readonly tool: string }
	| { readonly kind: "tool.completed"; readonly sessionId: string; readonly callId: string; readonly tool: string }
	| { readonly kind: "tool.failed"; readonly sessionId: string; readonly callId: string; readonly tool: string; readonly error: string }
	| { readonly kind: "permission.requested"; readonly sessionId: string; readonly requestId: string; readonly action: string; readonly resources: readonly string[] }
	| { readonly kind: "permission.resolved"; readonly sessionId: string; readonly requestId: string; readonly reply: "once" | "always" | "reject" }
	| { readonly kind: "file.changed"; readonly sessionId: string; readonly path: string }
	| { readonly kind: "session.idle"; readonly sessionId: string }
	| { readonly kind: "session.completed"; readonly sessionId: string }
	| { readonly kind: "session.failed"; readonly sessionId: string; readonly error: string; readonly failureClass: FailureClass }
	| { readonly kind: "session.cancelled"; readonly sessionId: string; readonly reason: string }
	| { readonly kind: "retry.scheduled"; readonly sessionId: string; readonly attempt: number; readonly error: string }

/** Stable failure categories Menagerie can route retry policy on (ADR §13). */
export type FailureClass =
	| "provider_error"
	| "model_unavailable"
	| "context_limit"
	| "permission_denied"
	| "tool_failure"
	| "worktree_failure"
	| "cancellation"
	| "timeout"
	| "invalid_response"
	| "unknown"

/** Normalization result: events to emit, plus lifecycle metadata. */
export interface NormalizeResult {
	readonly events: ReadonlyArray<NormalizedAgentEvent>
	/** True when the event carried session metadata binding it to a task. */
	readonly correlated: boolean
	/** The task id from session metadata, when present. */
	readonly taskId?: string
}

/** Options for constructing a normalizer. */
export interface NormalizerOptions {
	/**
	 * Session metadata key Menagerie stamps on sessions it creates to carry
	 * the task id. Child sessions inherit it automatically (upstream
	 * session-metadata inheritance), so the correlation survives subagents.
	 */
	readonly metadataTaskKey?: string
}

const DEFAULT_METADATA_TASK_KEY = "menagerieTaskId"

/**
 * Maps one raw OpenCode event to zero or more normalized Menagerie events.
 *
 * Unknown event types produce no normalized events (protocol drift must not
 * break the control plane) but are still reported for observability.
 *
 * The normalizer is stateful only for the tool-name lookup: v2 tool terminal
 * events (`session.tool.success`/`failed`) carry the call id but not the tool
 * name, which is announced by `session.tool.input.started`.
 */
export class OpenCodeEventNormalizer {
	#taskKey: string
	#toolNames = new Map<string, string>()
	#sessionTasks = new Map<string, string>()

	constructor(options?: NormalizerOptions) {
		this.#taskKey = options?.metadataTaskKey ?? DEFAULT_METADATA_TASK_KEY
	}

	normalize(event: RawEvent): NormalizeResult {
		const sessionId = readString(event.data["sessionID"])
		// Every normalized event carries a session id; an event without one
		// cannot be correlated or normalized, so it is dropped (protocol drift
		// tolerance — the server always includes sessionID on session events).
		if (sessionId === undefined) return { events: [], correlated: false }
		// Correlation channels, in priority order:
		// 1. Envelope metadata (every event may carry it).
		// 2. For session.created: the task id stamped in data.metadata.
		// 3. The task id captured from an earlier session.created for this
		//    session (menagerieTaskId metadata is inherited by child sessions).
		const envelopeTaskId = readTaskId(event.metadata, this.#taskKey)
		const createdTaskId =
			event.type === "session.created" ? readMetadataTaskId(event.data["metadata"], this.#taskKey) : undefined
		const taskId = envelopeTaskId ?? createdTaskId ?? this.#sessionTasks.get(sessionId)
		const correlated = taskId !== undefined
		const events: NormalizedAgentEvent[] = []

		switch (event.type) {
			case "session.created": {
				const parent = readString(event.data["parentID"])
				// Capture the task id so later events for this session correlate.
				if (createdTaskId !== undefined) this.#sessionTasks.set(sessionId, createdTaskId)
				events.push({
					kind: "session.created",
					sessionId,
					...(parent !== undefined ? { parentSessionId: parent } : {}),
				})
				break
			}
			case "session.execution.started":
				events.push({ kind: "turn.started", sessionId })
				break
			case "session.text.ended": {
				const text = readString(event.data["text"])
				if (text !== undefined) events.push({ kind: "assistant.message", sessionId, text })
				break
			}
			case "session.tool.input.started": {
				const tool = readString(event.data["name"])
				const callId = readString(event.data["id"])
				if (callId !== undefined) {
					if (tool !== undefined) this.#toolNames.set(callId, tool)
					events.push({ kind: "tool.started", sessionId, callId, tool: tool ?? "" })
				}
				break
			}
			case "session.tool.success": {
				const callId = readString(event.data["id"])
				if (callId !== undefined)
					events.push({ kind: "tool.completed", sessionId, callId, tool: this.#toolNames.get(callId) ?? "" })
				break
			}
			case "session.tool.failed": {
				const callId = readString(event.data["id"])
				const error = readError(event.data["error"])
				if (callId !== undefined)
					events.push({
						kind: "tool.failed",
						sessionId,
						callId,
						tool: this.#toolNames.get(callId) ?? "",
						error: error.message,
					})
				break
			}
			case "permission.asked": {
				const requestId = readString(event.data["id"])
				const action = readString(event.data["action"])
				if (requestId !== undefined)
					events.push({
						kind: "permission.requested",
						sessionId,
						requestId,
						action: action ?? "",
						resources: readStringArray(event.data["resources"]),
					})
				break
			}
			case "permission.replied": {
				const requestId = readString(event.data["requestID"])
				const reply = readString(event.data["reply"])
				if (requestId !== undefined && isReply(reply))
					events.push({ kind: "permission.resolved", sessionId, requestId, reply })
				break
			}
			case "file.edited": {
				// Not emitted by OpenCode v2.5.x (file changes surface via tool
				// calls and session.diff in v1); retained for forward compatibility.
				const path = readString(event.data["path"])
				if (path !== undefined) events.push({ kind: "file.changed", sessionId, path })
				break
			}
			case "session.status": {
				const status = event.data["status"]
				if (isStatusInfo(status)) {
					if (status.type === "idle") events.push({ kind: "session.idle", sessionId })
				}
				break
			}
			case "session.idle": {
				// Deprecated upstream (replaced by session.status) but still
				// emitted by older servers; normalize it identically.
				events.push({ kind: "session.idle", sessionId })
				break
			}
			case "session.execution.succeeded":
				events.push({ kind: "session.completed", sessionId })
				break
			case "session.execution.failed": {
				const error = readError(event.data["error"])
				events.push({
					kind: "session.failed",
					sessionId,
					error: error.message,
					failureClass: error.failureClass,
				})
				break
			}
			case "session.execution.interrupted": {
				const reason = readString(event.data["reason"]) ?? "user"
				events.push({ kind: "session.cancelled", sessionId, reason })
				break
			}
			case "session.retry.scheduled": {
				const attempt = readNumber(event.data["attempt"])
				const error = readError(event.data["error"])
				if (attempt !== undefined)
					events.push({ kind: "retry.scheduled", sessionId, attempt, error: error.message })
				break
			}
			default:
				// Unknown types are ignored by design (protocol drift tolerance).
				break
		}

		return { events, correlated, ...(taskId !== undefined ? { taskId } : {}) }
	}
}

/**
 * Per-session state the completion gate tracks: open tool calls and pending
 * permission requests. The gate refuses to report completion while either is
 * non-empty, implementing ADR §5's "no active tool calls, no unresolved
 * permission requests" conditions.
 */
export class CompletionGate {
	#openTools = new Map<string, Set<string>>()
	#pendingPermissions = new Map<string, Set<string>>()

	/** Applies a normalized event, updating gate state. */
	apply(event: NormalizedAgentEvent): void {
		switch (event.kind) {
			case "tool.started": {
				const set = this.#openTools.get(event.sessionId) ?? new Set<string>()
				set.add(event.callId)
				this.#openTools.set(event.sessionId, set)
				break
			}
			case "tool.completed":
			case "tool.failed": {
				this.#openTools.get(event.sessionId)?.delete(event.callId)
				break
			}
			case "permission.requested": {
				const set = this.#pendingPermissions.get(event.sessionId) ?? new Set<string>()
				set.add(event.requestId)
				this.#pendingPermissions.set(event.sessionId, set)
				break
			}
			case "permission.resolved": {
				this.#pendingPermissions.get(event.sessionId)?.delete(event.requestId)
				break
			}
			default:
				break
		}
	}

	/** Whether the session has any tool call still open. */
	hasOpenTools(sessionId: string): boolean {
		return (this.#openTools.get(sessionId)?.size ?? 0) > 0
	}

	/** Whether the session has any permission request unresolved. */
	hasPendingPermissions(sessionId: string): boolean {
		return (this.#pendingPermissions.get(sessionId)?.size ?? 0) > 0
	}

	/**
	 * Evaluates an idle signal against the gate. Returns the lifecycle phase
	 * the session should be in. A plain `idle` with nothing open becomes
	 * `completed`; anything still in flight stays `idle` (work continues).
	 */
	onSessionIdle(sessionId: string): SessionPhase {
		if (this.hasOpenTools(sessionId)) return "idle"
		if (this.hasPendingPermissions(sessionId)) return "awaiting_permission"
		return "completed"
	}

	/** Drops state for a session that reached a terminal phase. */
	clear(sessionId: string): void {
		this.#openTools.delete(sessionId)
		this.#pendingPermissions.delete(sessionId)
	}
}

function readTaskId(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
	return metadata === undefined ? undefined : readString(metadata[key])
}

function isStatusInfo(value: unknown): value is { type: "idle" | "busy" | "retry" } {
	return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"
}

function isReply(value: unknown): value is "once" | "always" | "reject" {
	return value === "once" || value === "always" || value === "reject"
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined
}

function readNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function readStringArray(value: unknown): readonly string[] {
	if (!Array.isArray(value)) return []
	return value.filter((item): item is string => typeof item === "string")
}

function readMetadataTaskId(metadata: unknown, key: string): string | undefined {
	if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return undefined
	return readString((metadata as Record<string, unknown>)[key])
}

interface ErrorInfo {
	readonly message: string
	readonly failureClass: FailureClass
}

/**
 * Extracts a structured error (upstream `SessionError.Error`) and classifies
 * it. Classification is deliberately conservative: unknown errors map to
 * `unknown`, and Menagerie owns the retry decision (ADR §13).
 */
function readError(value: unknown): ErrorInfo {
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>
		const message = readString(record["message"]) ?? "unknown error"
		return { message, failureClass: classifyError(message, record) }
	}
	if (typeof value === "string" && value.length > 0) {
		return { message: value, failureClass: classifyError(value, undefined) }
	}
	return { message: "unknown error", failureClass: "unknown" }
}

function classifyError(message: string, record: Record<string, unknown> | undefined): FailureClass {
	const text = message.toLowerCase()
	if (text.includes("abort") || text.includes("cancel") || text.includes("interrupt")) return "cancellation"
	if (text.includes("timeout") || text.includes("timed out")) return "timeout"
	if (text.includes("context") && (text.includes("limit") || text.includes("overflow") || text.includes("length")))
		return "context_limit"
	if (text.includes("permission") || text.includes("denied") || text.includes("not allowed")) return "permission_denied"
	if (text.includes("model") && (text.includes("not found") || text.includes("unavailable") || text.includes("not supported")))
		return "model_unavailable"
	if (text.includes("provider") || text.includes("api key") || text.includes("authentication") || text.includes("unauthorized"))
		return "provider_error"
	if (record !== undefined) {
		const status = record["status"]
		if (typeof status === "number") {
			if (status === 401 || status === 403) return "provider_error"
			if (status === 404 || status === 429 || status >= 500) return "provider_error"
		}
	}
	return "unknown"
}