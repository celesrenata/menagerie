import { defineConfig } from "tsup"

export default defineConfig({
	entry: ["src/index.ts"],
	format: ["esm"],
	clean: true,
	sourcemap: true,
	target: "node20",
	platform: "node",
	noExternal: ["@roo-code/types", "@roo-code/vscode-shim", "@menagerie/opencode-events"],
	external: ["@vscode/ripgrep"],
})