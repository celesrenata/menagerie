import { defineConfig } from "vitest/config"

/**
 * Boot smoke lane: spawns the *real* extension bundle as a child process and
 * round-trips a live IPC command. This validates emitted build artifacts
 * (`apps/engine/dist/index.js` + `src/dist/extension.js`), not source, so it
 * is excluded from the default `vitest run` lane and driven by
 * `pnpm --dir apps/engine test:boot`, which builds the artifacts first.
 *
 * The IPC transport is a unix socket, so this lane only runs on POSIX CI
 * (the Ubuntu lane), not Windows.
 */
export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		watch: false,
		include: ["src/__tests__/boot.smoke.test.ts"],
		// Full-bundle cold boot dominates the runtime; give it room.
		testTimeout: 180_000,
		hookTimeout: 180_000,
	},
})
