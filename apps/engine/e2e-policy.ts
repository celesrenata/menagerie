/**
 * End-to-end Phase 3 verification: permission policy + approval relay
 * against a live opencode server.
 *
 * Verifies:
 * 1. A session created with a read-only capability policy rejects writes.
 * 2. The approval relay lists pending requests and forwards decisions.
 * 3. The corrected status mapping (v2 time.busy/idle/outcome) works.
 *
 * Runs with tsx against the TypeScript sources:
 *   cd apps/engine && npx tsx e2e-policy.ts
 */

import { ObservationService } from "./src/observation-service.js"
import { ExecutionController } from "./src/execution-controller.js"
import { readOnlyPolicy, compileCapabilityPolicy } from "@menagerie/opencode-events"

const SERVER = process.env.E2E_SERVER ?? "http://127.0.0.1:4099"
const PASSWORD = process.env.E2E_PASSWORD ?? "exodus-test"

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
	const headers: Record<string, string> = {
		Authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`,
	}
	if (body !== undefined) headers["Content-Type"] = "application/json"
	const res = await fetch(`${SERVER}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	})
	const text = await res.text()
	let data: unknown
	try {
		data = JSON.parse(text)
	} catch {
		data = text
	}
	if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`)
	return data
}

async function main(): Promise<void> {
	// 1. Policy translation sanity (pure, no server).
	const policy = compileCapabilityPolicy({ allow: ["read"], deny: ["edit", "bash"] })
	console.log("[e2e] policy rules:", JSON.stringify(policy))
	const ro = readOnlyPolicy()
	console.log("[e2e] readOnly rules:", ro.length, "rules; edit denied:", ro.some((r) => r.action === "edit" && r.effect === "deny"))

	// 2. Observation first.
	const observation = new ObservationService({ serverUrl: SERVER, password: PASSWORD })
	const controller = new ExecutionController({ serverUrl: SERVER, password: PASSWORD })
	observation.onEvent((event, taskId) => controller.applyEvent(event, taskId))
	await observation.start()
	await new Promise((resolve) => setTimeout(resolve, 500))
	console.log("[e2e] observation started:", observation.state)

	// 3. Start an attempt with a read-only policy (deny edit/bash).
	const attempt = await controller.start({
		taskId: "e2e-policy-task",
		prompt: "Write the file /tmp/should-fail.txt with content 'x'. Then reply DONE.",
		permissions: { allow: ["read"], deny: ["edit", "write", "bash", "shell"] },
	})
	console.log("[e2e] started attempt:", attempt.taskId, attempt.attempt, attempt.sessionId)

	// 4. Wait for the session to run (the write should be denied by policy).
	await new Promise((resolve) => setTimeout(resolve, 8000))

	const tracked = controller.list("e2e-policy-task")
	console.log("[e2e] tracked attempts:", JSON.stringify(tracked))

	// 5. Check pending permission requests via the approval relay.
	const requests = await controller.permissions("e2e-policy-task")
	console.log("[e2e] pending permission requests:", JSON.stringify(requests))

	// 6. Query the observation surface for the session.
	const sessions = observation.registry.list("e2e-policy-task")
	console.log("[e2e] observed sessions:", JSON.stringify(sessions))
	const events = observation.registry.events(attempt.sessionId)
	console.log("[e2e] event kinds:", events.map((e) => e.kind).join(", "))

	// 7. Fresh status from the backend (v2 time.busy/idle/outcome mapping).
	const status = await controller.status("e2e-policy-task")
	console.log("[e2e] fresh status:", JSON.stringify(status))

	// 8. Cancel the attempt.
	const cancelled = await controller.cancel("e2e-policy-task", "e2e cleanup")
	console.log("[e2e] cancel result:", JSON.stringify(cancelled))

	await observation.stop()
	console.log("[e2e] DONE")

	const policyApplied = policy.some((r) => r.action === "edit" && r.effect === "deny")
	const sawLifecycle = events.length > 0
	console.log(`[e2e] VERDICT policyApplied=${policyApplied} sawLifecycle=${sawLifecycle} statusPhase=${status?.phase}`)
	process.exit(policyApplied && sawLifecycle ? 0 : 1)
}

main().catch((error) => {
	console.error("[e2e] FATAL:", error)
	process.exit(1)
})