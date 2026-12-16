# Operation CONVERGENCE — Execution-Path Integration Matrix

**Phase 1 deliverable.** Records, for every component, the production entry
point, calling component, invocation conditions, input/output contracts,
persistence behavior, error handling, and live execution evidence — and whether
the component is invoked by real execution or only referenced by tests.

**Baseline commit:** `d93e757ed` (tag `synapse-baseline`)
**Deployed image:** `sha256:0dc1acffcc8f3f3676a30e7b5a034d21551f086ec933bbee7afaaf46b2cfedaa`
**OpenCode version:** v2.3.0
**Test suite:** 234 passing · type-check clean · lint clean · build 748.8kb

---

## Current execution path (ctx-adapter.ts — the authoritative lifecycle)

The deployed plugin's authoritative execution path is `CtxRuntimeAdapter`
(`src/ctx-adapter.ts`), selected by `resolveAdapter(ctx)` in `src/index.ts` when
the in-process `ctx.session` surface is available (the server-plugin case). The
HTTP adapter is the fallback for remote `opencode serve`.

`submitBatch()` → `#drainQueue()` → `#launch()` → `#runWorker()` →
`#runVerification()` → `#notifyWorkerSettled()` → `#drainQueue()` (recursive).

## Integration matrix

| Component | Module | Production entry point | Invoked by real execution? | Notes |
|---|---|---|---|---|
| Tool surface (9 tools) | `index.ts` | `ctx.tool.transform` | **YES** | parallel_tasks, background_tasks, workflow_status, cancel_workflow, resume_workflow, get_capacity, handoff_record, worker_memory, menagerie_events |
| Task schemas | `schemas.ts` | tool input parsing | **YES** | validate every tool input |
| Runtime adapter | `runtime-adapter.ts` / `ctx-adapter.ts` / `http-adapter.ts` | `resolveAdapter(ctx)` | **YES** | ctx-adapter is authoritative in the server plugin |
| Policy scheduler | `scheduler.ts` | `PolicyScheduler` in `#drainQueue` | **YES** | concurrency ceiling + dependency order + capacity |
| Write-collision detection | `scheduler.ts` `detectWriteCollisions` | `submitBatch` pre-flight | **YES** | warns on overlapping write boundaries |
| Verification gate | `verification-gate.ts` | `#runVerification` | **YES** | independent verifier + bounded fixer loop |
| Workspace isolation | `workspace-isolation.ts` | `#launch` (provision) + `#applyWriteBoundary` + `#releaseIsolation` | **YES** | per-worker isolated workspace, write-boundary scoping |
| Worker memory | `worker-memory.ts` | `worker_memory` tool + context hook | **YES** | structured task state; durable via ctx.storage |
| Handoff | `handoff.ts` | `handoff_record` tool + rpc-bridge | **YES** | durable via ctx.storage |
| RPC bridge | `rpc-bridge.ts` | `createRpcBridge` | **YES** | worker→parent RPC |
| Orchestration guidance | `orchestration-guidance.ts` | `session.context` hook | **YES** | injected into primary agent system prompt |
| Context injection | `context-injection.ts` | (referenced) | **PARTIAL** | module exists; ctx-adapter builds its own prompt via `buildWorkerPrompt` |
| **Workflow graph** | `workflow-graph.ts` | — | **NO (test-only)** | NOT imported by ctx-adapter; scheduler uses a static task array |
| **Dynamic graph** | `dynamic-graph.ts` | — | **NO (test-only)** | NOT imported by ctx-adapter |
| **Adaptive scheduling** | `adaptive-scheduling.ts` | — | **NO (test-only)** | NOT imported; scheduler admission is dependency-order only |
| **Context economy** | `context-economy.ts` | — | **NO (test-only)** | NOT imported; worker prompt is built ad hoc |
| **Verification intelligence** | `verification-intelligence.ts` | — | **NO (test-only)** | NOT imported; gate uses binary pass/fail |
| **Durable recovery** | `durable-recovery.ts` | — | **NO (test-only)** | NOT imported; no startup reconciliation |
| **Benchmark** | `benchmark.ts` | — | **NO (test-only)** | harness exists; not driven by real execution |

## The integration gap (what CONVERGENCE must close)

The ctx-adapter (authoritative execution path) currently invokes only:
**scheduler, verification-gate, workspace-isolation, worker-memory, handoff,
rpc-bridge, orchestration-guidance.**

The following SYNAPSE modules are **built and tested but NOT wired into real
execution** (test-only or module-only):

1. **`workflow-graph.ts` / `dynamic-graph.ts`** — the scheduler consumes a static
   `WorkerTask[]` array, not the authoritative durable graph. No live graph
   mutation, no persistence of the workflow graph, no dynamic replanning.
2. **`adaptive-scheduling.ts`** — admission is dependency-order only; no
   critical-path / queue-aging / fairness / failure-aware ordering.
3. **`context-economy.ts`** — the worker prompt (`buildWorkerPrompt`) is built ad
   hoc; no context envelope, no dedup, no incremental updates, no token
   measurement.
4. **`verification-intelligence.ts`** — the gate is binary pass/fail; no
   evidence-driven per-criterion verification, no failure classification.
5. **`durable-recovery.ts`** — no startup reconciliation of persisted graphs
   against live sessions; workflow state is not persisted across restarts.
6. **`benchmark.ts`** — the harness exists but is not driven by real execution
   measurements.

## Authoritative-state problem

There are currently **competing state machines**:
- `CtxRuntimeAdapter.#status` / `#batches` (in-memory, authoritative for the
  running adapter).
- `WorkflowGraph` (durable, but not used by the adapter).

CONVERGENCE must unify these: the scheduler must consume the authoritative
`WorkflowGraph`, and the adapter's in-memory status must be a projection of (or
reconciled with) the graph, so there is one authoritative workflow state.

## Persistence behavior (current)

- `worker-memory`, `handoff`: durable via `ctx.storage` (positional signature,
  verified live). Survive plugin reload.
- `workflow-graph`: `createGraphPersistence` exists but is **not wired** into the
  adapter; graphs are not persisted in production.
- `durable-recovery`: `transactionalPersistence` + `reconcile` exist but are
  **not wired** into plugin initialization.

## Error handling (current)

- Task validation rejects malformed contracts before touching the server.
- Isolation provisioning is best-effort (falls back to write-boundary rules).
- Write-boundary application is best-effort (prompt still carries the boundary).
- Verification/fixer loop is bounded (`maxIterations`, default 2).
- Worker failures settle as `failed`/`cancelled`; a launch failure frees a slot.

## Live execution evidence (baseline)

- Tools present and callable (`parallel_tasks` confirmed via clean check).
- Orchestration guidance injected into primary agent system prompt (system part
  4: "## Delegation & orchestration (Menagerie)").
- Durable persistence round-trips via positional `ctx.storage` (verified live).
- 234 unit tests pass; build/lint/type-check clean.

## Integration plan (Phases 2–9)

1. **Unify state:** introduce a `WorkflowGraph` as the authoritative state in the
   adapter; project `#status` from it (or reconcile). Persist the graph via
   `createGraphPersistence`.
2. **Adaptive admission:** wire `adaptive-scheduling.orderAdmissible` into
   `#drainQueue` so admitted order uses critical-path/aging/fairness, with the
   PolicyScheduler as the enforcement layer.
3. **Context envelope:** build the worker prompt via `context-economy.buildEnvelope`
   + `renderEnvelope` instead of ad hoc `buildWorkerPrompt`; measure tokens.
4. **Verification intelligence:** wire `verification-intelligence.decideVerification`
   into `#runVerification` for evidence-driven per-criterion verification +
   failure classification.
5. **Durable recovery:** wire `durable-recovery.reconcile` into plugin init;
   reconcile persisted graphs against live sessions on startup.
6. **Execution tracing:** emit a structured trace per worker through the existing
   event system (`#record`), covering every meaningful module invocation.
7. **Live qualification (C01–C12):** exercise the integrated path against a real
   OpenCode server.
8. **Benchmark:** drive `benchmark.ts` with real measurements.