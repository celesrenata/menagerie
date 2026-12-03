import { createVSCodeAPI } from "../index.js"

describe("headless extension surface", () => {
	const vscode = createVSCodeAPI("/tmp/ext", "/tmp/ws", undefined, { storageDir: "/tmp/shim-headless-test" })

	it("exposes telemetry env hooks used during activation", () => {
		expect(vscode.env.isTelemetryEnabled).toBe(false)
		const sub = vscode.env.onDidChangeTelemetryEnabled(() => {})
		expect(typeof sub.dispose).toBe("function")
	})

	it("returns an inert tree view", () => {
		const view = vscode.window.createTreeView("x", {})
		expect(view.visible).toBe(false)
		expect(() => view.dispose()).not.toThrow()
	})
})
