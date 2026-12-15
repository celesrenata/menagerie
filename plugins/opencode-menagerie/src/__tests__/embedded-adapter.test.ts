import { describe, expect, it, vi } from "vitest"
import { EmbeddedRuntimeAdapter } from "../embedded-adapter.js"
import type { RuntimeAdapter } from "../runtime-adapter.js"

// Mock the SDK so the test does not spawn a real embedded host.
const mockSession = {
	create: vi.fn(async ({ title }: { title?: string }) => ({ id: `ses_${title ?? "x"}` })),
	prompt: vi.fn(async () => ({})),
	interrupt: vi.fn(async () => ({})),
	remove: vi.fn(async () => ({})),
	get: vi.fn(async () => ({})),
	wait: vi.fn(async () => ({})),
}
const mockClose = vi.fn(async () => {})

vi.mock("@opencode/sdk", () => ({
	OpenCode: {
		create: vi.fn(async () => ({
			session: mockSession,
			close: mockClose,
		})),
	},
}))

describe("EmbeddedRuntimeAdapter", () => {
	it("implements RuntimeAdapter", () => {
		const adapter: RuntimeAdapter = new EmbeddedRuntimeAdapter()
		expect(typeof adapter.submitBatch).toBe("function")
		expect(typeof adapter.status).toBe("function")
		expect(typeof adapter.cancel).toBe("function")
		expect(typeof adapter.resume).toBe("function")
		expect(typeof adapter.capacity).toBe("function")
		expect(typeof adapter.dispose).toBe("function")
	})

	it("submits a batch, creating one session per valid task", async () => {
		const adapter = new EmbeddedRuntimeAdapter()
		const result = await adapter.submitBatch({
			tasks: [
				{ id: "t1", description: "do thing" },
				{ id: "t2", description: "do other thing", readOnly: true },
			],
		})
		expect(result.accepted).toHaveLength(2)
		expect(result.rejected).toHaveLength(0)
		expect(result.batchId).toMatch(/^menagerie-/)
		expect(mockSession.create).toHaveBeenCalledTimes(2)
		await adapter.dispose()
	})

	it("rejects malformed task contracts deterministically", async () => {
		const adapter = new EmbeddedRuntimeAdapter()
		const result = await adapter.submitBatch({
			tasks: [{ id: "", description: "no id" } as never, { id: "ok", description: "fine" }],
		})
		expect(result.rejected).toHaveLength(1)
		expect(result.accepted).toHaveLength(1)
		await adapter.dispose()
	})

	it("reports status for submitted tasks", async () => {
		const adapter = new EmbeddedRuntimeAdapter()
		const result = await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		const statuses = await adapter.status({ batchId: result.batchId })
		expect(statuses).toHaveLength(1)
		expect(statuses[0]?.id).toBe("t1")
		await adapter.dispose()
	})

	it("cancels a worker and reports already-settled ids", async () => {
		const adapter = new EmbeddedRuntimeAdapter()
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		const cancelled = await adapter.cancel({ taskId: "t1", reason: "test" })
		expect(cancelled.cancelled).toContain("t1")
		const again = await adapter.cancel({ taskId: "t1" })
		expect(again.alreadySettled).toContain("t1")
		await adapter.dispose()
	})

	it("resume reports nothing to resume for a fresh batch", async () => {
		const adapter = new EmbeddedRuntimeAdapter()
		const result = await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		const resumed = await adapter.resume(result.batchId)
		expect(resumed.resumed).toBe(false)
		await adapter.dispose()
	})

	it("capacity returns empty (embedded host has no provider inventory)", async () => {
		const adapter = new EmbeddedRuntimeAdapter()
		const routes = await adapter.capacity()
		expect(routes).toEqual([])
		await adapter.dispose()
	})
})