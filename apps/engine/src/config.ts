export interface EngineConfig {
	extensionPath: string
	workspacePath: string
	storageDir?: string
	socketPath: string
	statusPort: number
	/** OpenCode server URL for read-only observation (EXODUS Phase 1). Undefined disables observation. */
	observationServerUrl?: string
	/** Basic-auth password for the OpenCode server. */
	observationPassword?: string
	/** Port for the read-only observation HTTP surface. */
	observationPort?: number
	/** Enable the execution control surface (EXODUS Phase 2). Requires observationServerUrl. */
	controlEnabled?: boolean
	/** Port for the execution control HTTP surface. */
	controlPort?: number
	/**
	 * Execution backend selection (EXODUS Phase 5). `opencode-http` connects to
	 * an externally-managed server (ENGINE_OBSERVATION_SERVER); `opencode-managed`
	 * makes the engine spawn and own its own `opencode serve` process.
	 * Undefined defaults to `opencode-http` when a server URL is configured.
	 */
	backend?: "opencode-http" | "opencode-managed"
	/** Path to the opencode executable for the managed backend. */
	backendExecutable?: string
	/**
	 * Operation CONVERGENCE (task 3.6): model id the engine reports on the
	 * OpenCode-backed ApiHandler it hands to the extension. Optional; the handler
	 * falls back to a sensible default when unset.
	 */
	backendModel?: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
	const socketPath = env.ROO_CODE_IPC_SOCKET_PATH
	if (!socketPath) throw new Error("ROO_CODE_IPC_SOCKET_PATH is required")
	const extensionPath = env.ENGINE_EXTENSION_PATH
	if (!extensionPath) throw new Error("ENGINE_EXTENSION_PATH is required (directory containing extension.js)")

	const port = Number(env.ENGINE_STATUS_PORT ?? "8081")
	if (!Number.isInteger(port) || port < 0 || port > 65535)
		throw new Error(`Invalid ENGINE_STATUS_PORT: ${env.ENGINE_STATUS_PORT}`)

	const observationServerUrl = env.ENGINE_OBSERVATION_SERVER
	const observationPortRaw = env.ENGINE_OBSERVATION_PORT
	const observationPort = observationPortRaw === undefined ? undefined : Number(observationPortRaw)
	if (observationPort !== undefined && (!Number.isInteger(observationPort) || observationPort < 0 || observationPort > 65535))
		throw new Error(`Invalid ENGINE_OBSERVATION_PORT: ${env.ENGINE_OBSERVATION_PORT}`)

	const controlEnabled = env.ENGINE_CONTROL_ENABLED === "1" || env.ENGINE_CONTROL_ENABLED === "true"
	const controlPortRaw = env.ENGINE_CONTROL_PORT
	const controlPort = controlPortRaw === undefined ? undefined : Number(controlPortRaw)
	if (controlPort !== undefined && (!Number.isInteger(controlPort) || controlPort < 0 || controlPort > 65535))
		throw new Error(`Invalid ENGINE_CONTROL_PORT: ${env.ENGINE_CONTROL_PORT}`)

	const backendRaw = env.ENGINE_BACKEND
	const backend = backendRaw === "opencode-http" || backendRaw === "opencode-managed" ? backendRaw : undefined
	if (backendRaw !== undefined && backend === undefined) {
		throw new Error(`Invalid ENGINE_BACKEND: ${backendRaw} (expected opencode-http or opencode-managed)`)
	}
	const backendExecutable = env.ENGINE_BACKEND_EXECUTABLE
	const backendModel = env.ENGINE_BACKEND_MODEL

	return {
		extensionPath,
		workspacePath: env.ENGINE_WORKSPACE ?? process.cwd(),
		storageDir: env.ENGINE_STORAGE_DIR,
		socketPath,
		statusPort: port,
		observationServerUrl,
		observationPassword: env.ENGINE_OBSERVATION_PASSWORD,
		observationPort: observationPort ?? (observationServerUrl !== undefined ? 8082 : undefined),
		controlEnabled,
		controlPort: controlPort ?? 8083,
		backend,
		backendExecutable,
		backendModel,
	}
}