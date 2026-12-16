# Operation METAMORPHOSIS — Phase 1 Audit & Design

**Status:** In progress
**Branch:** `feature/operation-exodus`
**Deployed OpenCode:** binary reports `v2.3.0` but bundles the modern `setup(ctx)` plugin API (verified: `PluginContextProvider`, `session.synthetic`, `permission.hook`, `tool.transform`, `agent.transform`, `command.transform`, `mcp.transform` all present in the binary). The `@opencode-ai/plugin@1.15.10` in the pod's npx cache is a stale artifact, not what the binary uses.
**Governing decision:** the Operation METAMORPHOSIS mission governs (plugin = autonomous orchestration platform). The Three-Plane ADR's "do not make the plugin the scheduler" is **superseded** by operator directive for this operation.

---

## 1. Current plugin surface (what exists today)

**Tools (7):** `parallel_tasks`, `background_tasks`, `workflow_status`, `cancel_workflow`, `resume_workflow`, `get_capacity`, `handoff_record`.

**Internal modules:**
- `ctx-adapter.ts` — in-process `ctx.session` execution (no password); scheduler-driven `submitBatch`; write-boundary permission rules; synthetic notifications.
- `scheduler.ts` — `PolicyScheduler` (concurrency ceiling + dependency ordering + queue/drain), `ParallelismPolicy` mirror.
- `handoff.ts` — in-memory `HandoffStore` + Markdown renderer.
- `rpc-bridge.ts` — `status`/`handoffs`/`capacity`/`recordHandoff`/`list`/`create`.
- `context-injection.ts` — context shaping.
- `http-adapter.ts` / `embedded-adapter.ts` — alternate transports (HTTP Basic auth; SDK embedded).
- `schemas.ts` / `runtime-adapter.ts` — contracts.

**Already built this session (committed):** in-process execution, policy scheduler, provider-inventory capacity, in-chat synthetic notifications, write-boundary permission enforcement. 58 tests pass.

---

## 2. Menagerie core capabilities → disposition

| Menagerie capability | Source | Disposition | Rationale |
|---|---|---|---|
| File read/list | `ReadFileTool`, `ListFilesTool` | **Native** | OpenCode `read`/`glob`/`grep`/`ls` cover this |
| File edit/write/patch | `EditFileTool`, `WriteToFileTool`, `ApplyPatchTool`, `ApplyDiffTool`, `SearchReplaceTool` | **Native** | OpenCode `edit`/`write`/`patch` cover this |
| Shell/command | `ExecuteCommandTool`, `ReadCommandOutputTool` | **Native** | OpenCode `bash` + background bash |
| Web fetch/search | (none in core) | **Native** | OpenCode `webfetch`/`websearch` |
| Codebase search | `CodebaseSearchTool`, `SearchFilesTool` | **Native** | OpenCode `grep`/`glob` + LSP |
| Todo list | `UpdateTodoListTool` | **Native** | OpenCode `todowrite`/`todoread` |
| Skills | `SkillTool` | **Native** | OpenCode `skill` tool + `ctx.skill.transform` |
| MCP | `UseMcpToolTool`, `accessMcpResource`, `mcpServerRestriction` | **Native** | OpenCode MCP + `ctx.mcp.transform` |
| Questions | `AskFollowupQuestionTool` | **Native** | OpenCode question/prompt flow |
| Subagents / NewTask | `NewTaskTool`, `BackgroundTasksTool` | **Port→native** | OpenCode `subagent`/`task` + `ctx.session.create`; Menagerie adds DAG/scheduling on top |
| Parallel tasks / scheduler | `ParallelTasksTool`, `BoundedElasticScheduler`, `TaskDag`, `TaskScheduler` | **Port (extend)** | Menagerie's DAG + policy scheduler is the differentiator; keep, extend |
| Verification / rework | `verificationGate` (implementer/verifier/fixer + fixer loop) | **Port** | Core autonomy win; not in OpenCode |
| Handoff artifacts | `providerHandoff`, plugin `handoff.ts` | **Port (persist)** | Extend to durable store |
| Memory / compaction | `contextRescue`, `apiConversationHistory`, compaction | **Port→native** | OpenCode has compaction; Menagerie adds worker-memory |
| Provider handoff / routing | `providerHandoff`, `parallelWorkerRouting`, `routeCapacityMap`, `omniRouteBoundary` | **Port** | OmniRoute-aware routing; Menagerie differentiator |
| Inference lease pool | `InferenceLeasePool`, `generationLease` | **Sidecar/retire** | Tied to Menagerie's Task runtime + VS Code host; not plugin-appropriate |
| Parallelism metrics | `ParallelismMetrics` | **Port (light)** | Observability; emit via events |
| Worktrees | `ParallelTaskWorkspace` | **Port→native** | OpenCode `ctx.worktree` for isolation |
| Permission policy | (Menagerie policy translation) | **Native (done)** | Already enforced via `ctx.session.update` permission rules |
| Event normalization | OpenCode events | **Native** | `ctx.event.subscribe` |
| Durable task store / recovery | Menagerie control plane | **Sidecar** | Per ADR, durable state lives in the sidecar; plugin keeps in-flight state |

---

## 3. Native OpenCode plugin APIs available (verified in deployed binary)

**Transform hooks:** `ctx.agent.transform`, `ctx.command.transform`, `ctx.mcp.transform`, `ctx.model.transform`, `ctx.provider.transform`, `ctx.reference.transform`, `ctx.skill.transform`, `ctx.tool.transform`, `ctx.vcs.transform`, `ctx.websearch.transform`.

**Session:** `create`, `prompt`, `generate`, `command`, `synthetic`, `interrupt`, `wait`, `context`, `instructions`, `compact`, `move`, `switchAgent/Model`, `update`, `list`, `get`, `remove`, `hook`.

**Other domains:** `permission` (hook/list/get/reply/assert), `event.subscribe`, `worktree` (list/create/remove/refresh), `storage` (get/set/remove/scan), `vcs` (get/base/branch/status/diff), `generate.text`, `experimental` (terminal/generate/artifact), `rpc.register`, `credential.activate`.

**Native tools the model already has:** `read`, `glob`, `grep`, `ls`, `edit`, `write`, `patch`, `bash`, `webfetch`, `websearch`, `skill`, `subagent`, `task`, `todowrite`, `todoread`, `invalid`, plus MCP tools.

---

## 4. Phase plan (mission phases → concrete work)

- **Phase 1 (this doc):** audit + design. ✅
- **Phase 2 — Tool parity:** ensure workers can use context/search/web/skills/MCP/permissions/background/subagents/questions. Mostly native (OpenCode provides them); verify workers inherit them, add Menagerie-specific gaps (e.g. a `menagerie_context` tool if needed).
- **Phase 3 — Autonomous orchestration:** verification/rework loop (verifier+fixer from `verificationGate`), planning DAG (extend scheduler), per-worker worktrees (`ctx.worktree`), handoffs (durable), memory, OmniRoute-aware routing.
- **Phase 4 — Native integrations:** register agents (`ctx.agent.transform`), commands (`ctx.command.transform`), MCP servers (`ctx.mcp.transform`), provider config (`ctx.provider.transform`).
- **Phase 5 — Multi-backend:** managed server + local registry + registry discovery (extend `RuntimeAdapter`).
- **Phase 6 — Polish:** context compaction hooks, prompt optimization, error boundaries, observability (events/metrics).
- **Phase 7 — Documentation + versioned release.**

---

## 5. Key design decisions

1. **Plugin = orchestrator** (per operator directive). The `PolicyScheduler` stays and grows into the planning DAG + verification/rework loop.
2. **Prefer native OpenCode APIs.** Workers already inherit OpenCode's native tools (read/edit/bash/grep/websearch/skill/subagent/task/todo) — we don't reimplement them. Menagerie adds the *orchestration* layer (DAG, verification, routing, handoffs, memory) on top.
3. **Verifier/fixer as worker roles.** Reuse `verificationGate`'s role model: an implementer worker, then an independent verifier worker, then a fixer + re-verify loop on failure. This is the core autonomy win.
4. **Worktrees for isolation.** Per-worker `ctx.worktree` so parallel workers don't collide.
5. **Durable state stays in the sidecar** where it must survive restarts; the plugin keeps in-flight orchestration state (per the ADR's durable-store boundary, relaxed only for the plugin-owned orchestration the mission mandates).