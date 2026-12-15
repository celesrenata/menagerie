import { describe, expect, it } from "vitest"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { ObservationService, createObservationServer } from "../observation-service.js"

/** A fake OpenCode server that speaks the /api/event SSE dialect. */
function fakeOpenCodeServer(frames: string[]): http.Server {
	return http.createServer((req, res) => {
		if (req.url?.startsWith("/api/event")) {
			res.writeHead(200, { "content-type": "text/event-stream" })
			for (const frame of frames) res.write(frame)
			res.end()
			return
		}
		res.writeHead(404)
		res.end()
	})
}

function eventFrame(type: string, data: Record<string, unknown>, metadata?: Record<string, unknown>): string {
	return `data: ${JSON.stringify({ id: "evt_1", type, created: 1, data, ...(metadata !== undefined ? { metadata } : {}) })}\n\n`
}

describe("ObservationService", () => {
	it("normalizes and correlates a live event stream", async () => {
		const server = fakeOpenCodeServer([
			eventFrame("session.created", { sessionID: "ses_1", metadata: { menagerieTaskId: "task-1" } }),
			eventFrame("session.execution.started", { sessionID: "ses_1" }),
			eventFrame("session.tool.input.started", { sessionID: "ses_1", id: "c1", name: "bash" }),
			eventFrame("session.status", { sessionID: "ses_1", status: { type: "idle" } }),
		])
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		const port = (server.address() as AddressInfo).port

		const service = new ObservationService({ serverUrl: `http://127.0.0.1:${port}`, port: 0 })
		await service.start()
		// Wait for the stream to be consumed (it ends after the frames).
		await new Promise((resolve) => setTimeout(resolve, 150))

		const sessions = service.registry.list("task-1")
		expect(sessions).toHaveLength(1)
		expect(sessions[0]?.sessionId).toBe("ses_1")
		expect(sessions[0]?.phase).toBe("idle")

		const events = service.registry.events("ses_1")
		expect(events.map((e) => e.kind)).toEqual(["session.created", "turn.started", "tool.started", "session.idle"])

		await service.stop()
		server.close()
	})

	it("serves the read-only HTTP surface", async () => {
		const service = new ObservationService({ serverUrl: "http://127.0.0.1:1", port: 0 })
		await service.start()
		const port = service.boundPort
		expect(port).toBeDefined()

		// Seed the registry directly (observation is read-only; seeding is a test aid).
		service.registry.bind("ses_1", "task-1")
		service.registry.record({ kind: "turn.started", sessionId: "ses_1" })

		const base = `http://127.0.0.1:${port}`
		const executions = (await (await fetch(`${base}/executions`)).json()) as {
			state: string
			sessions: Array<{ sessionId: string; taskId?: string; phase: string }>
		}
		expect(executions.sessions).toHaveLength(1)
		expect(executions.sessions[0]).toMatchObject({ sessionId: "ses_1", taskId: "task-1", phase: "executing" })

		const byTask = (await (await fetch(`${base}/executions?taskId=task-1`)).json()) as { sessions: unknown[] }
		expect(byTask.sessions).toHaveLength(1)

		const events = (await (await fetch(`${base}/executions/ses_1/events`)).json()) as { events: Array<{ kind: string }> }
		expect(events.events).toEqual([{ kind: "turn.started", sessionId: "ses_1" }])

		expect((await fetch(`${base}/healthz`)).status).toBe(200)
		expect((await fetch(`${base}/nope`)).status).toBe(404)
		expect((await fetch(`${base}/executions`, { method: "POST" })).status).toBe(405)

		await service.stop()
	})

	it("reports state transitions", async () => {
		const server = fakeOpenCodeServer([eventFrame("session.idle", { sessionID: "ses_1" })])
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		const port = (server.address() as AddressInfo).port

		const service = new ObservationService({ serverUrl: `http://127.0.0.1:${port}` })
		const states: string[] = []
		service.onStateChange((state) => states.push(state))
		await service.start()
		await new Promise((resolve) => setTimeout(resolve, 150))
		await service.stop()
		server.close()

		expect(states).toContain("connected")
		expect(states).toContain("stopped")
	})
})

describe("createObservationServer", () => {
	it("rejects non-GET methods", async () => {
		const service = new ObservationService({ serverUrl: "http://127.0.0.1:1" })
		const server = createObservationServer(service)
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		const port = (server.address() as AddressInfo).port
		const res = await fetch(`http://127.0.0.1:${port}/executions`, { method: "DELETE" })
		expect(res.status).toBe(405)
		server.close()
	})
})