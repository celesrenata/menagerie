/**
 * Menagerie OpenCode events — permission policy translation (Phase 3,
 * three-plane ADR §6/§7).
 *
 * Menagerie expresses worker capability policy in Menagerie terms (which
 * actions a role may use, which paths it may touch). This module translates
 * that policy into OpenCode permission rulesets — the exact wire shape the
 * server evaluates (verified against upstream source):
 *
 * ```ts
 * // OpenCode Permission.Ruleset (packages/schema/src/permission.ts):
 * { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]
 * ```
 *
 * Evaluation semantics (packages/core/src/permission/policy.ts):
 * - Rules are matched in order; the **last matching rule wins**.
 * - `action` matches exactly or via `*`; `resource` supports wildcards
 *   (`*`, `?`, `**` via Wildcard.match) and is case-sensitive for paths on
 *   POSIX hosts.
 * - The session ruleset is evaluated **after** the agent's rules (it is an
 *   override layer), so Menagerie rules only need to cover the actions the
 *   policy actually constrains.
 * - In unattended mode (headless workers), `ask` resolves to deny — Menagerie
 *   must either approve explicitly (approval relay) or never emit `ask` for
 *   workers that run unattended.
 *
 * Rule ordering emitted here is deterministic and safe: allow rules first,
 * then ask, then deny last — so a deny always beats an allow for the same
 * action within the emitted ruleset.
 */

/** One OpenCode permission rule (wire shape). */
export interface PermissionRule {
	readonly action: string
	readonly resource: string
	readonly effect: "allow" | "deny" | "ask"
}

/** Menagerie's capability policy for one execution. */
export interface CapabilityPolicy {
	/** Actions the role may use without prompting. */
	readonly allow?: readonly string[]
	/** Actions that require approval before execution. */
	readonly ask?: readonly string[]
	/** Actions denied outright (deny beats allow/ask in the emitted order). */
	readonly deny?: readonly string[]
	/**
	 * Path prefixes the role may edit/read (path actions: `edit`, `read`,
	 * `external_directory`). When set, edits outside these prefixes are
	 * denied; when unset, path actions are unconstrained beyond allow/ask/deny.
	 */
	readonly allowPaths?: readonly string[]
}

/**
 * Compiles a Menagerie capability policy into an OpenCode ruleset.
 *
 * Ordering (last-match-wins on the server): allow → ask → deny. A denied
 * action therefore always wins over an allowed one, even if both are listed.
 *
 * Path policy: when `allowPaths` is present, a deny-all rule for path
 * actions is emitted first, then allow rules for each prefix. The deny is
 * placed before the allows so the allows (later, more specific) win.
 */
export function compileCapabilityPolicy(policy: CapabilityPolicy): PermissionRule[] {
	const rules: PermissionRule[] = []
	const allow = policy.allow ?? []
	const ask = policy.ask ?? []
	const deny = policy.deny ?? []

	// Path restriction first (broad deny, later overridden by specific allows).
	if (policy.allowPaths !== undefined && policy.allowPaths.length > 0) {
		for (const action of ["edit", "read", "external_directory"]) {
			rules.push({ action, resource: "*", effect: "deny" })
		}
	}

	// Allow rules (broad action allows).
	for (const action of allow) {
		rules.push({ action, resource: "*", effect: "allow" })
	}

	// Path allows after the broad path deny, so specific prefixes win.
	if (policy.allowPaths !== undefined) {
		for (const prefix of policy.allowPaths) {
			const resource = prefix.endsWith("/**") ? prefix : `${prefix}/**`
			for (const action of ["edit", "read", "external_directory"]) {
				rules.push({ action, resource, effect: "allow" })
			}
		}
	}

	// Ask rules.
	for (const action of ask) {
		rules.push({ action, resource: "*", effect: "ask" })
	}

	// Deny rules last (last-match-wins ⇒ deny beats allow/ask).
	for (const action of deny) {
		rules.push({ action, resource: "*", effect: "deny" })
	}

	return rules
}

/**
 * A read-only worker policy: no writes, no shell, no external directory
 * access. Read is allowed everywhere (analysis workers need it).
 */
export function readOnlyPolicy(): PermissionRule[] {
	return [
		{ action: "read", resource: "*", effect: "allow" },
		{ action: "edit", resource: "*", effect: "deny" },
		{ action: "write", resource: "*", effect: "deny" },
		{ action: "bash", resource: "*", effect: "deny" },
		{ action: "shell", resource: "*", effect: "deny" },
		{ action: "external_directory", resource: "*", effect: "deny" },
	]
}

/** Menagerie worker roles and their default capability policies (ADR §10). */
export const ROLE_POLICIES: Readonly<Record<string, CapabilityPolicy>> = {
	implementer: {
		allow: ["edit", "write", "bash", "shell", "read", "grep", "glob", "websearch", "task"],
	},
	reviewer: {
		allow: ["read", "grep", "glob", "websearch"],
		deny: ["edit", "write", "bash", "shell", "external_directory"],
	},
	tester: {
		allow: ["read", "grep", "glob", "bash", "shell"],
		deny: ["edit", "write", "external_directory"],
	},
	planner: {
		allow: ["read", "grep", "glob", "websearch"],
		deny: ["edit", "write", "bash", "shell", "external_directory"],
	},
}

/** Resolves a role to its capability policy, falling back to a strict default. */
export function policyForRole(role: string | undefined): CapabilityPolicy {
	if (role !== undefined && ROLE_POLICIES[role] !== undefined) return ROLE_POLICIES[role]
	// Unknown roles get the strictest sane default: read-only.
	return { allow: ["read", "grep", "glob"], deny: ["edit", "write", "bash", "shell", "external_directory"] }
}