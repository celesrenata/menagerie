import { describe, expect, it } from "vitest"
import {
	orderAdmissible,
	scoreTask,
	recordOutcome,
	type AdmissibleTask,
	type TaskObservation,
} from "../adaptive-scheduling.js"

const task = (over: Partial<AdmissibleTask> = {}): AdmissibleTask => ({
	id: "t",
	workflowId: "w",
	waitedMs: 0,
	complexity: 0,
	unblocks: [],
	...over,
})

describe("orderAdmissible", () => {
	it("returns empty for no tasks", () => {
		expect(orderAdmissible([])).toEqual([])
	})

	it("prioritises tasks that unblock others (critical path)", () => {
		const a = task({ id: "a", unblocks: ["x", "y", "z"] })
		const b = task({ id: "b", unblocks: [] })
		expect(orderAdmissible([b, a])[0]).toBe("a")
	})

	it("ages a starving task up", () => {
		const fresh = task({ id: "fresh", waitedMs: 0 })
		const starved = task({ id: "starved", waitedMs: 600_000 })
		// The starved task has waited 10 minutes; it should outrank a fresh equal task.
		expect(orderAdmissible([fresh, starved])[0]).toBe("starved")
	})

	it("deprioritises historically-flaky tasks", () => {
		const observations = new Map<string, TaskObservation>([
			["flaky", { taskId: "flaky", meanDurationMs: 0, failureRate: 0.9, runs: 10 }],
			["solid", { taskId: "solid", meanDurationMs: 0, failureRate: 0, runs: 10 }],
		])
		const order = orderAdmissible([task({ id: "flaky" }), task({ id: "solid" })], { observations })
		expect(order[0]).toBe("solid")
	})

	it("surfaces long tasks early", () => {
		const observations = new Map<string, TaskObservation>([
			["long", { taskId: "long", meanDurationMs: 600_000, failureRate: 0, runs: 5 }],
			["short", { taskId: "short", meanDurationMs: 1_000, failureRate: 0, runs: 5 }],
		])
		const order = orderAdmissible([task({ id: "short" }), task({ id: "long" })], { observations })
		expect(order[0]).toBe("long")
	})

	it("honours declared priority", () => {
		const low = task({ id: "low", priority: 0 })
		const high = task({ id: "high", priority: 10 })
		expect(orderAdmissible([low, high])[0]).toBe("high")
	})

	it("applies workflow fairness credit", () => {
		const workflowCredit = new Map<string, number>([["w1", 2]])
		const a = task({ id: "a", workflowId: "w1" })
		const b = task({ id: "b", workflowId: "w2" })
		expect(orderAdmissible([b, a], { workflowCredit })[0]).toBe("a")
	})

	it("is deterministic (stable tie-break by id)", () => {
		const tasks = [task({ id: "c" }), task({ id: "a" }), task({ id: "b" })]
		const order = orderAdmissible(tasks)
		expect(order).toEqual(["a", "b", "c"])
	})
})

describe("scoreTask", () => {
	it("scores a task higher when it unblocks more", () => {
		const base = scoreTask(task({ id: "a", unblocks: [] }))
		const blocker = scoreTask(task({ id: "a", unblocks: ["x", "y"] }))
		expect(blocker.score).toBeGreaterThan(base.score)
	})
})

describe("recordOutcome", () => {
	it("records the first outcome", () => {
		const obs = new Map<string, TaskObservation>()
		const next = recordOutcome(obs, "t1", { durationMs: 1000, failed: false })
		expect(next.runs).toBe(1)
		expect(next.meanDurationMs).toBe(1000)
		expect(next.failureRate).toBe(0)
	})

	it("updates the mean duration and failure rate across runs", () => {
		const obs = new Map<string, TaskObservation>()
		recordOutcome(obs, "t1", { durationMs: 1000, failed: false })
		recordOutcome(obs, "t1", { durationMs: 3000, failed: true })
		const next = obs.get("t1")!
		expect(next.runs).toBe(2)
		expect(next.meanDurationMs).toBe(2000)
		expect(next.failureRate).toBe(0.5)
	})

	it("keeps failure rate low for mostly-successful tasks", () => {
		const obs = new Map<string, TaskObservation>()
		for (let i = 0; i < 9; i++) recordOutcome(obs, "t1", { durationMs: 100, failed: false })
		recordOutcome(obs, "t1", { durationMs: 100, failed: true })
		expect(obs.get("t1")!.failureRate).toBeCloseTo(0.1)
	})
})