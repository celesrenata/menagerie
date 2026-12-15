/**
 * Menagerie OpenCode plugin — RPC bridge (Operation EXODUS Phase 6,
 * three-plane ADR §9 phase 6).
 *
 * The bridge is the in-OpenCode half of Menagerie's control plane: it exposes
 * the Menagerie orchestration surface (task status, handoff artifacts,
 * capacity) to the OpenCode host over the plugin RPC mechanism, so the host
 * (or another plugin) can call Menagerie without going through the tool
 * surface. This is the "RPC inside OpenCode" piece of ADR §9 phase 6.
 *
 * The bridge is transport-agnostic: it wraps a `RpcBridgeTarget` (typically
 * backed by the same RuntimeAdapter the tools use) and exposes a small,
 * stable method set. The host wires it via `ctx.rpc` when available.
 */

import type { RuntimeAdapter, WorkerStatus, WorkerCapacity } from "./runtime-adapter.js"
import { HandoffStore, type HandoffArtifact, type CreateHandoffInput } from "./handoff.js"

/** The methods the RPC bridge exposes to the OpenCode host. */
export interface RpcBridgeMethods {
	/** Report worker status (optionally filtered by batch/task). */
	status(query: { readonly batchId?: string; readonly taskId?: string }): Promise<ReadonlyArray<WorkerStatus>>
	/** List handoff artifacts (optionally filtered by task). */
	handoffs(taskId?: string): Promise<ReadonlyArray<HandoffArtifact>>
	/** Report route capacity. */
	capacity(route?: string): Promise<ReadonlyArray<WorkerCapacity>>
	/** Create a handoff artifact from a worker report. */
	recordHandoff(input: CreateHandoffInput): Promise<HandoffArtifact>
}

/** The target the bridge delegates to (runtime adapter + handoff store). */
export interface RpcBridgeTarget {
	readonly adapter: RuntimeAdapter
	readonly handoffs: HandoffStore
}

/** Creates the RPC bridge method set from a target. */
export function createRpcBridge(target: RpcBridgeTarget): RpcBridgeMethods {
	return {
		async status(query) {
			return target.adapter.status(query)
		},
		async handoffs(taskId) {
			return target.handoffs.list(taskId)
		},
		async capacity(route) {
			return target.adapter.capacity(route)
		},
		async recordHandoff(input) {
			return target.handoffs.create(input)
		},
	}
}

/** The RPC method names the bridge registers (for host wiring). */
export const RPC_METHODS = ["status", "handoffs", "capacity", "recordHandoff"] as const

export type RpcMethodName = (typeof RPC_METHODS)[number]