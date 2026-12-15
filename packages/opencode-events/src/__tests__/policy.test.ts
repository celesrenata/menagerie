import { describe, expect, it } from "vitest"
import {
	compileCapabilityPolicy,
	policyForRole,
	readOnlyPolicy,
	ROLE_POLICIES,
	type PermissionRule,
} from "../policy.js"

describe("compileCapabilityPolicy", () => {
	it("emits allow rules before ask before deny (last-match-wins ordering)", () => {
		const rules = compileCapabilityPolicy({ allow: ["read"], ask: ["edit"], deny: ["bash"] })
		const order = rules.map((r) => r.effect)
		// All allows come before all asks, which come before all denies.
		const lastAllow = order.lastIndexOf("allow")
		const firstAsk = order.indexOf("ask")
		const firstDeny = order.indexOf("deny")
		expect(lastAllow).toBeLessThan(firstAsk)
		expect(firstAsk).toBeLessThan(firstDeny)
	})

	it("deny beats allow for the same action (deny emitted last)", () => {
		const rules = compileCapabilityPolicy({ allow: ["edit"], deny: ["edit"] })
		const editRules = rules.filter((r) => r.action === "edit")
		// The last edit rule must be deny.
		expect(editRules[editRules.length - 1]?.effect).toBe("deny")
	})

	it("emits wildcard resources for action-level rules", () => {
		const rules = compileCapabilityPolicy({ allow: ["read"] })
		expect(rules).toEqual([{ action: "read", resource: "*", effect: "allow" }])
	})

	it("translates allowPaths into path-scoped allow rules over a deny-all", () => {
		const rules = compileCapabilityPolicy({ allowPaths: ["/work/proj/src"] })
		// A broad deny for path actions is emitted, then prefix allows.
		expect(rules.some((r) => r.action === "edit" && r.resource === "*" && r.effect === "deny")).toBe(true)
		expect(rules.some((r) => r.action === "edit" && r.resource === "/work/proj/src/**" && r.effect === "allow")).toBe(true)
		// Prefix allows come after the deny so they win.
		const denyIdx = rules.findIndex((r) => r.action === "edit" && r.resource === "*" && r.effect === "deny")
		const allowIdx = rules.findIndex((r) => r.action === "edit" && r.resource === "/work/proj/src/**")
		expect(denyIdx).toBeLessThan(allowIdx)
	})

	it("normalizes a bare prefix to a glob", () => {
		const rules = compileCapabilityPolicy({ allowPaths: ["/work/x"] })
		expect(rules.some((r) => r.resource === "/work/x/**")).toBe(true)
	})

	it("keeps an explicit /** glob as-is", () => {
		const rules = compileCapabilityPolicy({ allowPaths: ["/work/x/**"] })
		expect(rules.some((r) => r.resource === "/work/x/**")).toBe(true)
	})

	it("returns an empty ruleset for an empty policy", () => {
		expect(compileCapabilityPolicy({})).toEqual([])
	})
})

describe("readOnlyPolicy", () => {
	it("denies every write/shell action and allows read", () => {
		const rules = readOnlyPolicy()
		const byAction = new Map<string, PermissionRule[]>()
		for (const rule of rules) {
			const list = byAction.get(rule.action) ?? []
			list.push(rule)
			byAction.set(rule.action, list)
		}
		expect(byAction.get("read")?.[0]?.effect).toBe("allow")
		expect(byAction.get("edit")?.[0]?.effect).toBe("deny")
		expect(byAction.get("bash")?.[0]?.effect).toBe("deny")
		expect(byAction.get("shell")?.[0]?.effect).toBe("deny")
		expect(byAction.get("external_directory")?.[0]?.effect).toBe("deny")
	})
})

describe("policyForRole", () => {
	it("maps known roles to their policies", () => {
		expect(policyForRole("implementer")).toBe(ROLE_POLICIES["implementer"])
		expect(policyForRole("reviewer")).toBe(ROLE_POLICIES["reviewer"])
		expect(policyForRole("tester")).toBe(ROLE_POLICIES["tester"])
		expect(policyForRole("planner")).toBe(ROLE_POLICIES["planner"])
	})

	it("reviewer/tester/planner cannot write", () => {
		for (const role of ["reviewer", "tester", "planner"]) {
			const policy = policyForRole(role)
			expect(policy.deny).toContain("edit")
			expect(policy.deny).toContain("write")
		}
	})

	it("falls back to a strict read-only default for unknown roles", () => {
		const fallback = policyForRole("mystery-role")
		expect(fallback.deny).toContain("edit")
		expect(fallback.deny).toContain("bash")
		expect(fallback.allow).toContain("read")
	})

	it("falls back for undefined role", () => {
		const fallback = policyForRole(undefined)
		expect(fallback.deny).toContain("edit")
	})
})