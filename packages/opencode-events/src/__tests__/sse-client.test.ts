import { describe, expect, it } from "vitest"
import { subscribeEventStream } from "../sse-client.js"

function sseResponse(frames: string[], init?: ResponseInit): Response {
	const encoder = new TextEncoder()
	const body = new ReadableStream({
		start(controller) {
			for (const frame of frames) controller.enqueue(encoder.encode(frame))
			controller.close()
		},
	})
	return new Response(body, init)
}

function fakeFetch(frames: string[], init?: ResponseInit): typeof fetch {
	return (async () => sseResponse(frames, init)) as unknown as typeof fetch
}

function eventFrame(type: string, data: Record<string, unknown>): string {
	return `data: ${JSON.stringify({ id: "evt_1", type, created: 1, data })}\n\n`
}

describe("subscribeEventStream", () => {
	it("yields connected then parsed events", async () => {
		const fetchFn = fakeFetch([
			eventFrame("server.connected", {}),
			eventFrame("session.idle", { sessionID: "ses_1" }),
		])
		const items = []
		for await (const item of subscribeEventStream({ serverUrl: "http://test", fetch: fetchFn })) {
			items.push(item)
			if (item.kind === "event" && item.event.type === "session.idle") break
		}
		expect(items[0]?.kind).toBe("connected")
		// server.connected is itself a raw event frame; session.idle follows.
		const idle = items.find((item) => item.kind === "event" && item.event.type === "session.idle")
		expect(idle).toBeDefined()
		if (idle?.kind === "event") {
			expect(idle.event.data["sessionID"]).toBe("ses_1")
		}
	})

	it("sends Basic auth when a password is configured", async () => {
		let seenAuth = ""
		const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
			seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "")
			return sseResponse([eventFrame("session.idle", { sessionID: "s" })])
		}) as unknown as typeof fetch
		const controller = new AbortController()
		for await (const item of subscribeEventStream({
			serverUrl: "http://test",
			password: "secret",
			fetch: fetchFn,
			signal: controller.signal,
		})) {
			if (item.kind === "event") break
		}
		expect(seenAuth.startsWith("Basic ")).toBe(true)
		expect(Buffer.from(seenAuth.slice(6), "base64").toString()).toBe("opencode:secret")
		controller.abort()
	})

	it("passes the types filter as a query param", async () => {
		let seenUrl = ""
		const fetchFn = (async (url: string | URL | Request) => {
			seenUrl = String(url)
			return sseResponse([])
		}) as unknown as typeof fetch
		const controller = new AbortController()
		const iterator = subscribeEventStream({
			serverUrl: "http://test:4096",
			types: ["session.idle", "session.status"],
			fetch: fetchFn,
			signal: controller.signal,
			maxBackoffMs: 1,
			initialBackoffMs: 1,
		})
		// Consume one item then abort so the reconnect loop does not spin.
		for await (const item of iterator) {
			void item
			break
		}
		controller.abort()
		expect(seenUrl).toContain("/api/event?types=session.idle%2Csession.status")
	})

	it("reconnects after the stream ends", async () => {
		let calls = 0
		const fetchFn = (async () => {
			calls += 1
			if (calls === 1) return sseResponse([eventFrame("session.idle", { sessionID: "s" })])
			return sseResponse([])
		}) as unknown as typeof fetch
		const controller = new AbortController()
		const kinds: string[] = []
		for await (const item of subscribeEventStream({
			serverUrl: "http://test",
			fetch: fetchFn,
			signal: controller.signal,
			initialBackoffMs: 1,
			maxBackoffMs: 2,
		})) {
			kinds.push(item.kind)
			if (kinds.includes("reconnecting")) break
		}
		controller.abort()
		expect(kinds).toContain("connected")
		expect(kinds).toContain("event")
		expect(kinds).toContain("reconnecting")
	})

	it("stops immediately when the signal is already aborted", async () => {
		const controller = new AbortController()
		controller.abort()
		const items = []
		for await (const item of subscribeEventStream({
			serverUrl: "http://test",
			fetch: fakeFetch([]),
			signal: controller.signal,
		})) {
			items.push(item)
		}
		expect(items).toHaveLength(0)
	})
})