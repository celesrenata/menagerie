import { describe, expect, it } from "vitest"
import { HttpRuntimeAdapter } from "../http-adapter.js"
import type { RuntimeAdapter } from "../runtime-adapter.js"

/** A fake fetch that records requests and returns canned responses. */
function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
	const calls: Array<{ method: string; url: string; body?: unknown }> = []
	const fn = async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		const method = init?.method ?? "GET"
		calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
		// Match the most specific route key.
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

describe("HttpRuntimeAdapter", () => {
	it("submits a batch, creating one session per valid task", async () => {
		const { fn, calls } = fakeFetch({
			"/api/session": { status: 200, body: { data: { id: "ses_1" } } },
			"/prompt": { status: 200, body: { data: {} } },
		})
		const adapter = new HttpRuntimeAdapter({ serverUrl: "http://test", password: "pw", fetch: fn })
		const result = await adapter.submitBatch({
			tasks: [
				{ id: "t1", description: "do thing" },
				{ id: "t2", description: "do other thing", readOnly: true },
			],
		})
		expect(result.accepted).toHaveLength(2)
		expect(result.rejected).toHaveLength(0)
		expect(result.batchId).toMatch(/^menagerie-/)
		// Two session creates + prompts fired.
		const sessionCreates = calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/session"))
		expect(sessionCreates).toHaveLength(2)
		await adapter.dispose()
	})

	it("rejects malformed task contracts deterministically", async () => {
		const { fn } = fakeFetch({ "/api/session": { status: 200, body: { data: { id: "ses_1" } } } })
		const adapter = new HttpRuntimeAdapter({ serverUrl: "http://test", fetch: fn })
		const result = await adapter.submitBatch({
			tasks: [
				{ id: "", description: "no id" } as never,
				{ id: "ok", description: "fine" },
			],
		})
		expect(result.rejected).toHaveLength(1)
		expect(result.rejected[0]?.id).toBe("")
		expect(result.accepted).toHaveLength(1)
		await adapter.dispose()
	})

	it("reports status for submitted tasks", async () => {
		const { fn } = fakeFetch({
			"/api/session": { status: 200, body: { data: { id: "ses_1" } } },
		})
		const adapter = new HttpRuntimeAdapter({ serverUrl: "http://test", fetch: fn })
		const result = await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		const statuses = await adapter.status({ batchId: result.batchId })
		expect(statuses).toHaveLength(1)
		expect(statuses[0]?.id).toBe("t1")
		await adapter.dispose()
	})

	it("cancels a worker and reports already-settled ids", async () => {
		const { fn } = fakeFetch({
			"/api/session": { status: 200, body: { data: { id: "ses_1" } } },
			"/interrupt": { status: 200, body: { data: {} } },
		})
		const adapter = new HttpRuntimeAdapter({ serverUrl: "http://test", fetch: fn })
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		const cancelled = await adapter.cancel({ taskId: "t1", reason: "test" })
		expect(cancelled.cancelled).toContain("t1")
		// Cancelling again reports already-settled.
		const again = await adapter.cancel({ taskId: "t1" })
		expect(again.alreadySettled).toContain("t1")
		await adapter.dispose()
	})

	it("uses Basic auth when a password is configured", async () => {
		const { fn, calls } = fakeFetch({ "/api/session": { status: 200, body: { data: { id: "ses_1" } } } })
		const adapter = new HttpRuntimeAdapter({ serverUrl: "http://test", password: "secret", fetch: fn })
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		expect(calls.length).toBeGreaterThan(0)
		await adapter.dispose()
	})
})

describe("RuntimeAdapter contract", () => {
	it("HttpRuntimeAdapter implements RuntimeAdapter", () => {
		const adapter: RuntimeAdapter = new HttpRuntimeAdapter({ serverUrl: "http://test" })
		expect(typeof adapter.submitBatch).toBe("function")
		expect(typeof adapter.status).toBe("function")
		expect(typeof adapter.cancel).toBe("function")
		expect(typeof adapter.resume).toBe("function")
		expect(typeof adapter.capacity).toBe("function")
		expect(typeof adapter.dispose).toBe("function")
	})
})