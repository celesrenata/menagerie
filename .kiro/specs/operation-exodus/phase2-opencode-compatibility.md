# Operation EXODUS — Phase II: OpenCode Compatibility Matrix

**Status:** Verified against source (archaeology complete; runtime probes pending)
**Upstream pin candidate:** `anomalyco/opencode` **v2.5.1** (git tag `d98c6c183c`; npm `@opencode/plugin@2.5.1`, `@opencode/sdk@2.5.1`, `@opencode/client@2.5.1` all published as plain ESM with `dist/` — Node-compatible, no bun-only runtime in the main path).
**Verified by:** source inspection of the cloned upstream repo (`~/sources/celesrenata/opencode-upstream` @ v2.5.1) + npm tarball inspection. Runtime behavior probes are the next step (Phase II gate: "construct executable API compatibility probes").

## Integration surface (verified)

### 1. Plugin system — SUPPORTED
- `Plugin.define({ id, setup })` from `@opencode/plugin` (Promise API) or `@opencode/plugin/effect`.
- `setup(ctx)` receives a context with domains: `agent`, `command`, `event`, `permission`, `provider`, `model`, `session`, `shell`, `skill`, `storage`, `tool`, `vcs`, `websearch`, `worktree`, `mcp`, `integration`, `credential`, `experimental.{terminal,generate,artifact}`, `rpc`, `push`, `app`, `location`, `options`.
- Transform hooks: `ctx.<domain>.transform((editor) => ...)` for stateful domains (agent, command, model, provider, tool, skill, mcp, reference, vcs, websearch, integration).
- Runtime hooks: `ctx.session.hook("context"|"retry"|"prompt"|"compaction"|"generate"|"title"|"fork"|"experimental.idle"|...)`, `ctx.permission.hook("evaluate")`, `ctx.tool` execute hooks (`execute.before`/`execute.after`).
- Local plugin loading: config `plugins: [{ package: "<absolute path or npm spec>", options }]`; local directories load via `Host.resolve` → conventional entrypoints (`index.ts`/`./server`); `opencode plugin add` installs to global config.
- Plugin identity = package name; id must be unique.
- Source: `packages/plugin/src/{promise,effect}/`, `packages/core/src/plugin/module.ts`, `packages/schema/src/config/plugin.ts`.

### 2. Custom tools — SUPPORTED
- `ctx.tool.transform((tools) => tools.add({ name, description, input: <Schema>, options: { codemode, permission, namespace }, execute: async (input, ctx) => result }))`.
- `Tool.ValueSchema` accepts Effect Schema codecs, StandardSchemaV1, or JSON Schema.
- Tool context: `{ sessionID, agent, messageID, id, progress, cancel?, codemode?, automation?, tool: { call(name, input) } }` — nested tool calls supported with same input checks/permission rules.
- Tool options: `permission` (permission rule id), `codemode` (expose to Code Mode), `namespace`.
- Source: `packages/schema/src/tool.ts`, `packages/plugin/src/promise/tool.ts`.

### 3. Sessions — SUPPORTED (rich)
- HTTP API (`packages/protocol/src/groups/session.ts`): `session.list`, `session.create` (idempotent by id; `parentID` → child session that wakes parent with `<background-result kind="subagent">` on finish), `session.get`, `session.remove`, `session.fork`, `session.prompt` (idempotent by message id; `resume:false` → inbox without starting agent), `session.command`, `session.synthetic`, `session.shell`, `session.compact`, `session.wait`, `session.interrupt`, `session.background`, `session.revert.*`, `session.form.*`, `session.switchAgent`, `session.switchModel`, `session.inbox.*`, `session.generate`, `session.environment`, `session.view`.
- In-plugin: `ctx.session` domain exposes list/create/get/remove/switchAgent/switchModel/prompt/generate/command/compact/synthetic/interrupt/update/move/context/form + wait/instructions + hooks.
- SDK: `OpenCode.create()` embedded in-process host (fetch transport, no HTTP listener), `sessions.create/prompt/abort`, `events`, `worktree`, `plugin()`.

### 4. Session events — SUPPORTED
- Durable events (`packages/schema/src/session-event.ts`): `session.created`, `session.execution.{started,succeeded,failed,interrupted}`, `session.step.{started,first-token,streamed,ended,failed}`, `session.text.{started,delta,ended}`, `session.reasoning.*`, `session.tool.{input.started,input.delta,input.ended,called,durable,progress,success,failed}`, `session.compaction.{started,delta,ended,failed}`, `session.inbox.{delivered,enqueued,cancelled,delivery.changed}`, `session.usage.{recorded,updated}`, `session.revert.*`, `session.synthetic`, `session.retry.scheduled`, etc.
- Plugin-side: `ctx.event.subscribe(options)` → AsyncIterable of `OpenCodeEvent` (all event types except space events).
- Client-side: `GET /api/event` SSE stream (`event.subscribe`).

### 5. Background execution — SUPPORTED
- `session.background` endpoint + `session.create` with `parentID` (child sessions run independently, deliver result to parent as `<background-result>` message and wake it).
- `experimental.idle` hook: runs when session finishes model work with no pending input; `event.background` lists still-running background shells/subagents; admitting input continues execution in the same process.
- Child sessions inherit parent location/metadata/permissions unless overridden.

### 6. Agents & subagents — SUPPORTED
- `ctx.agent.transform` for agent definitions (id, name, description, mode, model, tools, permission, prompt...).
- Agent config in `opencode.json` (`agents` key) and `.agent/*.md` frontmatter (legacy `CLAUDE.md`/`.claude` compatibility paths exist).
- Subagents: `session.create` with `parentID`; `task` tool exists in core (agent delegation).

### 7. Model selection & providers — SUPPORTED
- Config: `provider` map with `options.baseURL`, `options.apiKey`, `options.headers`, `options.body`; per-model `options` and `models` map; `npm` field selects the AI SDK provider package (`@ai-sdk/openai-compatible` for OmniRoute-style gateways).
- `ctx.model.transform` / `ctx.provider.transform` for runtime model restrictions and provider edits.
- `ctx.session.hook("experimental.model.resolve")`, `"model.request"`, `"http.request"`, `"http.response"` for request-level control.
- OpenAI-compatible path verified: `packages/core/src/v1/config/provider-options.ts` (COMPATIBLE_KEYS: apiKey, baseURL, headers, body), `packages/core/src/config/plugin/provider.ts` (configured provider baseURL replaces catalog per-model endpoints).

### 8. Context transformation / prompt injection / compaction — SUPPORTED
- `ctx.session.hook("context")`: mutate `event.tools`/system context immediately before provider dispatch.
- `ctx.session.hook("prompt")`: mutate prompt text (experimental).
- `ctx.session.hook("compaction")`: control compaction.
- `session.compact` endpoint + `session.compaction.*` events.
- `ctx.session.instructions` / `session.environment` for context injection.

### 9. Permissions — SUPPORTED
- `ctx.permission.hook("evaluate")` → `(evaluation: { sessionID, agent?, action, resources, metadata?, source }) => { effect, message? }`.
- `permission.assert(input)` — evaluate rules, prompt user when approval required, wait for reply; deny/reject throws `Tool.Error`.
- Per-session `permissions` ruleset on `session.create`; per-tool `permission` option.
- Permission rules persisted (PermissionSaved).

### 10. Persistent plugin state — SUPPORTED
- `ctx.storage` domain: key/value store (StorageEntry { key, value: Json }, scan with prefix/after/limit). Survives restart (server-side persistence).

### 11. Worktree isolation — SUPPORTED
- `ctx.worktree` domain + `packages/plugin/src/worktree.ts` (WorktreeCreateInput: sourceDirectory, suggested name...).
- SDK: `opencode.worktree.create/refresh/remove` with projectID.
- Config: `worktree` config section.

### 12. GUI/TUI extensions — SUPPORTED (experimental)
- `@opencode/plugin/gui` (desktop pane contract, browser GUI bundle `./gui-experimental`), `@opencode/plugin/tui` (terminal UI plugin API), `@opencode/plugin/gui/browser`.
- `packages/plugin/src/gui/` has core/host/registries/reactive/solid modules.
- TUI: `packages/tui/src/feature-plugins/` shows in-tree examples.

### 13. Remote execution — SUPPORTED
- `opencode serve --hostname --port [--cors]` (v2 API + web server); password auth (auto-generated, printed in foreground; `OPENCODE_PASSWORD`/`OPENCODE_SERVER_PASSWORD` env).
- Server auth: cookie session (400-day cap), file tickets, bearer/password.
- SSH remote: Palot docs confirm multi-connection remote/SSH support; `opencode` CLI connects to remote servers.
- SDK embedded host for in-process/no-network usage.

### 14. Client-to-server — SUPPORTED
- `@opencode/client` (promise + effect APIs), generated from `@opencode/protocol` (Effect HttpApi).
- SDK wraps client in-process.
- Palot uses `@opencode/client` + `@opencode/protocol` + `@opencode/schema` directly (verified in palot's package.json).

## Menagerie-side readiness (Phase I findings)

- Pure orchestration core (zero vscode imports): TaskDag, BoundedElasticScheduler, runParallelTasks, generationLease, InferenceLeasePool, ParallelismMetrics, scoutReaders, routeCapacityMap, readerReadBudget, resolveUserParallelismPolicy, specs/* (SpecCompiler, SpecRevisionStore, SpecGate, SpecCheckRunner, SpecVerifier, SpecTraceability), services/analysis/* (Granite executor), packages/{core,fleet,types,ipc}.
- `Task.ts` (6,866 LOC) has only 3 vscode call sites — the inference loop is the seam to replace with OpenCode session execution.
- `runParallelTasks(parent, provider, specs, policy, options)` is the worker-dispatch seam: `onWorkerStarted`, `onWorkerSettled`, `registerWorkerCancel` hooks already exist for external worker execution.
- vscode-shim + apps/engine (M0) already host the extension headless; the shim is the embedded-adapter fallback.
- OmniRoute integration (`src/api/providers/omniroute.ts`) is provider-level and stays; OpenCode's openai-compatible provider + `baseURL` config is the wiring path.

## Decisions (Phase II)

1. **Pin upstream v2.5.1** (npm packages + git tag). Palot's compatibility floor (2.0.7) is far below; we target the current stable.
2. **Forkless**: all integration via `@opencode/plugin` Promise API + config. No upstream patches.
3. **Runtime adapter**: `packages/runtime-opencode` — thin adapter implementing Menagerie's worker-execution seam against OpenCode sessions (embedded SDK host for headless; server HTTP for remote/Palot/Desktop).
4. **Plugin package**: `plugins/opencode-menagerie` — registers Menagerie tools (parallel_tasks, background_tasks, workflow_status, spec tools, capacity, etc.), agents, permissions, storage; delegates execution to the adapter.
5. **Keep vscode-shim/engine** as the embedded adapter during migration (VS Code runtime must remain available until parity is demonstrated).

## Runtime probe results (2026-12-15, live server)

Probe harness: `tests/integration/opencode-probes/probe-runner.mjs` (committed).
Server: `opencode serve --port 4096` (installed CLI v2.4.4; API contract identical to v2.5.1 for probed surface).
Config: workspace `opencode.json` with `plugins: [{ package: "/abs/path" }]`.

| Probe | Result | Evidence |
|---|---|---|
| P1 server reachable + Basic auth | PASS | HTTP 200 with `opencode:<password>` |
| P2 session create/get/remove | PASS | `ses_...` ids; DELETE → 204 |
| P3 child session (parentID) | PASS | child created under parent |
| P4 event stream (SSE) | PASS | `server.connected` received |
| P5 plugin inventory | PASS | 103 builtin + local plugin listed |
| P6 agent inventory | PASS | 7 agents listed |
| P7 provider/model inventory | PASS | 4 providers (openai, bedrock, opencode, **omniroute**) |
| P8 permission surface | PASS | `/api/session/:id/permission` reachable |
| P9 prompt → interrupt lifecycle | PASS | prompt queued, interrupt 200 (OmniRoute provider configured) |
| P10 local plugin load | PASS | `plugins: [{ package: "/abs/path" }]` → `setup(ctx)` runs; plugin state `active` |
| P11 custom tool registration | PASS | `ctx.tool.transform` + `tools.add` with Effect Schema → tool registered |

### Verified API shapes (authority: runtime, per mandate)

- Responses wrap in `{ data: ... }`; unwrap before use.
- `POST /api/session` body `{ title?, parentID?, agent?, model?, permissions? }` → `{ data: { id, projectID, ... } }`.
- `POST /api/session/:id/prompt` body `{ text, files?, agents?, skills? }` (NOT `parts`).
- `GET /api/model` lists models (not `/api/config/providers`); `GET /api/provider` lists providers with `settings.baseURL`.
- Permission list: `GET /api/session/:id/permission`.
- Plugin config: `{ package: "<absolute path>" }` object form; string form is legacy V1.
- Plugin module: `export default { id, async setup(ctx) }` — plain JS ESM works (no build step needed for probes).
- Tool registration: `ctx.tool.transform((tools) => tools.add({ name, description, input: Schema.Struct({...}), output, execute: async (input) => ({ output, content }) }))`.
- Server auth: HTTP Basic, username `opencode`, password from `OPENCODE_PASSWORD` or generated.

### Notable finding

The operator's global OpenCode config **already configures OmniRoute** as an
`openai-compatible` provider (`https://omniroute.celestium.life/v1`, models
`hybrid/code`, `vllm/qwen4-35b-a3b`, ...) — the Menagerie → OmniRoute → OpenCode
wiring path is already live in the operator's environment.

### CRITICAL packaging constraint (Phase III)

The OpenCode host **forbids plugins from resolving `effect` or
`@opencode/plugin` from their own `node_modules`**. The host's
`createForeignPackageFilter` (packages/plugin/src/runtime.ts) rejects any
import path matching `node_modules/@opencode/plugin` or `node_modules/effect`
that is not the host's own package root, throwing:

> "Cannot load ... from plugin node_modules: ... is not provided by OpenCode;
> plugins must use the host's "effect" and "@opencode/plugin" modules."

The host provides these modules at runtime via `ensurePluginRuntime()` +
`Bun.plugin` with `build.module(specifier, ...)` interceptors. Upstream plugins
(`figma`, `s3-artifacts`) declare `@opencode/plugin` as a **peerDependency**
and ship **no `node_modules`** — the host intercepts the bare specifier.

**Implication for `plugins/opencode-menagerie`:** the plugin package must NOT
have `effect` or `@opencode/plugin` resolvable from its own `node_modules`.
pnpm devDependencies/peerDependencies create symlinks that trigger the
rejection (pnpm auto-installs optional peers by default).

**Verified fix (2026-12-15):**
1. The server-plugin entry (`src/index.ts`) must NOT statically import the
   embedded adapter (`@opencode/sdk`), because `@opencode/sdk` transitively
   depends on `@opencode/plugin`, which the host rejects from plugin
   node_modules. The server entry uses only the HTTP adapter.
2. The plugin package declares NO `effect`, `@opencode/plugin`, or
   `@opencode/sdk` dependencies. The host provides `effect` and
   `@opencode/plugin` at runtime via its Bun plugin interceptor
   (`ensurePluginRuntime`); a probe plugin with no node_modules and an
   `import { Schema } from "effect"` loaded and ran successfully.
3. Types for typecheck are provided via tsconfig `paths` mappings pointing at
   the pnpm store (`../../node_modules/.pnpm/...`), so `tsc --noEmit` passes
   without the packages being installed in the plugin's node_modules.
4. The embedded adapter (`@opencode/sdk`) runs in Menagerie's own process
   (not the server) and is exposed via a separate `./embedded` export; its
   `@opencode/sdk` import is type-checked via the same tsconfig paths.

**Result:** plugin loads as `active` in a live `opencode serve`; tsc, eslint,
and 13/13 unit tests pass.

## Open questions (resolved / remaining)

- ~~Exact plugin config schema for local path plugins~~ → RESOLVED: `{ package: "/abs/path" }`.
- ~~Plugin module format~~ → RESOLVED: plain ESM `export default { id, setup }` loads.
- Whether `@opencode/sdk` embedded host works under Node 22 → REMAINING (SDK packages are ESM; verify no bun-only APIs in SDK path).
- Session event subscription latency/ordering guarantees for orchestration → REMAINING.
- Permission `assert` behavior when no client is attached (headless) → REMAINING.
- Child-session result delivery format (`<background-result>`) parsing → REMAINING.