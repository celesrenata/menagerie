# Architecture Decision: Three-Plane Orchestration (Menagerie control plane / OpenCode execution plane / thin adapter)

**Status:** Proposed (2026-12-15) — supersedes the "OpenCode as execution engine" reading in the EXODUS mandate; reconciles with the existing Tier 1 sidecar design (`headless-task-engine-design.md`).
**Sources:** operator mandate (Operation EXODUS), upstream survey (subagent, 2026-12-15), Phase II probe evidence (`.kiro/specs/operation-exodus/phase2-opencode-compatibility.md`), existing `docs/architecture/headless-task-engine-design.md` (Tier 1, sidecar container, decision confirmed 2026-11-23).

## 1. Decision

Menagerie remains the **durable orchestration/control plane**. OpenCode is a **project-local execution plane**. A thin, backend-neutral **adapter** connects them. The OpenCode plugin is the inside-OpenCode half of the adapter — useful, but it must not own task state, scheduling, retries, worktree ownership, or the user-facing lifecycle.

```
                         Menagerie control plane
                         task DAG / scheduler
                         approvals / retries
                         task history / UI
                                 │
                         durable task store
                                 │
                         orchestration adapter
                       ┌─────────┴─────────┐
                       │                   │
                 OpenCode adapter      Other adapters
                       │                   │
                 OpenCode server         CLI / other runtimes
                       │
                 project sessions
                 worktrees / tools
```

Invariant: **a Menagerie task may use an OpenCode session, but a Menagerie task is not identical to an OpenCode session.**

## 2. Ownership boundaries

| Concern | Owner |
|---|---|
| Task identity, DAG, status, retries, cancellation policy, worktree assignment, persistence, history, recovery | Menagerie |
| Prompt interpretation, model requests, tool execution, permission enforcement, file ops, session history, provider config, worktree execution | OpenCode |
| Task↔session correlation, event normalization, policy translation, cancellation enforcement, error normalization, restart reconciliation | Adapter |

The adapter must not duplicate OpenCode's agent loop or Menagerie's scheduler.

## 3. Session mapping

```
Menagerie task
    └── execution attempt
          └── OpenCode session
                └── project/worktree
```

One task may have many sessions (retries, model changes, context recovery, review passes, implementation/review separation, compaction, worker replacement, operator intervention). Attempts are stored in Menagerie's durable state, not only in OpenCode.

## 4. Adapter contract (backend-neutral)

```ts
interface AgentExecutionBackend {
  createExecution(input: { taskId: string; attempt: number; projectPath: string; prompt: string; agent?: string; model?: string; permissions?: PermissionPolicy; worktree?: WorktreePolicy }): Promise<ExecutionHandle>
  send(input: { taskId: string; sessionId: string; prompt: string; metadata?: Record<string, unknown> }): Promise<void>
  cancel(input: { taskId: string; sessionId: string; reason: string }): Promise<void>
  status(input: { taskId: string; sessionId: string }): Promise<ExecutionStatus>
  events(input: { taskId: string; sessionId: string; after?: string }): AsyncIterable<NormalizedAgentEvent>
  dispose(input: { taskId: string; sessionId: string }): Promise<void>
}
```

Implementations: `OpenCodeExecutionBackend` (HTTP/embedded), future `CliExecutionBackend`, future `DirectProviderBackend`. The current `RuntimeAdapter` in `plugins/opencode-menagerie` is the seed of this contract and will be reshaped toward it.

## 5. Event mapping & completion

OpenCode events (`session.idle`, `session.error`, `message.part.updated`, `permission.updated`, `session.diff`, `file.edited`, …) are normalized into Menagerie events. **Completion is never inferred from "last assistant message".** Completion requires: session idle, no active tool calls, no unresolved permissions, no queued retry, Menagerie-verified acceptance criteria, checkpoint recorded.

## 6. Permissions & worktrees

- Menagerie owns which task may edit which worktree and which tools a role may use; it translates its policy into OpenCode permission rules. OpenCode enforces per-action; Menagerie surfaces approvals tied to task+attempt.
- Menagerie owns task/worktree lifecycle; OpenCode executes inside the worktree; the adapter records path/branch/ownership and reconciles physical state. Never let both planes independently own the same worktree.

## 7. Reconciliation with existing work

- The Tier 1 sidecar design (`apps/engine`, `headless-task-engine-design.md`) already moves the engine out of the IDE extension host into a lifecycle-independent sidecar. This decision is consistent: the sidecar hosts the **control plane**; OpenCode (separate container, `:4096`) is the **execution plane**; the adapter lives in the sidecar.
- The `opencode` container in the user pod is explicitly "a separate product, not our engine" — this decision keeps it that way.
- The plugin built in Phase II/III (`plugins/opencode-menagerie`) is repositioned: it remains the inside-OpenCode adapter half (tools/commands/RPC/policy), while durable orchestration stays in Menagerie. The tool surface (`parallel_tasks`, `background_tasks`, …) becomes the adapter's remote-control surface, not the scheduler.

## 8. Version compatibility

- Deployed OpenCode image may lag upstream (survey observed 2.3.0 vs 2.5.1 source). The adapter must be tested against the **deployed image digest**, not just latest. Keep adapter versions tied to image versions; re-run contract tests on upgrade.
- Phase II probes were run against the installed CLI (v2.4.4) and upstream source (v2.5.1); the probe harness is re-runnable against any pinned image.

## 9. Implementation phases (adapter-centric)

1. **Read-only integration** — observe OpenCode events, correlate sessions to tasks, display status/tool activity/permission requests. No scheduling changes.
2. **Controlled execution** — one OpenCode session per task attempt: create, prompt, stream events, cancel, record session ID, handle errors, bind worktree.
3. **Policy enforcement** — permission policy translation, tool allow/deny, path/worktree restrictions, role-specific agent/model selection, approval UI.
4. **Durable orchestration** — durable task store, execution attempts, recovery/reconciliation, retry policies, worktree ownership, checkpointing, backend health checks. (Merges with Tier 1 sidecar M1–M4.)
5. **Multi-backend support** — backend-neutral adapter, CLI backend, direct provider backend, capability discovery.
6. **Plugin enhancements** — Menagerie tools/commands/context injection/handoff artifacts/RPC inside OpenCode.

## 10. What not to do

- Do not put the task graph inside OpenCode session metadata.
- Do not make the plugin the scheduler.
- Do not infer completion from message text.
- Do not couple Menagerie task state to the VS Code extension host.
- Do not let OpenCode and Menagerie both own worktrees.
- Do not expose raw OpenCode events directly to users; normalize them.
- Do not rely on a single session per task forever.

## 11. Consequences

- The Phase II/III plugin work remains valid but is repositioned as the adapter's in-OpenCode half.
- Task 3.5/3.6 (core extraction, worker dispatch wiring) must target the sidecar control plane, not the plugin.
- New contract tests must run against the deployed image digest (§8).
- The `AgentExecutionBackend` contract (§4) becomes the stability boundary; `RuntimeAdapter` evolves into it.