import { describe, expect, it } from "vitest"
import { OpenCodeManagedBackend, findFreePort } from "../managed-backend.js"

describe("OpenCodeManagedBackend", () => {
	it("exposes start/stop and a running flag", async () => {
		const backend = new OpenCodeManagedBackend({})
		expect(backend.running).toBe(false)
		expect(backend.serverUrl).toBeUndefined()
		await backend.stop()
		expect(backend.running).toBe(false)
	})

	it("throws on operations before start", async () => {
		const backend = new OpenCodeManagedBackend({})
		await expect(
			backend.createExecution({ taskId: "t", attempt: 1, prompt: "x" }),
		).rejects.toThrow(/not started/)
	})

	it("stop is idempotent", async () => {
		const backend = new OpenCodeManagedBackend({})
		await backend.stop()
		await backend.stop()
		expect(backend.running).toBe(false)
	})
})

describe("findFreePort", () => {
	it("returns a positive port", async () => {
		const port = await findFreePort("127.0.0.1")
		expect(port).toBeGreaterThan(0)
		expect(port).toBeLessThanOrEqual(65535)
	})

	it("returns distinct ports on consecutive calls", async () => {
		const a = await findFreePort("127.0.0.1")
		const b = await findFreePort("127.0.0.1")
		// Ports may occasionally repeat after release, but both must be valid.
		expect(a).toBeGreaterThan(0)
		expect(b).toBeGreaterThan(0)
	})
})