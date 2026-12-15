import { RooCodeEventName } from "@roo-code/types"
import { loadConfig } from "./config.js"
import { EngineHost } from "./engine-host.js"
import { StatusTracker, type TrackedTaskStatus } from "./status-tracker.js"
import { createStatusServer } from "./status-server.js"
import { ObservationService } from "./observation-service.js"
import { ExecutionController } from "./execution-controller.js"
import { createControlServer } from "./control-server.js"
import { TaskStore } from "./task-store.js"
import { Reconciler } from "./reconciler.js"
import {
	OpenCodeManagedBackend,
	createBackend,
	OpenCodeApiHandler,
	type AgentExecutionBackend,
} from "@menagerie/opencode-events"
import path from "node:path"

const TERMINAL_RETENTION_MS = 10 * 60_000

const EVENT_STATUS: Array<[RooCodeEventName, TrackedTaskStatus]> = [
	[RooCodeEventName.TaskStarted, "active"],
	[RooCodeEventName.TaskActive, "active"],
	[RooCodeEventName.TaskUnpaused, "active"],
	[RooCodeEventName.TaskInteractive, "interactive"],
	[RooCodeEventName.TaskIdle, "idle"],
	[RooCodeEventName.TaskResumable, "resumable"],
	[RooCodeEventName.TaskPaused, "idle"],
	[RooCodeEventName.TaskCompleted, "completed"],
	[RooCodeEventName.TaskAborted, "aborted"],
]

async function main(): Promise<void> {
	const config = loadConfig()
	const tracker = new StatusTracker(config.workspacePath)

	// Bind /status first so the pod probe can distinguish "booting" from "dead".
	const server = createStatusServer(tracker)
	await new Promise<void>((resolve) => server.listen(config.statusPort, resolve))

	// Read-only OpenCode observation (EXODUS Phase 1). Optional: enabled when
	// ENGINE_OBSERVATION_SERVER is set. Never blocks engine boot.
	let observation: ObservationService | undefined
	let controller: ExecutionController | undefined
	let reconciler: Reconciler | undefined
	let managedBackend: OpenCodeManagedBackend | undefined
	// Operation CONVERGENCE (task 3.6): the engine owns the adapter (ADR §1/§7),
	// so it constructs the OpenCode-backed ApiHandler factory and hands it to the
	// extension through the host. The backend is built inside the observation
	// block below; the factory closes over it and is wired into the host after the
	// block. Undefined when observation is disabled, preserving today's behavior.
	let apiHandlerFactory: ((input: { taskId: string }) => unknown) | undefined
	if (config.observationServerUrl !== undefined) {
		observation = new ObservationService({
			serverUrl: config.observationServerUrl,
			password: config.observationPassword,
			port: config.observationPort,
		})
		observation.onStateChange((state) => console.log(`[engine] observation: ${state}`))

		// Durable task store (EXODUS Phase 4). Persisted task/attempt state
		// survives restarts; recovery reconciles against the live server.
		const store = new TaskStore({ dir: path.join(config.workspacePath, ".menagerie", "engine") })
		store.load()

		// Execution backend selection (EXODUS Phase 5): the registry maps the
		// configured backend name to an AgentExecutionBackend. Default is the
		// HTTP backend against the externally-managed server.
		const backendName = config.backend ?? "opencode-http"
		const backend: AgentExecutionBackend =
			backendName === "opencode-managed"
				? createBackend("opencode-managed", {
						executable: config.backendExecutable,
						password: config.observationPassword,
					})
				: createBackend("opencode-http", {
						serverUrl: config.observationServerUrl,
						password: config.observationPassword,
					})
		if (backend instanceof OpenCodeManagedBackend) {
			managedBackend = backend
			const url = await backend.start().catch((error: unknown) => {
				console.error("[engine] managed backend failed to start:", error)
				return undefined
			})
			if (url !== undefined) console.log(`[engine] managed opencode server on ${url}`)
		}

		// Operation CONVERGENCE (task 3.6): the engine owns the adapter (ADR §1/§7),
		// so it builds the OpenCode-backed ApiHandler factory from this backend and
		// hands it to the extension through the host below. The extension threads it
		// into engine-driven tasks via the `api?: ApiHandler` seam on Task, so those
		// tasks run through the adapter plane instead of the legacy VS Code inference
		// loop. Each factory call builds a fresh handler bound to one task id.
		apiHandlerFactory = (input: { taskId: string }) =>
			new OpenCodeApiHandler({
				backend,
				taskId: input.taskId,
				attempt: 1,
				prompt: "",
				...(config.backendModel !== undefined ? { model: config.backendModel } : {}),
			})

		// Execution controller (EXODUS Phase 2): drives task attempts from the
		// observed event stream. Created whenever observation is available; the
		// control surface is only bound when ENGINE_CONTROL_ENABLED is set.
		controller = new ExecutionController({
			serverUrl: config.observationServerUrl,
			password: config.observationPassword,
			backend,
			store,
		})
		// Crash recovery (EXODUS Phase 4): rehydrate attempt state from the
		// durable store, then reconcile in-flight attempts against the server.
		controller.rehydrate()
		reconciler = new Reconciler({ store, backend })
		void reconciler
			.reconcileAll()
			.then((results) => {
				const changed = results.filter((r) => r.changed).length
				if (changed > 0) console.log(`[engine] reconciled ${changed} attempt(s) after restart`)
			})
			.catch((error) => console.error("[engine] reconciliation failed:", error))

		observation.onEvent((event, taskId) => controller?.applyEvent(event, taskId))

		await observation.start().catch((error) => {
			console.error("[engine] observation failed to start:", error)
			observation = undefined
		})
	}

	// Execution control surface (EXODUS Phase 2). Bound only when explicitly
	// enabled; trusted control plane, not for public exposure.
	let controlServer: ReturnType<typeof createControlServer> | undefined
	if (controller !== undefined && config.controlEnabled) {
		const store = controller.store
		controlServer = createControlServer({ controller, port: config.controlPort, reconciler, store })
		await new Promise<void>((resolve) => controlServer?.listen(config.controlPort ?? 8083, "127.0.0.1", resolve))
		console.log(`[engine] control surface on :${config.controlPort ?? 8083}`)
	}

	const host = new EngineHost({ ...config, apiHandlerFactory })
	await host.activate()

	for (const [event, status] of EVENT_STATUS) {
		host.api?.on(event, (...args: unknown[]) => {
			const id = args[0]
			if (typeof id === "string") tracker.set(id, status)
		})
	}
	setInterval(() => tracker.prune(TERMINAL_RETENTION_MS), 60_000).unref()

	console.log(
		`[engine] ready pid=${process.pid} ipc=${config.socketPath} status=:${config.statusPort}` +
			(observation !== undefined && config.observationPort !== undefined ? ` observation=:${config.observationPort}` : "") +
			(controlServer !== undefined ? ` control=:${config.controlPort ?? 8083}` : ""),
	)

	const shutdown = async (signal: string) => {
		console.log(`[engine] ${signal}: shutting down`)
		server.close()
		controlServer?.close()
		await observation?.stop()
		await managedBackend?.stop()
		await host.dispose()
		process.exit(0)
	}
	process.on("SIGTERM", () => void shutdown("SIGTERM"))
	process.on("SIGINT", () => void shutdown("SIGINT"))
}

main().catch((error) => {
	console.error("[engine] fatal:", error)
	process.exit(1)
})