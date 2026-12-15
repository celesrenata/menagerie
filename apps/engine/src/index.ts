import { RooCodeEventName } from "@roo-code/types"
import { loadConfig } from "./config.js"
import { EngineHost } from "./engine-host.js"
import { StatusTracker, type TrackedTaskStatus } from "./status-tracker.js"
import { createStatusServer } from "./status-server.js"
import { ObservationService } from "./observation-service.js"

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
	if (config.observationServerUrl !== undefined) {
		observation = new ObservationService({
			serverUrl: config.observationServerUrl,
			password: config.observationPassword,
			port: config.observationPort,
		})
		observation.onStateChange((state) => console.log(`[engine] observation: ${state}`))
		await observation.start().catch((error) => {
			console.error("[engine] observation failed to start:", error)
			observation = undefined
		})
	}

	const host = new EngineHost(config)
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
			(observation !== undefined && config.observationPort !== undefined ? ` observation=:${config.observationPort}` : ""),
	)

	const shutdown = async (signal: string) => {
		console.log(`[engine] ${signal}: shutting down`)
		server.close()
		await observation?.stop()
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