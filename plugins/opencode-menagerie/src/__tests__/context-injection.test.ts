import { describe, expect, it } from "vitest"
import { buildInjectedContext, renderTaskContract, renderHandoffs } from "../context-injection.js"
import type { TaskContract } from "../schemas.js"
import type { HandoffArtifact } from "../handoff.js"

const task: TaskContract = {
	id: "t1",
	description: "Implement the parser",
	acceptance: ["Parses valid input", "Rejects invalid input"],
	filesWrite: ["src/parser.ts"],
	readOnly: false,
}

describe("context-injection", () => {
	it("renders a task contract with acceptance and write boundary", () => {
		const block = renderTaskContract(task)
		expect(block).toContain("## Task: t1")
		expect(block).toContain("Implement the parser")
		expect(block).toContain("### Acceptance criteria")
		expect(block).toContain("Parses valid input")
		expect(block).toContain("### Write boundary")
		expect(block).toContain("src/parser.ts")
	})

	it("marks read-only tasks", () => {
		const block = renderTaskContract({ ...task, readOnly: true })
		expect(block).toContain("Read-only task")
	})

	it("builds an injection block with task only", () => {
		const context = buildInjectedContext(task, [])
		expect(context.task).toContain("## Task: t1")
		expect(context.handoffs).toHaveLength(0)
		expect(context.block).toContain("## Task: t1")
		expect(context.block).not.toContain("Handoffs from prior")
	})

	it("includes open handoffs in the injection block", () => {
		const handoffs: HandoffArtifact[] = [
			{
				id: "h1",
				taskId: "t1",
				sessionId: "s",
				attempt: 1,
				summary: "Prior attempt",
				filesChanged: [],
				decisions: [],
				followUps: ["Check edge cases"],
				state: "open",
				createdAt: 1000,
			},
		]
		const context = buildInjectedContext(task, handoffs)
		expect(context.handoffs).toHaveLength(1)
		expect(context.block).toContain("Handoffs from prior attempts")
		expect(context.block).toContain("Prior attempt")
		expect(context.block).toContain("Check edge cases")
	})

	it("excludes non-open handoffs", () => {
		const handoffs: HandoffArtifact[] = [
			{
				id: "h1",
				taskId: "t1",
				sessionId: "s",
				attempt: 1,
				summary: "Old",
				filesChanged: [],
				decisions: [],
				followUps: [],
				state: "accepted",
				createdAt: 1000,
			},
		]
		expect(renderHandoffs(handoffs)).toHaveLength(0)
	})
})