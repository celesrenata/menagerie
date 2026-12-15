# IPC (Inter-Process Communication)

This package provides IPC functionality for Menagerie, allowing external
applications to communicate with the extension through a socket-based interface.

## Available Commands

The IPC interface supports the following task commands (`TaskCommandName` in
`@roo-code/types`; see `src/ipc.ts`):

### StartNewTask

Starts a new task with optional configuration and initial message.

**Parameters:**

- `configuration`: RooCode settings object
- `text`: Initial task message (string)
- `images`: Array of image data URIs (optional)
- `newTab`: Whether to open in a new tab (boolean, optional)

### CancelTask

Cancels the running task. No parameters.

### CloseTask

Closes the current task and performs cleanup. No parameters.

### ResumeTask

Resumes a task from history.

**Parameters:**

- `data`: Task ID to resume (string)

**Error Handling:**

- If the task ID is not found in history, the command will fail gracefully without crashing the IPC server
- Errors are logged for debugging purposes but do not propagate to the client

### SendMessage

Sends a message to the current task.

**Parameters:**

- `data.text`: Message text (string, optional)
- `data.images`: Array of image data URIs (optional)

### GetCommands

Lists the available custom commands. No parameters; results are delivered as a
`commandsResponse` task event.

### GetModes

Lists the configured modes. No parameters; results are delivered as a
`modesResponse` task event.

### GetModels

Lists the models. No parameters; results are delivered as a `modelsResponse`
task event.

### DeleteQueuedMessage

Deletes a queued message from the current task's queue.

**Parameters:**

- `data`: Message ID to delete (string)

## Usage Example

```typescript
import { IpcClient } from "@roo-code/ipc"

const client = new IpcClient("/path/to/socket")

// Resume a task
client.sendCommand({
	commandName: "ResumeTask",
	data: "task-123",
})

// Start a new task
client.sendCommand({
	commandName: "StartNewTask",
	data: {
		configuration: {
			/* RooCode settings */
		},
		text: "Hello, world!",
		images: [],
		newTab: false,
	},
})
```

## Events

The IPC interface also emits task events that clients can listen to via the
`TaskEvent` message type. Event names are the `RooCodeEventName` enum values
from `@roo-code/types`, including:

- `taskStarted`: When a task begins
- `taskCompleted`: When a task finishes
- `taskAborted`: When a task is cancelled
- `message`: When a task sends a message

`IpcClient` is an `EventEmitter<IpcClientEvents>`; on the client side it emits
`Connect`, `Disconnect`, `Ack` (carrying the assigned `clientId`, `pid`,
`ppid`), and `TaskEvent` messages. `IpcServer` emits `Connect` and
`Disconnect` (with the `clientId`), plus `TaskCommand` (with the originating
`clientId` and command) for commands it receives.

## Server

The extension side uses `IpcServer` to serve the socket:

```typescript
import { IpcServer } from "@roo-code/ipc"

const server = new IpcServer("/path/to/socket")

server.on("Connect", (clientId) => {
	// A client connected; the server has already sent it an `Ack`
	// with its clientId, pid, and ppid.
})

server.on("TaskCommand", (clientId, command) => {
	// Handle the command; reply with `server.send(clientId, message)`.
})

server.listen()
```

## Socket Path

The extension starts an IPC server only when the `ROO_CODE_IPC_SOCKET_PATH`
environment variable is set (see `src/extension.ts`). The socket path is the
value of that variable — whatever path you point the environment variable at
is the path the client should connect to.
