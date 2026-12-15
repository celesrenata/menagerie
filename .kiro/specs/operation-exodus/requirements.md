# Requirements: Operation EXODUS — Menagerie 2.0 (OpenCode-native orchestration platform)

**Feature ID:** MEN-EXODUS-001
**Target:** `celesrenata/menagerie` @ `feature/operation-exodus` (branched from `main` = `e2e942b8b`)
**Status:** In progress (Phase I/II archaeology underway)
**Mandate:** Operation EXODUS operator directive (2026-12-14). This file seeds the initiative spec; the operator directive remains the authoritative requirements source. Requirements below are the decomposed, testable form used to drive implementation slices.

## Mission

Transform Menagerie from a VS Code-dependent coding agent into an independent, high-performance, multi-model autonomous software-engineering orchestration platform using OpenCode as its primary agent-execution runtime. Menagerie owns the intelligence, not the editor.

## Scope

Repositories: celesrenata/menagerie, anomalyco/opencode (upstream, forkless-first), ItsWendell/palot, celesrenata/omniroute, celesrenata/nervcenter.

## Requirements (decomposed from the directive)

### R1 — Architecture & portability
1. THE PLATFORM SHALL support OpenCode Desktop, OpenCode TUI, Palot, headless execution, and remote server environments without duplicating orchestration logic.
2. THE SYSTEM SHALL NOT depend structurally on VS Code for orchestration decisions.
3. THE SYSTEM SHALL treat OpenCode, Palot, TUI, Desktop, web, and headless runtimes as clients of one orchestration core.
4. THE SYSTEM SHALL preserve existing Menagerie orchestration intelligence through reuse or explicit replacement; no gratuitous rewrite.
5. THE SYSTEM SHALL prefer upstream OpenCode extension points over forks; forks require a documented demonstrated limitation.

### R2 — OpenCode integration (Phase II gates)
1. THE PLATFORM SHALL establish a repeatable local OpenCode integration harness pinned to an upstream release.
2. THE PLATFORM SHALL verify server plugins, custom tools, sessions, events, agents, model selection, providers, permissions, persistent plugin state, and worktrees against the pinned source.
3. THE PLATFORM SHALL record every missing capability as: reusable Menagerie component / upstream-compatible adapter / OpenCode contribution / fork patch / superseded / redesign.
4. NO production integration SHALL be built on an unverified assumption.

### R3 — Runtime abstraction
1. THE SYSTEM SHALL define narrow runtime adapters for: sessions, prompts, tools, events, permissions, providers/models, workspaces, file operations, commands, cancellation, and persistence.
2. ORCHESTRATION LOGIC SHALL NOT import runtime-specific interfaces directly.
3. THE SYSTEM SHALL implement an OpenCode adapter before production rollout.
4. THE SYSTEM SHALL retain a direct/embedded adapter during migration.

### R4 — Core orchestration engine
1. THE SYSTEM SHALL retain: bounded parallel execution, explicit task ownership, exclusive-write protection, dependency-aware scheduling, independent verification, escalation, and bounded rework.
2. THE SYSTEM SHALL preserve the distinction between physical model capacity (OmniRoute) and logical worker scheduling (Menagerie).
3. THE SYSTEM SHALL support nested delegation with bounded budgets; parents SHALL NOT idle while useful independent work exists.

### R5 — Verification (Sentinel)
1. Write-capable work SHALL be executed in isolated workspaces, reviewed by independent read-only reviewers, validated against task contracts, and reverified after rework with bounded rework limits.
2. THE SYSTEM SHALL NEVER silently promote failed/unverified work to completed.
3. THE SYSTEM SHALL preserve the bounded Granite analysis executor (structured JSON, evidence validation, staleness, dedup, caching, bounded retries).
4. Persistence SHALL be transactional with accurate crash recovery across agent failure, plugin restart, server restart, client disconnect, reboot, partial batch completion.

### R6 — Spec-driven development (Architect)
1. THE SYSTEM SHALL port executable spec contracts (requirements → design → tasks → implementation → verification → integration → completion), compatible with `.kiro/specs/` where practical.
2. THE SYSTEM SHALL maintain draft/approved/executing/verified/completed revision states; models SHALL NOT fabricate user approvals.
3. THE SYSTEM SHALL provide a declarative workflow engine beyond specs (modernization, upgrades, security review, coverage, maintenance, etc.) with bounded loops, cancellation, checkpoints, and resumable state.

### R7 — Fleet & client experience (Federation + Exodus)
1. ONE persistent Menagerie Orchestrator SHALL own planning/scheduling/verification independent of client lifetime; clients attach/detach without cancelling work.
2. THE SYSTEM SHALL expose fleet status (active workers, progress, queue, resource pressure, failures, verification) through OpenCode's supported UI surfaces.
3. Migration of existing Menagerie tasks/sessions SHALL be designed with explicit compatibility boundaries; no silent data migration.

### R8 — Performance & evidence
1. THE SYSTEM SHALL measure orchestration outcomes (accepted tasks/M tokens, completion rate, intervention frequency, verification quality, rework/escalation rate, throughput, recovery, overhead) — not token volume.
2. THE SYSTEM SHALL distinguish infrastructure gains from model-intelligence gains.
3. BENCHMARKS SHALL use representative tasks (large-repo investigation, parallel read-only analysis, conflicting writes, long-running background work, failure recovery, model unavailability, context exhaustion, interruption, restart, worktrees, concurrent projects).

### R9 — Delivery & promotion
1. THE SYSTEM SHALL provide reproducible installation through supported OpenCode mechanisms.
2. Promotion requires: preserved core capabilities, passing regression + lifecycle suites, demonstrated OpenCode integration, background execution, spec verification, workspace isolation, cancellation/recovery, OmniRoute integration, bounded reader/analysis integration, reproducible install, accurate feature-parity matrix, known limitations reported, no material productivity regression without documented benefit.
3. THE VS CODE EXTENSION SHALL continue operating throughout; it becomes a client of the new runtime.

### R10 — Documentation
1. THE SYSTEM SHALL maintain: architecture, runtime adapter contract, orchestration state model, verification model, compatibility matrix, migration guide, operator guide, benchmark results, and known limitations — updated with implementation, not aspirationally.

## Acceptance criteria (summary)

- [ ] Phase I inventory: VS Code dependency map + feature-parity inventory (this spec's companion docs)
- [ ] Phase II: verified upstream capability matrix against pinned OpenCode release; integration harness
- [ ] Runtime abstraction + OpenCode adapter + embedded adapter
- [ ] Core orchestration engine running under OpenCode (sessions, tools, events, permissions)
- [ ] Fleet/orchestrator persistence across client disconnects; crash recovery tests
- [ ] Executable spec contracts + workflow engine on the new runtime
- [ ] Performance/benchmark evidence report
- [ ] Reproducible install + feature-parity matrix + docs

## Non-goals

- Forking OpenCode or Palot without a demonstrated limitation.
- Recreating Menagerie as prompts/agent definitions instead of executable software.
- Fabricating benchmark results or completed functionality.
- Weakening authorization boundaries for destructive ops, credentials, external deployment, or spec approval.