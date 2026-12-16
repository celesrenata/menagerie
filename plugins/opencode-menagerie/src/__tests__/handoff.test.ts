import { describe, expect, it } from "vitest"
import { HandoffStore, renderHandoffMarkdown, type HandoffArtifact } from "../handoff.js"

describe("HandoffStore", () => {
	it("creates an artifact with open state", () => {
		const store = new HandoffStore(() => 1000)
		const artifact = store.create({
			taskId: "t1",
			sessionId: "ses_1",
			attempt: 1,
			summary: "Implemented the parser",
			filesChanged: [{ path: "src/parser.ts", change: "created" }],
			decisions: ["Chose a recursive-descent parser"],
			followUps: ["Add error recovery"],
		})
		expect(artifact.id).toBeTruthy()
		expect(artifact.state).toBe("open")
		expect(artifact.createdAt).toBe(1000)
		expect(store.get(artifact.id)).toBe(artifact)
	})

	it("lists artifacts filtered by task", () => {
		const store = new HandoffStore()
		store.create({ taskId: "a", sessionId: "s", attempt: 1, summary: "x" })
		store.create({ taskId: "b", sessionId: "s", attempt: 1, summary: "y" })
		expect(store.list()).toHaveLength(2)
		expect(store.list("a")).toHaveLength(1)
		expect(store.list("a")[0]?.taskId).toBe("a")
	})

	it("accepts and supersedes artifacts", () => {
		const store = new HandoffStore()
		const artifact = store.create({ taskId: "a", sessionId: "s", attempt: 1, summary: "x" })
		expect(store.accept(artifact.id)?.state).toBe("accepted")
		const second = store.create({ taskId: "a", sessionId: "s", attempt: 2, summary: "y" })
		expect(store.supersede(second.id)?.state).toBe("superseded")
	})

	it("returns undefined for unknown ids", () => {
		const store = new HandoffStore()
		expect(store.get("nope")).toBeUndefined()
		expect(store.accept("nope")).toBeUndefined()
		expect(store.supersede("nope")).toBeUndefined()
	})
})

describe("renderHandoffMarkdown", () => {
	it("renders a full artifact", () => {
		const store = new HandoffStore(() => 1000)
		const artifact = store.create({
			taskId: "t1",
			sessionId: "ses_1",
			attempt: 2,
			summary: "Fixed the bug",
			filesChanged: [{ path: "src/bug.ts", change: "modified" }],
			decisions: ["Root cause was an off-by-one"],
			followUps: ["Add a regression test"],
		})
		const md = renderHandoffMarkdown(artifact)
		expect(md).toContain("# Handoff: t1 (attempt 2)")
		expect(md).toContain("Fixed the bug")
		expect(md).toContain("`src/bug.ts` (modified)")
		expect(md).toContain("Root cause was an off-by-one")
		expect(md).toContain("Add a regression test")
	})

	it("omits empty sections", () => {
		const store = new HandoffStore()
		const artifact = store.create({ taskId: "t1", sessionId: "s", attempt: 1, summary: "x" })
		const md = renderHandoffMarkdown(artifact)
		expect(md).not.toContain("## Files changed")
		expect(md).not.toContain("## Decisions")
		expect(md).not.toContain("## Follow-ups")
	})
})

describe("HandoffStore durability", () => {
	it("saves a snapshot on create and hydrates from it", async () => {
		let saved: readonly unknown[] = []
		const persistence = {
			load: async () => saved as readonly HandoffArtifact[],
			save: async (artifacts: readonly HandoffArtifact[]) => {
				saved = artifacts
			},
		}
		const store = new HandoffStore(() => 1000, persistence)
		store.create({ taskId: "t1", sessionId: "s", attempt: 1, summary: "x" })
		// Let the fire-and-forget save settle.
		await new Promise((r) => setTimeout(r, 10))
		expect(saved).toHaveLength(1)

		// A fresh store hydrates from the same backend.
		const rehydrated = new HandoffStore(() => 2000, persistence)
		await rehydrated.hydrate()
		expect(rehydrated.list()).toHaveLength(1)
		expect(rehydrated.list()[0]?.taskId).toBe("t1")
	})

	it("keeps the id counter ahead of hydrated ids", async () => {
		const seeded: HandoffArtifact[] = [
			{
				id: "handoff_7",
				taskId: "t1",
				sessionId: "s",
				attempt: 1,
				summary: "x",
				filesChanged: [],
				decisions: [],
				followUps: [],
				state: "open",
				createdAt: 1,
			},
		]
		const persistence = { load: async () => seeded, save: async () => {} }
		const store = new HandoffStore(() => 1000, persistence)
		await store.hydrate()
		// The next create must not collide with handoff_7.
		const next = store.create({ taskId: "t2", sessionId: "s", attempt: 1, summary: "y" })
		expect(next.id).toBe("handoff_8")
	})

	it("is a no-op without a persistence backend", async () => {
		const store = new HandoffStore(() => 1000)
		store.create({ taskId: "t1", sessionId: "s", attempt: 1, summary: "x" })
		await store.hydrate() // no backend: no-op, must not throw
		expect(store.list()).toHaveLength(1)
	})
})