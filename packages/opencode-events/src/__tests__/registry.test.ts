import { describe, expect, it } from "vitest"
import { listBackends, capabilities, allCapabilities, createBackend } from "../registry.js"
import { OpenCodeExecutionBackend } from "../opencode-backend.js"

describe("backend registry", () => {
	it("lists the registered backends", () => {
		const names = listBackends()
		expect(names).toContain("opencode-http")
		expect(names).toContain("opencode-managed")
	})

	it("reports capabilities for opencode-http", () => {
		const caps = capabilities("opencode-http")
		expect(caps).toBeDefined()
		expect(caps?.execution).toBe(true)
		expect(caps?.events).toBe(true)
		expect(caps?.approvalRelay).toBe(true)
		expect(caps?.managedServer).toBe(false)
	})

	it("reports capabilities for opencode-managed", () => {
		const caps = capabilities("opencode-managed")
		expect(caps).toBeDefined()
		expect(caps?.execution).toBe(true)
		expect(caps?.managedServer).toBe(true)
	})

	it("returns undefined for an unknown backend", () => {
		expect(capabilities("nope")).toBeUndefined()
	})

	it("allCapabilities covers every registered backend", () => {
		const all = allCapabilities()
		expect(all).toHaveLength(listBackends().length)
		for (const caps of all) {
			expect(caps.name).toBeTruthy()
		}
	})

	it("creates an opencode-http backend from options", () => {
		const backend = createBackend("opencode-http", { serverUrl: "http://test", password: "pw" })
		expect(backend).toBeInstanceOf(OpenCodeExecutionBackend)
	})

	it("throws for an unknown backend name", () => {
		expect(() => createBackend("nope")).toThrow(/Unknown backend/)
	})
})