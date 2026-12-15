# Headless Task Engine — Engine/Client Separation Design

**Status:** Draft (decision confirmed 2026-11-23: Tier 1, sidecar container).
M0 landed 2026-11-23: `apps/engine` (standalone bundle + boot smoke, commit
`9555bb0c1`) and the shim's headless boot surface (commit `5757cd9c6`).
§5–§7, §9, §11 and §12 carry dated notes for what was actually built (audit
2026-12-14); the M1–M4 design is unchanged.

**Companion docs:** `menagerie-lift-contracts.md` (wire contracts), `task-lifecycle-model.md`

## 1. Problem

A Menagerie task stops when the user leaves the IDE and the workspace pod is reaped.
On the next connect the task is re-instantiated from disk and the user sees a
"resume?" prompt. The user wants tasks to **keep running while they are away**, and
to **reconnect without a restart or a pause**.

## 2. Root cause (verified in `kube-opencode/codehub/pods.py` + live cluster)

Each user pod `u-celes-…` (namespace `opencode-users`) runs three containers:

| Container | Role | Volume mounts |
|---|---|---|
| `sync` | SSH/GitHub secret sync loop | emptyDir `ssh` (memory) |
| `opencode` | `opencode serve :4096` (separate product, not our engine) | PVC `/work`, emptyDir `tmp` |
| `ide` | code-server `:8080` + **the Menagerie VS Code extension host** + `menagerie-status.js :8081` sidecar | PVC (`.code-server`, `.roo`, `.agents` under `/work/<user>/…`) + emptyDir `tmp-ide` at `/tmp` |

Two mechanisms together cause the failure:

1. **The engine lives in the `ide` container.** `remoteExthost` (the VS Code
   extension host inside code-server) hosts `ClineProvider`/`Task`. Task state
   persists to the PVC (`.code-server/data/User/globalStorage/…/tasks/<id>/`),
   but the *inference loop* is process-local.
2. **The idle reaper deletes the whole pod.** `codehub` keeps
   `last_seen[user]` updated by `mgr.touch()` on every proxied request. A
   60-second `run_reaper()` loop calls `stop(user)` → `delete_pod` when
   `now - last_seen >= idle_minutes` (per-user, default from cluster settings),
   **unless** `_menagerie_active()` sees the sidecar report a running task.
   The sidecar (`tools/live-menagerie-status.js`, served at `:8081`) is a
   **file-mtime heuristic** over the tasks directory — it reports
   `state: "running"` when any task dir was recently touched, regardless of
   whether the agent is actually in progress. If the heuristic is stale (or the
   task dir was last touched before the user went away), the pod is deleted.
   Next connect re-instantiates from the PVC → the "resume?" prompt.

Consequence: today, "leaving the IDE" ⇒ pod death ⇒ engine death. The task
directory is intact, but the *agent* was killed mid-flight.

## 3. Goals / non-goals

**Goals (Tier 1 — confirmed):**
- A task keeps running while the browser tab is closed, the webview is
  reloaded, a popout tab is closed, the extension host crashes, or the `ide`
  container is restarted by kubelet.
- Reconnecting to the IDE attaches to the **already-running** task with live
  state — no re-instantiation, no resume prompt.
- The keep-alive decision is driven by **real task state** from the engine,
  not file mtimes.

**Non-goals (deferred to Tier 2):**
- Outliving **pod deletion** (reaper, node drain, manual stop). The engine
  sidecar dies with its pod; recovery after pod teardown is
  resume-from-PVC (acceptable because engine-driven keep-alive should
  prevent reaping while a task is in flight).
- Multi-user engine pooling, cluster-level engine service, engine-level
  HA.

## 4. Target architecture

```
              +---------------------------------------------------------------+
  PVC         |  pod  u-celes-…                                              |
  /work/<u> -->|  +-------------------+    +------------------------------+  |
               |  | ide (code-server) |    | menagerie-engine (sidecar) |  |  long-lived
   browser    |  |  :8080            |    |  Node, hosts the same       |  |  runtime
   <---------> |  |  webview + THIN  |<-->|  ClineProvider/Task/Api/    |  |  owns: inference
  (code-server |  |  CLIENT: attach, |IPC  |  McpHub, tools, persist    |  |  loop, tool
   proxy)      |  |  mirror, forward |sock |  engine-side keep-alive    |  |  exec, MCP,
               |  +-------------------+    +---------------------------+  |  API calls
               +---------------------------------------------------------------+
                          | view lifecycle                | engine lifecycle
                          dies on browser/ide restart     dies only on pod teardown
```

- **Engine (new `menagerie-engine` container):** a long-lived Node process
  running the same `Task`/`ClineProvider` runtime headlessly via
  `@roo-code/vscode-shim` + `ROO_CLI_RUNTIME=1`. It loads task state from the
  PVC task root, streams events over IPC, accepts
  input/approval/stop, and publishes its real task state on `:8081`
  (replacing the mtime sidecar).
- **Client (existing extension host):** on webview connect, it **attaches**
  to the running engine task, mirrors live state, and forwards
  user input/approvals. It never re-instantiates a running task.
- **Keep-alive:** `codehub._menagerie_active()` probes the engine's `:8081`
  status endpoint (same port, now backed by real state) — no change to the
  reaper.

## 5. What already exists (this is a lift, not a rewrite)

| Piece | Location | Status |
|---|---|---|
| `@roo-code/vscode-shim` | `packages/vscode-shim/` | `createVSCodeAPIMock()`, file-backed `Memento`/`SecretStorage`, `OutputChannel`, `Terminal`, `Uri`/`Range`/`Position`. Covers most of the runtime surface; gaps in `lm`, `window.*` prompts, some `workspace.*` (see §7). |
| `ROO_CLI_RUNTIME=1` / `isCliRuntime` | `src/core/webview/ClineProvider.ts`, `src/core/tools/ExecuteCommandTool.ts` | Precedent for a non-VS Code boot path (runtime provider settings injected outside the editor). |
| `@roo-code/ipc` | `packages/ipc/` | node-ipc server/client over a unix socket. Message types: `Connect`, `Disconnect`, `Ack`, `TaskCommand`, `TaskEvent`. |
| Existing IPC direction | `src/extension/api.ts` | The **extension host is the server** and an external client sends `TaskCommand` (StartNewTask/CancelTask/CloseTask/…) which it delegates to the in-host `ClineProvider`. We **invert** this: the engine is the server; the extension becomes a client. |
| Bundle | `src/esbuild.mjs` | Already bundles the entire runtime to a single `dist/extension.js` with `external: ["vscode", …]`. The engine build is the same bundle with `vscode` aliased to the shim (or a post-build replace). |
| `HeadlessWorkerPresentation` | `src/core/task/session/HeadlessWorkerRuntime.ts` | Precedent for worker tasks running without a webview panel; parallelism already works without UI. |

## 6. Wire contract (engine ⇄ client)

Transport: unix socket at `/tmp/menagerie/ipc.sock` (shared emptyDir between
`ide` and `menagerie-engine` containers; the env var
`ROO_CODE_IPC_SOCKET_PATH` already exists in the `ide` container and will be
added to the engine container).

The existing `TaskCommandName` set is reused **as the command channel**
(client → engine) and `TaskEvent` (engine → client) is extended into the
**event stream**. New additions to `packages/types/src/ipc.ts`:

```ts
// TaskEvent already carries { eventName, payload }. The engine emits the full
// RooCodeEventName stream, so the client mirror needs no new event types —
// only reliable delivery semantics:
//   - events are ordered and append-only per task
//   - on (re)connect the engine sends a TaskEvent "Attach" carrying
//     { taskSnapshot, sinceEventId } so the client can sync without replay
//   - client may request a full history replay (bounded) for a task
```

| Direction | Message | Payload | Notes |
|---|---|---|---|
| client → engine | `TaskCommand: StartNewTask` | `{ text, configuration }` | Engine creates the task in-process and starts the loop. |
| client → engine | `TaskCommand: SendMessage` | `{ text?, images? }` | Feeds the running loop (approval/follow-up). |
| client → engine | `TaskCommand: CancelTask` | `{}` | Cooperative stop (existing cancel path). |
| client → engine | `TaskCommand: CloseTask` | `{}` | Persist + release (existing semantics). |
| client → engine | `TaskCommand: GetState` | `{}` | One-shot full `ExtensionState`-shaped snapshot. |
| engine → client | `TaskEvent: *` | full `RooCodeEventName` stream | Live mirror. |
| engine → client | `TaskEvent: Attach` | `{ taskSnapshot, sinceEventId }` | Sent on connect; client diffs and renders. |

> **Audit 2026-12-14:** the table above is the *design*; the existing command
> set in `packages/types/src/ipc.ts` (`TaskCommandName`) is `StartNewTask`,
> `CancelTask`, `CloseTask`, `ResumeTask`, `SendMessage` (payload `{ text?,
> images? }` — not "SendUserMessage"), `GetCommands`, `GetModes`, `GetModels`,
> `DeleteQueuedMessage`. There is **no `GetState` command today**, and the
> `TaskEvent` stream has **no `Attach` event** — M0 ships neither. What M0
> proves (`apps/engine/src/__tests__/boot.smoke.test.ts`) is a `GetCommands`
> round-trip over the real socket; the extension-host `API` server
> (`src/extension/api.ts`) answers commands and relays results as `TaskEvent`s,
> which is the shape the engine inherits.

The engine owns **all** side effects: tool execution, MCP, file edits, API
calls, persistence. The client does no task mutation — it only renders and
forwards. This is the key invariant that makes the client restartable.

## 7. Engine construction

### 7.1 Entry point

New `src/engine.ts`:

```ts
import * as shim from "@roo-code/vscode-shim"
// …
const vscode = shim.createVSCodeAPIMock({
  extensionUri,            // for webview asset URLs (unused headless)
  storagePath,             // PVC-backed: /work/<user>/.code-server/data
  secretsPath,             // PVC-backed: same data dir
})
process.env.ROO_CLI_RUNTIME = "1"
// Build ContextProxy + ClineProvider exactly as activate() does,
// then serve IPC via @roo-code/ipc (IpcServer), and start the keep-alive probe.
```

> **Audit 2026-12-14 — what M0 actually built.** The engine lives in a new
> workspace package `apps/engine` (`@roo-code/engine`), **not** `src/engine.ts`,
> and the snippet above shows the old proposed signature — the real shim
> factory is `createVSCodeAPI(extensionPath, workspacePath, identity?, options?)`
> (exported alias of `createVSCodeAPIMock` in `packages/vscode-shim`). Instead
> of hand-building a provider, M0 boots the *real* extension bundle through
> the shim:
>
> - **Entry/build** (`apps/engine/src/index.ts`, bundled by tsup to
>   `apps/engine/dist/index.js`, ESM, node20; `pnpm --dir apps/engine build`):
>   `loadConfig()` reads env `ROO_CODE_IPC_SOCKET_PATH` (required),
>   `ENGINE_EXTENSION_PATH` (required; directory containing `extension.js`),
>   `ENGINE_WORKSPACE` (default cwd), `ENGINE_STORAGE_DIR` (optional),
>   `ENGINE_STATUS_PORT` (default `8081`). Boot order: bind the status HTTP
>   server **first** (so the pod probe can tell "booting" from "dead"), then
>   `EngineHost.activate()`, then wire `RooCodeEventName` events into a
>   `StatusTracker`, log `[engine] ready …`, and handle SIGTERM/SIGINT
>   (close server → dispose host → exit).
> - **Host** (`apps/engine/src/engine-host.ts`): `EngineHost` implements the
>   shim's `IExtensionHost` webview handshake (`isInInitialSetup()`,
>   `markWebviewReady()` → emits a `webviewDidLaunch` message) so
>   `ClineProvider` boots without a UI. It sets `ROO_CLI_RUNTIME=1`, creates
>   the shim with `{ appRoot, storageDir }`, publishes it as `global.vscode`
>   and `global.__extensionHost`, then `require`s the bundle with
>   `Module._resolveFilename` intercepting `"vscode"` → the shim (require-cache
>   alias — no esbuild aliasing needed), and calls the bundle's
>   `activate(vscode.context)`. The returned extension API is the `EngineApi`
>   (`{ on(event, listener) }`).
> - **IPC (M0 gap):** M0 does **not** run its own `IpcServer` — the booted
>   extension's own `API` class (`src/extension/api.ts`) binds the server on
>   `ROO_CODE_IPC_SOCKET_PATH` because the env var is set, exactly as in the
>   IDE. The boot smoke test connects an `IpcClient` to that socket.
> - **Keep-alive** (`apps/engine/src/status-server.ts`, `status-tracker.ts`):
>   `GET /status` and `GET /healthz` on `ENGINE_STATUS_PORT` (default 8081);
>   `/status` returns `{ state: "running" | "idle", tasks: [...] }` derived
>   from the live `RooCodeEventName` stream (`TaskStarted`/`TaskActive`/
>   `TaskUnpaused` → active; `TaskInteractive`; `TaskIdle`; `TaskResumable`;
>   `TaskPaused` → idle; `TaskCompleted`; `TaskAborted`), terminal tasks
>   pruned after 10 minutes. **No mtime heuristic** (see §9).
> - **Boot smoke** (`apps/engine/src/__tests__/boot.smoke.test.ts`, dedicated
>   `test:boot` vitest lane; CI step "Run engine headless boot smoke test",
>   Linux-only — unix-socket transport): builds the real bundles, spawns
>   `apps/engine/dist/index.js` as a child, waits for `/status` to answer and
>   the `[engine] ready` line, connects an `IpcClient`, round-trips
>   `GetCommands` (answered by the in-process `API` server, relayed as a
>   `TaskEvent`), asserts the storage dir exists, and SIGTERMs the child.

The engine bootstraps the task root from the **same PVC path** the IDE uses
(`/work/<user>/.code-server/data/...` via `ENGINE_STORAGE_DIR`), so task files, session history, and
settings are shared — the engine is the authoritative in-memory loop over the
same durable state.

### 7.2 Shim coverage gaps (the real work)

Measured usage across `src/` (non-test): `vscode.window` (603),
`vscode.workspace` (358), `vscode.Uri` (159), `vscode.env` (85),
`vscode.commands` (68), `vscode.OutputChannel` (65), `vscode.lm` (20),
`vscode.languages` (14), plus tool-call / LLM-part types. The shim currently
covers `window` (incl. `createTerminal`, prompts), `workspace` (fs, config,
watchers), `commands`, `env`, `languages`, `extensions`. Gaps to fill:

1. **`vscode.lm`** — `LanguageModelChat`, chat requests, tool-call parts.
   Needed for the LM provider path; in headless mode the engine must route
   `lm` through the existing API handlers (the provider stack is
   already runtime-agnostic — `ApiHandler`/`ApiProvider` — so the shim only
   needs to satisfy type-level references and the
   `vscode-lm.ts` provider's `vscode.lm.selectChatModel` call).
2. **`window.show*` prompts** — the shim has `showQuickPick`/`showInputBox`
   stubs; the engine needs them to resolve via the IPC command channel
   (a "decision" round-trip to the attached client, with a timeout + default
   fallback when no client is attached — critical for unattended runs).
3. **`workspace.onDidOpenTextDocument` / document sync** — the engine edits
   files directly via `vscode.workspace.fs`; the shim's `TextDocument`
   backing must persist to the PVC.
4. **`ExtensionContext`** — the shim already has a context with
   `Memento`/`SecretStorage`; the engine passes a PVC-rooted storage path.

> **Audit 2026-12-14 — gap status after the M0 commits.**
>
> 1. **`vscode.lm`** — still a stub on purpose: `createVSCodeAPIMock` exposes
>    `lm.selectChatModels` returning `[]` with a comment that the `vscode-lm`
>    (Copilot) provider is the only consumer and is not used headlessly. The
>    real provider stack is runtime-agnostic, so the gap stays closed-by-design
>    unless the LM path is ever wanted in the engine.
> 2. **`window.show*` prompts** — unchanged: `showQuickPick` returns the first
>    item, `showInputBox` `""`, `showInformationMessage`/`showWarning…`/
>    `showErrorMessage` resolve `undefined`, dialogs resolve empty. These are
>    inert defaults, **not** the designed IPC "decision round-trip"; the
>    round-trip remains an open item (risk §12.3).
> 3. **Commit `5757cd9c6` ("complete the headless vscode API surface")** added
>    the boot-crash surfaces as inert no-ops satisfying the real API types:
>    tree views (`createTreeView`; reveal/dispose are safe no-ops —
>    previously extension boot code registering a task board
>    crashed on `TreeView.reveal`), webview panels (tracked; `dispose`/`reveal`
>    no-op, `postMessage` resolves false), `showSaveDialog`, `withProgress`
>    (no-op progress reporter, cancellation token never fires — lets MCP OAuth
>    `withProgress` flows run headlessly), `env.isTelemetryEnabled` +
>    `onDidChangeTelemetryEnabled`, and terminal shell-integration events
>    (`TerminalShellExecution*`, `TerminalDimensionsChange`). It also added
>    `workspace.getWorkspaceFolder` and an inert `onDidSaveTextDocument`.
>    Covered by `packages/vscode-shim/src/__tests__/HeadlessSurface.test.ts`.
> 4. **`ExtensionContext`** — as designed: `EngineHost` passes
>    `ENGINE_STORAGE_DIR` through as the shim's `storageDir` option.

### 7.3 Build

Reuse `src/esbuild.mjs`: add an engine entry
(`entryPoints: ["engine.ts"], outfile: "dist/engine.js"`) with `vscode`
**external**, and the container entrypoint does
`node -r ./vscode-alias.js dist/engine.js` where `vscode-alias.js` registers
`module-alias`/`--require` mapping of `"vscode"` → the shim package. (Simplest
robust option: build-time `alias` in esbuild for the engine bundle, since the
runtime already bundles to one file.)

> **Audit 2026-12-14 — as built:** no esbuild entry and no `vscode-alias.js`
> preloader. The engine is its own tsup bundle (`apps/engine/tsup.config.ts`:
> ESM, `target: node20`, bundles `@roo-code/types` and `@roo-code/vscode-shim`
> via `noExternal`, keeps `@vscode/ripgrep` external) emitting
> `apps/engine/dist/index.js`; the extension bundle (`src/dist/extension.js`)
> stays untouched. The `"vscode"` → shim mapping happens at **runtime** inside
> `EngineHost.activate()` (a `Module._resolveFilename` intercept plus a
> `require.cache` entry for `"vscode-mock"`), so one extension bundle serves
> both the IDE and the engine. Container entrypoint is simply
> `node apps/engine/dist/index.js` (`pnpm --dir apps/engine start`).

## 8. Client (extension host) changes

- **Attach-on-connect:** when the webview connects and `ROO_CODE_IPC_SOCKET_PATH`
  resolves to a live engine, the client becomes an `IpcClient`. It sends
  `Attach`, receives the snapshot + live stream, and renders. The existing
  "re-instantiate from disk + resume prompt" path is only taken when the
  engine is **not** running.
- **State mirroring:** the client mirrors engine `TaskEvent`s to the webview
  using the existing `postStateToWebview` pipeline; local `Task` objects are
  replaced by a view model fed from the stream.
- **No double-writer:** exactly one process mutates task state at a time —
  the engine. The client never writes task files.
- **Graceful fallback:** if the engine socket is absent (old pod, engine
  crashed), the current in-host execution path still works, so this is a
  non-breaking rollout.

## 9. Keep-alive (engine-driven)

Replace `tools/live-menagerie-status.js` (mtime heuristic) with an engine-served
`:8081` endpoint:

```json
GET /status  →  { "state": "running" | "idle", "tasks": [ { "id", "status", "updatedAt", "project" } ] }
```

> **Audit 2026-12-14:** implemented by `apps/engine/src/status-server.ts` +
> `status-tracker.ts` (`GET /status`, `GET /healthz`, port from
> `ENGINE_STATUS_PORT`, default 8081). `state: "running"` ⇔ at least one
> tracked task is in status `active`, where statuses come from the engine's
> own `RooCodeEventName` subscriptions in `apps/engine/src/index.ts`
> (`TaskStarted`/`TaskActive`/`TaskUnpaused` → `active`, `TaskInteractive` →
> `interactive`, `TaskIdle`/`TaskPaused` → `idle`, `TaskResumable` →
> `resumable`, `TaskCompleted` → `completed`, `TaskAborted` → `aborted`);
> terminal tasks are pruned after 10 minutes. `updatedAt` is an ISO string.
> The endpoint exists; swapping the reaper's mtime sidecar for it is M3.

- `state: "running"` ⇔ any task has an in-flight `Task.run()` (real loop
  state, not mtime).
- `codehub._menagerie_active()` already polls this exact shape — **no reaper
  change**; only the backend becomes real.
- The engine endpoint also serves as a health signal: 5xx/timeout ⇒
  `state: "idle"` ⇒ reaper may stop the pod, which is correct when the
  engine is dead.

## 10. Survivability matrix (honest)

| "Away" event | Task keeps running? |
|---|---|
| Close browser / disconnect | ✅ engine is independent of the view |
| Webview reload, tab close, popout close | ✅ client-only failure |
| Extension host crash / restart | ✅ client re-attaches |
| `ide` container restart (OOM/crash) | ✅ separate container |
| **Whole pod deleted** (reaper, drain, manual stop) | ❌ sidecar dies with the pod; engine starts cold on next boot, resumes from PVC (acceptable; keep-alive should prevent this while a task runs) |

## 11. Staged plan

**M0 — Shim coverage audit & engine smoke test.**
Fill `vscode.lm` + prompt round-trip gaps in `@roo-code/vscode-shim`. Boot
`ClineProvider` headless from a Node script; run one task end-to-end
(create → tool call → API → complete) against a real provider. *Accept:*
task completes; task file on disk identical to in-host run.

> **Audit 2026-12-14 — landed differently (commits `5757cd9c6`,
> `9555bb0c1`, 2026-11-23).** M0 shipped as the engine package
> (`apps/engine`) plus the shim's headless boot surface, **not** a Node script
> in `src/` and not a full task round-trip:
>
> - Shim work covered the boot-crash surfaces (tree views, webview panels,
>   `showSaveDialog`, `withProgress`, telemetry env hooks, terminal
>   shell-integration events, `getWorkspaceFolder`); `vscode.lm` stayed a
>   deliberate empty stub and the prompt round-trip gap was **not** filled
>   (prompts remain inert defaults — see §7.2 and risk §12.3).
> - Acceptance was downscoped to a **boot smoke**: the real
>   `apps/engine/dist/index.js` boots the real `src/dist/extension.js`
>   headlessly, `/status` answers, and an `IpcClient` round-trips
>   `GetCommands`. No task is created or completed in the smoke. The
>   original acceptance (one task end-to-end, task file identical to an
>   in-host run) is still open — fold it into M1/M2 acceptance.

**M1 — Engine process + IPC.**
`src/engine.ts` entry; `IpcServer` on `ROO_CODE_IPC_SOCKET_PATH`; serve the
command table + event stream; `Attach` snapshot. *Accept:* two
clients (a test client + a second attach) see the same live state; a command
from either client drives the one loop.

> **Audit 2026-12-14:** partially superseded by M0. The engine process exists
> (`apps/engine/src/index.ts`), but IPC is served by the booted extension's
> own `API` server rather than an engine-side `IpcServer`; `Attach` and a
> second-client attach are still unbuilt.

**M2 — Client reattach.**
Extension host becomes an IPC client when the socket is live; mirroring +
no-reinstantiation + fallback to in-host path. *Accept:* kill the engine,
restart it, webview (still open) re-attaches and continues without a resume
prompt; close browser, reopen → same running task.

**M3 — Engine-driven keep-alive.**
Engine serves `:8081` real state; remove the mtime sidecar from `pods.py`;
update the `codehub-menagerie-status` ConfigMap (or mount the engine binary).
*Accept:* pod with an in-flight task survives `idle_minutes`; pod with no
running task is reaped as before.

**M4 — Pod deploy.**
Add the `menagerie-engine` container to `codehub/pods.py` (PVC mounts:
`/work/<u>` for storage; secrets: OmniRoute API key + management key, same
as the `opencode` container; shared `/tmp` emptyDir for the IPC socket;
resource requests 250m/512Mi, limits 2/4Gi — mirrors `opencode`). *Accept:*
full loop in the live cluster.

## 12. Risks

1. **MCP/terminal/secrets extraction is the bulk of the work** — not
   `Task.ts` (only 4 direct `vscode.` refs). `McpHub` (42), `Terminal`
   (`ExecaTerminal` is already `vscode`-free), `SecretStorage`, and config
   paths are the real surface. The shim's file-backed `SecretStorage` and
   `ExecaTerminal` make most of this mechanical.
2. **Event-stream fidelity.** The client mirror must carry the full
   `RooCodeEventName` stream (not just commands) for a faithful live view;
   the `TaskEvent` channel already exists, so the risk is ordering/delivery
   across reconnect, handled by `Attach { snapshot, sinceEventId }`.
3. **Unattended prompts.** Engine must resolve `showQuickPick`/input prompts
   without a client (timeout + default) — otherwise an unattended task hangs
   on the first approval. This also means the approval policy for headless
   runs needs a documented default.
4. **Single-writer invariant.** Two writers on task files (engine + legacy
   in-host path) during the rollout would corrupt state; the fallback path
   must be mutually exclusive with the engine (detect socket ⇒ pick one).
5. **Pod-teardown gap remains** (Tier 2). Until then, a manual `stop` or
   node failure mid-task loses the in-flight loop even though files survive.

6. **Unattended prompts — status after M0 (audit 2026-12-14).** The shim's
   `showQuickPick`/`showInputBox`/message-prompt defaults are inert
   (first-item / empty string / `undefined`), so an unattended engine will
   **not** hang on the first approval — but it will also silently resolve
   prompts to defaults instead of routing them to an attached client. The
   decision round-trip in risk 3 above is still unimplemented; this is now a
   correctness concern (wrong defaults), not a liveness one.

## 13. Tier 2 preview (out of scope here)

Engine as a cluster-level per-user service (Deployment + PVC, no pod
recreation semantics), resumable task state (checkpoint the conversation +
pending tool calls), and engine-driven auto-resume. Revisit after M4 is
stable.
