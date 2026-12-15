# @roo-code/cloud

Roo Code Cloud services for Menagerie: authentication (Clerk-backed),
organization/user settings, cloud API access, task sharing, and a persisted
retry queue. Used by the extension host (`src/extension.ts`,
`src/core/webview/ClineProvider.ts`) — it expects a VS Code `ExtensionContext`.

## CloudService

Singleton entry point. Create it once at extension activation, then read it
via `CloudService.instance`:

```typescript
import { CloudService } from "@roo-code/cloud"

if (!CloudService.hasInstance()) {
	await CloudService.createInstance(context, log, {
		"auth-state-changed": (state) => {
			/* ... */
		},
		"settings-updated": () => {
			/* ... */
		},
	})
}

const cloud = CloudService.instance

if (cloud.isAuthenticated() && cloud.hasActiveSession()) {
	const organizations = await cloud.getOrganizationMemberships()
	const settings = cloud.getOrganizationSettings()
}

// Cleanup (deactivate):
CloudService.resetInstance()
```

Notable members:

- Auth: `isAuthenticated()`, `hasActiveSession()`, `login()`, `logout()`,
  `getUserInfo()`, `getAuthState()`, `handleAuthCallback()`
- Organization: `getOrganizationId()`, `getOrganizationName()`,
  `getOrganizationRole()`, `switchOrganization()`
- Settings/features: `getOrganizationSettings()`, `getUserSettings()`,
  `getUserFeatures()`, `getAllowList()`
- Sub-services: `authService`, `settingsService`, `cloudAPI`, `shareService`,
  `retryQueue`, `telemetryClient`, `isCloudAgent`
- `shareTask(taskId, visibility, clineMessages)` for task sharing, and
  `captureEvent(...)` for cloud task analytics (currently a no-op that only
  logs in this compatibility build).

Environment variables honored at `initialize()` time:

- `ROO_CODE_CLOUD_TOKEN` — static token; switches to `StaticTokenAuthService`
  and sets `isCloudAgent` (used by cloud agents/tests).
- `ROO_CODE_CLOUD_ORG_SETTINGS` — static org settings JSON; switches to
  `StaticSettingsService`.

## URL configuration

```typescript
import { getClerkBaseUrl, getRooCodeApiUrl } from "@roo-code/cloud"

// Both fall back to production values when the env var is unset:
// CLERK_BASE_URL -> PRODUCTION_CLERK_BASE_URL
// ROO_CODE_API_URL -> PRODUCTION_ROO_CODE_API_URL
```

## RetryQueue

Persisted retry queue for failed cloud requests, exported directly:

```typescript
import { RetryQueue, type QueuedRequest, type QueueStats } from "@roo-code/cloud"

const queue = new RetryQueue(context, { maxRetries: 3, retryDelay: 60_000 })

await queue.enqueue(url, requestInit, "api-call", "operation-name")
await queue.retryAll()
const stats: QueueStats = queue.getStats()
queue.pause()
queue.resume()
```

Emits `request-queued`, `request-retry-success`, `request-retry-failed`,
`request-max-retries-exceeded`, and `queue-cleared` events. Config keys
(`RetryQueueConfig`): `maxRetries` (0 = unlimited), `retryDelay`,
`maxQueueSize` (FIFO eviction), `persistQueue`, `networkCheckInterval`,
`requestTimeout`.

## Testing

```sh
pnpm --filter @roo-code/cloud test
```
