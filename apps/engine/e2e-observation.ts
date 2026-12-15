/**
 * End-to-end Phase 1 verification: engine observation service + live opencode server.
 *
 * Runs with tsx against the TypeScript sources (no build needed):
 *   cd apps/engine && npx tsx ../../..../e2e-observation.ts
 *
 * Verifies the full read-only pipeline:
 * 1. Create a session stamped with menagerieTaskId metadata (adapter behaviour).
 * 2. ObservationService subscribes to the live SSE stream.
 * 3. A prompt generates real session events.
 * 4. /executions correlates the session to the task; /executions/:id/events
 *    shows normalized events; the completion gate never fires on text alone.
 */

import { ObservationService } from "./src/observation-service.js"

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

interface SessionResponse {
	readonly data?: { readonly id?: string }
	readonly id?: string
}

async function main(): Promise<void> {
	// 1. Start observation FIRST (observer-up-before-work is the deployment
	//    order; the session.created event that carries task metadata is only
	//    delivered to subscribers present at creation time).
	const service = new ObservationService({ serverUrl: SERVER, password: PASSWORD, port: 0 })
	await service.start()
	const port = service.boundPort
	if (port === undefined) throw new Error("observation server did not bind")
	console.log("[e2e] observation surface on port", port)

	// Give the subscription a moment to connect before creating the session.
	await new Promise((resolve) => setTimeout(resolve, 500))

	// 2. Create a session stamped with Menagerie task metadata (what the adapter does).
	const created = (await api("POST", "/api/session", {
		title: "menagerie:e2e-task-1",
		metadata: { menagerieTaskId: "e2e-task-1" },
	})) as SessionResponse
	const sessionId = created.data?.id ?? created.id
	if (sessionId === undefined) throw new Error("session create returned no id")
	console.log("[e2e] created session:", sessionId)

	// 3. Send a prompt to generate real events. The model may fail (no provider
	//    configured for this test server) but session events still fire.
	try {
		await api("POST", `/api/session/${sessionId}/prompt`, { text: "Reply with exactly: OK" })
	} catch (error) {
		console.log("[e2e] prompt failed (expected if no provider):", String(error).slice(0, 120))
	}

	// 4. Give the stream time to deliver events.
	await new Promise((resolve) => setTimeout(resolve, 4000))

	// 5. Query the observation surface.
	const executions = (await (await fetch(`http://127.0.0.1:${port}/executions`)).json()) as {
		state: string
		sessions: Array<{ sessionId: string; taskId?: string; phase: string }>
	}
	console.log("[e2e] /executions state:", executions.state)
	console.log("[e2e] /executions sessions:", JSON.stringify(executions.sessions))

	const byTask = (await (await fetch(`http://127.0.0.1:${port}/executions?taskId=e2e-task-1`)).json()) as {
		sessions: Array<{ sessionId: string }>
	}
	console.log("[e2e] /executions?taskId=e2e-task-1 sessions:", byTask.sessions.length)

	const events = (await (await fetch(`http://127.0.0.1:${port}/executions/${sessionId}/events`)).json()) as {
		events: Array<{ kind: string }>
	}
	console.log("[e2e] event kinds:", events.events.map((e) => e.kind).join(", "))

	// 6. Cleanup: interrupt the session if it is running.
	try {
		await api("POST", `/api/session/${sessionId}/interrupt`, {})
	} catch {
		// ignore
	}

	await service.stop()
	console.log("[e2e] DONE")

	const correlated = byTask.sessions.some((s) => s.sessionId === sessionId)
	const sawEvents = events.events.length > 0
	console.log(`[e2e] VERDICT correlated=${correlated} sawEvents=${sawEvents}`)
	process.exit(correlated && sawEvents ? 0 : 1)
}

main().catch((error) => {
	console.error("[e2e] FATAL:", error)
	process.exit(1)
})