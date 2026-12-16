/**
 * Menagerie OpenCode plugin — tool input/output schemas.
 *
 * Typed input and output schemas for every Menagerie tool exposed through
 * OpenCode (Operation EXODUS mandate: "All tools must have typed input and
 * output schemas, deterministic validation, actionable errors, and explicit
 * permission boundaries").
 *
 * Schemas are Effect Schema codecs so OpenCode can validate tool input at the
 * boundary (Tool.ValueSchema accepts Effect Schema, StandardSchemaV1, or JSON
 * Schema).
 */

import { Schema } from "effect"

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

/** A route identifier from the OmniRoute catalog (e.g. "local/foxfire-qwen4-35b"). */
export const RouteId = Schema.String.annotate({ description: "OmniRoute route identifier" })

/** A task contract: the unit of work a worker executes. */
export const TaskContract = Schema.Struct({
	id: Schema.String.annotate({ description: "Stable task identifier" }),
	description: Schema.String.annotate({ description: "What the worker must accomplish" }),
	acceptance: Schema.Array(Schema.String).pipe(
		Schema.optional,
		Schema.annotate({ description: "Deterministic acceptance criteria" }),
	),
	filesWrite: Schema.Array(Schema.String).pipe(
		Schema.optional,
		Schema.annotate({ description: "Workspace paths the worker may write (ownership)" }),
	),
	dependsOn: Schema.Array(Schema.String).pipe(
		Schema.optional,
		Schema.annotate({ description: "Task ids that must complete first" }),
	),
	deadlineMs: Schema.Number.pipe(Schema.optional, Schema.annotate({ description: "Hard deadline in ms" })),
	priority: Schema.Number.pipe(Schema.optional, Schema.annotate({ description: "Higher runs first" })),
	route: RouteId.pipe(Schema.optional, Schema.annotate({ description: "Preferred OmniRoute route" })),
	readOnly: Schema.Boolean.pipe(Schema.optional, Schema.annotate({ description: "Read-only worker (no writes)" })),
	verification: Schema.Struct({
		required: Schema.Boolean.annotate({ description: "Require an independent verifier before PASS" }),
		criteria: Schema.Array(Schema.String).pipe(
			Schema.optional,
			Schema.annotate({ description: "Criteria the verifier must evaluate" }),
		),
		mode: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "Verification mode (opaque)" })),
		maxIterations: Schema.Number.pipe(
			Schema.optional,
			Schema.annotate({ description: "Bound on fixer-loop iterations (fixer + re-verify)" }),
		),
	}).pipe(Schema.optional, Schema.annotate({ description: "Independent verification request" })),
})
export type TaskContract = typeof TaskContract.Type

/** A task's lifecycle state (mirrors the Menagerie task reducer states). */
export const TaskState = Schema.Literals([
	"queued",
	"approved",
	"executing",
	"verifying",
	"rework",
	"completed",
	"failed",
	"cancelled",
	"unverified",
])
export type TaskState = typeof TaskState.Type

// ---------------------------------------------------------------------------
// parallel_tasks
// ---------------------------------------------------------------------------

export const ParallelTasksInput = Schema.Struct({
	tasks: Schema.Array(TaskContract).pipe(Schema.annotate({ description: "Task contracts to run in parallel" })),
	maxConcurrent: Schema.Number.pipe(
		Schema.optional,
		Schema.annotate({ description: "Cap on concurrent workers (overrides the mode's ceiling when finite)" }),
	),
	mode: Schema.Literals(["conservative", "balanced", "auto", "aggressive", "max"]).pipe(
		Schema.optional,
		Schema.annotate({
			description:
				"Parallelism mode selecting the scheduler's concurrency ceilings (default: auto). " +
				"conservative=3 live/2 runnable, balanced=6/4, auto=12/dynamic, aggressive=10/8, max=12/12.",
		}),
	),
})
export type ParallelTasksInput = typeof ParallelTasksInput.Type

export const ParallelTasksOutput = Schema.Struct({
	batchId: Schema.String.annotate({ description: "Batch identifier for status queries" }),
	accepted: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			state: TaskState,
		}),
	),
	rejected: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			reason: Schema.String,
		}),
	),
})
export type ParallelTasksOutput = typeof ParallelTasksOutput.Type

// ---------------------------------------------------------------------------
// background_tasks
// ---------------------------------------------------------------------------

export const BackgroundTasksInput = Schema.Struct({
	contract: TaskContract.annotate({ description: "The task contract to run in the background" }),
})
export type BackgroundTasksInput = typeof BackgroundTasksInput.Type

export const BackgroundTasksOutput = Schema.Struct({
	taskId: Schema.String,
	state: TaskState,
	sessionId: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "OpenCode session running the work" })),
})
export type BackgroundTasksOutput = typeof BackgroundTasksOutput.Type

// ---------------------------------------------------------------------------
// workflow_status
// ---------------------------------------------------------------------------

export const WorkflowStatusInput = Schema.Struct({
	batchId: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "Batch to query; omit for all" })),
	taskId: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "Single task to query" })),
})
export type WorkflowStatusInput = typeof WorkflowStatusInput.Type

export const WorkflowStatusOutput = Schema.Struct({
	batches: Schema.Array(
		Schema.Struct({
			batchId: Schema.String,
			tasks: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					state: TaskState,
					route: RouteId.pipe(Schema.optional),
					attempts: Schema.Number,
					error: Schema.String.pipe(Schema.optional),
				}),
			),
		}),
	),
})
export type WorkflowStatusOutput = typeof WorkflowStatusOutput.Type

// ---------------------------------------------------------------------------
// cancel_workflow / resume_workflow
// ---------------------------------------------------------------------------

export const CancelWorkflowInput = Schema.Struct({
	batchId: Schema.String.pipe(Schema.optional),
	taskId: Schema.String.pipe(Schema.optional),
	reason: Schema.String.pipe(Schema.optional),
})
export type CancelWorkflowInput = typeof CancelWorkflowInput.Type

export const CancelWorkflowOutput = Schema.Struct({
	cancelled: Schema.Array(Schema.String),
	alreadySettled: Schema.Array(Schema.String),
})
export type CancelWorkflowOutput = typeof CancelWorkflowOutput.Type

export const ResumeWorkflowInput = Schema.Struct({
	batchId: Schema.String,
})
export type ResumeWorkflowInput = typeof ResumeWorkflowInput.Type

export const ResumeWorkflowOutput = Schema.Struct({
	resumed: Schema.Boolean,
	taskIds: Schema.Array(Schema.String),
})
export type ResumeWorkflowOutput = typeof ResumeWorkflowOutput.Type

// ---------------------------------------------------------------------------
// get_capacity
// ---------------------------------------------------------------------------

export const GetCapacityInput = Schema.Struct({
	route: RouteId.pipe(Schema.optional, Schema.annotate({ description: "Query one route; omit for all" })),
})
export type GetCapacityInput = typeof GetCapacityInput.Type

export const GetCapacityOutput = Schema.Struct({
	routes: Schema.Array(
		Schema.Struct({
			route: RouteId,
			capability: Schema.String,
			available: Schema.Number,
			total: Schema.Number,
			source: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "catalog | probe | configured" })),
		}),
	),
})
export type GetCapacityOutput = typeof GetCapacityOutput.Type

/** Output of the menagerie_events audit tool (the inner `output` shape). */
export const MenagerieEventsOutput = Schema.Struct({
	count: Schema.Number.annotate({ description: "Number of events returned" }),
	events: Schema.Array(
		Schema.Struct({
			seq: Schema.Number.annotate({ description: "Monotonic sequence number" }),
			at: Schema.Number.annotate({ description: "When the event occurred (epoch ms)" }),
			kind: Schema.String.annotate({ description: "The event kind" }),
			taskId: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "Task id, if task-scoped" })),
			batchId: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "Batch id, if batch-scoped" })),
			detail: Schema.String.pipe(Schema.optional, Schema.annotate({ description: "Free-form detail" })),
		}),
	).annotate({ description: "The event list (structured, so Code Mode can read it)" }),
})
export type MenagerieEventsOutput = typeof MenagerieEventsOutput.Type