import type { ApiMessage } from "../../task-persistence/apiMessages"
import {
	CONTEXT_RESCUE_LADDER,
	buildSessionRescueHistory,
	clipText,
	historyHasImages,
	listTier1RouteWindows,
	madeRecoveryProgress,
	pickEscalationRoute,
	stripImagesFromHistory,
} from "../contextRescue"

const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "AAAA" } }

function history(): ApiMessage[] {
	return [
		{ role: "user", content: [{ type: "text", text: "Fix the HUD" }, image], ts: 1 },
		{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: {} }], ts: 2 },
		{
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "file body" }, image] }],
			ts: 3,
		},
	]
}

describe("contextRescue", () => {
	it("orders the ladder with model escalation last", () => {
		expect(CONTEXT_RESCUE_LADDER).toEqual(["strip_images", "force_condense", "session_rescue", "escalate_model"])
	})

	describe("madeRecoveryProgress", () => {
		it("treats the first pass as progress", () => {
			expect(madeRecoveryProgress(undefined, 500_000)).toBe(true)
		})
		it("rejects a pass that does not shrink the irreducible core", () => {
			expect(madeRecoveryProgress(500_000, 500_000)).toBe(false)
			expect(madeRecoveryProgress(500_000, 499_000)).toBe(false)
		})
		it("accepts a pass that shrinks it by at least 1%", () => {
			expect(madeRecoveryProgress(500_000, 480_000)).toBe(true)
		})
	})

	describe("stripImagesFromHistory", () => {
		it("returns the same array when there are no images", async () => {
			const messages: ApiMessage[] = [{ role: "user", content: "hi", ts: 1 }]
			const result = await stripImagesFromHistory(messages)
			expect(result.messages).toBe(messages)
			expect(result.removed).toBe(0)
			expect(historyHasImages(messages)).toBe(false)
		})

		it("replaces top-level and tool-result images with placeholders and reports saved paths", async () => {
			const messages = history()
			expect(historyHasImages(messages)).toBe(true)
			const save = vi.fn(async (_image: unknown, ordinal: number) => `/tmp/image-${ordinal}.png`)
			const result = await stripImagesFromHistory(messages, save)
			expect(result.removed).toBe(2)
			expect(result.savedPaths).toEqual(["/tmp/image-1.png", "/tmp/image-2.png"])
			expect(historyHasImages(result.messages)).toBe(false)
			expect(JSON.stringify(result.messages)).toContain("Saved at: /tmp/image-1.png")
			// tool_use/tool_result pairing and the original array are untouched
			expect(result.messages[1]).toBe(messages[1])
			expect(historyHasImages(messages)).toBe(true)
		})

		it("still strips when saving fails", async () => {
			const result = await stripImagesFromHistory(history(), async () => {
				throw new Error("disk full")
			})
			expect(result.removed).toBe(2)
			expect(result.savedPaths).toEqual([])
			expect(historyHasImages(result.messages)).toBe(false)
		})
	})

	describe("buildSessionRescueHistory", () => {
		it("builds one text-only user message with the task, excerpts, and pointers", () => {
			const rescued = buildSessionRescueHistory({
				messages: history(),
				backupPath: "/tmp/history.json",
				savedImagePaths: ["/tmp/image-1.png"],
				irreducibleTokens: 300_000,
				budget: 140_000,
				now: 42,
			})
			expect(rescued).toHaveLength(1)
			expect(rescued[0]!.role).toBe("user")
			expect(rescued[0]!.ts).toBe(42)
			const text = JSON.stringify(rescued[0]!.content)
			expect(text).toContain("Fix the HUD")
			expect(text).toContain("/tmp/history.json")
			expect(text).toContain("/tmp/image-1.png")
			expect(text).toContain("file body")
			expect(historyHasImages(rescued)).toBe(false)
			expect(text).not.toContain("tool_use")
		})

		it("clips an oversized task text", () => {
			const huge = "x".repeat(100_000)
			const rescued = buildSessionRescueHistory({
				messages: [{ role: "user", content: huge, ts: 1 }],
				irreducibleTokens: 1,
				budget: 0,
			})
			expect(JSON.stringify(rescued).length).toBeLessThan(30_000)
		})
	})

	it("clipText keeps head and tail", () => {
		const clipped = clipText(`HEAD${"m".repeat(1000)}TAIL`, 100)
		expect(clipped.startsWith("HEAD")).toBe(true)
		expect(clipped.endsWith("TAIL")).toBe(true)
		expect(clipped).toContain("elided")
	})

	describe("pickEscalationRoute", () => {
		const candidates = [
			{ route: "pool/tier1/reader", contextWindow: 147_456 },
			{ route: "pool/tier1/planner", contextWindow: 163_840 },
			{ route: "pool/tier1/long", contextWindow: 262_144 },
			{ route: "pool/tier1/code", contextWindow: 262_144 },
		]

		it("escalates reader to the smallest larger window that fits", () => {
			expect(
				pickEscalationRoute({
					currentRoute: "pool/tier1/reader",
					currentWindow: 147_456,
					requiredInputTokens: 160_000,
					outputReserve: 8_000,
					candidates,
				}),
			).toBe("pool/tier1/code")
		})

		it("prefers a fitting smaller step when it is enough", () => {
			expect(
				pickEscalationRoute({
					currentRoute: "pool/tier1/reader",
					currentWindow: 147_456,
					requiredInputTokens: 150_000,
					outputReserve: 0,
					candidates,
				}),
			).toBe("pool/tier1/planner")
		})

		it("falls back to the largest window, preferring code on ties, when nothing fits", () => {
			expect(
				pickEscalationRoute({
					currentRoute: "pool/tier1/reader",
					currentWindow: 147_456,
					requiredInputTokens: 1_000_000,
					outputReserve: 0,
					candidates,
				}),
			).toBe("pool/tier1/code")
		})

		it("returns undefined when already on the largest window", () => {
			expect(
				pickEscalationRoute({
					currentRoute: "pool/tier1/code",
					currentWindow: 262_144,
					requiredInputTokens: 300_000,
					outputReserve: 0,
					candidates,
				}),
			).toBeUndefined()
		})
	})

	it("lists only tier-1 routes", () => {
		const routes = listTier1RouteWindows(undefined)
		expect(routes.length).toBeGreaterThan(0)
		expect(routes.every((entry) => entry.route.startsWith("pool/tier1/"))).toBe(true)
		expect(routes.find((entry) => entry.route === "pool/tier1/code")?.contextWindow).toBe(262_144)
	})
})
