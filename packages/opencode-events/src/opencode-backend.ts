/**
 * Menagerie OpenCode events — OpenCodeExecutionBackend (HTTP transport).
 *
 * Implements the ADR §4 `AgentExecutionBackend` contract against a running
 * `opencode serve` (v2 API, Basic auth). This is the first concrete backend;
 * the control plane depends only on the contract, never on this transport.
 *
 * API shapes verified against upstream source (packages/server/src/handlers/
 * session.ts) and live servers by the Operation EXODUS Phase II probes:
 * - `POST /api/session` — create (accepts `title`, `metadata`, `permissions`,
 *   `location`, `parentID`); response wrapped in `{ data: ... }`.
 * - `POST /api/session/:id/prompt` — send prompt (`{ text, files?, metadata? }`).
 * - `POST /api/session/:id/interrupt` — cancel.
 * - `GET /api/session/:id` — session state.
 * - `GET /api/event` — SSE stream (normalized by `OpenCodeEventNormalizer`).
 */

import {
	OpenCodeEventNormalizer,
	type AgentExecutionBackend,
	type CancelResult,
	type CreateExecutionInput,
	type EventsInput,
	type ExecutionHandle,
	type ExecutionStatus,
	type NormalizedAgentEvent,
	type RawEvent,
} from "./index.js"
import { parseEventStream } from "./events.js"

/** Options for the OpenCode HTTP backend. */
export interface OpenCodeBackendOptions {
	/** Base URL of the `opencode serve` instance. */
	readonly serverUrl: string
	/** Basic-auth password (username is always `opencode`). */
	readonly password?: string
	/** Fetch implementation override (testing). */
	readonly fetch?: typeof fetch
	/** Session metadata key used to stamp the task id (default `menagerieTaskId`). */
	readonly metadataTaskKey?: string
}

interface ApiEnvelope<T> {
	readonly data: T
}

interface ServerSession {
	readonly id: string
	readonly parentID?: string
	readonly title?: string
	readonly directory?: string
	readonly time?: { readonly created?: number; readonly completed?: number }
}

const DEFAULT_TASK_KEY = "menagerieTaskId"

export class OpenCodeExecutionBackend implements AgentExecutionBackend {
	#baseUrl: string
	#password: string | undefined
	#fetch: typeof fetch
	#taskKey: string
	#normalizer = new OpenCodeEventNormalizer()

	constructor(options: OpenCodeBackendOptions) {
		this.#baseUrl = options.serverUrl.replace(/\/+$/, "")
		this.#password = options.password
		this.#fetch = options.fetch ?? globalThis.fetch
		this.#taskKey = options.metadataTaskKey ?? DEFAULT_TASK_KEY
	}

	async createExecution(input: CreateExecutionInput): Promise<ExecutionHandle> {
		const metadata: Record<string, unknown> = {
			[this.#taskKey]: input.taskId,
			"menagerieAttempt": String(input.attempt),
			...(input.metadata ?? {}),
		}
		const body: Record<string, unknown> = {
			title: `menagerie:${input.taskId}#${input.attempt}`,
			metadata,
		}
		if (input.projectPath !== undefined) body["location"] = { directory: input.projectPath }
		if (input.agent !== undefined) body["agent"] = input.agent
		if (input.model !== undefined) body["model"] = input.model
		const permissions = this.#translatePermissions(input.permissions)
		if (permissions !== undefined) body["permissions"] = permissions

		const session = await this.#request<ServerSession>("POST", "/api/session", body)
		const sessionId = session.id
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw new Error("OpenCodeExecutionBackend: session create returned no id")
		}
		// Kick off the prompt immediately (fire-and-forget with error capture);
		// the caller observes progress through `events`.
		void this.send({ taskId: input.taskId, sessionId, prompt: input.prompt }).catch(() => {
			// Prompt errors surface through the event stream (session.execution.failed).
		})
		return { taskId: input.taskId, attempt: input.attempt, sessionId }
	}

	async send(input: { taskId: string; sessionId: string; prompt: string; metadata?: Record<string, unknown> }): Promise<void> {
		await this.#request("POST", `/api/session/${input.sessionId}/prompt`, {
			text: input.prompt,
			...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
		})
	}

	async cancel(input: { taskId: string; sessionId: string; reason: string }): Promise<CancelResult> {
		const status = await this.status({ taskId: input.taskId, sessionId: input.sessionId }).catch(() => undefined)
		if (status !== undefined && !status.running && isTerminalPhase(status.phase)) {
			return { cancelled: false, alreadySettled: true }
		}
		try {
			await this.#request("POST", `/api/session/${input.sessionId}/interrupt`, {})
			return { cancelled: true, alreadySettled: false }
		} catch (error) {
			// A 404/409 on interrupt usually means the session already settled.
			if (isNotFound(error)) return { cancelled: false, alreadySettled: true }
			throw error
		}
	}

	async status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus> {
		const session = await this.#request<ServerSession>("GET", `/api/session/${input.sessionId}`).catch(() => undefined)
		if (session === undefined) {
			return { taskId: input.taskId, sessionId: input.sessionId, phase: "unknown", running: false }
		}
		const completed = session.time?.completed !== undefined
		const running = !completed
		return {
			taskId: input.taskId,
			sessionId: input.sessionId,
			phase: completed ? "completed" : "executing",
			running,
		}
	}

	async *events(input: EventsInput): AsyncGenerator<NormalizedAgentEvent> {
		const controller = new AbortController()
		try {
			const url = this.#eventUrl(input)
			const res = await this.#fetch(url, {
				headers: { Accept: "text/event-stream", ...this.#headers() },
				signal: controller.signal,
			})
			if (!res.ok || res.body === null) return
			const body = res.body as ReadableStream<Uint8Array>
			for await (const raw of parseEventStream(body, controller.signal)) {
				if (!isSessionEvent(raw, input.sessionId)) continue
				const result = this.#normalizer.normalize(raw)
				for (const event of result.events) yield event
			}
		} finally {
			controller.abort()
		}
	}

	async dispose(input: { taskId: string; sessionId: string }): Promise<void> {
		// The HTTP backend holds no per-execution resources; the SSE stream is
		// torn down by the caller's abort. Kept for contract symmetry.
		void input
	}

	#eventUrl(input: EventsInput): string {
		const params = new URLSearchParams()
		if (input.after !== undefined) params.set("after", String(input.after))
		const query = params.toString()
		return query.length > 0 ? `${this.#baseUrl}/api/event?${query}` : `${this.#baseUrl}/api/event`
	}

	#headers(): Record<string, string> {
		const headers: Record<string, string> = { "Content-Type": "application/json" }
		if (this.#password) {
			headers.Authorization = `Basic ${Buffer.from(`opencode:${this.#password}`).toString("base64")}`
		}
		return headers
	}

	async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
		const res = await this.#fetch(`${this.#baseUrl}${path}`, {
			method,
			headers: this.#headers(),
			body: body === undefined ? undefined : JSON.stringify(body),
		})
		const text = await res.text()
		if (!res.ok) {
			throw new Error(`OpenCodeExecutionBackend: ${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`)
		}
		let parsed: unknown
		try {
			parsed = JSON.parse(text)
		} catch {
			throw new Error(`OpenCodeExecutionBackend: ${method} ${path} -> non-JSON response`)
		}
		return unwrap<T>(parsed)
	}

	/** Translates Menagerie permission policy into OpenCode permission rules. */
	#translatePermissions(permissions: CreateExecutionInput["permissions"]): Record<string, unknown> | undefined {
		if (permissions === undefined) return undefined
		const rules: Record<string, unknown> = {}
		for (const action of permissions.deny ?? []) rules[action] = { effect: "deny" }
		for (const action of permissions.ask ?? []) rules[action] = { effect: "ask" }
		for (const action of permissions.allow ?? []) rules[action] = { effect: "allow" }
		return Object.keys(rules).length > 0 ? rules : undefined
	}
}

function unwrap<T>(body: unknown): T {
	if (body && typeof body === "object" && !Array.isArray(body) && "data" in body) {
		return (body as ApiEnvelope<T>).data
	}
	return body as T
}

function isSessionEvent(raw: RawEvent, sessionId: string): boolean {
	const data = raw.data as Record<string, unknown> | undefined
	return data !== undefined && data["sessionID"] === sessionId
}

function isTerminalPhase(phase: ExecutionStatus["phase"]): boolean {
	return phase === "completed" || phase === "failed" || phase === "cancelled"
}

function isNotFound(error: unknown): boolean {
	return error instanceof Error && /404|409/.test(error.message)
}