/**
 * Menagerie OpenCode events — SSE subscription client.
 *
 * Connects to the OpenCode server's `GET /api/event` stream (verified by
 * Phase II probe P4) and yields parsed raw events. Supports:
 * - Basic auth (username `opencode`, password from server config).
 * - Reconnect with exponential backoff (the stream is ephemeral; the durable
 *   log is the source of truth for replay — see `afterSeq` support below).
 * - Graceful shutdown via AbortSignal.
 *
 * Phase 1 is read-only: this client only observes. It never posts prompts,
 * interrupts sessions, or changes server state.
 */

import { isRawEvent, parseEventStream, type RawEvent } from "./events.js"

/** Options for the SSE event client. */
export interface EventStreamOptions {
	/** Base URL of the `opencode serve` instance. */
	readonly serverUrl: string
	/** Basic-auth password (the server uses username `opencode`). */
	readonly password?: string
	/** Only receive these event types (server-side filter). */
	readonly types?: readonly string[]
	/** Replay events after this durable-log sequence (per-session aggregate). */
	readonly afterSeq?: number
	/** Fetch implementation override (testing). */
	readonly fetch?: typeof fetch
	/** Max reconnect backoff in ms. */
	readonly maxBackoffMs?: number
	/** Initial reconnect backoff in ms. */
	readonly initialBackoffMs?: number
	/** Abort signal to stop the stream. */
	readonly signal?: AbortSignal
}

/** Events emitted by the stream client (beyond raw events). */
export type StreamClientEvent =
	| { readonly kind: "event"; readonly event: RawEvent }
	| { readonly kind: "connected"; readonly streamId?: string }
	| { readonly kind: "disconnected"; readonly reason: string }
	| { readonly kind: "reconnecting"; readonly attempt: number; readonly backoffMs: number }

/**
 * Subscribes to the OpenCode event stream and yields a stream of client
 * events. Reconnects automatically with exponential backoff unless the
 * signal aborts.
 */
export async function* subscribeEventStream(
	options: EventStreamOptions,
): AsyncGenerator<StreamClientEvent> {
	const fetchImpl = options.fetch ?? globalThis.fetch
	const initial = options.initialBackoffMs ?? 250
	const max = options.maxBackoffMs ?? 15_000
	let attempt = 0

	while (true) {
		if (options.signal?.aborted) return
		const controller = new AbortController()
		const onAbort = () => controller.abort()
		options.signal?.addEventListener("abort", onAbort)

		try {
			const url = buildEventUrl(options)
			const headers: Record<string, string> = { Accept: "text/event-stream" }
			if (options.password) {
				headers.Authorization = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`
			}
			const res = await fetchImpl(url, { headers, signal: controller.signal })
			if (!res.ok) {
				yield { kind: "disconnected", reason: `HTTP ${res.status}` }
			} else if (res.body) {
				yield { kind: "connected" }
				for await (const event of parseEventStream(res.body, controller.signal)) {
					if (isRawEvent(event)) yield { kind: "event", event }
				}
				if (options.signal?.aborted) return
				yield { kind: "disconnected", reason: "stream ended" }
			} else {
				yield { kind: "disconnected", reason: "no response body" }
			}
		} catch (error) {
			if (options.signal?.aborted || isAbortError(error)) return
			yield { kind: "disconnected", reason: error instanceof Error ? error.message : String(error) }
		} finally {
			options.signal?.removeEventListener("abort", onAbort)
			controller.abort()
		}

		if (options.signal?.aborted) return
		const backoff = Math.min(max, initial * 2 ** attempt)
		attempt += 1
		yield { kind: "reconnecting", attempt, backoffMs: backoff }
		await sleep(backoff, options.signal)
		if (options.signal?.aborted) return
	}
}

function buildEventUrl(options: EventStreamOptions): string {
	const base = options.serverUrl.replace(/\/+$/, "")
	const params = new URLSearchParams()
	if (options.types && options.types.length > 0) params.set("types", options.types.join(","))
	if (options.afterSeq !== undefined) params.set("after", String(options.afterSeq))
	const query = params.toString()
	return query.length > 0 ? `${base}/api/event?${query}` : `${base}/api/event`
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError"
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve()
			return
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort)
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			resolve()
		}
		signal?.addEventListener("abort", onAbort, { once: true })
	})
}