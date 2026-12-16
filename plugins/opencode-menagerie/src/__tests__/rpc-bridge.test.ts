import { describe, expect, it } from "vitest"
import { createRpcBridge, RPC_METHODS } from "../rpc-bridge.js"
import { HandoffStore } from "../handoff.js"
import type { RuntimeAdapter, WorkerStatus, WorkerCapacity } from "../runtime-adapter.js"

class FakeAdapter implements RuntimeAdapter {
	readonly statuses: WorkerStatus[] = [
		{ id: "w1", state: "executing", attempts: 1 },
		{ id: "w2", state: "completed", attempts: 1 },
	]
	readonly capacities: WorkerCapacity[] = [{ route: "fast", capability: "code", available: 3, total: 5 }]

	async submitBatch() {
		return { batchId: "b1", accepted: [], rejected: [] }
	}
	async status() {
		return this.statuses
	}
	async cancel() {
		return { cancelled: [], alreadySettled: [] }
	}
	async resume() {
		return { resumed: false, taskIds: [] }
	}
	async capacity() {
		return this.capacities
	}
	async events() {
		return []
	}
	async dispose() {}
}

describe("rpc-bridge", () => {
	it("exposes the documented method set", () => {
		const store = new HandoffStore()
		const bridge = createRpcBridge({ adapter: new FakeAdapter(), handoffs: store })
		for (const method of RPC_METHODS) {
			expect(typeof (bridge as unknown as Record<string, unknown>)[method]).toBe("function")
		}
	})

	it("status delegates to the adapter", async () => {
		const store = new HandoffStore()
		const bridge = createRpcBridge({ adapter: new FakeAdapter(), handoffs: store })
		const statuses = await bridge.status({})
		expect(statuses).toHaveLength(2)
	})

	it("handoffs lists from the store", async () => {
		const store = new HandoffStore()
		store.create({ taskId: "a", sessionId: "s", attempt: 1, summary: "x" })
		const bridge = createRpcBridge({ adapter: new FakeAdapter(), handoffs: store })
		expect(await bridge.handoffs()).toHaveLength(1)
		expect(await bridge.handoffs("a")).toHaveLength(1)
		expect(await bridge.handoffs("b")).toHaveLength(0)
	})

	it("capacity delegates to the adapter", async () => {
		const store = new HandoffStore()
		const bridge = createRpcBridge({ adapter: new FakeAdapter(), handoffs: store })
		expect(await bridge.capacity()).toHaveLength(1)
	})

	it("recordHandoff creates an artifact in the store", async () => {
		const store = new HandoffStore(() => 1000)
		const bridge = createRpcBridge({ adapter: new FakeAdapter(), handoffs: store })
		const artifact = await bridge.recordHandoff({
			taskId: "t1",
			sessionId: "ses_1",
			attempt: 1,
			summary: "done",
		})
		expect(artifact.id).toBeTruthy()
		expect(store.list("t1")).toHaveLength(1)
	})
})