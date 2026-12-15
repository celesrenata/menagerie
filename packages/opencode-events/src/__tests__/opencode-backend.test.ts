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
		// 204/205/304 responses must not carry a body (Response constructor throws).
		if (status === 204 || status === 205 || status === 304) {
			return new Response(null, { status })
		}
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
		})
		// Permissions are translated to the OpenCode rule-array wire shape.
		const permissions = (create?.body as { permissions?: unknown }).permissions
		expect(Array.isArray(permissions)).toBe(true)
		expect(permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" })
		expect(permissions).toContainEqual({ action: "bash", resource: "*", effect: "deny" })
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
			"/api/session/ses_1": { status: 200, body: { data: { id: "ses_1", time: { busy: 10 } } } },
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const result = await backend.cancel({ taskId: "t", sessionId: "ses_1", reason: "user asked" })
		expect(result).toEqual({ cancelled: true, alreadySettled: false })
		expect(calls.some((c) => c.url.includes("/interrupt"))).toBe(true)
	})

	it("cancel reports alreadySettled for a completed session", async () => {
		const { fn } = fakeFetch({
			"/api/session/ses_1": { status: 200, body: { data: { id: "ses_1", time: { busy: 5, idle: 10 }, outcome: "succeeded" } } },
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const result = await backend.cancel({ taskId: "t", sessionId: "ses_1", reason: "x" })
		expect(result).toEqual({ cancelled: false, alreadySettled: true })
	})

	it("status reflects session completion (v2 time.busy/idle/outcome)", async () => {
		const { fn } = fakeFetch({
			// Completed run: busy is present but idle > busy (server predicate
			// `busy > idle` is false ⇒ not running), outcome succeeded.
			"/api/session/ses_done": {
				status: 200,
				body: { data: { id: "ses_done", time: { busy: 5, idle: 10 }, outcome: "succeeded" } },
			},
			// Running: busy is newer than idle.
			"/api/session/ses_live": { status: 200, body: { data: { id: "ses_live", time: { busy: 10, idle: 5 } } } },
			// Running, no idle yet.
			"/api/session/ses_fresh": { status: 200, body: { data: { id: "ses_fresh", time: { busy: 10 } } } },
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const done = await backend.status({ taskId: "t", sessionId: "ses_done" })
		expect(done.phase).toBe("completed")
		expect(done.running).toBe(false)
		const live = await backend.status({ taskId: "t", sessionId: "ses_live" })
		expect(live.phase).toBe("executing")
		expect(live.running).toBe(true)
		const fresh = await backend.status({ taskId: "t", sessionId: "ses_fresh" })
		expect(fresh.phase).toBe("executing")
		expect(fresh.running).toBe(true)
	})

	it("status maps failed and interrupted outcomes", async () => {
		const { fn } = fakeFetch({
			"/api/session/ses_fail": {
				status: 200,
				body: { data: { id: "ses_fail", time: { idle: 5 }, outcome: "failed" } },
			},
			"/api/session/ses_int": {
				status: 200,
				body: { data: { id: "ses_int", time: { idle: 5 }, outcome: "interrupted" } },
			},
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		expect((await backend.status({ taskId: "t", sessionId: "ses_fail" })).phase).toBe("failed")
		expect((await backend.status({ taskId: "t", sessionId: "ses_int" })).phase).toBe("cancelled")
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

	it("permissions lists pending requests for the session", async () => {
		const { fn } = fakeFetch({
			"/api/session/ses_1/permission": {
				status: 200,
				body: {
					data: [
						{ id: "per_1", action: "edit", resources: ["/work/proj/a.ts"], message: "edit file" },
						{ id: "per_2", action: "bash", resources: ["rm -rf /"] },
					],
				},
			},
		})
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		const requests = await backend.permissions({ taskId: "t", sessionId: "ses_1" })
		expect(requests).toEqual([
			{ id: "per_1", sessionId: "ses_1", action: "edit", resources: ["/work/proj/a.ts"], message: "edit file" },
			{ id: "per_2", sessionId: "ses_1", action: "bash", resources: ["rm -rf /"] },
		])
	})

	it("permissions returns empty on server error", async () => {
		const { fn } = fakeFetch({ "/api/session/ses_1/permission": { status: 500, body: { message: "boom" } } })
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		await expect(backend.permissions({ taskId: "t", sessionId: "ses_1" })).resolves.toEqual([])
	})

	it("reply forwards the decision to the server", async () => {
		const { fn, calls } = fakeFetch({ "/reply": { status: 204, body: undefined } })
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		await backend.reply({ taskId: "t", sessionId: "ses_1", requestId: "per_1", decision: "once" })
		const reply = calls.find((c) => c.method === "POST" && c.url.includes("/permission/per_1/reply"))
		expect(reply?.body).toEqual({ decision: "once" })
	})

	it("reply handles 204 no-content responses", async () => {
		const { fn } = fakeFetch({ "/reply": { status: 204, body: undefined } })
		const backend = new OpenCodeExecutionBackend({ serverUrl: "http://test", fetch: fn })
		await expect(
			backend.reply({ taskId: "t", sessionId: "ses_1", requestId: "per_1", decision: "reject" }),
		).resolves.toBeUndefined()
	})
})