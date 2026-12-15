# @roo-code/vscode-shim

A production-ready VS Code API mock for running Menagerie's extension code in
Node.js without VS Code installed. Used by `apps/cli` (agent mode) and
`apps/engine` (headless task engine) to host the extension bundle in a CLI
process.

**Note:** this package is `private: true` (workspace-internal); it is consumed
by the CLI/engine apps rather than published.

## Creating the mock

The main factory is `createVSCodeAPI` (alias of `createVSCodeAPIMock`):

```typescript
import { createVSCodeAPI } from "@roo-code/vscode-shim"

const vscode = createVSCodeAPI(extensionPath, workspacePath, identity, {
	appRoot: extensionPath, // where to locate resources like ripgrep
	storageDir: "/tmp/my-storage", // persistent state; defaults to ~/.vscode-mock
})

// Make the mock resolvable as the `vscode` module for the extension bundle:
;(global as Record<string, unknown>).vscode = vscode

// Then load and activate the extension bundle:
const extension = require(extensionPath + "/extension.js")
const api = await extension.activate(vscode.context)
```

Signature: `createVSCodeAPIMock(extensionRootPath, workspacePath, identity?, options?)`,
where `identity` is an optional partial `IdentityInfo` (`machineId`,
`sessionId`). The returned object implements the `vscode` surface: `Uri`,
`EventEmitter`, `Position`/`Range`/`Selection`, `ExtensionContext`,
`Disposable`, enums (`ConfigurationTarget`, `ViewColumn`, `DiagnosticSeverity`,
`UIKind`, etc.), plus `workspace`, `window`, `commands`, `env`, `languages`,
`tasks`, `extensions`, and `lm` APIs.

## Runtime configuration

The mock's workspace configuration can be pre-seeded so the extension reads
your settings instead of VS Code's:

```typescript
import { setRuntimeConfig, setRuntimeConfigValues, getRuntimeConfig, clearRuntimeConfig } from "@roo-code/vscode-shim"

setRuntimeConfigValues("menagerie", { someSetting: true })
getRuntimeConfig("menagerie.someSetting")
clearRuntimeConfig()
```

`MockWorkspaceConfiguration` is exported for direct use/testing of the
configuration store.

## Utilities

- `logs` / `setLogger(customLogger)` — the shim's internal logger; wire it to
  your own sink (the CLI does) via `setLogger`.
- `VSCodeMockPaths` — helpers for the mock's storage layout
  (`getGlobalStorageDir`, `getWorkspaceStorageDir`, `initializeWorkspace`, …).
- `machineIdSync` — deterministic machine-id derivation.

## Types

The package also exports the structural types the hosts type against,
including `IExtensionHost`, `ExtensionHostEventMap`, `ExtensionHostEventName`,
`IdentityInfo`, `Thenable`, `Disposable`, `TextDocument`, `WorkspaceFolder`,
`Memento`, `SecretStorage`, and `FileStat`.

## Testing

```sh
pnpm --filter @roo-code/vscode-shim test
```
