/**
 * Menagerie engine — execution control server (Operation EXODUS Phase 2).
 *
 * The controlled-execution HTTP surface. Unlike the read-only observation
 * server (:8082), this endpoint mutates: it starts and cancels task
 * attempts through the `ExecutionController`. It is bound only when
 * ENGINE_CONTROL_ENABLED is set, and is intended for the trusted control
 * plane (sidecar-internal or operator tooling), not for public exposure.
 *
 * Endpoints (port from ENGINE_CONTROL_PORT, default 8083):
 * - POST /executions — start an attempt: { taskId, prompt, projectPath?, agent?, model?, permissions? }
 * - GET  /executions — list attempts (optionally ?taskId=)
 * - POST /executions/:taskId/cancel — cancel latest attempt: { reason }
 * - GET  /executions/:taskId/permissions — pending permission requests
 * - POST /executions/:taskId/permissions/:requestId/reply — approval relay
 * - POST /reconcile — reconcile in-flight attempts against the live server
 * - GET  /tasks — durable task list (Phase 4)
 * - GET  /healthz — liveness
 */

import http from "node:http"
import type { ExecutionController } from "./execution-controller.js"
import type { Reconciler } from "./reconciler.js"
import type { TaskStore } from "./task-store.js"

/** Options for the control server. */
export interface ControlServerOptions {
	readonly controller: ExecutionController
	readonly port?: number
	/** Reconciler for crash recovery endpoints (Phase 4). */
	readonly reconciler?: Reconciler
	/** Durable task store for the /tasks endpoint (Phase 4). */
	readonly store?: TaskStore
}

/** The validated start-attempt input shape. */
interface StartInputShape {
	readonly taskId: string
	readonly prompt: string
	readonly projectPath?: string
	readonly agent?: string
	readonly model?: string
	readonly permissions?: { readonly deny?: string[]; readonly ask?: string[]; readonly allow?: string[] }
}

/** Creates the execution control HTTP server. */
export function createControlServer(options: ControlServerOptions): http.Server {
	const { controller, reconciler, store } = options
	return http.createServer((req, res) => {
		const url = req.url?.split("?")[0]
		const query = new URL(req.url ?? "/", "http://localhost").searchParams

		if (req.method === "GET" && url === "/healthz") {
			res.writeHead(200, { "content-type": "text/plain" })
			res.end("ok")
			return
		}

		// Phase 4: durable task list.
		if (req.method === "GET" && url === "/tasks" && store !== undefined) {
			const tasks = store.listTasks()
			res.writeHead(200, { "content-type": "application/json" })
			res.end(JSON.stringify({ tasks }))
			return
		}

		// Phase 4: crash recovery — reconcile in-flight attempts against the
		// live server.
		if (req.method === "POST" && url === "/reconcile" && reconciler !== undefined) {
			void reconciler
				.reconcileAll()
				.then((results) => {
					res.writeHead(200, { "content-type": "application/json" })
					res.end(JSON.stringify({ results }))
				})
				.catch((error: unknown) => {
					res.writeHead(500, { "content-type": "application/json" })
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
				})
			return
		}

		if (req.method === "GET" && url === "/executions") {
			const taskId = query.get("taskId") ?? undefined
			const attempts = controller.list(taskId)
			res.writeHead(200, { "content-type": "application/json" })
			res.end(JSON.stringify({ attempts }))
			return
		}

		if (req.method === "POST" && url === "/executions") {
			void readJson(req)
				.then(async (body) => {
					const parsed = parseStartBody(body)
					if (parsed.error !== undefined || parsed.input === undefined) {
						res.writeHead(400, { "content-type": "application/json" })
						res.end(JSON.stringify({ error: parsed.error ?? "invalid request" }))
						return
					}
					const attempt = await controller.start(parsed.input)
					res.writeHead(201, { "content-type": "application/json" })
					res.end(JSON.stringify({ attempt }))
				})
				.catch((error: unknown) => {
					res.writeHead(500, { "content-type": "application/json" })
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
				})
			return
		}

		const cancelMatch = url?.match(/^\/executions\/([^/]+)\/cancel$/)
		if (req.method === "POST" && cancelMatch?.[1] !== undefined) {
			const taskId = decodeURIComponent(cancelMatch[1])
			void readJson(req)
				.then(async (body) => {
					const reason = typeof body["reason"] === "string" ? body["reason"] : "cancelled by control server"
					const attempt = await controller.cancel(taskId, reason)
					if (attempt === undefined) {
						res.writeHead(404, { "content-type": "application/json" })
						res.end(JSON.stringify({ error: `no attempt for task ${taskId}` }))
						return
					}
					res.writeHead(200, { "content-type": "application/json" })
					res.end(JSON.stringify({ attempt }))
				})
				.catch((error: unknown) => {
					res.writeHead(500, { "content-type": "application/json" })
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
				})
			return
		}

		// Phase 3 approval relay: list pending permission requests for an attempt.
		const permissionsMatch = url?.match(/^\/executions\/([^/]+)\/permissions$/)
		if (req.method === "GET" && permissionsMatch?.[1] !== undefined) {
			const taskId = decodeURIComponent(permissionsMatch[1])
			const attemptParam = query.get("attempt")
			const attempt = attemptParam !== null && /^\d+$/.test(attemptParam) ? Number(attemptParam) : undefined
			void controller
				.permissions(taskId, attempt)
				.then((requests) => {
					res.writeHead(200, { "content-type": "application/json" })
					res.end(JSON.stringify({ requests }))
				})
				.catch((error: unknown) => {
					res.writeHead(500, { "content-type": "application/json" })
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
				})
			return
		}

		// Phase 3 approval relay: forward an approval decision.
		const replyMatch = url?.match(/^\/executions\/([^/]+)\/permissions\/([^/]+)\/reply$/)
		if (req.method === "POST" && replyMatch?.[1] !== undefined && replyMatch?.[2] !== undefined) {
			const taskId = decodeURIComponent(replyMatch[1])
			const requestId = decodeURIComponent(replyMatch[2])
			void readJson(req)
				.then(async (body) => {
					const decision = body["decision"]
					if (decision !== "once" && decision !== "always" && decision !== "reject") {
						res.writeHead(400, { "content-type": "application/json" })
						res.end(JSON.stringify({ error: "decision must be one of: once, always, reject" }))
						return
					}
					await controller.reply(taskId, requestId, decision)
					res.writeHead(200, { "content-type": "application/json" })
					res.end(JSON.stringify({ ok: true, taskId, requestId, decision }))
				})
				.catch((error: unknown) => {
					const status = error instanceof Error && /no attempt/.test(error.message) ? 404 : 500
					res.writeHead(status, { "content-type": "application/json" })
					res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
				})
			return
		}

		res.writeHead(404)
		res.end()
	})
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		req.on("data", (chunk: Buffer) => chunks.push(chunk))
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf-8")
			if (text.trim().length === 0) {
				resolve({})
				return
			}
			try {
				resolve(JSON.parse(text) as Record<string, unknown>)
			} catch {
				reject(new Error("invalid JSON body"))
			}
		})
		req.on("error", reject)
	})
}

function parseStartBody(body: Record<string, unknown>): { input?: StartInputShape; error?: string } {
	const taskId = body["taskId"]
	const prompt = body["prompt"]
	if (typeof taskId !== "string" || taskId.length === 0) return { error: "taskId is required" }
	if (typeof prompt !== "string" || prompt.length === 0) return { error: "prompt is required" }
	const input: StartInputShape = {
		taskId,
		prompt,
		...(typeof body["projectPath"] === "string" ? { projectPath: body["projectPath"] } : {}),
		...(typeof body["agent"] === "string" ? { agent: body["agent"] } : {}),
		...(typeof body["model"] === "string" ? { model: body["model"] } : {}),
		...(isPermissions(body["permissions"]) ? { permissions: body["permissions"] } : {}),
	}
	return { input }
}

function isPermissions(value: unknown): value is StartInputShape["permissions"] {
	if (typeof value !== "object" || value === null) return false
	const record = value as Record<string, unknown>
	return (
		isStringArray(record["deny"]) || isStringArray(record["ask"]) || isStringArray(record["allow"]) ||
		Object.keys(record).length === 0
	)
}

function isStringArray(value: unknown): boolean {
	return Array.isArray(value) && value.every((item) => typeof item === "string")
}