import type { AddressInfo } from "node:net"
import { StatusTracker } from "../status-tracker.js"
import { createStatusServer } from "../status-server.js"
import { loadConfig } from "../config.js"

describe("StatusTracker", () => {
	it("is idle with no tasks", () => {
		expect(new StatusTracker().snapshot()).toEqual({ state: "idle", tasks: [] })
	})

	it("is running only while a task is active", () => {
		const t = new StatusTracker("/work/p", () => 1000)
		t.set("a", "active")
		expect(t.snapshot().state).toBe("running")
		expect(t.snapshot().tasks[0]).toMatchObject({ id: "a", status: "active", project: "/work/p" })
		for (const s of ["interactive", "idle", "resumable", "completed", "aborted"] as const) {
			t.set("a", s)
			expect(t.snapshot().state).toBe("idle")
		}
	})

	it("stays running if any one task is active", () => {
		const t = new StatusTracker()
		t.set("a", "completed")
		t.set("b", "active")
		expect(t.snapshot().state).toBe("running")
	})

	it("prunes only old terminal tasks", () => {
		let now = 0
		const t = new StatusTracker(undefined, () => now)
		t.set("done", "completed")
		t.set("live", "active")
		now = 5000
		t.prune(1000)
		expect(t.snapshot().tasks.map((x) => x.id)).toEqual(["live"])
	})
})

describe("status server", () => {
	it("serves /status JSON and /healthz, 404 otherwise", async () => {
		const t = new StatusTracker()
		t.set("a", "active")
		const server = createStatusServer(t)
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		try {
			const body = await (await fetch(`${base}/status`)).json()
			expect(body.state).toBe("running")
			expect((await fetch(`${base}/healthz`)).status).toBe(200)
			expect((await fetch(`${base}/nope`)).status).toBe(404)
		} finally {
			server.close()
		}
	})
})

describe("loadConfig", () => {
	it("requires socket and extension path", () => {
		expect(() => loadConfig({})).toThrow(/ROO_CODE_IPC_SOCKET_PATH/)
		expect(() => loadConfig({ ROO_CODE_IPC_SOCKET_PATH: "/s" })).toThrow(/ENGINE_EXTENSION_PATH/)
	})
	it("applies defaults and validates port", () => {
		const c = loadConfig({ ROO_CODE_IPC_SOCKET_PATH: "/s", ENGINE_EXTENSION_PATH: "/e" })
		expect(c.statusPort).toBe(8081)
		expect(() =>
			loadConfig({ ROO_CODE_IPC_SOCKET_PATH: "/s", ENGINE_EXTENSION_PATH: "/e", ENGINE_STATUS_PORT: "x" }),
		).toThrow()
	})
})
