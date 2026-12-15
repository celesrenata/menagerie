/**
 * @menagerie/opencode-events — OpenCode event normalization + execution backend
 * for Menagerie.
 *
 * Phase 1 (three-plane ADR §9 phase 1): normalize OpenCode's raw event stream
 * into Menagerie's task lifecycle, correlate sessions to tasks, and track
 * completion with the ADR §5 gate (never infer completion from the last
 * assistant message).
 *
 * Phase 2 (ADR §4/§9 phase 2): the backend-neutral `AgentExecutionBackend`
 * contract and its OpenCode HTTP implementation — one session per task
 * attempt, create/prompt/cancel/status/events/dispose.
 *
 * Zero runtime dependencies: plain TypeScript over the wire format verified
 * against OpenCode source and live servers (Operation EXODUS Phase II).
 */

export * from "./events.js"
export * from "./normalize.js"
export * from "./correlation.js"
export * from "./sse-client.js"
export * from "./policy.js"
export * from "./backend.js"
export * from "./opencode-backend.js"
export * from "./managed-backend.js"
export * from "./registry.js"
export * from "./opencode-api-handler.js"
