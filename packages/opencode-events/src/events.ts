/**
 * Menagerie OpenCode events — raw event shapes and the SSE parser.
 *
 * The shapes mirror OpenCode's wire protocol (packages/schema/src/event.ts):
 *
 * ```ts
 * {
 *   id: "evt_...",
 *   type: "session.tool.success",
 *   created: 1734270000000,
 *   data: { ...event-specific fields... },
 *   durable?: { aggregateID: "ses_...", seq: 12, version: 1 },
 *   metadata?: Record<string, unknown>,
 *   location?: string
 * }
 * ```
 *
 * Verified against upstream source (packages/schema/src/event.ts,
 * session-event.ts, session-status-event.ts) and live servers by the
 * Operation EXODUS Phase II probes (P4: `GET /api/event` SSE stream).
 *
 * This module deliberately uses plain TypeScript — no effect/schema runtime
 * dependency — because the control plane consumes the server's wire format,
 * not the host's schema library.
 */

/** One durable log position, present on durable events only. */
export interface RawEventDurable {
	readonly aggregateID?: string
	readonly seq?: number
	readonly version?: number
}

/** A raw OpenCode event as delivered over the SSE feed. */
export interface RawEvent {
	readonly id: string
	readonly type: string
	readonly created: number
	readonly data: Record<string, unknown>
	readonly durable?: RawEventDurable
	readonly metadata?: Record<string, unknown>
	readonly location?: string
}

/** Narrowing guard for untrusted JSON arriving on the wire. */
export function isRawEvent(value: unknown): value is RawEvent {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false
	const candidate = value as Record<string, unknown>
	return typeof candidate["id"] === "string" && typeof candidate["type"] === "string" && typeof candidate["created"] === "number"
}

/**
 * Parses an SSE response body (the `GET /api/event` stream) into a stream of
 * raw events.
 *
 * - Frames are `data: <json>\n\n`; comment lines (`: heartbeat`) and non-data
 *   fields are ignored.
 * - Unparseable or non-event JSON frames are skipped, never thrown: the
 *   control plane must survive protocol drift without losing the connection.
 * - The stream ends when the body ends or the signal aborts.
 */
export async function* parseEventStream(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<RawEvent> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""
	try {
		while (true) {
			if (signal?.aborted) return
			const { done, value } = await reader.read()
			if (done) break
			buffer += decoder.decode(value, { stream: true })
			let boundary = buffer.indexOf("\n\n")
			while (boundary !== -1) {
				const frame = buffer.slice(0, boundary)
				buffer = buffer.slice(boundary + 2)
				const event = parseFrame(frame)
				if (event) yield event
				boundary = buffer.indexOf("\n\n")
			}
		}
		buffer += decoder.decode()
		const event = parseFrame(buffer)
		if (event) yield event
	} finally {
		reader.cancel().catch(() => {})
	}
}

/** Extracts the event from one SSE frame, ignoring comments and non-data lines. */
function parseFrame(frame: string): RawEvent | undefined {
	const payload: string[] = []
	for (const line of frame.split("\n")) {
		if (line.startsWith(":")) continue // SSE comment, e.g. the server heartbeat.
		if (line.startsWith("data:")) payload.push(line.slice(5).replace(/^ /, ""))
	}
	if (payload.length === 0) return undefined
	let parsed: unknown
	try {
		parsed = JSON.parse(payload.join("\n"))
	} catch {
		return undefined
	}
	return isRawEvent(parsed) ? parsed : undefined
}