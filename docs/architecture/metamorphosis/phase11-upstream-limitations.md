# Operation SYNAPSE — Phase 11: Upstream Collaboration (OpenCode limitations)

**Status:** Draft for review
**Deployed OpenCode:** binary reports `v2.3.0`; bundles the modern `setup(ctx)`
plugin API (verified live in the pod: `PluginContextProvider`,
`session.synthetic`, `permission.hook`, `tool.transform`, `agent.transform`,
`command.transform`, `mcp.transform`, `session.hook`, `worktree.*`,
`storage.*`, `event.subscribe`, `rpc.register`, `generate.text` all present).

This document records genuine OpenCode limitations encountered while implementing
Operation SYNAPSE, each with an exact version, a minimal reproduction, the
expected vs. observed behaviour, and a proposed generic improvement. The goal is
small upstream improvements rather than permanent downstream workarounds. No
private infrastructure details or proprietary code are included.

---

## Limitation 1 — `agent.add` / `skill.add` do not persist through transform

**Version:** OpenCode v2.3.0 (deployed binary; bundles the modern plugin API).

**Minimal reproduction:**
```ts
export default {
  id: "repro",
  setup: async (ctx) => {
    await ctx.agent.transform((editor) => {
      editor.add({ name: "my-agent", description: "x", /* ... */ })
    })
    // After setup completes and the host reloads/queries agents:
    const agents = await ctx.agent.list()
    // `my-agent` is absent.
  },
}
```

**Expected behaviour:** An agent (or skill) added via `ctx.agent.transform` /
`ctx.skill.transform` persists and is visible via `ctx.agent.list()` /
`ctx.skill.list()` after setup, consistent with `ctx.command.transform` (where
`editor.add` DOES persist and the command is invocable).

**Observed behaviour:** The editor accepts the `add` call without error, but the
entry is absent after setup/reload. `command.add` persists; `agent.add` and
`skill.add` do not.

**Impact:** Menagerie cannot register custom agents or skills as native
OpenCode entities. Orchestration roles (implementer/verifier/fixer) must be
expressed as worker prompts + session configuration rather than first-class
agents, and the reliable native-integration surface is limited to commands.

**Proposed generic improvement:** Make `agent.transform` / `skill.transform`
editors persist added entries the same way `command.transform` does, so the
transform surface is consistent across agents/skills/commands. If the omission
is intentional (e.g. agents must be declared in config), document it and
provide a supported programmatic registration path.

**Tests:** A plugin that adds an agent via transform and asserts its presence
in `ctx.agent.list()` after setup; same for skills.

---

## Limitation 2 — Project-level worktrees blocked when the project directory is
## not a git repository

**Version:** OpenCode v2.3.0 (deployed binary).

**Context:** In the CodeHub deployment, the OpenCode project directory
(`/work/projects`) is a non-git parent directory containing independent git
repositories (`nervecenter`, `serverless-cms`, `flow`). OpenCode resolves a
session's project — and therefore its worktree source — from the session's
working directory.

**Minimal reproduction:**
```ts
// Session cwd is a directory that is NOT a git repo but CONTAINS git repos.
const projectID = ctx.location.project.id // resolves to the non-git parent
await ctx.worktree.list({ projectID })    // OK — returns the parent as a source
await ctx.worktree.create({ projectID, name: "wt" })
// => Worktree.SourceDirectoryNotFoundError
```

**Expected behaviour:** When a project directory contains git repositories, a
plugin (or user) can create a worktree from one of those repositories, or
OpenCode treats each contained repository as its own project so worktrees are
available.

**Observed behaviour:** `ctx.worktree.create` fails with
`Worktree.SourceDirectoryNotFoundError` because the project's worktree source
resolves to the non-git parent directory, which has no `.git` to branch from.
`session.create` / `session.update` `directory`/`cwd` options are accepted but
**ignored** — the session location is fixed to the parent session's project, so
a worker session cannot be relocated into a worktree through the session API.

**Verified workaround (downstream, not upstream):** When a session runs *inside*
a git repository (e.g. `/work/projects/nervecenter`), OpenCode resolves a proper
git project identity and `ctx.worktree.create` / `remove` work. Menagerie's
`WorkspaceIsolator` therefore provisions a worktree when the parent project is a
git repo and falls back to an explicitly managed checkout directory otherwise.

**Proposed generic improvement (pick one):**
1. When a project directory is not a git repo but contains git repositories,
   discover and register each contained repository as its own project, so
   worktrees are available per repository. (Matches how users actually lay out
   multi-repo workspaces.)
2. Allow `session.create` to accept a `directory`/`projectID` that overrides the
   inherited project, so a plugin can spawn a worker session rooted at a
   specific git repository (and its worktrees) without changing the parent
   session.
3. Document that `worktree.create` requires the *project* directory itself to be
   a git repo, and provide a first-class "worktree from subdirectory" path.

**Tests:** Create a project whose directory contains a git repo; assert
`worktree.create` succeeds against the contained repo (option 1), or assert
`session.create({ directory })` roots the session at the given repo (option 2).

---

## Limitation 3 — `session.create` / `session.update` ignore `directory`/`cwd`

**Version:** OpenCode v2.3.0 (deployed binary).

**Minimal reproduction:**
```ts
const s = await ctx.session.create({ title: "t", directory: "/some/other/repo" })
const got = await ctx.session.get({ sessionID: s.id })
// got.location.directory === the parent session's directory, NOT "/some/other/repo"
```

**Expected behaviour:** A session created with an explicit `directory` (or
updated with one) is rooted at that directory, so a plugin can run a worker in a
specific repository/worktree.

**Observed behaviour:** The `directory`/`cwd`/`worktree` fields are accepted
without error but ignored; the session location is fixed to the parent session's
project directory.

**Impact:** Menagerie cannot relocate a worker session into an isolated
worktree or a specific repository through the session API; it must instead
instruct the worker (via prompt + write-boundary permission rules) to operate
inside a target directory. This is a workaround, not true isolation.

**Proposed generic improvement:** Honour an explicit `directory`/`projectID` on
`session.create` / `session.update` (see Limitation 2, option 2), so a plugin
can root a worker session at a chosen repository/worktree.

**Tests:** Create a session with `directory` set to a different repo; assert
`session.get().location.directory` reflects it.

---

## Summary of proposed upstream changes

| # | Limitation | Proposed fix | Priority |
|---|---|---|---|
| 1 | `agent.add`/`skill.add` do not persist | Persist transform-added agents/skills like commands | Medium |
| 2 | Worktrees blocked when project dir is not a git repo | Discover contained repos as projects, or allow per-session project override | High |
| 3 | `session.create/update` ignore `directory` | Honour explicit directory/projectID on session create/update | High |

Limitations 2 and 3 are the same underlying issue (session project identity is
fixed to the parent) and would be resolved together by option 2/3 above.

These are prepared for review. They are **not** automatically published; private
infrastructure details (pod layout, registry paths, credentials) are excluded.