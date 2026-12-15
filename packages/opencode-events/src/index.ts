/**
 * @menagerie/opencode-events — OpenCode event normalization for Menagerie.
 *
 * Read-only Phase 1 surface (three-plane ADR §9 phase 1): normalize OpenCode's
 * raw event stream into Menagerie's task lifecycle, correlate sessions to
 * tasks, and track completion with the ADR §5 gate (never infer completion
 * from the last assistant message).
 *
 * Zero runtime dependencies: plain TypeScript over the wire format verified
 * against OpenCode source and live servers (Operation EXODUS Phase II).
 */

export * from "./events.js"
export * from "./normalize.js"
export * from "./correlation.js"
export * from "./sse-client.js"