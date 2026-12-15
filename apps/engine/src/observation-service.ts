/**
 * Menagerie engine — read-only OpenCode observation (Operation EXODUS
 * Phase 1, three-plane ADR §9 phase 1).
 *
 * Subscribes to the OpenCode server's event stream, normalizes events into
 * Menagerie's task lifecycle, correlates sessions to tasks, and serves the
 * result on a read-only HTTP surface. No scheduling, no execution control,
 * no writes to the OpenCode server — observation only.
 *
 * Surfaces (port from ENGINE_OBSERVATION_PORT, default 8082):
 * - GET /executions — all observed sessions with phase + task correlation
 * - GET /executions?taskId=… — sessions for one task
 * - GET /executions/:sessionId/events — recent normalized events
 * - GET /healthz — liveness
 */

import http from "node:http"
import {
	CorrelationRegistry,
	OpenCodeEventNormalizer,
	subscribeEventStream,
	type NormalizedAgentEvent,
	type ObservedSession,
	type RawEvent,
} from "@menagerie/opencode-events"

/** Options for the observation service. */
export interface ObservationOptions {
	/** Base URL of the `opencode serve` instance to observe. */
	readonly serverUrl: string
	/** Basic-auth password for the OpenCode server. */
	readonly password?: string
	/** Port for the read-only HTTP surface (0 = ephemeral, for tests). */
	readonly port?: number
	/** Fetch implementation override (testing). */
	readonly fetch?: typeof fetch
	/** Current-time source (injectable for tests). */
	readonly now?: () => number
}

/** Lifecycle of the observation subscription. */
export type ObservationState = "starting" | "connected" | "disconnected" | "reconnecting" | "stopped"

export class ObservationService {
	readonly registry: CorrelationRegistry
	readonly normalizer: OpenCodeEventNormalizer
	#options: ObservationOptions
	#state: ObservationState = "starting"
	#controller: AbortController | undefined
	#loop: Promise<void> | undefined
	#server: http.Server | undefined
	#onStateChange: ((state: ObservationState) => void) | undefined
	#onEvent: ((event: NormalizedAgentEvent, taskId?: string) => void) | undefined

	constructor(options: ObservationOptions) {
		this.#options = options
		this.registry = new CorrelationRegistry(options.now !== undefined ? { now: options.now } : undefined)
		this.normalizer = new OpenCodeEventNormalizer()
	}

	/** Registers a callback fired on every state transition. */
	onStateChange(callback: (state: ObservationState) => void): void {
		this.#onStateChange = callback
	}

	/**
	 * Registers a callback fired for every normalized event, with the
	 * correlated task id when known. Used by the execution controller to
	 * drive task lifecycle from the observed stream (Phase 2).
	 */
	onEvent(callback: (event: NormalizedAgentEvent, taskId?: string) => void): void {
		this.#onEvent = callback
	}

	get state(): ObservationState {
		return this.#state
	}

	/** Starts the event-stream subscription and the HTTP surface. */
	async start(): Promise<void> {
		this.#controller = new AbortController()
		this.#loop = this.#runSubscription()
		if (this.#options.port !== undefined) {
			this.#server = createObservationServer(this)
			await new Promise<void>((resolve) => this.#server?.listen(this.#options.port, "127.0.0.1", resolve))
		}
	}

	/** Stops the subscription and closes the HTTP surface. */
	async stop(): Promise<void> {
		this.#controller?.abort()
		this.#controller = undefined
		await this.#loop
		this.#loop = undefined
		this.#setState("stopped")
		if (this.#server !== undefined) {
			const server = this.#server
			this.#server = undefined
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
	}

	/** The bound HTTP port (useful when port=0 in tests). */
	get boundPort(): number | undefined {
		const address = this.#server?.address()
		return address !== null && typeof address === "object" ? address.port : undefined
	}

	#setState(state: ObservationState): void {
		this.#state = state
		this.#onStateChange?.(state)
	}

	/** One iteration of the subscription loop (exposed for tests). */
	async #runSubscription(): Promise<void> {
		const signal = this.#controller?.signal
		for await (const item of subscribeEventStream({
			serverUrl: this.#options.serverUrl,
			password: this.#options.password,
			fetch: this.#options.fetch,
			maxBackoffMs: 1000,
			...(signal !== undefined ? { signal } : {}),
		})) {
			if (item.kind === "connected") {
				this.#setState("connected")
			} else if (item.kind === "reconnecting") {
				this.#setState("reconnecting")
			} else if (item.kind === "disconnected") {
				this.#setState("disconnected")
			} else {
				this.#consume(item.event)
			}
			if (signal?.aborted) break
		}
	}

	/** Normalizes one raw event and records it in the registry. */
	#consume(raw: RawEvent): void {
		const result = this.normalizer.normalize(raw)
		const seq = raw.durable?.seq
		for (const event of result.events) {
			this.registry.record(event, seq)
			if (event.kind === "session.created" && result.taskId !== undefined) {
				this.registry.bind(event.sessionId, result.taskId)
			}
			this.#onEvent?.(event, result.taskId)
		}
	}
}

/** Creates the read-only observation HTTP server. */
export function createObservationServer(service: ObservationService): http.Server {
	return http.createServer((req, res) => {
		const url = req.url?.split("?")[0]
		const query = new URL(req.url ?? "/", "http://localhost").searchParams
		if (req.method !== "GET") {
			res.writeHead(405, { allow: "GET, OPTIONS" })
			res.end()
			return
		}
		if (url === "/healthz") {
			res.writeHead(200, { "content-type": "text/plain" })
			res.end("ok")
			return
		}
		if (url === "/executions") {
			const taskId = query.get("taskId") ?? undefined
			const sessions = service.registry.list(taskId)
			res.writeHead(200, { "content-type": "application/json" })
			res.end(JSON.stringify({ state: service.state, sessions }))
			return
		}
		const eventsMatch = url?.match(/^\/executions\/([^/]+)\/events$/)
		if (eventsMatch?.[1] !== undefined) {
			const sessionId = decodeURIComponent(eventsMatch[1])
			const events = service.registry.events(sessionId)
			res.writeHead(200, { "content-type": "application/json" })
			res.end(JSON.stringify({ sessionId, events }))
			return
		}
		res.writeHead(404)
		res.end()
	})
}

export type { NormalizedAgentEvent, ObservedSession }