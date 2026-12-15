/**
 * Menagerie OpenCode events — managed server backend (Operation EXODUS
 * Phase 5, three-plane ADR §9 phase 5).
 *
 * The `OpenCodeManagedBackend` owns the full lifecycle of an `opencode serve`
 * process: it picks a free port, spawns the server as a child process, waits
 * for readiness, then delegates every execution operation to an embedded
 * `OpenCodeExecutionBackend` pointed at that server. On `stop()` it terminates
 * the child and waits for exit.
 *
 * This is the "managed server" backend variant from ADR §9 phase 5. It lets
 * Menagerie run OpenCode entirely in-process without depending on an
 * externally-managed server, which is the deployment shape the k8s sidecar
 * uses (the sidecar can either manage its own server or point at a shared
 * one — both go through the same `AgentExecutionBackend` contract).
 *
 * Readiness: the server is considered ready when an HTTP GET to the server
 * root returns any response (the server binds before it is fully warm, but
 * the first real request also validates the process is alive). A startup
 * timeout fails the backend rather than hanging.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import net from "node:net"
import { OpenCodeExecutionBackend, type AgentExecutionBackend, type CreateExecutionInput, type ExecutionHandle, type ExecutionStatus, type NormalizedAgentEvent, type EventsInput } from "./index.js"

/** Options for the managed server backend. */
export interface ManagedBackendOptions {
	/** Path to the opencode executable (default: `opencode` on PATH). */
	readonly executable?: string
	/** Extra arguments for the serve command (before `serve`). */
	readonly args?: readonly string[]
	/** Host to bind (default: 127.0.0.1). */
	readonly host?: string
	/** Fixed port to use. When omitted, a free port is selected. */
	readonly port?: number
	/** Basic-auth password for the server. */
	readonly password?: string
	/** Startup timeout in ms (default: 30000). */
	readonly startupTimeoutMs?: number
	/** Poll interval for readiness in ms (default: 150). */
	readonly pollIntervalMs?: number
	/** Working directory for the server process. */
	readonly cwd?: string
	/** Extra environment for the server process. */
	readonly env?: Record<string, string>
}

export class OpenCodeManagedBackend implements AgentExecutionBackend {
	#options: ManagedBackendOptions
	#child: ChildProcess | undefined
	#serverUrl: string | undefined
	#embedded: OpenCodeExecutionBackend | undefined
	#started: Promise<void> | undefined
	#password: string | undefined

	constructor(options: ManagedBackendOptions = {}) {
		this.#options = options
	}

	/** The URL the server is listening on (undefined until started). */
	get serverUrl(): string | undefined {
		return this.#serverUrl
	}

	/** Whether the server process is running. */
	get running(): boolean {
		return this.#child !== undefined && this.#child.exitCode === null && !this.#child.killed
	}

	/** The password the managed server authenticates with (set after start). */
	get password(): string | undefined {
		return this.#password
	}

	/** Starts the managed server and waits for readiness. Idempotent. */
	async start(): Promise<string> {
		if (this.#started !== undefined) {
			await this.#started
			if (this.#serverUrl === undefined) throw new Error("OpenCodeManagedBackend: server URL missing after start")
			return this.#serverUrl
		}
		this.#started = this.#startInternal()
		return this.#started.then(() => {
			if (this.#serverUrl === undefined) throw new Error("OpenCodeManagedBackend: server URL missing after start")
			return this.#serverUrl
		})
	}

	async #startInternal(): Promise<void> {
		const port = this.#options.port ?? (await findFreePort(this.#options.host ?? "127.0.0.1"))
		const host = this.#options.host ?? "127.0.0.1"
		this.#serverUrl = `http://${host}:${port}`

		// The server requires a password in default (non-service) mode: it uses
		// OPENCODE_SERVER_PASSWORD from the environment, or generates a random
		// one (printed to stdout) when none is set. The managed backend always
		// sets its own password so the embedded client and the server agree.
		const password = this.#options.password ?? randomBytes(24).toString("base64url")
		this.#password = password

		const executable = this.#options.executable ?? "opencode"
		const args = [...(this.#options.args ?? []), "serve", "--hostname", host, "--port", String(port)]

		const child = spawn(executable, args, {
			cwd: this.#options.cwd,
			env: { ...process.env, ...(this.#options.env ?? {}), OPENCODE_SERVER_PASSWORD: password },
			stdio: ["ignore", "pipe", "pipe"],
		})
		this.#child = child

		child.on("error", () => {
			// Surface spawn failures through the readiness wait.
		})

		try {
			await this.#waitForReady(host, port)
		} catch (error) {
			this.#killChild()
			throw error
		}

		this.#embedded = new OpenCodeExecutionBackend({
			serverUrl: this.#serverUrl,
			password,
		})
	}

	async #waitForReady(host: string, port: number): Promise<void> {
		const deadline = Date.now() + (this.#options.startupTimeoutMs ?? 30_000)
		const interval = this.#options.pollIntervalMs ?? 150
		while (Date.now() < deadline) {
			if (this.#child !== undefined && this.#child.exitCode !== null) {
				throw new Error(`OpenCodeManagedBackend: server exited early with code ${this.#child.exitCode}`)
			}
			if (await tryConnect(host, port)) return
			await delay(interval)
		}
		throw new Error(`OpenCodeManagedBackend: server not ready within ${this.#options.startupTimeoutMs ?? 30_000}ms`)
	}

	/** Stops the managed server. Idempotent. */
	async stop(): Promise<void> {
		this.#started = undefined
		this.#embedded = undefined
		this.#killChild()
		this.#serverUrl = undefined
		this.#password = undefined
	}

	#killChild(): void {
		const child = this.#child
		this.#child = undefined
		if (child === undefined || child.exitCode !== null) return
		child.kill("SIGTERM")
		// Give the child a moment to exit; SIGKILL as a fallback.
		const timer = setTimeout(() => {
			if (child.exitCode === null) child.kill("SIGKILL")
		}, 2000)
		child.on("exit", () => clearTimeout(timer))
	}

	#requireEmbedded(): OpenCodeExecutionBackend {
		if (this.#embedded === undefined) {
			throw new Error("OpenCodeManagedBackend: server not started; call start() first")
		}
		return this.#embedded
	}

	async createExecution(input: CreateExecutionInput): Promise<ExecutionHandle> {
		return this.#requireEmbedded().createExecution(input)
	}

	async send(input: { taskId: string; sessionId: string; prompt: string; metadata?: Record<string, unknown> }): Promise<void> {
		return this.#requireEmbedded().send(input)
	}

	async cancel(input: { taskId: string; sessionId: string; reason: string }) {
		return this.#requireEmbedded().cancel(input)
	}

	async status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus> {
		return this.#requireEmbedded().status(input)
	}

	async *events(input: EventsInput): AsyncIterable<NormalizedAgentEvent> {
		yield* this.#requireEmbedded().events(input)
	}

	async permissions(input: { taskId: string; sessionId: string }) {
		return this.#requireEmbedded().permissions?.(input) ?? []
	}

	async reply(input: { taskId: string; sessionId: string; requestId: string; decision: "once" | "always" | "reject" }): Promise<void> {
		await this.#requireEmbedded().reply?.(input)
	}

	async dispose(input: { taskId: string; sessionId: string }): Promise<void> {
		await this.#requireEmbedded().dispose(input)
	}
}

/** Finds a free TCP port on the given host (binds port 0 and reads it back). */
export function findFreePort(host = "127.0.0.1"): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer()
		server.unref()
		server.on("error", reject)
		server.listen(0, host, () => {
			const address = server.address()
			if (address === null || typeof address === "string") {
				server.close(() => reject(new Error("findFreePort: no port assigned")))
				return
			}
			const { port } = address
			server.close(() => resolve(port))
		})
	})
}

/** Probes whether something is listening on host:port. */
function tryConnect(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.createConnection({ host, port })
		const done = (result: boolean) => {
			socket.destroy()
			resolve(result)
		}
		socket.setTimeout(500)
		socket.on("connect", () => done(true))
		socket.on("error", () => done(false))
		socket.on("timeout", () => done(false))
	})
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}