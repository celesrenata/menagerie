import { describe, expect, it } from "vitest"
import { OpenCodeExecutionBackend } from "../opencode-backend.js"
import type { AgentExecutionBackend } from "../backend.js"

/** A fake fetch that records requests and returns canned responses. */
function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
	const calls: Array<{ method: string; url: string; body?: unknown }> = []
	const fn = async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		const method = init?.method ?? "GET"
		calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
		const key = Object.keys(routes).find((route) => url.includes(route))
		const route = key !== undefined ? routes[key] : { status: 404, body: { message: "not found" } }
		const status = route?.status ?? 200
		return new Response(JSON.stringify(route?.body ?? {}), {
			status,
			headers: { "Content-Type": "application/json" },
		})
	}
	return { fn: fn as unknown as typeof fetch, calls }
}

function sseFetch(frames: string[]): typeof fetch {
	return (async () => {
		const encoder = new TextEncoder()
		const body = new ReadableStream({
			start(controller) {
				for (const frame of frames) controller.enqueue(encoder.encode(frame))
				controller.close()
			},
		})
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
	}) as unknown as typeof fetch
}

function eventFrame(type: string, data: Record<string, unknown>): string {
	return `data: ${JSON.stringify({ id: "evt_1", type, created: 1, data })}\n\n`
}

describe("OpenCodeExecutionBackend", () => {
	it("implements the AgentExecutionBackend contract", () => {
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test" })
		const contract: AgentExecutionBackend = backend
		expect(contract).toBe(backend)
		expect(typeof backend.createExecution).toBe("function")
		expect(typeof backend.send).toBe("function")
		expect(typeof backend.cancel).toBe("function")
		expect(typeof backend.status).toBe("function")
		expect(typeof backend.events).toBe("function")
		expect(typeof backend.dispose).toBe("function")
	})

	it("createExecution stamps task metadata and creates a session", async () => {
		const { fn, calls } = fakeFetch({
			"/api/session": { status: 200, body: { data: { id: "ses_1" } } },
			"/prompt": { status: 200, body: { data: {} } },
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const handle = await backend.createExecution({
			taskId: "task-1",
			attempt: 2,
			prompt: "do the thing",
			projectPath: "/work/proj",
			permissions: { deny: ["edit", "bash"] },
		})
		expect(handle).toEqual({ taskId: "task-1", attempt: 2, sessionId: "ses_1" })

		const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/api/session"))
		expect(create?.body).toMatchObject({
			title: "menagerie:task-1#2",
			metadata: { menagerieTaskId: "task-1", menagerieAttempt: "2" },
			location: { directory: "/work/proj" },
			permissions: { edit: { effect: "deny" }, bash: { effect: "deny" } },
		})
		// The prompt is fired immediately.
		const prompt = calls.find((c) => c.method === "POST" && c.url.includes("/prompt"))
		expect(prompt?.body).toMatchObject({ text: "do the thing" })
	})

	it("send posts a follow-up prompt", async () => {
		const { fn, calls } = fakeFetch({ "/prompt": { status: 200, body: { data: {} } } })
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		await backend.send({ taskId: "t", sessionId: "ses_1", prompt: "more work" })
		const prompt = calls.find((c) => c.method === "POST" && c.url.includes("/prompt"))
		expect(prompt?.body).toMatchObject({ text: "more work" })
	})

	it("cancel interrupts a running session", async () => {
		const { fn, calls } = fakeFetch({
			"/api/session/ses_1/interrupt": { status: 200, body: { interrupted: true } },
			"/api/session/ses_1": { status: 200, body: { data: { id: "ses_1", time: {} } } },
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const result = await backend.cancel({ taskId: "t", sessionId: "ses_1", reason: "user asked" })
		expect(result).toEqual({ cancelled: true, alreadySettled: false })
		expect(calls.some((c) => c.url.includes("/interrupt"))).toBe(true)
	})

	it("cancel reports alreadySettled for a completed session", async () => {
		const { fn } = fakeFetch({
			"/api/session/ses_1": { status: 200, body: { data: { id: "ses_1", time: { completed: 123 } } } },
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const result = await backend.cancel({ taskId: "t", sessionId: "ses_1", reason: "x" })
		expect(result).toEqual({ cancelled: false, alreadySettled: true })
	})

	it("status reflects session completion", async () => {
		const { fn } = fakeFetch({
			"/api/session/ses_done": { status: 200, body: { data: { id: "ses_done", time: { completed: 5 } } } },
			"/api/session/ses_live": { status: 200, body: { data: { id: "ses_live", time: {} } } },
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const done = await backend.status({ taskId: "t", sessionId: "ses_done" })
		expect(done.phase).toBe("completed")
		expect(done.running).toBe(false)
		const live = await backend.status({ taskId: "t", sessionId: "ses_live" })
		expect(live.phase).toBe("executing")
		expect(live.running).toBe(true)
	})

	it("status returns unknown for a missing session", async () => {
		const { fn } = fakeFetch({})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const status = await backend.status({ taskId: "t", sessionId: "ses_gone" })
		expect(status.phase).toBe("unknown")
		expect(status.running).toBe(false)
	})

	it("events normalizes the SSE stream filtered to the session", async () => {
		const fetchFn = sseFetch([
			eventFrame("session.execution.started", { sessionID: "ses_1" }),
			eventFrame("session.execution.started", { sessionID: "ses_OTHER" }),
			eventFrame("session.execution.succeeded", { sessionID: "ses_1" }),
		])
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fetchFn })
		const events = []
		for await (const event of backend.events({ taskId: "t", sessionId: "ses_1" })) {
			events.push(event)
		}
		expect(events).toEqual([
			{ kind: "turn.started", sessionId: "ses_1" },
			{ kind: "session.completed", sessionId: "ses_1" },
		])
	})

	it("dispose is a no-op that resolves", async () => {
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test" })
		await expect(backend.dispose({ taskId: "t", sessionId: "s" })).resolves.toBeUndefined()
	})
})