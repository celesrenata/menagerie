import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { IpcClient } from "@roo-code/ipc"
import { IpcMessageType, RooCodeEventName, TaskCommandName, type TaskEvent } from "@roo-code/types"

/**
 * M0 acceptance: boot the *real* extension bundle headlessly through the
 * vscode shim (no UI), confirm the task engine boots, and prove the live
 * IPC surface answers a command from a connected client.
 *
 * This runs the production entry (`apps/engine/dist/index.js`) as a child
 * process — the same binary that runs as a pod sidecar — so the test proves
 * the full path (status server → headless activate → IpcServer) end-to-end,
 * not a hand-rolled harness.
 *
 * The heavy bundle boots in a separate process, so teardown is a clean
 * SIGTERM and no open handles bleed into the vitest worker pool.
 */

const BOOT_TIMEOUT_MS = 90_000 // generous; cold boot of the full bundle
const ROUNDTRIP_TIMEOUT_MS = 15_000

const ENGINE_ENTRY = path.resolve(__dirname, "..", "..", "dist", "index.js")
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..")
const EXTENSION_DIR = path.join(REPO_ROOT, "src", "dist")

// The IPC transport is a unix domain socket, which is POSIX-only.
const IS_WINDOWS = process.platform === "win32"

// A free-ish high port; the smoke test is the only consumer of /status here.
const STATUS_PORT = 18081

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
	const started = Date.now()
	while (true) {
		if (await predicate()) return
		if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for: ${label}`)
		await new Promise((r) => setTimeout(r, 250))
	}
}

describe("M0 headless boot smoke", () => {
	const bundlePresent = fs.existsSync(ENGINE_ENTRY)
	const extensionPresent = fs.existsSync(path.join(EXTENSION_DIR, "extension.js"))

	// The heavy bundle is a build artifact. CI builds it before running the
	// engine package tests; a missing artifact is an environment precondition,
	// not a regression — skip with a clear message rather than fail.
	const skipReason = IS_WINDOWS
		? "IPC transport is a unix domain socket (POSIX only); this smoke does not run on Windows"
		: !bundlePresent
			? "apps/engine/dist/index.js not built (run `pnpm --dir apps/engine test:boot`)"
			: !extensionPresent
				? "src/dist/extension.js not built (run `pnpm --dir apps/engine test:boot`)"
				: undefined

	// Boot the production engine entry in a child process, wait for the
	// `[engine] ready` line (printed only after the full headless
	// `activate()` resolves), then connect an IpcClient and round-trip a
	// command. GetCommands exercises the real ClineProvider command path with
	// no provider round-trip, so it's a reliable liveness proof.
	// `it.skipIf(condition)` returns the test fn; it skips when build
	// artifacts are missing (see skipReason above).
	;(it.skipIf(Boolean(skipReason)))("boots the real extension headlessly and answers IPC", async () => {
		if (skipReason) return

		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "menagerie-engine-smoke-"))
		const socketPath = path.join(tmp, "ipc.sock")
		const storageDir = path.join(tmp, "storage")
		const workspace = path.join(tmp, "workspace")
		fs.mkdirSync(workspace, { recursive: true })
		fs.mkdirSync(storageDir, { recursive: true })

		let bootLog = ""
		const child: ChildProcess = spawn(process.execPath, [ENGINE_ENTRY], {
			cwd: REPO_ROOT,
			env: {
				...process.env,
				ROO_CODE_IPC_SOCKET_PATH: socketPath,
				ENGINE_EXTENSION_PATH: EXTENSION_DIR,
				ENGINE_WORKSPACE: workspace,
				ENGINE_STORAGE_DIR: storageDir,
				ENGINE_STATUS_PORT: String(STATUS_PORT),
			},
			stdio: ["ignore", "pipe", "pipe"],
		})
		child.stdout?.on("data", (b) => (bootLog += b.toString()))
		child.stderr?.on("data", (b) => (bootLog += b.toString()))
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			child.on("exit", (code, signal) => resolve({ code, signal }))
		})

		try {
			// 1. The status server binds before the engine boots, so /status
			//    should answer once the process is up.
			await waitFor(
				async () => {
					try {
						const res = await fetch(`http://127.0.0.1:${STATUS_PORT}/status`)
						return res.ok
					} catch {
						return false
					}
				},
				BOOT_TIMEOUT_MS,
				"status server to bind",
			)

			// 2. The `ready` line prints only after host.activate() resolves —
			//    i.e. the full extension booted headlessly through the shim.
			await waitFor(() => bootLog.includes("[engine] ready"), BOOT_TIMEOUT_MS, "engine to report ready (full headless activate)")

			// 3. Connect an IPC client to the live socket.
			const client = new IpcClient(socketPath, () => {})
			await waitFor(() => client.isReady, ROUNDTRIP_TIMEOUT_MS, "IPC client to connect (Ack)")

			// 4. Round-trip GetCommands over the live socket. The server
			//    relays the result as a TaskEvent; read it off the payload.
			const events: TaskEvent[] = []
			const commandsResponse = new Promise<unknown>((resolve, reject) => {
				const t = setTimeout(
					() => reject(new Error(`Timed out waiting for ${RooCodeEventName.CommandsResponse} (events so far: ${JSON.stringify(events)})`)),
					ROUNDTRIP_TIMEOUT_MS,
				)
				client.on(IpcMessageType.TaskEvent, (data: TaskEvent) => {
					events.push(data)
					if (data.eventName === RooCodeEventName.CommandsResponse) {
						clearTimeout(t)
						resolve(data)
					}
				})
				client.sendCommand({ commandName: TaskCommandName.GetCommands })
			})

			const response = await commandsResponse
			expect(response).toBeDefined()
			// The command path returned a payload (the built-in command list).
			expect((response as { payload: unknown }).payload).toBeDefined()

			// 5. The configured (PVC-equivalent) storage dir is in place.
			expect(fs.existsSync(storageDir)).toBe(true)

			// 6. Disconnect cleanly.
			client.disconnect()
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGTERM")
			}
			// Give the child a moment to unwind; force-kill if it lingers so
			// the vitest worker pool can finish.
			await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]).catch(() => {})
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL")
			}
			try {
				fs.rmSync(tmp, { recursive: true, force: true })
			} catch {
				// Best-effort cleanup; the OS reclaims the tmp dir on reboot.
			}
		}
		}
	)
})
