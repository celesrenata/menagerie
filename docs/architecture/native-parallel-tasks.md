# Native parallel tasks

The `parallelTasks` experiment exposes `parallel_tasks`. It runs one to many independent full Menagerie agents, each in its own Git worktree. Workers run headless by default (`DEFAULT_WORKER_PRESENTATION`); `editor-tabs` and `task-hub` are opt-in presentations that create one editor tab per worker. Admission is elastic: the bounded scheduler caps concurrent workers (`DEFAULT_SCHEDULER_BOUNDS`: 12 live / 8 dispatched, clamped per request by the user's parallelism policy); each worker retains the existing single-task runtime. The parent waits in one tool call, collects all terminal results, and reviews/applies the returned patches. Completion text crossing back into the parent is bounded (larger for `project-reader` workers: 64,000 chars vs 6,000); the full worker result remains persisted in the batch manifest and worker record. The ordinary `new_task` handoff remains available for dependent work.

Each worker receives its mode and provider configuration through the same `getTaskHandoffContext` policy as serial delegation. Mode/profile locking and saved profile mappings still apply. No worker changes the parent's selected profile. Worker tools cannot create further tasks, avoiding nested-pool deadlocks.

The worktrees contain a Git snapshot of current tracked and non-ignored untracked files, created with a private index and an unattached commit. The source index, branch, and files stay unchanged. A committed HEAD is required. Ignored dependencies and secrets are not copied; workers may need to install dependencies. Commands retain the user's existing permissions; a worktree is file isolation, not an operating-system sandbox.

The tool owns result delivery. Worker completion/cancellation listeners are installed before dispatch. Parent cancellation and disposal cancel queued workers and stop admitted workers. (The former absolute 30-minute batch deadline was removed: it discarded active work that the parent had to redo serially. A per-worker optional `deadlineMs` in the batch spec still fails a worker that overruns it.) Every admitted runtime is disposed before its permit is released and its patch is exported. Manifests and per-worker records live under the extension's global storage `parallel-tasks/<batch-id>/`. Worktrees and patches remain available for review. After an extension-host restart, an interrupted batch is not automatically resumed or injected into a parent; inspect its per-worker records and histories, then explicitly resume or start a new batch. Once results have been retained or integrated, remove worktrees explicitly using `git worktree remove`.

The separate `parallelToolExecution` experiment runs contiguous, complete native read calls concurrently, up to eight at a time. The allowlist is `read_file`, `list_files`, `search_files`, `codebase_search`, and `read_command_output`. Batched `read_file` calls share a bounded default line budget when no explicit limit is supplied so a wide read does not multiply the single-file default into the parent context. Assistant history must be persisted before admission; all results join before the next command, edit, MCP call, or model turn. Unknown tools are barriers. Manual asks and status messages use a task-local UI mutex so one read cannot consume another read's approval. Both experiments default off and use the existing experiment settings persistence path.

These are independent task runtimes linked by a batch manifest, not a multi-child replacement for the boomerang lifecycle. Existing lifecycle reducers remain unchanged. Pool, result ownership, manual approval, presenter barriers, and Git preservation have focused tests. The real extension-host test proves three simultaneous inference requests, distinct code/long profiles, multiple native reads, isolated edits and returned patches. The optional abstract fanout model remains a separate safety reference, rather than a claim of a production trace adapter.

Task inspection now has two surfaces. The **Task Observatory webview** (see
`webview-ui/src/components/observatory/`) is the primary one: it is fed live by
`TaskObservationService` (snapshot + event reconciliation) and provides the task
tree, attention queue, timeline, and inspection tabs. The legacy **Task Board
tree view** remains for compatibility: `menagerie.showTaskBoard` opens it (each
row shows mode, status, checklist progress, provider profile, model, workspace,
task ID and parent ID, and selecting a row focuses its existing chat), and
`menagerie.getTaskBoard` returns a fresh JSON snapshot while
`menagerie.exportTaskBoard` opens a saved one. Closed chats remain in History;
the board does not infer that a historical interrupted chat is running. While
the tree view is visible it refreshes on a five-second interval; hidden, polling
stops. It writes a private snapshot under global storage
`task-boards/<boardId>.json` (where `boardId` is a per-board UUID, not a window
id). Consumers must check `updatedAt`; a saved file can outlive its extension
host.

Spec-driven behavior is supplied by the separately installed `spec-orchestrator` custom mode and Spec Kit slash-command bridges. They mirror stable task IDs and spec paths into Menagerie's existing `update_todo_list`; the Task Board displays that checklist without introducing another task database. These are agent instructions, not a compiler-enforced acceptance gate. Existing mode/profile mappings still determine routing.
