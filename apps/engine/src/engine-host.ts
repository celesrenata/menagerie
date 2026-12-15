import { EventEmitter } from "node:events"
import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"
import { createVSCodeAPI, type IExtensionHost, type ExtensionHostEventMap } from "@roo-code/vscode-shim"

interface ExtensionModule {
	activate: (context: unknown) => Promise<unknown>
	deactivate?: () => Promise<void>
}

/** Minimal slice of the RooCodeAPI event surface the engine consumes. */
export interface EngineApi {
	on(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface EngineHostOptions {
	/** Directory containing the built `extension.js`. */
	extensionPath: string
	/** Workspace root the extension treats as its cwd. */
	workspacePath: string
	/** PVC-backed directory for globalState/secrets (shared with the IDE). */
	storageDir?: string
	/**
	 * Operation CONVERGENCE (task 3.6) injection seam. When supplied, the host
	 * attaches this factory to the extension's `ExtensionContext` so the
	 * extension can route engine-driven tasks through an OpenCode-backed
	 * `ApiHandler` instead of the legacy VS Code inference loop. The engine owns
	 * the adapter (ADR §1/§7); the extension only ever sees the structural
	 * handler shape, never `@menagerie/opencode-events`. `undefined` preserves
	 * today's behavior (the extension builds its own handler).
	 */
	apiHandlerFactory?: (input: { taskId: string }) => unknown
}

/**
 * Headless stand-in for the VS Code extension host. It loads the extension
 * bundle against the vscode shim and answers the shim's webview handshake so
 * ClineProvider boots without a UI.
 */
export class EngineHost extends EventEmitter implements IExtensionHost<ExtensionHostEventMap> {
	private ready = false
	private extensionModule: ExtensionModule | null = null
	api: EngineApi | null = null

	constructor(private readonly options: EngineHostOptions) {
		super()
		process.env.ROO_CLI_RUNTIME = "1"
	}

	registerWebviewProvider(): void {}
	unregisterWebviewProvider(): void {}

	isInInitialSetup(): boolean {
		return !this.ready
	}

	markWebviewReady(): void {
		this.ready = true
		// Settings and task history load from the shared PVC storage.
		this.emit("webviewMessage", { type: "webviewDidLaunch" })
	}

	async activate(): Promise<void> {
		const bundlePath = path.join(this.options.extensionPath, "extension.js")
		if (!fs.existsSync(bundlePath)) {
			throw new Error(`Extension bundle not found at: ${bundlePath}`)
		}

		const vscode = createVSCodeAPI(this.options.extensionPath, this.options.workspacePath, undefined, {
			appRoot: this.options.extensionPath,
			storageDir: this.options.storageDir,
			// Operation CONVERGENCE (task 3.6): hand the engine's OpenCode-backed
			// ApiHandler factory to the extension so engine-driven tasks run through
			// the adapter plane. Undefined preserves today's behavior.
			...(this.options.apiHandlerFactory !== undefined
				? { apiHandlerFactory: this.options.apiHandlerFactory }
				: {}),
		})
		;(global as Record<string, unknown>).vscode = vscode
		;(global as Record<string, unknown>).__extensionHost = this

		const require = createRequire(import.meta.url)
		const Module = require("module")
		const originalResolve = Module._resolveFilename
		Module._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options: unknown) {
			if (request === "vscode") return "vscode-mock"
			return originalResolve.call(this, request, parent, isMain, options)
		}
		require.cache["vscode-mock"] = {
			id: "vscode-mock",
			filename: "vscode-mock",
			loaded: true,
			exports: vscode,
			children: [],
			paths: [],
			path: "",
			isPreloading: false,
			parent: null,
			require,
		} as unknown as NodeJS.Module

		try {
			this.extensionModule = require(bundlePath) as ExtensionModule
		} finally {
			Module._resolveFilename = originalResolve
		}

		this.api = (await this.extensionModule.activate(vscode.context)) as EngineApi
	}

	async dispose(): Promise<void> {
		await this.extensionModule?.deactivate?.()
		this.extensionModule = null
	}
}
