# Operation METAMORPHOSIS — Phase 7 Release Notes

**Status:** Complete (core platform shipped + deployed)
**Branch:** `feature/operation-exodus`
**Deployed engine image:** `registry.celestium.life/nervecenter/menagerie-engine@sha256:e1a2a27b7cc7b682510a8adc4397b854009dc9a362209b86a9e2b5178cbb459b`

---

## What METAMORPHOSIS delivered

The Menagerie OpenCode plugin is now an **autonomous orchestration platform**
running natively inside OpenCode, not a thin tool shim. It ports Menagerie
core's differentiating capabilities (DAG scheduling, verification/rework,
handoffs, memory, write boundaries) onto OpenCode's native primitives.

### Phase 1 — Audit & Design (`phase1-audit.md`)
Mapped every Menagerie core capability to a disposition (Port / Port-extend /
Native / Sidecar-retire) against the deployed OpenCode plugin API. Verified the
deployed binary (v2.3.0) exposes the modern `setup(ctx)` API: transform hooks
(tool/agent/command/mcp/model/provider/skill), `session.synthetic`,
`permission.hook`, `ctx.storage`, `ctx.worktree`, `ctx.session.hook`.

### Phase 2 — Tool parity
Worker prompts orient the model to OpenCode's native tools (`read`/`edit`/
`write`/`bash`/`grep`/`glob`/`webfetch`/`task`/`todowrite`/`skill`) instead of
Menagerie's VS Code tool names, so workers use the tools actually present.

### Phase 3 — Autonomous orchestration
- **Verification/rework loop** (`verification-gate.ts`): implementer →
  independent verifier → bounded fixer loop. The implementer is never the sole
  source asserting its own correctness. Pure decision functions
  (`decideVerifierScheduling`, `gateParentOutcome`, `decideFixerLoop`) + adapter
  integration.
- **Write-boundary collision detection** (`scheduler.ts`): `detectWriteCollisions`
  warns (non-fatal) when parallel workers declare overlapping `filesWrite`
  paths. Complements the per-session write-boundary permission rules, which keep
  each worker inside its own boundary but cannot see across tasks.
- **Durable handoff artifacts** (`handoff.ts`): `HandoffStore` backed by
  `ctx.storage` — survives across worker sessions and plugin reloads.
- **Worker memory** (`worker-memory.ts`): structured per-task `AutonomousTaskState`
  (objective, constraints, decisions, assumptions, work, files touched,
  blockers, evidence, next actions) kept out-of-band from the transcript,
  durable via `ctx.storage`. Exposed as the `worker_memory` tool.
- **Per-worker worktrees:** blocked by the deployment's project layout (see
  `phase3-worktree-note.md`). Isolation is instead provided by write-boundary
  permission rules + per-worker session isolation + filesWrite partitioning.

### Phase 4 — Native integrations
- **Orchestration commands** (`menagerie-status`, `menagerie-capacity`) registered
  via `ctx.command.transform` — first-class `/name` entry points.
- Verified in the deployed build: `command.add` persists; `agent.add` /
  `skill.add` do **not** (the editor accepts the call but the entry is absent
  after reload — consistent with the AgentEditor-has-no-add limitation). So
  commands are the reliable native-integration surface here.

### Phase 6 — Polish
- **Observability event log** (`OrchestrationEvent`): bounded (500) ring buffer
  of lifecycle events (batch.submitted, worker.queued/executing/completed/
  failed/cancelled/unverified, worker.verifier/fixer, batch.finished). Exposed
  via `RuntimeAdapter.events()` and the `menagerie_events` tool.
- **Context compaction awareness**: hooks the session `context` and `compaction`
  events to inject/preserve worker memory across compaction, mirroring
  Menagerie's autonomousTaskState out-of-band design.

### Phase 5 — Multi-backend
Three runtime adapters behind one `RuntimeAdapter` contract:
- `CtxRuntimeAdapter` (in-process `ctx.session`; the server plugin default — no
  password needed, already authenticated).
- `HttpRuntimeAdapter` (remote `opencode serve`, Basic auth).
- `EmbeddedRuntimeAdapter` (`@opencode/sdk` embedded host, headless).
Selection: explicit `options.adapter` wins → ctx (in setup) → HTTP fallback.

---

## Tool surface (9 tools)

`parallel_tasks`, `background_tasks`, `workflow_status`, `cancel_workflow`,
`resume_workflow`, `get_capacity`, `handoff_record`, `worker_memory`,
`menagerie_events`.

Plus 2 native commands: `/menagerie-status`, `/menagerie-capacity`.

---

## Testing

- **106 tests pass** across 9 test files (scheduler, verification-gate,
  handoff, worker-memory, ctx-adapter, http-adapter, embedded-adapter,
  rpc-bridge, context-injection).
- TypeScript type-check clean; esbuild bundle 743 KB.

---

## Deployment

The plugin bundle is baked into the **menagerie-engine** image
(`plugins/opencode-menagerie/dist/index.js` → `/opt/menagerie/opencode-plugin/
index.js`), and an init container in each user pod copies it into
`$HOME/.config/opencode/plugins/menagerie.js`.

To ship: rebuild the engine image (`build-image.sh`), then update the codehub
controller's `CODEHUB_ENGINE_IMAGE` env to the new digest. New pods pick up the
plugin automatically. The existing pod's PVC was updated in place so the current
session runs the new plugin immediately.

**Engine image built & pushed:** `sha256:e1a2a27b...` (contains the full
METAMORPHOSIS plugin, verified: `worker_memory` present, 760875 bytes).
**Controller updated:** `codehub` deploy env `CODEHUB_ENGINE_IMAGE` → new
digest; rollout completed.

---

## Known limitations / deferred

- **Per-worker worktrees:** blocked by the deployment's project layout (the
  project canonical checkout is a parent dir of git-repo subdirs, not a git
  repo). Documented in `phase3-worktree-note.md`; would need one git repo per
  project to unblock.
- **Agent/skill registration via transform:** not supported in the deployed
  build (`add` accepts but does not persist). Commands are the reliable
  native-integration surface.
- **OmniRoute-aware model routing:** deferred by operator choice (Phase 3).
  Capacity reporting uses the provider inventory; true slot/pressure lives in
  OmniRoute's API, unreachable from the sanitized plugin env.