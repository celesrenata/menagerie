import { describe, expect, it } from "vitest"
import {
	createWorkerMemory,
	MemoryStore,
	renderWorkerMemory,
	type WorkerMemory,
	type MemoryPersistence,
} from "../worker-memory.js"

describe("createWorkerMemory", () => {
	it("creates an empty memory with the task id and objective", () => {
		const memory = createWorkerMemory("t1", "build the parser", () => 1000)
		expect(memory.taskId).toBe("t1")
		expect(memory.objective).toBe("build the parser")
		expect(memory.decisions).toEqual([])
		expect(memory.updatedAt).toBe(1000)
	})

	it("defaults the objective to empty", () => {
		const memory = createWorkerMemory("t1")
		expect(memory.objective).toBe("")
	})
})

describe("MemoryStore", () => {
	it("creates and retrieves a memory per task", () => {
		const store = new MemoryStore(() => 1000)
		const memory = store.getOrCreate("t1")
		expect(memory.taskId).toBe("t1")
		expect(store.get("t1")).toBe(memory)
		expect(store.get("nope")).toBeUndefined()
	})

	it("updates a memory with a patch and bumps updatedAt", () => {
		const store = new MemoryStore(() => 1000)
		store.update("t1", { objective: "x", decisions: ["chose Y"] })
		const memory = store.get("t1")
		expect(memory?.objective).toBe("x")
		expect(memory?.decisions).toEqual(["chose Y"])
		expect(memory?.updatedAt).toBe(1000)
	})

	it("lists all memories", () => {
		const store = new MemoryStore()
		store.getOrCreate("a")
		store.getOrCreate("b")
		expect(store.list()).toHaveLength(2)
	})

	it("clears all memories", () => {
		const store = new MemoryStore()
		store.getOrCreate("a")
		store.clear()
		expect(store.list()).toHaveLength(0)
	})
})

describe("MemoryStore durability", () => {
	it("saves a snapshot on update and hydrates from it", async () => {
		let saved: readonly WorkerMemory[] = []
		const persistence: MemoryPersistence = {
			load: async () => saved,
			save: async (memories) => {
				saved = memories
			},
		}
		const store = new MemoryStore(() => 1000, persistence)
		store.update("t1", { objective: "x" })
		await new Promise((r) => setTimeout(r, 10))
		expect(saved).toHaveLength(1)

		const rehydrated = new MemoryStore(() => 2000, persistence)
		await rehydrated.hydrate()
		expect(rehydrated.get("t1")?.objective).toBe("x")
	})

	it("is a no-op without a persistence backend", async () => {
		const store = new MemoryStore(() => 1000)
		store.update("t1", { objective: "x" })
		await store.hydrate() // no backend: no-op, must not throw
		expect(store.get("t1")?.objective).toBe("x")
	})
})

describe("renderWorkerMemory", () => {
	it("renders the populated sections", () => {
		const memory: WorkerMemory = {
			...createWorkerMemory("t1", "build the parser", () => 1000),
			decisions: ["Chose a recursive-descent parser"],
			completedWork: ["Implemented the tokenizer"],
			filesTouched: ["src/parser.ts"],
			nextActions: ["Add error recovery"],
			evidence: [{ type: "test", reference: "src/parser.test.ts", result: "passing" }],
		}
		const md = renderWorkerMemory(memory)
		expect(md).toContain("## Worker memory: t1")
		expect(md).toContain("**Objective:** build the parser")
		expect(md).toContain("### Decisions")
		expect(md).toContain("Chose a recursive-descent parser")
		expect(md).toContain("### Files touched")
		expect(md).toContain("src/parser.ts")
		expect(md).toContain("### Evidence")
		expect(md).toContain("[test] src/parser.test.ts — passing")
	})

	it("omits empty sections", () => {
		const memory = createWorkerMemory("t1", "", () => 1000)
		const md = renderWorkerMemory(memory)
		expect(md).toContain("## Worker memory: t1")
		expect(md).not.toContain("### Decisions")
		expect(md).not.toContain("### Evidence")
	})
})