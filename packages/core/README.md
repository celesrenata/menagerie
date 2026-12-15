# @roo-code/core

Platform-agnostic core functionality for Menagerie. This package contains code
that runs outside the VS Code extension host (CLI, browser/webview) and must
not import the `vscode` module.

## Entry points

The package exposes three subpath exports:

- `@roo-code/core` — full surface (custom tools, debug logging, message utils,
  task history, worktree management).
- `@roo-code/core/cli` — CLI-safe subset: debug logging, message utils, and
  task history.
- `@roo-code/core/browser` — browser-safe subset: message utils only (usable
  in `webview-ui`).

## Custom tools

`CustomToolRegistry` loads and holds custom tool definitions from tool
directories (`.ts`/`.js` files exporting `CustomToolDefinition` values):

```typescript
import { customToolRegistry, formatNative } from "@roo-code/core"

// Load tools from a directory (or use loadFromDirectories / *IfStale variants).
const result = await customToolRegistry.loadFromDirectory("/path/to/tools")

// Inspect registered tools.
const tools = customToolRegistry.getAll()

// Serialize for API responses or convert to native OpenAI function tools.
customToolRegistry.getAllSerialized()
formatNative(tools[0])
```

Other exports: `CustomToolRegistry`, `serializeCustomTool`,
`serializeCustomTools`, `formatNative`.

## Debug logging

File-based debug logging (writes to `~/.roo/cli-debug.log`), intended for CLI
and TUI contexts where stdout/stderr must stay clean:

```typescript
import { setDebugLogEnabled, debugLog, DebugLogger } from "@roo-code/core/cli"

setDebugLogEnabled(true) // disabled by default
debugLog("handleModeSwitch", { mode: newMode, configId })

const log = new DebugLogger("ClineProvider")
log.debug("handleModeSwitch", { mode: newMode })
log.warn("somethingOdd", { detail })
```

## Message utils

Helpers for consolidating task message streams:

- `consolidateTokenUsage`, `hasTokenUsageChanged`, `hasToolUsageChanged`
- `consolidateApiRequests`
- `consolidateCommands`, `COMMAND_OUTPUT_STRING`
- `safeJsonParse`

## Task history

`readTaskSessionsFromStoragePath(storageBasePath)` reads persisted task
sessions (`tasks/` storage layout, `history_item.json` + `_index.json`) and
returns `TaskSessionEntry[]`.

## Worktree management

Platform-agnostic git worktree operations (no VS Code dependencies):

```typescript
import { worktreeService, worktreeIncludeService } from "@roo-code/core"

await worktreeService.checkGitInstalled()
await worktreeService.listWorktrees(cwd)
await worktreeService.createWorktree(cwd, { path: worktreePath, branch, baseBranch, createNewBranch: true })
await worktreeService.deleteWorktree(cwd, worktreePath)

await worktreeIncludeService.hasWorktreeInclude(dir)
await worktreeIncludeService.getStatus(dir)
```

Also exported: `WorktreeService`, `WorktreeIncludeService`, worktree types
re-exported from `@roo-code/types` (`Worktree`, `BranchInfo`,
`CreateWorktreeOptions`, `WorktreeIncludeStatus`, etc.).

## Testing

```sh
pnpm --filter @roo-code/core test            # all tests
pnpm --filter @roo-code/core test:unit       # unit tests only
pnpm --filter @roo-code/core test:integration
```
