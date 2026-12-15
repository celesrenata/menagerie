# @roo-code/fleet

OmniRoute fleet topology toolkit: a KDL-based `Fleet_Inventory` pipeline
(parser → printer → validator → route compiler → reconciler → observer →
evaluator), an HTTP client for the OmniRoute management API with secret
redaction/resolution helpers, and the `fleetctl` CLI.

`fleetctl` is read-only by default: `validate`, `compile`, `drift`, `plan`,
`metrics`, `estimate`, and `evaluate` issue only reads. `apply` and `rollback`
are the only writers and each demands interactive per-invocation confirmation.

## CLI

```sh
fleetctl validate <file>                  # parse + validate a Fleet_Inventory KDL file
fleetctl compile <file> [-i <id>]         # compile the Desired_Route_State per instance
fleetctl drift <file> [-i <id>]           # compile + report drift against live instances
fleetctl plan <file> [-i <id>]            # dry-run Change_Plan for one instance
fleetctl apply <file> [-i <id>] [--confirm-deletions]   # WRITER; confirm interactively
fleetctl rollback <backupId> <file> -i <id>             # WRITER; confirm interactively
fleetctl metrics <window> <file>          # observer metrics for a 1h/24h/7d window
fleetctl estimate <revision> <file>       # free local slot fractions for a candidate revision
fleetctl evaluate <file>                  # post-deployment arrangement evaluation
```

All commands accept `-r, --revision <commit>` to target a specific
`Fleet_Inventory_Revision`. Exit codes are non-zero on rejected inventories
or unconfirmed writes.

## Library API

The toolkit is composed of small functions with injectable dependencies;
fallible boundaries return a `Result<T, E>` (`ok`/`err`) instead of throwing.

### Inventory (KDL in, typed model out)

```typescript
import { parse, inventoryPrinter, createInventoryValidator, adapt } from "@roo-code/fleet"

const parsed = parse(kdlDocument) // Result<ParsedDocument, ParseError>
if (parsed.ok) {
	const grouped = adapt(parsed.value) // loose document -> validator's grouped document
	const validation = createInventoryValidator().validate(grouped)
}
```

The validator returns grouped `ValidationResult`s (`Violation[]`) over a
`FleetInventory` model (defined in `@roo-code/types`). `inventoryPrinter`
renders a typed model back to canonical KDL.

### Route compiler

```typescript
import { compile, routeCompiler, type DesiredRouteState } from "@roo-code/fleet"

const result = compile(inventory, revision) // CompileResult: per-instance Desired_Route_State or CompileFailure
```

Lane ordering, capacity, and concurrency allocation helpers (`orderLaneTargets`,
`resolveDeviceAllocation`, etc.) are also exported.

### Reconciler (the only writer paths)

```typescript
import { apply, rollback, type ChangePlan, type OperatorConfirmation } from "@roo-code/fleet"

// apply() takes a Change_Plan, an interactive OperatorConfirmation, and an
// ApplyDeps bag; it backs up routes, writes, reads back, and restores on failure.
// rollback() restores a Route_Backup with checksum + drift verification.
```

Read-only reconcile helpers: `detectDrift`, `plan`, `preflightCheck`,
`onboardPlan`, and `decommission`.

### Observer and evaluator

- `metrics(window, opts)` / `metricsOverWindow(...)` — metrics reports backed
  by an `ObserverStore` (SQLite via `better-sqlite3`, or in-memory stores).
- `estimateFreeLocalSlots(input)` and `evaluate(...)` — capacity evaluation
  for candidate revisions.

### OmniRoute client

```typescript
import { HttpOmniRouteClient, FileAndEnvSecretResolver, nodeSecretSource, resolveSecret } from "@roo-code/fleet"

const client = new HttpOmniRouteClient({
	baseUrl: "https://cluster.example:8080",
	managementSecretRef: "secretfile:/etc/omniroute/management-key", // or "secret:<ENV_NAME>"
	managementSecretFieldPath: "secrets.management_key",
	secretResolver: new FileAndEnvSecretResolver(nodeSecretSource()),
})
```

`HttpOmniRouteClient` talks to the OmniRoute management API (combos,
connections, context overrides, call logs, advertised models). Secrets are
resolved at use time with `resolveSecret`/`resolveSecretOrThrow`
(`FileAndEnvSecretResolver` for production); all logged bodies pass through
`redactBodySummary`/`redactSecretValues` with a `REDACTION_MARKER`, so no
management key or secret is ever printed.

## Testing

```sh
pnpm --filter @roo-code/fleet test
```
