import { describe, expect, it } from "vitest"
import {
	PolicyScheduler,
	normalizeParallelismMode,
	resolveParallelismPolicy,
	topoOrder,
	detectWriteCollisions,
	PARALLELISM_MODES,
	DEFAULT_PARALLELISM_MODE,
	type WorkerTask,
	type CapacityProvider,
} from "../scheduler.js"

const task = (id: string, dependsOn?: string[]): WorkerTask => ({
	id,
	description: `do ${id}`,
	dependsOn,
})

describe("parallelism policy", () => {
	it("normalizes unknown values to the default mode (auto)", () => {
		expect(normalizeParallelismMode(undefined)).toBe("auto")
		expect(normalizeParallelismMode("nope")).toBe("auto")
		expect(normalizeParallelismMode(42)).toBe("auto")
		expect(DEFAULT_PARALLELISM_MODE).toBe("auto")
	})

	it("resolves every mode to a defined policy", () => {
		for (const mode of PARALLELISM_MODES) {
			const policy = resolveParallelismPolicy(mode)
			expect(policy.maxLive).toBeGreaterThan(0)
			// maxRunnable is a Ceiling: a number, or "dynamic"/"saturate".
			expect(typeof policy.maxRunnable === "number" || policy.maxRunnable === "dynamic" || policy.maxRunnable === "saturate").toBe(
				true,
			)
		}
	})

	it("matches the canonical Menagerie ceilings", () => {
		expect(resolveParallelismPolicy("conservative").maxLive).toBe(3)
		expect(resolveParallelismPolicy("balanced").maxLive).toBe(6)
		expect(resolveParallelismPolicy("auto").maxLive).toBe(12)
		expect(resolveParallelismPolicy("max").maxLive).toBe(12)
	})
})

describe("topoOrder", () => {
	it("orders dependencies before dependents", () => {
		const tasks = [task("b", ["a"]), task("a"), task("c", ["b"])]
		const order = topoOrder(tasks)
		expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"))
		expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"))
	})

	it("treats external dependencies as satisfied (not in batch)", () => {
		const tasks = [task("a", ["external"])]
		expect(topoOrder(tasks)).toEqual(["a"])
	})

	it("breaks cycles deterministically without throwing", () => {
		const tasks = [task("a", ["b"]), task("b", ["a"])]
		const order = topoOrder(tasks)
		expect(order).toHaveLength(2)
		expect(new Set(order)).toEqual(new Set(["a", "b"]))
	})

	it("preserves input order for independent tasks", () => {
		const tasks = [task("a"), task("b"), task("c")]
		expect(topoOrder(tasks)).toEqual(["a", "b", "c"])
	})
})

describe("PolicyScheduler.admit", () => {
	it("caps live workers at the mode ceiling", () => {
		const scheduler = new PolicyScheduler({ mode: "conservative" }) // maxLive 3
		const tasks = [task("t1"), task("t2"), task("t3"), task("t4"), task("t5")]
		const { admit } = scheduler.admit(tasks, new Set(), new Set())
		expect(admit.length).toBeLessThanOrEqual(3)
	})

	it("honors an explicit maxConcurrent override", () => {
		const scheduler = new PolicyScheduler({ mode: "max", maxConcurrent: 2 })
		const tasks = [task("t1"), task("t2"), task("t3"), task("t4")]
		const { admit } = scheduler.admit(tasks, new Set(), new Set())
		expect(admit.length).toBeLessThanOrEqual(2)
	})

	it("blocks a task whose dependency has not completed", () => {
		const scheduler = new PolicyScheduler({ mode: "max" })
		const tasks = [task("a"), task("b", ["a"])]
		// Nothing completed yet: only "a" is admissible, "b" is blocked.
		const { admit } = scheduler.admit(tasks, new Set(), new Set())
		expect(admit).toContain("a")
		expect(admit).not.toContain("b")
	})

	it("admits a dependent once its dependency completed", () => {
		const scheduler = new PolicyScheduler({ mode: "max" })
		const tasks = [task("a"), task("b", ["a"])]
		const { admit } = scheduler.admit(tasks, new Set(), new Set(["a"]))
		expect(admit).toContain("b")
	})

	it("respects the runnable ceiling separately from the live ceiling", () => {
		// balanced: maxLive 6, maxRunnable 4. With 4 already running, only
		// maxRunnable - running = 0 new tasks may be admitted (runnable ceiling
		// binds before the live ceiling).
		const scheduler = new PolicyScheduler({ mode: "balanced" })
		const running = new Set(["r1", "r2", "r3", "r4"]) // 4 running = maxRunnable
		const tasks = [task("n1"), task("n2")]
		const { admit } = scheduler.admit(tasks, running, new Set())
		// running(4) already at maxRunnable(4), so nothing new admitted.
		expect(admit).toHaveLength(0)
	})

	it("admits up to the runnable ceiling when below it", () => {
		// balanced: maxRunnable 4. With 1 running, up to 3 more may be admitted.
		const scheduler = new PolicyScheduler({ mode: "balanced" })
		const running = new Set(["r1"])
		const tasks = [task("n1"), task("n2"), task("n3"), task("n4"), task("n5")]
		const { admit } = scheduler.admit(tasks, running, new Set())
		expect(admit.length).toBeLessThanOrEqual(3)
		expect(admit.length).toBeGreaterThan(0)
	})

	it("throttles new fan-out under sustained capacity pressure", () => {
		const capacity: CapacityProvider = {
			sustainedPressure: () => 0.95,
			capacities: () => [],
		}
		const scheduler = new PolicyScheduler({ mode: "max", capacity })
		const tasks = [task("t1"), task("t2")]
		const { admit, throttled } = scheduler.admit(tasks, new Set(), new Set())
		expect(throttled).toBe(true)
		expect(admit).toHaveLength(0)
	})

	it("does not throttle when pressure is below the threshold", () => {
		const capacity: CapacityProvider = {
			sustainedPressure: () => 0.1,
			capacities: () => [],
		}
		const scheduler = new PolicyScheduler({ mode: "max", capacity })
		const tasks = [task("t1")]
		const { admit, throttled } = scheduler.admit(tasks, new Set(), new Set())
		expect(throttled).toBe(false)
		expect(admit).toContain("t1")
	})

	it("counts already-running tasks against the live ceiling", () => {
		const scheduler = new PolicyScheduler({ mode: "conservative" }) // maxLive 3
		const running = new Set(["r1", "r2", "r3"]) // 3 live already
		const tasks = [task("n1")]
		const { admit } = scheduler.admit(tasks, running, new Set())
		expect(admit).toHaveLength(0)
	})
})

describe("detectWriteCollisions", () => {
	const wtask = (id: string, filesWrite?: string[]): WorkerTask => ({
		id,
		description: `do ${id}`,
		filesWrite,
	})

	it("reports no collisions for disjoint boundaries", () => {
		const tasks = [wtask("a", ["src/a.ts"]), wtask("b", ["src/b.ts"]), wtask("c", ["lib/c.ts"])]
		expect(detectWriteCollisions(tasks)).toHaveLength(0)
	})

	it("detects an exact overlap between two tasks", () => {
		const tasks = [wtask("a", ["src/shared.ts"]), wtask("b", ["src/shared.ts"])]
		const collisions = detectWriteCollisions(tasks)
		expect(collisions).toHaveLength(1)
		expect(collisions[0]).toMatchObject({ a: "a", b: "b", path: "src/shared.ts" })
	})

	it("detects a directory-prefix overlap", () => {
		const tasks = [wtask("a", ["src/"]), wtask("b", ["src/deep/file.ts"])]
		const collisions = detectWriteCollisions(tasks)
		expect(collisions.length).toBeGreaterThanOrEqual(1)
	})

	it("detects a wildcard overlap", () => {
		const tasks = [wtask("a", ["*"]), wtask("b", ["src/any.ts"])]
		expect(detectWriteCollisions(tasks)).toHaveLength(1)
	})

	it("ignores tasks with no write boundary", () => {
		const tasks = [wtask("a"), wtask("b", ["src/a.ts"]), wtask("c")]
		expect(detectWriteCollisions(tasks)).toHaveLength(0)
	})

	it("normalizes trailing slashes so lib/ and lib overlap", () => {
		const tasks = [wtask("a", ["lib/"]), wtask("b", ["lib"])]
		expect(detectWriteCollisions(tasks)).toHaveLength(1)
	})

	it("reports multiple colliding pairs in deterministic order", () => {
		const tasks = [wtask("a", ["src/x.ts"]), wtask("b", ["src/x.ts"]), wtask("c", ["src/x.ts"])]
		const collisions = detectWriteCollisions(tasks)
		// a-b, a-c, b-c
		expect(collisions).toHaveLength(3)
		expect(collisions.map((c) => `${c.a}-${c.b}`)).toEqual(["a-b", "a-c", "b-c"])
	})
})