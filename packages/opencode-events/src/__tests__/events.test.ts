import { describe, expect, it } from "vitest"
import { parseEventStream, isRawEvent } from "../events.js"

function sseBody(frames: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder()
	return new ReadableStream({
		start(controller) {
			for (const frame of frames) controller.enqueue(encoder.encode(frame))
			controller.close()
		},
	})
}

describe("parseEventStream", () => {
	it("parses data frames into raw events", async () => {
		const body = sseBody([
			`data: ${JSON.stringify({ id: "evt_1", type: "server.connected", created: 1, data: {} })}\n\n`,
			`data: ${JSON.stringify({ id: "evt_2", type: "session.created", created: 2, data: { sessionID: "ses_1" } })}\n\n`,
		])
		const events = []
		for await (const event of parseEventStream(body)) events.push(event)
		expect(events).toHaveLength(2)
		expect(events[0]?.type).toBe("server.connected")
		expect(events[1]?.data["sessionID"]).toBe("ses_1")
	})

	it("ignores heartbeats and comments", async () => {
		const body = sseBody([": heartbeat\n\n", `data: {"id":"evt_1","type":"x","created":1,"data":{}}\n\n`])
		const events = []
		for await (const event of parseEventStream(body)) events.push(event)
		expect(events).toHaveLength(1)
	})

	it("handles frames split across chunks", async () => {
		const encoder = new TextEncoder()
		const payload = JSON.stringify({ id: "evt_1", type: "session.idle", created: 1, data: { sessionID: "ses_1" } })
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode(`data: ${payload.slice(0, 10)}`))
				controller.enqueue(encoder.encode(`${payload.slice(10)}\n\n`))
				controller.close()
			},
		})
		const events = []
		for await (const event of parseEventStream(body)) events.push(event)
		expect(events).toHaveLength(1)
		expect(events[0]?.type).toBe("session.idle")
	})

	it("skips malformed JSON without throwing", async () => {
		const body = sseBody(["data: {not json\n\n", `data: {"id":"evt_1","type":"x","created":1,"data":{}}\n\n`])
		const events = []
		for await (const event of parseEventStream(body)) events.push(event)
		expect(events).toHaveLength(1)
	})

	it("stops when the signal aborts", async () => {
		const controller = new AbortController()
		const body = sseBody([`data: {"id":"evt_1","type":"x","created":1,"data":{}}\n\n`])
		// Abort after the first frame is available: the generator yields it,
		// then the abort check ends the loop.
		controller.abort()
		const events = []
		for await (const event of parseEventStream(body, controller.signal)) events.push(event)
		expect(events).toHaveLength(0)
	})
})

describe("isRawEvent", () => {
	it("accepts well-formed events", () => {
		expect(isRawEvent({ id: "evt_1", type: "x", created: 1, data: {} })).toBe(true)
	})
	it("rejects malformed events", () => {
		expect(isRawEvent(null)).toBe(false)
		expect(isRawEvent({ id: 1, type: "x", created: 1, data: {} })).toBe(false)
		expect(isRawEvent({ type: "x", created: 1 })).toBe(false)
		expect(isRawEvent("string")).toBe(false)
	})
})