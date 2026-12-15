# Menagerie API

The Menagerie extension exposes an API that can be used by other extensions.

> Note: The npm package and exported API type names intentionally retain the
> legacy `@roo-code` and `RooCodeAPI` names for backward compatibility after the
> extension rebrands (Roo Code → Zoo Code → Menagerie).

To use this API in your extension:

1. Install `@roo-code/types` with npm, pnpm, or yarn.
2. Import the `RooCodeAPI` type.
3. Load the extension API.

```typescript
import { RooCodeAPI } from "@roo-code/types"

const extension = vscode.extensions.getExtension<RooCodeAPI>("celesrenata.menagerie")

if (!extension?.isActive) {
	throw new Error("Extension is not activated")
}

const api = extension.exports

if (!api) {
	throw new Error("API is not available")
}

// Start a new task with an initial message.
await api.startNewTask({ text: "Hello, Menagerie API! Let's make a new project..." })

// Start a new task with an initial message and images.
await api.startNewTask({ text: "Use this design language", images: ["data:image/webp;base64,..."] })

// Resume a task from history by ID.
await api.resumeTask("task-id")

// Send a message to the current task.
await api.sendMessage("Can you fix the @problems?")

// Simulate pressing the primary button in the chat interface (e.g. 'Save' or 'Proceed While Running').
await api.pressPrimaryButton()

// Simulate pressing the secondary button in the chat interface (e.g. 'Reject').
await api.pressSecondaryButton()

// Approve the current pending ask (e.g. a tool or command approval).
await api.approveCurrentAsk()

// Cancel the current task.
await api.cancelCurrentTask()

// Read and update configuration.
const configuration = api.getConfiguration()
await api.setConfiguration({ ... })
```

**NOTE:** To ensure that the `celesrenata.menagerie` extension is activated before your extension, add it to the `extensionDependencies` in your `package.json`:

```json
"extensionDependencies": ["celesrenata.menagerie"]
```

For detailed information on the available methods and their usage, refer to the generated declarations in `dist/index.d.ts` or the source types in `packages/types/src/index.ts`.
