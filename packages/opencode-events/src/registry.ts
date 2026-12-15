/**
 * Menagerie OpenCode events — backend registry & capability discovery
 * (Operation EXODUS Phase 5, three-plane ADR §9 phase 5).
 *
 * The control plane should not care which execution runtime backs a task.
 * The registry maps a backend name to a factory that produces an
 * `AgentExecutionBackend`, and capability discovery reports what a backend
 * actually supports so the control plane can make informed decisions
 * (e.g. "does this backend support the approval relay?").
 *
 * Registered backends:
 * - `opencode-http` — connects to an externally-managed `opencode serve`
 *   (the default; used by the sidecar when a shared server is available).
 * - `opencode-managed` — the backend owns the server process lifecycle
 *   (spawns `opencode serve`, waits for readiness, tears it down on stop).
 *
 * Future backends (CLI, direct provider) register here without touching the
 * control plane — that is the point of the backend-neutral contract.
 */

import { OpenCodeExecutionBackend, type AgentExecutionBackend } from "./index.js"
import { OpenCodeManagedBackend } from "./managed-backend.js"

/** What a backend can do, reported by capability discovery. */
export interface BackendCapabilities {
	/** Backend identifier (e.g. `opencode-http`). */
	readonly name: string
	/** Whether the backend can start/cancel executions. */
	readonly execution: boolean
	/** Whether the backend supports streaming events. */
	readonly events: boolean
	/** Whether the backend supports the approval relay (permissions/reply). */
	readonly approvalRelay: boolean
	/** Whether the backend manages its own server lifecycle. */
	readonly managedServer: boolean
	/** Free-form notes (e.g. required config). */
	readonly notes?: readonly string[]
}

/** A backend factory: build a backend from options. */
export type BackendFactory = (options: Record<string, unknown>) => AgentExecutionBackend

/** Describes a registered backend: factory + capability report. */
export interface BackendDescriptor {
	readonly name: string
	readonly create: BackendFactory
	readonly capabilities: BackendCapabilities
}

const DESCRIPTORS: ReadonlyMap<string, BackendDescriptor> = new Map([
	[
		"opencode-http",
		{
			name: "opencode-http",
			create: (options) =>
				new OpenCodeExecutionBackend({
					serverUrl: String(options["serverUrl"] ?? ""),
					password: options["password"] === undefined ? undefined : String(options["password"]),
				}),
			capabilities: {
				name: "opencode-http",
				execution: true,
				events: true,
				approvalRelay: true,
				managedServer: false,
				notes: ["Requires an externally-managed `opencode serve` (serverUrl)."],
			},
		},
	],
	[
		"opencode-managed",
		{
			name: "opencode-managed",
			create: (options) => {
				const managed = new OpenCodeManagedBackend({
					executable: options["executable"] === undefined ? undefined : String(options["executable"]),
					host: options["host"] === undefined ? undefined : String(options["host"]),
					port: options["port"] === undefined ? undefined : Number(options["port"]),
					password: options["password"] === undefined ? undefined : String(options["password"]),
					cwd: options["cwd"] === undefined ? undefined : String(options["cwd"]),
				})
				// Expose start/stop through a side channel so the registry's
				// synchronous factory signature still works.
				;(managed as AgentExecutionBackend & { start(): Promise<string>; stop(): Promise<void> }).start?.()
				return managed
			},
			capabilities: {
				name: "opencode-managed",
				execution: true,
				events: true,
				approvalRelay: true,
				managedServer: true,
				notes: ["Owns the `opencode serve` process lifecycle.", "Requires the opencode executable on PATH or via `executable`."],
			},
		},
	],
])

/** Lists the names of all registered backends. */
export function listBackends(): readonly string[] {
	return [...DESCRIPTORS.keys()]
}

/** Reports the capabilities of one registered backend. */
export function capabilities(name: string): BackendCapabilities | undefined {
	return DESCRIPTORS.get(name)?.capabilities
}

/** Reports the capabilities of every registered backend. */
export function allCapabilities(): readonly BackendCapabilities[] {
	return [...DESCRIPTORS.values()].map((descriptor) => descriptor.capabilities)
}

/** Creates a backend by name. Throws for an unknown name. */
export function createBackend(name: string, options: Record<string, unknown> = {}): AgentExecutionBackend {
	const descriptor = DESCRIPTORS.get(name)
	if (descriptor === undefined) {
		throw new Error(`Unknown backend "${name}". Registered: ${listBackends().join(", ")}`)
	}
	return descriptor.create(options)
}