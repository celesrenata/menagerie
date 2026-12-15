# @roo-code/telemetry

Telemetry service and client implementations for Menagerie. The package
provides a service wrapper that fans events out to registered
`TelemetryClient`s (interface defined in `@roo-code/types`), plus a PostHog
client implementation.

## TelemetryService

Deferred-initialization wrapper around telemetry clients. Create the singleton
once at activation (the extension currently creates it with **no** clients —
Menagerie does not send analytics), then use it throughout the codebase:

```typescript
import { TelemetryService } from "@roo-code/telemetry"

// At activation (throws if an instance already exists):
const telemetry = TelemetryService.createInstance()

// Later, anywhere:
const service = TelemetryService.instance // throws if not initialized
TelemetryService.hasInstance() // boolean guard

service.captureTaskCreated(taskId)
service.captureTaskCompleted(taskId, toolsUsed, messageCount, "attempt_completion")
service.captureModeSwitch(taskId, newMode)
service.updateTelemetryState(isOptedIn)

// Drain in-flight captures and shut down clients (deactivate):
await service.shutdown()
```

Key methods: `register(client)`, `setProvider(provider)` (supplies global
event properties via a `TelemetryPropertiesProvider`),
`updateTelemetryState(isOptedIn)`, `captureEvent(eventName, properties?)`,
`captureException(error)`, plus focused helpers (`captureTaskCreated`,
`captureTaskRestarted`, `captureTaskCompleted`, `captureLlmCompletion`,
`captureModeSwitch`, `captureToolUsage`, checkpoint/context helpers, etc.).

`shutdown()` drains in-flight client calls, then flushes/closes every client,
with bounded timeouts so extension deactivation can't hang on a stuck network
call.

## PostHogTelemetryClient

```typescript
import { PostHogTelemetryClient, TelemetryService } from "@roo-code/telemetry"

const telemetry = TelemetryService.createInstance()
telemetry.register(new PostHogTelemetryClient(debug))
```

Reads `POSTHOG_API_KEY` from the environment, respects the opt-in state and
VS Code's global telemetry level, excludes message/completion event bodies,
and filters git repository properties. Extend `BaseTelemetryClient` to build
other clients:

```typescript
import { BaseTelemetryClient } from "@roo-code/telemetry"
import type { TelemetryEvent } from "@roo-code/types"

class MyClient extends BaseTelemetryClient {
	async capture(event: TelemetryEvent): Promise<void> {
		/* ... */
	}
	async captureException(error: Error, additionalProperties?: Record<string, unknown>): Promise<void> {
		/* ... */
	}
	updateTelemetryState(didUserOptIn: boolean): void {
		/* ... */
	}
	async shutdown(): Promise<void> {
		/* ... */
	}
}
```

`BaseTelemetryClient`'s constructor takes an optional
`TelemetryEventSubscription` (`{ type: "include" | "exclude", events }`) and a
`debug` flag; subclasses may override `isPropertyCapturable()` and
`getEventProperties()`.

## Testing

```sh
pnpm --filter @roo-code/telemetry test
```
