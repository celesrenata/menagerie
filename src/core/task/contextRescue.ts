import type { Anthropic } from "@anthropic-ai/sdk"

import type { ApiMessage } from "../task-persistence/apiMessages"
import { getEffectiveApiHistory } from "../condense"
import {
	OMNIROUTE_POOL_ROLES,
	OMNIROUTE_ROUTE_CONTEXT_WINDOWS,
	getPublishedCatalogEntries,
	resolveOmniRouteContextWindow,
} from "../../api/providers/omniroute"

/**
 * Context-recovery failsafe.
 *
 * When convergent reduction reports a non-recoverable overflow (the irreducible core still exceeds
 * the servable budget), retrying the same reduction produces the same result forever. The failsafe
 * instead walks a ladder of different recovery steps, each tried at most once per overflow episode,
 * and stops retrying once no step is left and a pass makes no progress.
 */

/** Recovery steps, in the order they are tried. */
export type ContextRescueStage = "strip_images" | "force_condense" | "session_rescue" | "escalate_model"

export const CONTEXT_RESCUE_LADDER: readonly ContextRescueStage[] = [
	"strip_images",
	"force_condense",
	"session_rescue",
	"escalate_model",
]

/**
 * Hard ceiling on Tenacity continuations for `context_recovery`, applied even in unlimited mode.
 * Repeating an identical recovery cannot help, unlike the other Tenacity kinds.
 */
export const CONTEXT_RECOVERY_TENACITY_CAP = 5

/** A pass must shrink the irreducible core by at least this fraction to count as progress. */
export const CONTEXT_RECOVERY_MIN_PROGRESS_RATIO = 0.01

/**
 * True when the irreducible core shrank meaningfully since the previous non-recoverable pass.
 * The first pass in an episode (no previous measurement) counts as progress.
 */
export function madeRecoveryProgress(previousTokens: number | undefined, currentTokens: number): boolean {
	if (previousTokens === undefined) return true
	return currentTokens < previousTokens * (1 - CONTEXT_RECOVERY_MIN_PROGRESS_RATIO)
}

type ContentBlock = Anthropic.ContentBlockParam
type ImageBlock = Anthropic.ImageBlockParam

/** Persists a removed image and returns where it was saved, or `undefined` when it was not saved. */
export type SaveRemovedImage = (image: ImageBlock, ordinal: number) => Promise<string | undefined>

export interface StripImagesResult {
	messages: ApiMessage[]
	removed: number
	savedPaths: string[]
}

function imagePlaceholder(savedPath: string | undefined): Anthropic.TextBlockParam {
	return {
		type: "text",
		text: savedPath
			? `[Image removed to fit the context window. Saved at: ${savedPath}]`
			: "[Image removed to fit the context window.]",
	}
}

/**
 * Replaces every image block (top level and inside tool results) with a text placeholder.
 * Returns the original array unchanged (same reference) when there are no images.
 */
export async function stripImagesFromHistory(
	messages: ApiMessage[],
	saveImage?: SaveRemovedImage,
): Promise<StripImagesResult> {
	let removed = 0
	const savedPaths: string[] = []

	const replaceImage = async (image: ImageBlock): Promise<Anthropic.TextBlockParam> => {
		removed++
		let savedPath: string | undefined
		try {
			savedPath = await saveImage?.(image, removed)
		} catch {
			savedPath = undefined
		}
		if (savedPath) savedPaths.push(savedPath)
		return imagePlaceholder(savedPath)
	}

	const next: ApiMessage[] = []
	let changed = false
	for (const message of messages) {
		if (!Array.isArray(message.content)) {
			next.push(message)
			continue
		}
		let messageChanged = false
		const content: ContentBlock[] = []
		for (const block of message.content) {
			if (block.type === "image") {
				content.push(await replaceImage(block))
				messageChanged = true
			} else if (block.type === "tool_result" && Array.isArray(block.content)) {
				let resultChanged = false
				const resultContent: Array<Anthropic.TextBlockParam | ImageBlock> = []
				for (const inner of block.content) {
					if (inner.type === "image") {
						resultContent.push(await replaceImage(inner))
						resultChanged = true
					} else if (inner.type === "text") {
						resultContent.push(inner)
					}
				}
				if (resultChanged) {
					content.push({ ...block, content: resultContent })
					messageChanged = true
				} else {
					content.push(block)
				}
			} else {
				content.push(block)
			}
		}
		if (messageChanged) {
			changed = true
			next.push({ ...message, content })
		} else {
			next.push(message)
		}
	}
	return { messages: changed ? next : messages, removed, savedPaths }
}

/** True when any message carries an image block, at top level or inside a tool result. */
export function historyHasImages(messages: ApiMessage[]): boolean {
	return messages.some(
		(message) =>
			Array.isArray(message.content) &&
			message.content.some(
				(block) =>
					block.type === "image" ||
					(block.type === "tool_result" &&
						Array.isArray(block.content) &&
						block.content.some((inner) => inner.type === "image")),
			),
	)
}

function messageText(message: ApiMessage | undefined): string {
	if (!message) return ""
	if (typeof message.content === "string") return message.content
	const parts: string[] = []
	for (const block of message.content) {
		if (block.type === "text") {
			parts.push(block.text)
		} else if (block.type === "tool_result") {
			if (typeof block.content === "string") {
				parts.push(block.content)
			} else if (Array.isArray(block.content)) {
				for (const inner of block.content) {
					if (inner.type === "text") parts.push(inner.text)
				}
			}
		} else if (block.type === "tool_use") {
			parts.push(`[tool call: ${block.name}]`)
		}
	}
	return parts.join("\n")
}

/** Keeps the head and tail of an over-long text, marking the elided middle. */
export function clipText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text
	const head = Math.floor(maxChars * 0.7)
	const tail = Math.max(0, maxChars - head)
	const elided = text.length - head - tail
	return `${text.slice(0, head)}\n[... ${elided} characters elided to fit the context window ...]\n${text.slice(text.length - tail)}`
}

export const RESCUE_TASK_TEXT_MAX_CHARS = 16_000
export const RESCUE_EXCERPT_MAX_CHARS = 4_000

export interface SessionRescueInput {
	messages: ApiMessage[]
	/** Where the pre-rescue history was backed up, if the backup succeeded. */
	backupPath?: string
	/** Paths of images saved by an earlier strip step. */
	savedImagePaths?: string[]
	irreducibleTokens: number
	budget: number
	now?: number
}

/**
 * Builds a fresh single-message history: the original task text, a note explaining the reset,
 * excerpts of the latest assistant and user messages, and pointers to the backup and saved images.
 * Contains no tool blocks, so there is no tool_use/tool_result pairing to break.
 */
export function buildSessionRescueHistory(input: SessionRescueInput): ApiMessage[] {
	const effective = getEffectiveApiHistory(input.messages)
	const firstUser = effective.find((message) => message.role === "user")
	const lastAssistant = [...effective].reverse().find((message) => message.role === "assistant")
	const lastUser = [...effective].reverse().find((message) => message.role === "user" && message !== firstUser)

	const taskText = clipText(messageText(firstUser), RESCUE_TASK_TEXT_MAX_CHARS)
	const lines: string[] = [
		"[Session rescue] The previous conversation exceeded the model's input budget " +
			`(irreducible ${input.irreducibleTokens} tokens > budget ${input.budget} tokens) and could not be reduced, ` +
			"so the working context was reset. Continue the original task from where it left off. " +
			"Re-read any files you need instead of relying on earlier context, and keep tool outputs small.",
	]
	if (input.backupPath) {
		lines.push(`The full previous conversation was saved to: ${input.backupPath}`)
	}
	if (input.savedImagePaths && input.savedImagePaths.length > 0) {
		lines.push(`Images removed from the conversation were saved to:\n${input.savedImagePaths.join("\n")}`)
	}
	const assistantExcerpt = clipText(messageText(lastAssistant), RESCUE_EXCERPT_MAX_CHARS)
	if (assistantExcerpt) {
		lines.push(`Your most recent message (excerpt):\n${assistantExcerpt}`)
	}
	const userExcerpt = clipText(messageText(lastUser), RESCUE_EXCERPT_MAX_CHARS)
	if (userExcerpt) {
		lines.push(`The most recent user/tool message (excerpt):\n${userExcerpt}`)
	}

	const content: Anthropic.TextBlockParam[] = [
		{ type: "text", text: taskText || "[Original task text unavailable]" },
		{ type: "text", text: lines.join("\n\n") },
	]
	return [{ role: "user", content, ts: input.now ?? Date.now() }]
}

const TIER1_ROUTE = /^pool\/tier1\/([a-z]+)$/

export interface RouteWindow {
	route: string
	contextWindow: number
}

/**
 * Tier-1 OmniRoute routes with a known role, with their served context windows. The built-in map
 * wins for a route it pins; the published catalog fills unpinned routes — matching
 * `resolveOmniRouteContextWindow`. Both the map keys and any catalog-only route are considered.
 */
export function listTier1RouteWindows(serverUrl: string | undefined): RouteWindow[] {
	const routes = new Set<string>(Object.keys(OMNIROUTE_ROUTE_CONTEXT_WINDOWS))
	for (const entry of getPublishedCatalogEntries(serverUrl)) {
		routes.add(entry.id)
	}
	const result: RouteWindow[] = []
	for (const route of routes) {
		const role = TIER1_ROUTE.exec(route)?.[1]
		if (!role || !OMNIROUTE_POOL_ROLES.has(role)) continue
		const contextWindow = resolveOmniRouteContextWindow(route, undefined, serverUrl)
		if (typeof contextWindow === "number" && contextWindow > 0) {
			result.push({ route, contextWindow })
		}
	}
	return result
}

export interface EscalationRouteInput {
	currentRoute: string
	currentWindow: number
	/** Tokens the request needs as input (the irreducible core). */
	requiredInputTokens: number
	/** Output reservation subtracted from each candidate window. */
	outputReserve: number
	candidates: readonly RouteWindow[]
}

/** Preferred roles when windows tie; "code" first, matching the manual reader → code escalation. */
const ROLE_PREFERENCE = ["code", "long", "research", "reviewer", "tester", "frontier", "planner"]

function rolePreference(route: string): number {
	const role = TIER1_ROUTE.exec(route)?.[1] ?? ""
	const index = ROLE_PREFERENCE.indexOf(role)
	return index === -1 ? ROLE_PREFERENCE.length : index
}

/**
 * Picks a tier-1 route with a strictly larger window than the current one. Prefers the smallest
 * window that fits the required input; when none fits, the largest available. Returns `undefined`
 * when no larger tier-1 route exists.
 */
export function pickEscalationRoute(input: EscalationRouteInput): string | undefined {
	const larger = input.candidates
		.filter((candidate) => candidate.route !== input.currentRoute && candidate.contextWindow > input.currentWindow)
		.sort((a, b) => a.contextWindow - b.contextWindow || rolePreference(a.route) - rolePreference(b.route))
	if (larger.length === 0) return undefined
	const fits = larger.find(
		(candidate) => candidate.contextWindow - Math.max(0, input.outputReserve) >= input.requiredInputTokens,
	)
	if (fits) return fits.route
	const largestWindow = larger[larger.length - 1]!.contextWindow
	return larger.find((candidate) => candidate.contextWindow === largestWindow)!.route
}
