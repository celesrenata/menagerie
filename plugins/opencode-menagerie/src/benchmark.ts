/**
 * Menagerie OpenCode plugin — autonomous qualification benchmark (Operation
 * SYNAPSE §10).
 *
 * A reproducible evaluation suite that compares orchestration configurations
 * on software-engineering objectives, measuring productivity through
 * **independently validated outcomes** rather than the number of workers
 * launched.
 *
 * Configurations compared:
 *   - **A. Native** — OpenCode without Menagerie orchestration (the baseline:
 *     a single agent does the work inline).
 *   - **B. Metamorphosis** — the METAMORPHOSIS plugin (parallel/background
 *     tasks, verification gate, write boundaries; no dynamic graphs, no
 *     adaptive scheduling, no isolation).
 *   - **C. Synapse** — the SYNAPSE-enhanced orchestration (dynamic graphs,
 *     adaptive scheduling, workspace isolation, evidence-driven verification,
 *     context economy, durable recovery).
 *
 * Task categories (each a representative objective):
 *   - large-repo investigation
 *   - multi-file refactoring
 *   - new feature implementation
 *   - bug diagnosis and repair
 *   - concurrent independent changes
 *   - changes with overlapping dependencies
 *   - intentionally failing implementations
 *   - long-running workflows
 *   - process interruption and recovery
 *   - recursive delegation
 *
 * Metrics (per §10):
 *   - objective completion rate
 *   - independently validated task completion
 *   - wall-clock duration
 *   - total tokens / tokens per validated task
 *   - validated tasks per GPU-hour (where measurable)
 *   - first-attempt success
 *   - repair success
 *   - human intervention count
 *   - duplicate work
 *   - context overhead
 *   - recovery correctness
 *
 * Small-sample results are treated as preliminary evidence, not statistically
 * established improvements. The harness is pure/testable: it takes a run
 * recorder + a configuration and produces a measured report, so the same suite
 * can be run against any configuration.
 */

/** An orchestration configuration under evaluation. */
export type BenchmarkConfig = "native" | "metamorphosis" | "synapse"

/** A software-engineering task category. */
export type TaskCategory =
	| "large-repo-investigation"
	| "multi-file-refactoring"
	| "new-feature"
	| "bug-repair"
	| "concurrent-independent"
	| "overlapping-dependencies"
	| "intentionally-failing"
	| "long-running"
	| "interruption-recovery"
	| "recursive-delegation"

/** The outcome of a single benchmark run of one objective under one config. */
export interface RunOutcome {
	/** The configuration. */
	readonly config: BenchmarkConfig
	/** The task category. */
	readonly category: TaskCategory
	/** Whether the objective was completed. */
	readonly completed: boolean
	/** Whether the completion was independently validated (evidence-backed). */
	readonly validated: boolean
	/** Wall-clock duration in ms. */
	readonly durationMs: number
	/** Total tokens consumed. */
	readonly tokens: number
	/** Whether the first attempt succeeded (no repair needed). */
	readonly firstAttemptSuccess: boolean
	/** Whether a repair (fixer loop / re-delegation) was needed and succeeded. */
	readonly repaired: boolean
	/** Whether repair succeeded (when a repair was needed). */
	readonly repairSucceeded: boolean
	/** Number of human interventions required. */
	readonly humanInterventions: number
	/** Duplicate work detected (tasks run twice / redundant workers). */
	readonly duplicateWork: number
	/** Context overhead in tokens (context injected beyond the task contract). */
	readonly contextOverheadTokens: number
	/** Whether recovery was correct (for interruption-recovery category). */
	readonly recoveryCorrect?: boolean
	/** Notes. */
	readonly notes?: string
}

/** Aggregated metrics for one configuration across all categories. */
export interface ConfigMetrics {
	readonly config: BenchmarkConfig
	/** Objective completion rate (0..1). */
	readonly completionRate: number
	/** Independently validated task completion rate (0..1). */
	readonly validatedRate: number
	/** Mean wall-clock duration in ms. */
	readonly meanDurationMs: number
	/** Total tokens across all runs. */
	readonly totalTokens: number
	/** Tokens per validated task. */
	readonly tokensPerValidatedTask: number
	/** First-attempt success rate (0..1). */
	readonly firstAttemptSuccessRate: number
	/** Repair success rate (0..1), over runs that needed repair. */
	readonly repairSuccessRate: number
	/** Mean human interventions per run. */
	readonly meanHumanInterventions: number
	/** Total duplicate work across all runs. */
	readonly totalDuplicateWork: number
	/** Mean context overhead in tokens per run. */
	readonly meanContextOverheadTokens: number
	/** Recovery correctness rate (0..1), over interruption-recovery runs. */
	readonly recoveryCorrectnessRate: number
	/** Validated tasks per GPU-hour (undefined when not measurable). */
	readonly validatedTasksPerGpuHour?: number
	/** The sample size (number of runs). */
	readonly sampleSize: number
	/** Whether the sample is too small to be statistically meaningful. */
	readonly preliminary: boolean
}

/** The full benchmark report comparing all configurations. */
export interface BenchmarkReport {
	readonly perConfig: Readonly<Record<BenchmarkConfig, ConfigMetrics>>
	/** Per-category breakdown. */
	readonly byCategory: Readonly<Record<TaskCategory, Readonly<Record<BenchmarkConfig, RunOutcome | undefined>>>>
	/** Generated at (epoch ms). */
	readonly generatedAt: number
	/** A human-readable summary. */
	readonly summary: string
}

/** A benchmark run record: the inputs needed to evaluate one objective. */
export interface BenchmarkRun {
	readonly config: BenchmarkConfig
	readonly category: TaskCategory
	readonly outcome: RunOutcome
}

const CATEGORIES: readonly TaskCategory[] = [
	"large-repo-investigation",
	"multi-file-refactoring",
	"new-feature",
	"bug-repair",
	"concurrent-independent",
	"overlapping-dependencies",
	"intentionally-failing",
	"long-running",
	"interruption-recovery",
	"recursive-delegation",
]

const CONFIGS: readonly BenchmarkConfig[] = ["native", "metamorphosis", "synapse"]

/** A sample is preliminary (not statistically established) below this size. */
const MIN_SAMPLE_FOR_SIGNIFICANCE = 30

/**
 * Aggregate run outcomes into per-config metrics. Pure: given the runs, it
 * computes the §10 metrics. Runs with zero duration/tokens are handled
 * gracefully (no division by zero).
 */
export function aggregateMetrics(runs: readonly BenchmarkRun[]): BenchmarkReport {
	const byCategory: Record<string, Record<string, RunOutcome | undefined>> = {}
	for (const category of CATEGORIES) {
		const perCategory: Record<string, RunOutcome | undefined> = {}
		for (const config of CONFIGS) {
			perCategory[config] = runs.find((r) => r.config === config && r.category === category)?.outcome
		}
		byCategory[category] = perCategory
	}

	const perConfig = {} as Record<BenchmarkConfig, ConfigMetrics>
	for (const config of CONFIGS) {
		const configRuns = runs.filter((r) => r.config === config).map((r) => r.outcome)
		perConfig[config] = computeConfigMetrics(config, configRuns)
	}

	const summary = buildSummary(perConfig)
	return {
		perConfig,
		byCategory: byCategory as BenchmarkReport["byCategory"],
		generatedAt: Date.now(),
		summary,
	}
}

/** Compute the metrics for one configuration. */
export function computeConfigMetrics(config: BenchmarkConfig, outcomes: readonly RunOutcome[]): ConfigMetrics {
	const n = outcomes.length
	if (n === 0) {
		return {
			config,
			completionRate: 0,
			validatedRate: 0,
			meanDurationMs: 0,
			totalTokens: 0,
			tokensPerValidatedTask: 0,
			firstAttemptSuccessRate: 0,
			repairSuccessRate: 0,
			meanHumanInterventions: 0,
			totalDuplicateWork: 0,
			meanContextOverheadTokens: 0,
			recoveryCorrectnessRate: 0,
			sampleSize: 0,
			preliminary: true,
		}
	}
	const completed = outcomes.filter((o) => o.completed).length
	const validated = outcomes.filter((o) => o.validated).length
	const totalDuration = outcomes.reduce((sum, o) => sum + o.durationMs, 0)
	const totalTokens = outcomes.reduce((sum, o) => sum + o.tokens, 0)
	const firstAttempt = outcomes.filter((o) => o.firstAttemptSuccess).length
	const neededRepair = outcomes.filter((o) => o.repaired)
	const repairSucceeded = neededRepair.filter((o) => o.repairSucceeded).length
	const humanInterventions = outcomes.reduce((sum, o) => sum + o.humanInterventions, 0)
	const duplicateWork = outcomes.reduce((sum, o) => sum + o.duplicateWork, 0)
	const contextOverhead = outcomes.reduce((sum, o) => sum + o.contextOverheadTokens, 0)
	const recoveryRuns = outcomes.filter((o) => o.category === "interruption-recovery")
	const recoveryCorrect = recoveryRuns.filter((o) => o.recoveryCorrect === true).length

	return {
		config,
		completionRate: completed / n,
		validatedRate: validated / n,
		meanDurationMs: totalDuration / n,
		totalTokens,
		tokensPerValidatedTask: validated > 0 ? totalTokens / validated : 0,
		firstAttemptSuccessRate: firstAttempt / n,
		repairSuccessRate: neededRepair.length > 0 ? repairSucceeded / neededRepair.length : 0,
		meanHumanInterventions: humanInterventions / n,
		totalDuplicateWork: duplicateWork,
		meanContextOverheadTokens: contextOverhead / n,
		recoveryCorrectnessRate: recoveryRuns.length > 0 ? recoveryCorrect / recoveryRuns.length : 0,
		sampleSize: n,
		preliminary: n < MIN_SAMPLE_FOR_SIGNIFICANCE,
	}
}

/** Build a human-readable summary comparing the configurations. */
export function buildSummary(perConfig: Record<BenchmarkConfig, ConfigMetrics>): string {
	const lines: string[] = ["Benchmark summary (preliminary; small samples are not statistically established):"]
	for (const config of CONFIGS) {
		const m = perConfig[config]
		lines.push(
			`  ${config}: completion ${(m.completionRate * 100).toFixed(0)}%, ` +
				`validated ${(m.validatedRate * 100).toFixed(0)}%, ` +
				`tokens/validated-task ${Math.round(m.tokensPerValidatedTask)}, ` +
				`first-attempt ${(m.firstAttemptSuccessRate * 100).toFixed(0)}%, ` +
				`repair ${(m.repairSuccessRate * 100).toFixed(0)}%, ` +
				`n=${m.sampleSize}${m.preliminary ? " (preliminary)" : ""}`,
		)
	}
	return lines.join("\n")
}

/** The list of benchmark task categories. */
export function taskCategories(): readonly TaskCategory[] {
	return CATEGORIES
}

/** The list of configurations compared. */
export function configs(): readonly BenchmarkConfig[] {
	return CONFIGS
}