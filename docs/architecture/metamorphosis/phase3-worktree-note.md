# Operation METAMORPHOSIS — Phase 3 note: per-worker worktrees

## Finding: `ctx.worktree` is not viable for this deployment's project layout

Per-worker git worktree isolation (the daytona/sandbox pattern) was evaluated as the
biggest win for safe parallel code changes. It is **blocked by a deployment constraint**,
not a plugin bug.

### Evidence (probed in the deployed pod, OpenCode v2.3.0 binary)

- `ctx.worktree` exists with `create/remove/list/refresh/reload/transform`.
- `ctx.location.project.id` resolves to a real project ID.
- `ctx.worktree.create({ projectID, name })` fails with
  **`Worktree.SourceDirectoryNotFoundError`**.
- The same failure occurs with an explicit `from: "/work/projects/serverless-cms"`.
- The project's canonical checkout is `/work/projects` — a **parent directory
  containing multiple git-repo subdirectories** (serverless-cms, nervecenter, flow),
  not a git repo itself.
- Sessions *can* be created scoped to a subdirectory (`ctx.session.create({ directory })`),
  but the worktree API is keyed to the project's canonical checkout.

### Root cause

OpenCode's worktree system "treats every worktree of a repository as part of one
project" and resolves worktree sources relative to "the project's main checkout."
`create` resolves the source directory via `source(projectID, input.from ?? row.worktree)`
and requires it to be a **registered** worktree source for the project. `/work/projects`
is not a git repo, so there is no valid source directory to clone from.

### Why we don't force it

- Restructuring projects so each is a single git repo is a **deployment/infrastructure
  change** (how the codehub controller registers projects and mounts `/work/projects`),
  outside the plugin's scope.
- Shipping a worktree feature that always throws `SourceDirectoryNotFoundError` would be
  worse than not shipping it.

### What we do instead (isolation that works today)

1. **Write-boundary permission rules** (already shipped): a worker's `filesWrite` /
   `readOnly` boundary is enforced as session-scoped permission rules, so workers
   physically cannot write outside their boundary. This prevents the most common
   parallel-edit collision.
2. **Per-worker session isolation**: each worker runs in its own OpenCode session
   (`ctx.session.create`), so conversation/context state never collides.
3. **Task-contract `filesWrite` ownership**: the orchestration layer can partition
   `filesWrite` across parallel workers so they don't target the same paths.

### What would unblock real worktrees

Register each project subdirectory as its own OpenCode project (one git repo per
project), or reconfigure the codehub controller so `/work/projects/<name>` is the
canonical checkout rather than `/work/projects`. Then `ctx.worktree.create` would work
and per-worker worktree isolation could be added on top.

## Status

Per-worker worktrees: **deferred** (deployment constraint documented). The isolation
guarantee is currently provided by write-boundary permission rules + session isolation
+ filesWrite partitioning.