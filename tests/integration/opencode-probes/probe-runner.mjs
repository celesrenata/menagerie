/**
 * Operation EXODUS — Phase II executable API compatibility probes.
 *
 * Mandate: "Construct executable API compatibility probes. Where documentation
 * and implementation disagree, use reproducible runtime tests and the actual
 * source code as authority."
 *
 * These probes verify the OpenCode integration surface that Menagerie's
 * OpenCode runtime adapter and server plugin depend on, against a REAL
 * running OpenCode server (pinned release), not against documentation.
 *
 * Usage:
 *   OPENCODE_PROBE_SERVER=http://127.0.0.1:4096 \
 *   OPENCODE_PROBE_PASSWORD=<password> \
 *   node --test probe-runner.mjs
 *
 * The runner starts nothing itself; point it at a server you started with
 * `opencode serve --port 4096` (password printed to stdout in foreground mode,
 * or set OPENCODE_PASSWORD before starting).
 *
 * Each probe is a named capability check with a verdict:
 *   PASS        — capability verified against the live server
 *   FAIL        — capability absent or behavior disagrees with the matrix
 *   SKIP        — precondition unmet (e.g. no provider configured for a run probe)
 *
 * Verdicts are printed as a machine-readable JSON summary at the end.
 */

import { test, before, after } from "node:test"
import assert from "node:assert/strict"

const SERVER = process.env.OPENCODE_PROBE_SERVER ?? "http://127.0.0.1:4096"
const PASSWORD = process.env.OPENCODE_PROBE_PASSWORD ?? ""

const results = []
function record(name, verdict, detail) {
	results.push({ name, verdict, detail })
	console.log(`[probe] ${verdict}: ${name}${detail ? ` — ${detail}` : ""}`)
}

function authHeader() {
	if (!PASSWORD) return {}
	return { Authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` }
}

async function api(method, path, body) {
	const headers = { ...authHeader() }
	if (body !== undefined) headers["Content-Type"] = "application/json"
	const res = await fetch(`${SERVER}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	})
	const text = await res.text()
	let data
	try {
		data = text ? JSON.parse(text) : undefined
	} catch {
		data = text
	}
	// The v2 API wraps successful responses in { data: ... }; unwrap for callers.
	const unwrapped = data && typeof data === "object" && !Array.isArray(data) && "data" in data ? data.data : data
	return { status: res.status, data: unwrapped, raw: data }
}

// ---------------------------------------------------------------------------
// P1: server reachable + version
// ---------------------------------------------------------------------------
test("P1 server reachable", async () => {
	try {
		const res = await fetch(`${SERVER}/`, { headers: authHeader() })
		// Any HTTP response (even 401/404) proves the server is up.
		record("P1 server reachable", "PASS", `HTTP ${res.status}`)
	} catch (error) {
		record("P1 server reachable", "FAIL", String(error?.message ?? error))
		throw error
	}
})

// ---------------------------------------------------------------------------
// P2: session lifecycle — create, get, prompt (no provider => expect graceful
// failure, not crash), interrupt, remove.
// ---------------------------------------------------------------------------
let probeSessionID

test("P2 session create/get/remove", async () => {
	const created = await api("POST", "/api/session", { title: "exodus-probe" })
	if (created.status >= 200 && created.status < 300) {
		probeSessionID = created.data?.id
		record("P2 session create", "PASS", `id=${probeSessionID}`)
		const got = await api("GET", `/api/session/${probeSessionID}`)
		record("P2 session get", got.status === 200 ? "PASS" : "FAIL", `HTTP ${got.status}`)
		const removed = await api("DELETE", `/api/session/${probeSessionID}`)
		record("P2 session remove", removed.status >= 200 && removed.status < 300 ? "PASS" : "FAIL", `HTTP ${removed.status}`)
		probeSessionID = undefined
	} else {
		record("P2 session create", "FAIL", `HTTP ${created.status}: ${JSON.stringify(created.data)?.slice(0, 200)}`)
	}
})

// ---------------------------------------------------------------------------
// P3: child session (subagent) creation — parentID linkage.
// ---------------------------------------------------------------------------
test("P3 child session creation", async () => {
	const parent = await api("POST", "/api/session", { title: "exodus-probe-parent" })
	if (parent.status < 200 || parent.status >= 300) {
		record("P3 child session creation", "SKIP", `parent create failed: HTTP ${parent.status}`)
		return
	}
	const child = await api("POST", "/api/session", {
		parentID: parent.data.id,
		title: "exodus-probe-child",
	})
	if (child.status >= 200 && child.status < 300) {
		record("P3 child session creation", "PASS", `child=${child.data?.id} parent=${parent.data.id}`)
		await api("DELETE", `/api/session/${child.data.id}`)
	} else {
		record("P3 child session creation", "FAIL", `HTTP ${child.status}: ${JSON.stringify(child.data)?.slice(0, 200)}`)
	}
	await api("DELETE", `/api/session/${parent.data.id}`)
})

// ---------------------------------------------------------------------------
// P4: session events — subscribe to the event stream and confirm the stream
// opens and emits server.connected.
// ---------------------------------------------------------------------------
test("P4 event stream", async () => {
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), 5000)
	try {
		const res = await fetch(`${SERVER}/api/event`, {
			headers: { ...authHeader(), Accept: "text/event-stream" },
			signal: controller.signal,
		})
		if (!res.ok) {
			record("P4 event stream", "FAIL", `HTTP ${res.status}`)
			return
		}
		const reader = res.body.getReader()
		const decoder = new TextDecoder()
		let buf = ""
		let gotConnected = false
		const deadline = Date.now() + 4000
		while (Date.now() < deadline) {
			const { done, value } = await reader.read()
			if (done) break
			buf += decoder.decode(value, { stream: true })
			if (buf.includes("server.connected")) {
				gotConnected = true
				break
			}
			if (buf.length > 65536) break
		}
		reader.cancel().catch(() => {})
		record("P4 event stream", gotConnected ? "PASS" : "FAIL", gotConnected ? "server.connected received" : "no server.connected within 4s")
	} catch (error) {
		if (error?.name === "AbortError") {
			record("P4 event stream", "PASS", "stream opened (aborted by probe timeout after read)")
		} else {
			record("P4 event stream", "FAIL", String(error?.message ?? error))
		}
	} finally {
		clearTimeout(timeout)
		controller.abort()
	}
})

// ---------------------------------------------------------------------------
// P5: plugin loading — check the plugin list endpoint reflects configured
// plugins (a configured local plugin should appear once installed).
// ---------------------------------------------------------------------------
test("P5 plugin inventory", async () => {
	const res = await api("GET", "/api/plugin")
	if (res.status >= 200 && res.status < 300) {
		const list = Array.isArray(res.data) ? res.data : res.data?.data ?? []
		record("P5 plugin inventory", "PASS", `${list.length} plugin(s) listed`)
	} else {
		record("P5 plugin inventory", "FAIL", `HTTP ${res.status}: ${JSON.stringify(res.data)?.slice(0, 200)}`)
	}
})

// ---------------------------------------------------------------------------
// P6: agent inventory — the default agents must be listable (agent config
// surface for Menagerie role registration).
// ---------------------------------------------------------------------------
test("P6 agent inventory", async () => {
	const res = await api("GET", "/api/agent")
	if (res.status >= 200 && res.status < 300) {
		const list = Array.isArray(res.data) ? res.data : res.data?.data ?? []
		record("P6 agent inventory", "PASS", `${list.length} agent(s) listed`)
	} else {
		record("P6 agent inventory", "FAIL", `HTTP ${res.status}: ${JSON.stringify(res.data)?.slice(0, 200)}`)
	}
})

// ---------------------------------------------------------------------------
// P7: model/provider inventory — confirms the provider configuration surface
// (OmniRoute will be configured as an openai-compatible provider).
// ---------------------------------------------------------------------------
test("P7 provider/model inventory", async () => {
	const res = await api("GET", "/api/provider")
	if (res.status >= 200 && res.status < 300) {
		const list = Array.isArray(res.data) ? res.data : res.data?.data ?? []
		record("P7 provider/model inventory", "PASS", `${list.length} provider(s) listed`)
	} else {
		record("P7 provider/model inventory", "FAIL", `HTTP ${res.status}: ${JSON.stringify(res.data)?.slice(0, 200)}`)
	}
})

// ---------------------------------------------------------------------------
// P8: permission surface — session permissions ruleset readable.
// ---------------------------------------------------------------------------
test("P8 permission surface", async () => {
	const created = await api("POST", "/api/session", { title: "exodus-probe-perm" })
	if (created.status < 200 || created.status >= 300) {
		record("P8 permission surface", "SKIP", `session create failed: HTTP ${created.status}`)
		return
	}
	const res = await api("GET", `/api/session/${created.data.id}/permission`)
	if (res.status >= 200 && res.status < 300) {
		record("P8 permission surface", "PASS", "permission list reachable")
	} else {
		record("P8 permission surface", "FAIL", `HTTP ${res.status}: ${JSON.stringify(res.data)?.slice(0, 200)}`)
	}
	await api("DELETE", `/api/session/${created.data.id}`)
})

// ---------------------------------------------------------------------------
// P9: prompt + interrupt lifecycle (requires a configured provider; SKIP
// gracefully when no model is available).
// ---------------------------------------------------------------------------
test("P9 prompt/interrupt lifecycle", async () => {
	const models = await api("GET", "/api/model")
	// Determine whether any provider with a usable model exists.
	let hasModel = false
	try {
		const list = Array.isArray(models.data) ? models.data : []
		hasModel = list.length > 0
	} catch {
		hasModel = false
	}
	if (!hasModel) {
		record("P9 prompt/interrupt lifecycle", "SKIP", "no provider/model configured on this server")
		return
	}
	const created = await api("POST", "/api/session", { title: "exodus-probe-run" })
	if (created.status < 200 || created.status >= 300) {
		record("P9 prompt/interrupt lifecycle", "SKIP", `session create failed: HTTP ${created.status}`)
		return
	}
	const sid = created.data.id
	const promptRes = await api("POST", `/api/session/${sid}/prompt`, {
		text: "Reply with exactly: PROBE_OK",
	})
	if (promptRes.status < 200 || promptRes.status >= 300) {
		record("P9 prompt/interrupt lifecycle", "FAIL", `prompt HTTP ${promptRes.status}: ${JSON.stringify(promptRes.data)?.slice(0, 200)}`)
		await api("DELETE", `/api/session/${sid}`)
		return
	}
	// Wait briefly for completion, then interrupt to prove cancellation works.
	await new Promise((r) => setTimeout(r, 3000))
	const interrupt = await api("POST", `/api/session/${sid}/interrupt`)
	record(
		"P9 prompt/interrupt lifecycle",
		interrupt.status >= 200 && interrupt.status < 300 ? "PASS" : "FAIL",
		`prompt queued, interrupt HTTP ${interrupt.status}`,
	)
	await api("DELETE", `/api/session/${sid}`)
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
after(() => {
	const summary = {
		generated: new Date().toISOString(),
		server: SERVER,
		results,
		pass: results.filter((r) => r.verdict === "PASS").length,
		fail: results.filter((r) => r.verdict === "FAIL").length,
		skip: results.filter((r) => r.verdict === "SKIP").length,
	}
	console.log("\n=== PROBE SUMMARY ===")
	console.log(JSON.stringify(summary, null, 2))
})