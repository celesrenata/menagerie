/**
 * Menagerie OpenCode plugin — orchestration guidance (Operation SYNAPSE §2).
 *
 * Teaches the primary OpenCode agent — through the session `context` hook, the
 * verified mechanism for injecting into the assembled system prompt — when and
 * how to delegate work to Menagerie's orchestration tools, so the user does
 * NOT have to explicitly request parallel tasks, background workers, or
 * verification.
 *
 * The guidance is deliberately conditional: it tells the agent when delegation
 * is beneficial and — just as importantly — when NOT to delegate, so trivial
 * requests are not forced through orchestration. It is a single injected system
 * block, kept concise (context economy, §8) and model-agnostic.
 *
 * This module is pure: it produces the guidance text and decides whether to
 * inject it, with no dependency on the runtime or the plugin context, so it is
 * fully testable.
 */

/**
 * The orchestration guidance injected into the primary agent's context. It
 * covers the eight questions SYNAPSE §2 requires the agent to understand:
 * when delegation is beneficial, when parallelism is appropriate, which tasks
 * need independent verification, how to decompose, how to identify dependencies,
 * how to assign specialized workers, how to collect/integrate results, and
 * when to repair or replan — plus when NOT to delegate.
 */
export const ORCHESTRATION_GUIDANCE = `## Delegation & orchestration (Menagerie)

You can delegate substantial work to Menagerie's orchestration tools instead of
doing it all yourself. Use them judiciously.

### When to delegate
- The objective is **substantial**: multi-file changes, investigation across a
  large repo, a feature with distinct parts, or work that benefits from
  parallelism.
- The work decomposes into **independent or semi-independent subtasks**.
- A subtask needs **focused attention** without the rest of the context.

### When NOT to delegate
- The request is **trivial** (a quick question, a one-line edit, reading a
  file). Answer it directly.
- The subtasks are **strictly sequential with no parallelism** and small —
  doing them inline is simpler.
- Delegation would add **overhead without benefit** (e.g. a single 5-minute
  task). Prefer doing it yourself.

### How to delegate
- \`parallel_tasks\`: run several tasks **concurrently**, each as an isolated
  worker. Use when subtasks are independent or have a dependency DAG
  (\`dependsOn\`). Each worker gets a task contract: \`id\`, \`description\`,
  \`acceptance\` (deterministic criteria), \`filesWrite\` (its write boundary),
  and optionally \`dependsOn\`, \`priority\`, \`verification\`.
- \`background_tasks\`: long-running work that should not block the
  conversation.
- Assign **specialized workers** by writing a focused \`description\` and
  \`acceptance\` criteria for each; a worker is a general coder scoped to its
  contract, so make the contract precise.

### Verification
- For any task whose correctness matters (code changes, fixes, refactors), set
  \`verification: { required: true, criteria: [...] }\`. An **independent
  verifier** checks the work against the criteria; on failure a **fixer**
  repairs it and the verifier re-runs (bounded loop). The implementer is never
  the sole judge of its own correctness.
- Write **acceptance criteria before** the work begins, so verification is
  evidence-based, not assertion-based.

### Decomposition & dependencies
- Break a complex objective into the smallest set of independently-completable
  subtasks. Identify which subtasks **depend** on others (\`dependsOn\`) and
  which can run **in parallel**.
- Workers can request more investigation or flag follow-up work; surface that
  as new tasks rather than silently dropping it.

### Collecting & integrating results
- Use \`workflow_status\` to monitor progress; \`cancel_workflow\` /
  \`resume_workflow\` to control it; \`get_capacity\` to see available
  capacity.
- Integrate worker results yourself: reconcile changes across subtasks, resolve
  any conflicts, and confirm the whole satisfies the original objective.

### Repair & replanning
- If a worker fails or verification fails, inspect the failure. Distinguish an
  implementation defect (re-delegate a fix), a wrong assumption (re-plan the
  task), or an incomplete requirement (clarify and re-delegate). Reuse
  completed independent work; do not redo it.

Keep orchestration lightweight: when in doubt about a small task, do it
yourself.`

/**
 * Decide whether to inject the orchestration guidance into a session's
 * context. The guidance is injected for the primary agent (so it can decide to
 * delegate) but not for delegated worker sessions (which already receive a
 * focused task contract and would be confused by delegation instructions).
 *
 * Heuristic: inject when the agent is the default/primary agent (not a
 * Menagerie worker). Worker sessions are identified by their title prefix
 * (`menagerie:`) which the adapter sets; the context hook event carries the
 * agent id and session id.
 */
export function shouldInjectGuidance(event: {
	readonly agent?: string
	readonly sessionID?: string
	readonly title?: string
}): boolean {
	// Worker sessions created by the adapter are titled `menagerie:<task>`; the
	// hook event does not always carry the title, so we also key off the agent
	// id. The primary agent is typically "build" (the default). Workers run
	// under whatever agent the session was created with; we avoid injecting into
	// any session whose id we recognisably created is not possible here, so we
	// rely on the agent id: only inject for the primary agent.
	const agent = event.agent
	// Inject for the default build agent; skip subagents/workers.
	if (agent && agent !== "build" && agent !== "default") return false
	return true
}

/**
 * Build the system part to inject. Kept as a single text part so it appends
 * cleanly to the assembled system prompt.
 */
export function guidanceSystemPart(): { type: "text"; text: string } {
	return { type: "text", text: ORCHESTRATION_GUIDANCE }
}