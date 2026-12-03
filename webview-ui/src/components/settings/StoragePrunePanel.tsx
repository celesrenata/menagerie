import { useCallback, useEffect, useState } from "react"
import { useEvent } from "react-use"
import { Loader2 } from "lucide-react"

import type { ExtensionMessage, StoragePruneMode, StorageUsagePayload } from "@roo-code/types"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { vscode } from "@/utils/vscode"
import { Button } from "@/components/ui"

const DEFAULT_OLDER_THAN_DAYS = 30
const DEFAULT_KEEP_RECENT = 10
const MAX_LISTED_ENTRIES = 8

export function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`
	}
	const units = ["KB", "MB", "GB", "TB"]
	let value = bytes / 1024
	let unit = 0
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024
		unit++
	}
	return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

function toCount(raw: string, fallback: number): number {
	const n = Number.parseInt(raw, 10)
	return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * Storage usage plus checkpoint/task pruning. Pruning is an immediate action, not a saved
 * setting: it always previews first and requires a second click to delete.
 */
export const StoragePrunePanel = () => {
	const { t } = useAppTranslation()
	const [mode, setMode] = useState<StoragePruneMode>("checkpoints")
	const [olderThanDays, setOlderThanDays] = useState(String(DEFAULT_OLDER_THAN_DAYS))
	const [keepRecent, setKeepRecent] = useState(String(DEFAULT_KEEP_RECENT))
	const [payload, setPayload] = useState<StorageUsagePayload | undefined>()
	const [busy, setBusy] = useState(false)

	const request = useCallback(
		(dryRun: boolean) => {
			setBusy(true)
			vscode.postMessage({
				type: "pruneStorage",
				storagePrune: {
					mode,
					olderThanDays: toCount(olderThanDays, DEFAULT_OLDER_THAN_DAYS),
					keepRecent: toCount(keepRecent, DEFAULT_KEEP_RECENT),
					dryRun,
				},
			})
		},
		[mode, olderThanDays, keepRecent],
	)

	const refreshUsage = useCallback(() => {
		setBusy(true)
		vscode.postMessage({ type: "getStorageUsage" })
	}, [])

	useEffect(() => {
		refreshUsage()
	}, [refreshUsage])

	useEvent("message", (event: MessageEvent<ExtensionMessage>) => {
		if (event.data.type !== "storageUsage" || !event.data.storageUsage) {
			return
		}
		const incoming = event.data.storageUsage
		setBusy(false)
		// Keep the last known usage when a preview/error message carries none.
		setPayload((prev) => ({ ...incoming, usage: incoming.usage ?? prev?.usage }))
	})

	const plan = payload?.status === "preview" ? payload.plan : undefined
	const usage = payload?.usage

	return (
		<div className="mt-6" data-testid="storage-prune-panel">
			<h4 className="font-medium mb-1">{t("settings:checkpoints.storage.title")}</h4>
			<div className="text-vscode-descriptionForeground text-sm mb-3">
				{t("settings:checkpoints.storage.description")}
			</div>

			<div className="text-sm mb-3" data-testid="storage-usage">
				{usage
					? t("settings:checkpoints.storage.usage", {
							total: formatBytes(usage.totalBytes),
							checkpoints: formatBytes(usage.checkpointBytes),
							count: usage.taskDirCount,
						})
					: busy
						? t("settings:checkpoints.storage.measuring")
						: null}
			</div>

			<div className="flex flex-col gap-2 mb-3">
				<label className="flex items-center gap-2 text-sm">
					<input
						type="radio"
						name="storage-prune-mode"
						checked={mode === "checkpoints"}
						onChange={() => {
							setMode("checkpoints")
							setPayload((p) => (p ? { ...p, status: "usage", plan: undefined } : p))
						}}
					/>
					{t("settings:checkpoints.storage.modeCheckpoints")}
				</label>
				<label className="flex items-center gap-2 text-sm">
					<input
						type="radio"
						name="storage-prune-mode"
						checked={mode === "tasks"}
						onChange={() => {
							setMode("tasks")
							setPayload((p) => (p ? { ...p, status: "usage", plan: undefined } : p))
						}}
					/>
					{t("settings:checkpoints.storage.modeTasks")}
				</label>
			</div>

			<div className="flex items-center gap-3 mb-3 text-sm">
				<label className="flex items-center gap-2">
					{t("settings:checkpoints.storage.olderThanDays")}
					<input
						type="number"
						min={0}
						value={olderThanDays}
						onChange={(e) => setOlderThanDays(e.target.value)}
						className="w-16 bg-vscode-input-background text-vscode-input-foreground border border-vscode-input-border rounded px-1"
						data-testid="storage-older-than-days"
					/>
				</label>
				<label className="flex items-center gap-2">
					{t("settings:checkpoints.storage.keepRecent")}
					<input
						type="number"
						min={0}
						value={keepRecent}
						onChange={(e) => setKeepRecent(e.target.value)}
						className="w-16 bg-vscode-input-background text-vscode-input-foreground border border-vscode-input-border rounded px-1"
						data-testid="storage-keep-recent"
					/>
				</label>
			</div>

			<div className="flex items-center gap-2">
				<Button variant="secondary" disabled={busy} onClick={() => request(true)} data-testid="storage-preview">
					{busy && <Loader2 className="size-4 animate-spin" />}
					{t("settings:checkpoints.storage.preview")}
				</Button>
				{plan && plan.entries.length > 0 && (
					<Button
						variant="destructive"
						disabled={busy}
						onClick={() => request(false)}
						data-testid="storage-confirm">
						{t(
							mode === "tasks"
								? "settings:checkpoints.storage.confirmTasks"
								: "settings:checkpoints.storage.confirmCheckpoints",
							{ count: plan.entries.length, size: formatBytes(plan.bytesToFree) },
						)}
					</Button>
				)}
			</div>

			{plan && (
				<div className="mt-3 text-sm" data-testid="storage-plan">
					{plan.entries.length === 0 ? (
						<div className="text-vscode-descriptionForeground">
							{t("settings:checkpoints.storage.nothingToPrune")}
						</div>
					) : (
						<>
							<div className="mb-1">
								{t("settings:checkpoints.storage.planSummary", {
									count: plan.entries.length,
									size: formatBytes(plan.bytesToFree),
								})}
							</div>
							<ul className="text-vscode-descriptionForeground list-disc pl-5">
								{plan.entries.slice(0, MAX_LISTED_ENTRIES).map((e) => (
									<li key={e.taskId} className="truncate">
										{formatBytes(e.bytes)} · {e.title}
									</li>
								))}
							</ul>
							{plan.entries.length > MAX_LISTED_ENTRIES && (
								<div className="text-vscode-descriptionForeground">
									{t("settings:checkpoints.storage.andMore", {
										count: plan.entries.length - MAX_LISTED_ENTRIES,
									})}
								</div>
							)}
						</>
					)}
					{plan.protectedCount > 0 && (
						<div className="text-vscode-descriptionForeground mt-1">
							{t("settings:checkpoints.storage.protected", { count: plan.protectedCount })}
						</div>
					)}
				</div>
			)}

			{payload?.status === "pruned" && (
				<div className="mt-3 text-sm" data-testid="storage-result">
					{t("settings:checkpoints.storage.pruned", { size: formatBytes(payload.freedBytes ?? 0) })}
					{payload.failedTaskIds && payload.failedTaskIds.length > 0 && (
						<span className="text-vscode-errorForeground">
							{" "}
							{t("settings:checkpoints.storage.failed", { count: payload.failedTaskIds.length })}
						</span>
					)}
				</div>
			)}
			{payload?.status === "error" && (
				<div className="mt-3 text-sm text-vscode-errorForeground" data-testid="storage-error">
					{payload.error}
				</div>
			)}
		</div>
	)
}
