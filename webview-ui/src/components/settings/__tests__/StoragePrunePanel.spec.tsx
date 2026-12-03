import { act, fireEvent, render, screen } from "@testing-library/react"

import type { StorageUsagePayload } from "@roo-code/types"

import { formatBytes, StoragePrunePanel } from "../StoragePrunePanel"

const postMessage = vi.fn()
vi.mock("@/utils/vscode", () => ({
	vscode: { postMessage: (...args: unknown[]) => postMessage(...args) },
}))
vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
	}),
}))

function reply(storageUsage: StorageUsagePayload) {
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "storageUsage", storageUsage } }))
	})
}

const usage = { totalBytes: 3 * 1024 ** 3, checkpointBytes: 2 * 1024 ** 3, taskDirCount: 5, taskDirsWithCheckpoints: 4 }
const plan = {
	mode: "checkpoints" as const,
	entries: [{ taskId: "a", title: "Old task", ts: 1, bytes: 2048 }],
	bytesToFree: 2048,
	protectedCount: 1,
}

describe("StoragePrunePanel", () => {
	beforeEach(() => postMessage.mockClear())

	it("formats bytes", () => {
		expect(formatBytes(512)).toBe("512 B")
		expect(formatBytes(2048)).toBe("2.0 KB")
		expect(formatBytes(3 * 1024 ** 3)).toBe("3.0 GB")
	})

	it("requests usage on mount and shows it", () => {
		render(<StoragePrunePanel />)
		expect(postMessage).toHaveBeenCalledWith({ type: "getStorageUsage" })
		reply({ status: "usage", usage })
		expect(screen.getByTestId("storage-usage").textContent).toContain("3.0 GB")
	})

	it("previews with a dry run, then only deletes after the confirm button", () => {
		render(<StoragePrunePanel />)
		reply({ status: "usage", usage })
		fireEvent.change(screen.getByTestId("storage-older-than-days"), { target: { value: "7" } })
		fireEvent.change(screen.getByTestId("storage-keep-recent"), { target: { value: "3" } })
		expect(screen.queryByTestId("storage-confirm")).toBeNull()

		fireEvent.click(screen.getByTestId("storage-preview"))
		expect(postMessage).toHaveBeenLastCalledWith({
			type: "pruneStorage",
			storagePrune: { mode: "checkpoints", olderThanDays: 7, keepRecent: 3, dryRun: true },
		})
		reply({ status: "preview", plan })
		expect(screen.getByTestId("storage-plan").textContent).toContain("Old task")

		fireEvent.click(screen.getByTestId("storage-confirm"))
		expect(postMessage).toHaveBeenLastCalledWith({
			type: "pruneStorage",
			storagePrune: { mode: "checkpoints", olderThanDays: 7, keepRecent: 3, dryRun: false },
		})
		reply({ status: "pruned", plan, freedBytes: 2048, failedTaskIds: ["x"], usage })
		expect(screen.getByTestId("storage-result")).toBeInTheDocument()
		expect(screen.queryByTestId("storage-confirm")).toBeNull()
	})

	it("hides confirm when nothing matches and clears the preview when the mode changes", () => {
		render(<StoragePrunePanel />)
		reply({ status: "preview", plan: { ...plan, entries: [], bytesToFree: 0 } })
		expect(screen.queryByTestId("storage-confirm")).toBeNull()
		expect(screen.getByTestId("storage-plan")).toBeInTheDocument()

		reply({ status: "preview", plan })
		expect(screen.getByTestId("storage-confirm")).toBeInTheDocument()
		fireEvent.click(screen.getByLabelText("settings:checkpoints.storage.modeTasks"))
		expect(screen.queryByTestId("storage-confirm")).toBeNull()
	})

	it("shows errors", () => {
		render(<StoragePrunePanel />)
		reply({ status: "error", error: "boom" })
		expect(screen.getByTestId("storage-error").textContent).toBe("boom")
	})
})
