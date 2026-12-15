# Tasks: Operation EXODUS

**Feature:** MEN-EXODUS-001
**Spec:** `.kiro/specs/operation-exodus/requirements.md`

Tasks drive implementation slices. Each task is independently verifiable. Mark `[x]` when the acceptance criterion is met with evidence (test run, probe output, or committed artifact).

## Phase I — Archaeology & inventory

- [x] 1.1 Repository archaeology: read AGENTS.md + architecture docs; inventory orchestration components, lifecycle reducers, background execution, scheduler/lane management, OmniRoute integrations, capability routing. Evidence: `inventory.json` + archaeology findings in `.kiro/specs/operation-exodus/`.
- [x] 1.2 Machine-readable dependency & feature-parity inventory. Evidence: `.kiro/specs/operation-exodus/inventory.json` (vscode coupling map, pure-core list, feature parity, test infra).
- [x] 1.3 Identify VS Code API dependencies blocking headless execution. Evidence: `inventory.json` `vscode_dependency_inventory` (189 files, per-package breakdown, deep-vs-shim classification).

## Phase II — OpenCode compatibility (gates)

- [x] 2.1 Pin upstream OpenCode release + integration harness. Evidence: pinned `v2.5.1` (npm + git tag `d98c6c183c`); probe harness `tests/integration/opencode-probes/probe-runner.mjs` runs against a live `opencode serve`.
- [x] 2.2 Verify server plugins, custom tools, sessions, events, background execution, agents, model selection, providers, context transformation, permissions, persistent state, worktrees, GUI/TUI, remote execution, client-to-server. Evidence: `.kiro/specs/operation-exodus/phase2-opencode-compatibility.md` (14 capabilities verified from source) + 11/11 runtime probes passing.
- [x] 2.3 Executable API compatibility probes against pinned release. Evidence: `probe-runner.mjs` (P1–P9) all PASS against live server; prompt→interrupt lifecycle verified through OmniRoute provider.
- [x] 2.4 Local plugin loading verified (plain ESM + TS source both load). Evidence: live probe — `plugins: [{ package: "/abs/path" }]` → plugin `active`; custom tool registered.
- [x] 2.5 Verify SDK embedded host under Node (no bun-only APIs in SDK path). Evidence: `OpenCode.create()` under Node 24 returns a promise-based client with the full session API (create/prompt/interrupt/background/wait/...); session create + prompt succeed in-process.
- [ ] 2.6 Verify child-session result delivery (`<background-result>`) parsing + event ordering guarantees. REMAINING.

## Phase III — Runtime adapter & core engine

- [x] 3.1 RuntimeAdapter seam (transport-agnostic). Evidence: `plugins/opencode-menagerie/src/runtime-adapter.ts`.
- [x] 3.2 HttpRuntimeAdapter (opencode serve v2 API, Basic auth). Evidence: `src/http-adapter.ts` + 6 unit tests passing.
- [x] 3.3 Menagerie tool surface registered as native OpenCode tools (parallel_tasks, background_tasks, workflow_status, cancel_workflow, resume_workflow, get_capacity). Evidence: `src/index.ts`, `src/schemas.ts`; live agent invoked `get_capacity` end-to-end.
- [x] 3.4 EmbeddedRuntimeAdapter (`@opencode/sdk` in-process host). Evidence: `src/embedded-adapter.ts` + 7 unit tests; SDK embedded host verified under Node (`OpenCode.create()` → full session API). Exposed via `./embedded` export; runs in Menagerie's process, not the server.
- [x] 3.4a CRITICAL packaging constraint resolved: plugin must NOT resolve `effect`/`@opencode/plugin`/`@opencode/sdk` from its own node_modules (host `createForeignPackageFilter` rejects). Server entry uses HTTP adapter only; types via tsconfig paths; host provides `effect`/`@opencode/plugin` at runtime. Evidence: live `opencode serve` loads plugin `active`; tsc + eslint + 13/13 tests pass. See `phase2-opencode-compatibility.md`.
- [ ] 3.5 Extract pure orchestration core into platform-independent package(s); VS Code extension operates through extracted components. REMAINING.
- [ ] 3.6 Wire Menagerie worker dispatch (`runParallelTasks`) to the adapter instead of the VS Code inference loop. REMAINING.
- [x] 3.7 Phase 1 read-only integration (ADR §9 phase 1): event normalizer + session↔task correlation + read-only observation surface. Evidence: new package `packages/opencode-events` (31 unit tests; raw SSE events → `NormalizedAgentEvent`; `CompletionGate` implements ADR §5 — completion never inferred from assistant text; correlation via `menagerieTaskId` session metadata); engine `ObservationService` + read-only HTTP surface (`/executions`, `/executions/:id/events`, `/healthz` on `ENGINE_OBSERVATION_PORT`, default 8082); engine config `ENGINE_OBSERVATION_SERVER`/`ENGINE_OBSERVATION_PASSWORD`/`ENGINE_OBSERVATION_PORT`; live e2e against `opencode serve` v2.4.4 — session created with task metadata, observation correlated it (`/executions?taskId=…` → 1 session, phase `completed`), normalized event stream `session.created, turn.started, assistant.message, session.completed`. No scheduling changes, no writes to the OpenCode server.
- [x] 3.8 Phase 2 controlled execution (ADR §4/§9 phase 2): backend-neutral `AgentExecutionBackend` contract + OpenCode HTTP implementation + engine execution controller. Evidence: `packages/opencode-events` gains `backend.ts` (ADR §4 contract: createExecution/send/cancel/status/events/dispose + PermissionPolicy/WorktreePolicy) and `opencode-backend.ts` (`OpenCodeExecutionBackend` over the v2 API: session create with `menagerieTaskId`/`menagerieAttempt` metadata, permission-rule translation, immediate prompt, interrupt-based cancel, SSE event normalization); engine `ExecutionController` (task → attempt → session mapping, attempt counters, event-driven lifecycle, idempotent cancel) + `createControlServer` (POST /executions, GET /executions, POST /executions/:taskId/cancel on `ENGINE_CONTROL_PORT`, default 8083, gated by `ENGINE_CONTROL_ENABLED`); engine wiring feeds observed events into the controller. 40 package tests + 24 engine tests pass; tsc + eslint clean; tsup build succeeds. Live e2e against `opencode serve` v2.4.4: controller started attempt 1 → session created + prompted → observed lifecycle `session.created, turn.started, assistant.message, session.completed` → attempt tracked to `completed` → cancel correctly reported already-settled. Menagerie now controls execution (one session per attempt) instead of only observing.
- [x] 3.9 Phase 3 policy enforcement (ADR §6/§7/§9 phase 3): permission policy translation + approval relay + corrected v2 status mapping. Evidence: new `packages/opencode-events/src/policy.ts` — `compileCapabilityPolicy` translates Menagerie capability policy (allow/ask/deny actions + allowPaths) into the real OpenCode rule-array wire shape (`{action, resource, effect}` ordered rules, last-match-wins, deny emitted last so it wins; path restrictions emit a broad deny then prefix-scoped allows); `readOnlyPolicy` + `ROLE_POLICIES` (implementer/reviewer/tester/planner) + `policyForRole` (unknown roles → strict read-only default). Backend corrected: permission translation now emits the real rule array (was a wrong map shape); `status()` maps v2 session fields correctly (`time.busy` → executing, `outcome` succeeded/failed/interrupted → completed/failed/cancelled — the old `time.completed` field does not exist in v2); approval relay added — `permissions()` (GET /api/session/:id/permission) + `reply()` (POST …/permission/:requestID/reply, decision once|always|reject). Engine: `ExecutionController.permissions/reply` + control-server routes `GET /executions/:taskId/permissions` and `POST /executions/:taskId/permissions/:requestID/reply`. Wire shapes verified against upstream source (packages/schema/src/permission.ts, packages/core/src/permission/policy.ts, packages/protocol/src/groups/permission.ts). 57 package tests + 31 engine tests pass; tsc + eslint clean; tsup build succeeds.

## Phase IV — Persistence, recovery & lifecycle

- [x] 4.1 Durable task store + crash recovery (ADR §9 phase 4). Evidence: new `apps/engine/src/task-store.ts` — append-only JSON-lines journal (`tasks.journal.jsonl`) with in-memory projection, crash-safe line writes (torn-line guard prefixes a newline so a truncated record never merges with the next), automatic compaction at a threshold, last-write-wins per task/attempt key. `ExecutionController` accepts an optional `store` and persists task intent before session create, attempt records on start, phase transitions from events (including task-phase settlement), and cancellation; `rehydrate()` rebuilds in-memory attempt state from the journal after a restart (keeping the more advanced phase, restoring attempt counters so the next start is a fresh attempt). Engine wiring creates the store under `<workspace>/.menagerie/engine`, rehydrates, and reconciles on boot. 58 engine tests pass (11 new store/recovery tests); tsc + eslint clean; tsup build succeeds. Live e2e (`e2e-durable.ts`) against `opencode serve` v2.4.4: started an attempt, let it complete, simulated a crash (discarded process state), rebuilt the controller from the journal alone, rehydrated the attempt, and reconciled it against the live server — durable state survived, phase settled to `completed`.
- [x] 4.2 Recovery/reconciliation + retry policy (ADR §9 phase 4). Evidence: new `apps/engine/src/reconciler.ts` — `Reconciler.reconcileAll/reconcileAttempt` settles in-flight attempts against the live server (still running → executing; settled with outcome → corrected phase; session gone → failed with reconciliation note; unreachable server → left as-is for a later pass); terminal attempts/tasks are never re-settled. Retry policy: `canRetry` respects a `maxRetries` bound (default 2) and refuses completed tasks; `recordRetry` moves a failed task back to queued. Each retry is a NEW attempt (new session), never session reuse. Control surface gains `POST /reconcile` and `GET /tasks`. 11 reconciler tests + 3 control-server tests pass.
- [x] 4.3 Cancellation & recovery demonstrated. Evidence: durable cancellation persists (cancel reason recorded in the journal); the reconciliation pass settles a cancelled/failed task without resurrecting it; live e2e demonstrated the full crash→rehydrate→reconcile cycle against the real server (attempt reached `completed` through the journal alone).

## Phase V — Specs, verification & readers

- [ ] 5.1 Executable spec contracts (SpecCompiler/SpecGate/SpecVerifier) on the new runtime. REMAINING.
- [ ] 5.2 Workflow engine (create_spec/execute_spec/verify_spec/review_changes) on the new runtime. REMAINING.
- [ ] 5.3 Bounded reader/analysis integration (scout readers, Granite executor) on the new runtime. REMAINING.

## Phase VI — Benchmarks & performance

- [ ] 6.1 Benchmark harness (representative tasks per R8.3). REMAINING.
- [ ] 6.2 Performance/benchmark evidence report. REMAINING.

## Phase VII — NerveCenter & delivery

- [ ] 7.1 NerveCenter integration (query_memory, resolve_question). REMAINING.
- [ ] 7.2 Reproducible installation through supported OpenCode mechanisms. REMAINING.
- [ ] 7.3 Feature-parity matrix + known limitations + operator guide. REMAINING.
- [ ] 7.4 VS Code extension continues operating as a client of the new runtime. REMAINING.