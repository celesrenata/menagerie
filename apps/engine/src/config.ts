export interface EngineConfig {
	extensionPath: string
	workspacePath: string
	storageDir?: string
	socketPath: string
	statusPort: number
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
	const socketPath = env.ROO_CODE_IPC_SOCKET_PATH
	if (!socketPath) throw new Error("ROO_CODE_IPC_SOCKET_PATH is required")
	const extensionPath = env.ENGINE_EXTENSION_PATH
	if (!extensionPath) throw new Error("ENGINE_EXTENSION_PATH is required (directory containing extension.js)")

	const port = Number(env.ENGINE_STATUS_PORT ?? "8081")
	if (!Number.isInteger(port) || port < 0 || port > 65535)
		throw new Error(`Invalid ENGINE_STATUS_PORT: ${env.ENGINE_STATUS_PORT}`)

	return {
		extensionPath,
		workspacePath: env.ENGINE_WORKSPACE ?? process.cwd(),
		storageDir: env.ENGINE_STORAGE_DIR,
		socketPath,
		statusPort: port,
	}
}
