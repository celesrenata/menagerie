import http from "node:http"
import type { StatusTracker } from "./status-tracker.js"

/** Serves GET /status (and /healthz) for the codehub keep-alive probe. */
export function createStatusServer(tracker: StatusTracker): http.Server {
	return http.createServer((req, res) => {
		const url = req.url?.split("?")[0]
		if (req.method === "GET" && url === "/status") {
			res.writeHead(200, { "content-type": "application/json" })
			res.end(JSON.stringify(tracker.snapshot()))
			return
		}
		if (req.method === "GET" && url === "/healthz") {
			res.writeHead(200, { "content-type": "text/plain" })
			res.end("ok")
			return
		}
		res.writeHead(404)
		res.end()
	})
}
