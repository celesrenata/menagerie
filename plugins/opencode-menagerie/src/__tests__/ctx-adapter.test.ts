import { describe, expect, it } from "vitest"
import { CtxRuntimeAdapter, buildWriteBoundaryRules } from "../ctx-adapter.js"
import type { RuntimeAdapter } from "../runtime-adapter.js"

/** A fake plugin context exposing only the ctx.session surface the adapter uses. */
function fakeCtx(overrides: Partial<Record<string, unknown>> = {}) {
	const calls: Array<{ method: string; input: Record<string, unknown> }> = []
	const session = {
		create: async (input: Record<string, unknown>) => {
			calls.push({ method: "create", input })
			return { id: `ses_${calls.filter((c) => c.method === "create").length}` }
		},
		get: async (input: { sessionID: string }) => {
			calls.push({ method: "get", input })
			return { id: input.sessionID, time: { completed: Date.now() } }
		},
		prompt: async (input: { sessionID: string; text: string }) => {
			calls.push({ method: "prompt", input })
			return {}
		},
		interrupt: async (input: { sessionID: string }) => {
			calls.push({ method: "interrupt", input })
			return {}
		},
		wait: async (input: { sessionID: string }) => {
			calls.push({ method: "wait", input })
			return {}
		},
		synthetic: async (input: Record<string, unknown>) => {
			calls.push({ method: "synthetic", input })
			return {}
		},
		update: async (input: Record<string, unknown>) => {
			calls.push({ method: "update", input })
			return {}
		},
		...overrides,
	}
	return { ctx: { session } as unknown as ConstructorParameters<typeof CtxRuntimeAdapter>[0], calls }
}

/** A fake workspace isolator for testing isolation provisioning/release. */
function fakeIsolator() {
	const provisioned: string[] = []
	const released: string[] = []
	return {
		provisioned,
		released,
		isolator: {
			provision: async (taskId: string) => {
				provisioned.push(taskId)
				return { taskId, directory: `/iso/${taskId}`, kind: "worktree" as const, owned: true }
			},
			release: async (taskId: string) => {
				released.push(taskId)
				return true
			},
			get: () => undefined,
			hasWorktree: true,
		} as unknown as ConstructorParameters<typeof CtxRuntimeAdapter>[2],
	}
}

describe("CtxRuntimeAdapter", () => {
	it("submits a batch, creating one session per valid task via ctx.session", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		const result = await adapter.submitBatch({
			tasks: [
				{ id: "t1", description: "do thing" },
				{ id: "t2", description: "do other thing", readOnly: true },
			],
		})
		expect(result.accepted).toHaveLength(2)
		expect(result.rejected).toHaveLength(0)
		expect(result.batchId).toMatch(/^menagerie-/)
		const creates = calls.filter((c) => c.method === "create")
		expect(creates).toHaveLength(2)
		// Adaptive scheduling (SYNAPSE §9) reorders admission by observable
		// behaviour, so the session-creation order is not the insertion order;
		// assert that one session per task was created (order-agnostic).
		const titles = creates.map((c) => c.input.title)
		expect(titles.sort()).toEqual(["menagerie:t1", "menagerie:t2"])
	})

	it("rejects malformed contracts before touching the session surface", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		const result = await adapter.submitBatch({
			tasks: [{ id: "", description: "no id" } as never],
		})
		expect(result.accepted).toHaveLength(0)
		expect(result.rejected).toHaveLength(1)
		expect(calls.filter((c) => c.method === "create")).toHaveLength(0)
	})

	it("runs the worker prompt through ctx.session.prompt", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "reply pong" }] })
		// Let the background worker run.
		await new Promise((resolve) => setTimeout(resolve, 10))
		const prompts = calls.filter((c) => c.method === "prompt")
		expect(prompts.length).toBeGreaterThanOrEqual(1)
		expect(String(prompts[0]?.input.text)).toContain("Menagerie worker executing task t1")
	})

	it("reports status from the in-memory map", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "do thing" }] })
		const statuses = await adapter.status({ taskId: "t1" })
		expect(statuses).toHaveLength(1)
		expect(statuses[0]?.id).toBe("t1")
	})

	it("interrupts sessions on cancel", async () => {
		// A ctx whose wait never resolves, so the worker stays "executing" and is
		// still cancellable when cancel() runs.
		const { ctx, calls } = fakeCtx({ wait: () => new Promise(() => {}) })
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "do thing" }] })
		// Let the worker reach "executing" (prompt fired, wait pending).
		await new Promise((resolve) => setTimeout(resolve, 10))
		const result = await adapter.cancel({ taskId: "t1" })
		expect(result.cancelled).toContain("t1")
		expect(calls.some((c) => c.method === "interrupt")).toBe(true)
	})

	it("implements the RuntimeAdapter contract", () => {
		const { ctx } = fakeCtx()
		const adapter: RuntimeAdapter = new CtxRuntimeAdapter(ctx)
		expect(typeof adapter.submitBatch).toBe("function")
		expect(typeof adapter.status).toBe("function")
		expect(typeof adapter.cancel).toBe("function")
		expect(typeof adapter.resume).toBe("function")
		expect(typeof adapter.capacity).toBe("function")
		expect(typeof adapter.dispose).toBe("function")
	})

	it("posts an in-chat notification into the notify session when a worker settles", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({
			tasks: [{ id: "t1", description: "do thing" }],
			notifySession: "ses_parent",
		})
		// Let the worker run and settle.
		await new Promise((resolve) => setTimeout(resolve, 20))
		const synthetics = calls.filter((c) => c.method === "synthetic")
		expect(synthetics.length).toBeGreaterThanOrEqual(1)
		// The notification targets the initiating session.
		expect(synthetics.some((c) => c.input.sessionID === "ses_parent")).toBe(true)
		// It is queued (never interrupts) and does not resume the agent.
		const note = synthetics.find((c) => c.input.sessionID === "ses_parent")
		expect(note?.input.delivery).toBe("queue")
		expect(note?.input.resume).toBe(false)
	})

	it("does not notify when no notify session is supplied", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "do thing" }] })
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(calls.filter((c) => c.method === "synthetic")).toHaveLength(0)
	})
})

describe("buildWriteBoundaryRules", () => {
	it("denies all edit and bash for a readOnly worker", () => {
		const rules = buildWriteBoundaryRules({ id: "t1", description: "x", readOnly: true })
		expect(rules).toEqual([
			{ action: "edit", resource: "*", effect: "deny" },
			{ action: "bash", resource: "*", effect: "deny" },
		])
	})

	it("denies all edits then allows only the declared paths for a filesWrite boundary", () => {
		const rules = buildWriteBoundaryRules({ id: "t1", description: "x", filesWrite: ["src/a.ts", "lib/"] })
		// First rule is the catch-all deny.
		expect(rules[0]).toEqual({ action: "edit", resource: "*", effect: "deny" })
		// Each declared path gets an exact allow and a beneath-directory allow.
		expect(rules).toContainEqual({ action: "edit", resource: "src/a.ts", effect: "allow" })
		expect(rules).toContainEqual({ action: "edit", resource: "src/a.ts/**", effect: "allow" })
		// A trailing slash is normalized: "lib/" yields "lib" and "lib/**".
		expect(rules).toContainEqual({ action: "edit", resource: "lib", effect: "allow" })
		expect(rules).toContainEqual({ action: "edit", resource: "lib/**", effect: "allow" })
	})

	it("returns no rules when there is no boundary and not readOnly", () => {
		expect(buildWriteBoundaryRules({ id: "t1", description: "x" })).toEqual([])
		expect(buildWriteBoundaryRules({ id: "t1", description: "x", filesWrite: [] })).toEqual([])
	})
})

describe("write-boundary enforcement on launch", () => {
	it("applies permission rules to a readOnly worker's session", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x", readOnly: true }] })
		await new Promise((resolve) => setTimeout(resolve, 20))
		const updates = calls.filter((c) => c.method === "update")
		expect(updates.length).toBeGreaterThanOrEqual(1)
		const perms = updates[0]?.input.permissions as Array<{ action: string; effect: string }>
		expect(perms).toBeDefined()
		expect(perms?.some((r) => r.action === "edit" && r.effect === "deny")).toBe(true)
		expect(perms?.some((r) => r.action === "bash" && r.effect === "deny")).toBe(true)
	})

	it("does not call update for a worker with no boundary", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(calls.filter((c) => c.method === "update")).toHaveLength(0)
	})
})

describe("verification gate integration", () => {
	it("schedules an independent verifier session for a task requiring verification", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({
			tasks: [{ id: "t1", description: "x", verification: { required: true, criteria: ["works"] } }],
		})
		await new Promise((resolve) => setTimeout(resolve, 30))
		// The implementer session plus at least one verifier session are created.
		const creates = calls.filter((c) => c.method === "create")
		expect(creates.length).toBeGreaterThanOrEqual(2)
		// The verifier/fixer prompts reference the verification role.
		const prompts = calls.filter((c) => c.method === "prompt")
		expect(prompts.some((p) => /VERIFIER|FIXER/i.test(String(p.input.text)))).toBe(true)
	})

	it("does not spawn a verifier when verification is not required", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		// Only the implementer session is created.
		const creates = calls.filter((c) => c.method === "create")
		expect(creates).toHaveLength(1)
	})
})

describe("observability event log", () => {
	it("records batch.submitted and worker.queued on submit", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 20))
		const events = await adapter.events()
		expect(events.some((e) => e.kind === "batch.submitted")).toBe(true)
		expect(events.some((e) => e.kind === "worker.queued" && e.taskId === "t1")).toBe(true)
	})

	it("records worker lifecycle through to completion", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const events = await adapter.events()
		expect(events.some((e) => e.kind === "worker.executing")).toBe(true)
		expect(events.some((e) => e.kind === "worker.completed")).toBe(true)
		expect(events.some((e) => e.kind === "batch.finished")).toBe(true)
	})

	it("filters events by taskId and caps by limit", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({
			tasks: [
				{ id: "a", description: "x" },
				{ id: "b", description: "y" },
			],
		})
		await new Promise((resolve) => setTimeout(resolve, 30))
		const forA = await adapter.events({ taskId: "a" })
		expect(forA.every((e) => e.taskId === "a" || e.taskId === undefined)).toBe(true)
		const limited = await adapter.events({ limit: 1 })
		expect(limited.length).toBeLessThanOrEqual(1)
	})

	it("records verifier events when verification is required", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({
			tasks: [{ id: "t1", description: "x", verification: { required: true, criteria: ["works"] } }],
		})
		await new Promise((resolve) => setTimeout(resolve, 30))
		const events = await adapter.events()
		expect(events.some((e) => e.kind === "worker.verifier")).toBe(true)
	})
})

describe("workspace isolation integration", () => {
	it("provisions isolation and releases it when the worker settles", async () => {
		const { ctx } = fakeCtx()
		const fake = fakeIsolator()
		const adapter = new CtxRuntimeAdapter(ctx, undefined, fake.isolator)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		expect(fake.provisioned).toContain("t1")
		expect(fake.released).toContain("t1")
	})

	it("instructs the worker to work inside its isolation", async () => {
		const { ctx, calls } = fakeCtx()
		const fake = fakeIsolator()
		const adapter = new CtxRuntimeAdapter(ctx, undefined, fake.isolator)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const prompts = calls.filter((c) => c.method === "prompt")
		expect(prompts.some((p) => /Isolated workspace/i.test(String(p.input.text)))).toBe(true)
		expect(prompts.some((p) => String(p.input.text).includes("/iso/t1"))).toBe(true)
	})

	it("scopes write-boundary rules to the isolation directory", async () => {
		const { ctx, calls } = fakeCtx()
		const fake = fakeIsolator()
		const adapter = new CtxRuntimeAdapter(ctx, undefined, fake.isolator)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x", filesWrite: ["src/a.ts"] }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const updates = calls.filter((c) => c.method === "update")
		const perms = updates.flatMap((u) => (u.input.permissions as Array<{ action: string; resource: string }>) ?? [])
		// The isolation scopes edits to the isolated dir, not the raw path.
		expect(perms.some((p) => p.action === "edit" && p.resource === "/iso/t1/**")).toBe(true)
	})

	it("falls back to write-boundary rules when no isolator is present", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x", filesWrite: ["src/a.ts"] }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const prompts = calls.filter((c) => c.method === "prompt")
		expect(prompts.every((p) => !/Isolated workspace/i.test(String(p.input.text)))).toBe(true)
	})
})

describe("SYNAPSE module integration", () => {
	it("creates an authoritative workflow graph on submit", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 20))
		const events = await adapter.events()
		// The workflow graph is created as the authoritative state (SYNAPSE §1/§3).
		expect(events.some((e) => e.kind === "batch.graph")).toBe(true)
	})

	it("records adaptive-scheduling admission order (SYNAPSE §9)", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({
			tasks: [
				{ id: "a", description: "short" },
				{ id: "b", description: "a much longer task description that ranks higher" },
			],
		})
		await new Promise((resolve) => setTimeout(resolve, 30))
		const events = await adapter.events()
		const admitted = events.filter((e) => e.kind === "worker.admitted")
		expect(admitted.length).toBeGreaterThanOrEqual(1)
		// The admission detail records the adaptive order position.
		expect(admitted.some((e) => /adaptive order/i.test(e.detail ?? ""))).toBe(true)
	})

	it("records context-economy token estimates (SYNAPSE §5)", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "do thing" }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const events = await adapter.events()
		const context = events.find((e) => e.kind === "worker.context")
		expect(context).toBeDefined()
		expect(/tokens/i.test(context?.detail ?? "")).toBe(true)
	})

	it("builds the worker prompt through the context envelope (SYNAPSE §5)", async () => {
		const { ctx, calls } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "do thing", acceptance: ["criterion one"] }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const prompts = calls.filter((c) => c.method === "prompt")
		// The context envelope renders a "## Context for task" section.
		expect(prompts.some((p) => /## Context for task t1/i.test(String(p.input.text)))).toBe(true)
	})

	it("records verification methods for a verified task (SYNAPSE §7)", async () => {
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({
			tasks: [{ id: "t1", description: "x", verification: { required: true, criteria: ["works"] } }],
		})
		await new Promise((resolve) => setTimeout(resolve, 30))
		const events = await adapter.events()
		const verifier = events.find((e) => e.kind === "worker.verifier" && /methods:/i.test(e.detail ?? ""))
		expect(verifier).toBeDefined()
	})

	it("records workspace isolation participation (SYNAPSE §6)", async () => {
		const { ctx } = fakeCtx()
		const fake = fakeIsolator()
		const adapter = new CtxRuntimeAdapter(ctx, undefined, fake.isolator)
		await adapter.submitBatch({ tasks: [{ id: "t1", description: "x" }] })
		await new Promise((resolve) => setTimeout(resolve, 30))
		const events = await adapter.events()
		expect(events.some((e) => e.kind === "worker.isolated")).toBe(true)
	})

	it("drains a batch whose task count exceeds the concurrency ceiling", async () => {
		// Regression: queued tasks were counted as "running" in #drainQueue, so a
		// batch whose queued count met the ceiling had running.size already >=
		// maxLive and admitted nothing — the queue never drained. Submit more
		// tasks than the ceiling and verify every task eventually executes and
		// completes (the queue drains as slots free).
		const { ctx } = fakeCtx()
		const adapter = new CtxRuntimeAdapter(ctx)
		await adapter.submitBatch({
			tasks: [
				{ id: "t1", description: "one" },
				{ id: "t2", description: "two" },
				{ id: "t3", description: "three" },
				{ id: "t4", description: "four" },
			],
			maxConcurrent: 2,
		})
		// Let the queue drain: as each worker settles, the next is admitted.
		await new Promise((resolve) => setTimeout(resolve, 60))
		const events = await adapter.events()
		const completed = events.filter((e) => e.kind === "worker.completed").map((e) => e.taskId)
		// Every task must eventually complete, not just the first wave.
		expect(completed).toContain("t1")
		expect(completed).toContain("t2")
		expect(completed).toContain("t3")
		expect(completed).toContain("t4")
		const statuses = await adapter.status({})
		expect(statuses.every((s) => s.state === "completed")).toBe(true)
	})
})