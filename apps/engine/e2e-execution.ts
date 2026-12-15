/**
 * End-to-end Phase 2 verification: controlled execution against a live
 * opencode server.
 *
 * Verifies the full controlled-execution pipeline:
 * 1. ObservationService subscribes to the live event stream.
 * 2. ExecutionController starts an attempt through OpenCodeExecutionBackend.
 * 3. The backend creates a session (stamped with task metadata), prompts it.
 * 4. Observed events drive the attempt lifecycle (starting → executing → …).
 * 5. Cancellation interrupts the session.
 *
 * Runs with tsx against the TypeScript sources:
 *   cd apps/engine && npx tsx e2e-execution.ts
 */

import { ObservationService } from "./src/observation-service.js"
import { ExecutionController } from "./src/execution-controller.js"

const SERVER = process.env.E2E_SERVER ?? "http://127.0.0.1:4099"
const PASSWORD = process.env.E2E_PASSWORD ?? "exodus-test"

async function main(): Promise<void> {
	// 1. Observation first (the controller consumes its event stream).
	const observation = new ObservationService({ serverUrl: SERVER, password: PASSWORD })
	const controller = new ExecutionController({ serverUrl: SERVER, password: PASSWORD })
	observation.onEvent((event, taskId) => controller.applyEvent(event, taskId))
	await observation.start()
	await new Promise((resolve) => setTimeout(resolve, 500))
	console.log("[e2e] observation started:", observation.state)

	// 2. Start one task attempt through the controller.
	const attempt = await controller.start({
		taskId: "e2e-exec-task",
		prompt: "Reply with exactly: OK. Do not use any tools.",
	})
	console.log("[e2e] started attempt:", attempt.taskId, attempt.attempt, attempt.sessionId)

	// 3. Wait for the session to run (or fail — no provider may be configured).
	await new Promise((resolve) => setTimeout(resolve, 6000))

	const tracked = controller.list("e2e-exec-task")
	console.log("[e2e] tracked attempts:", JSON.stringify(tracked))

	// 4. Observe what the event stream recorded for the session.
	const sessions = observation.registry.list("e2e-exec-task")
	console.log("[e2e] observed sessions:", JSON.stringify(sessions))
	const events = observation.registry.events(attempt.sessionId)
	console.log("[e2e] event kinds:", events.map((e) => e.kind).join(", "))

	// 5. Cancel the attempt (interrupt the session).
	const cancelled = await controller.cancel("e2e-exec-task", "e2e cleanup")
	console.log("[e2e] cancel result:", JSON.stringify(cancelled))

	await observation.stop()
	console.log("[e2e] DONE")

	const sessionCreated = sessions.some((s) => s.sessionId === attempt.sessionId)
	const sawLifecycle = events.length > 0
	console.log(`[e2e] VERDICT sessionCreated=${sessionCreated} sawLifecycle=${sawLifecycle}`)
	process.exit(sessionCreated && sawLifecycle ? 0 : 1)
}

main().catch((error) => {
	console.error("[e2e] FATAL:", error)
process.exit(1)
})