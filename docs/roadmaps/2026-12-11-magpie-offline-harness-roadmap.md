# Magpie Offline Harness Roadmap

- **Repository:** `aiviary` (base branch: `main`)
- **Goal:** Build Magpie into a thorough, offline-only coding agent around pi, with a prescribed local model and measured workflow controls. Preserve a frozen thin-wrapper baseline so each later capability can be evaluated against bare pi and the original Magpie configuration.
- **Non-Goals:** Hosted inference, user-selectable models, a fork of pi, model training, parallel inference on one machine without evidence, and implementation details for any milestone before its just-in-time spec.
- **Planning Rule:** Milestones define outcomes, boundaries, dependencies, and acceptance criteria only. Write specs and implementation plans just-in-time against live `HEAD` when each milestone starts.

## Milestone Overview

| ID  | Milestone                                     | Source Issues | Depends On | Parallelizable With | Status   |
| --- | --------------------------------------------- | ------------- | ---------- | ------------------- | -------- |
| M1  | Offline MVP                                   | -             | None       | -                   | Complete |
| M2  | Freeze the baseline and establish evaluations | -             | M1         | -                   | Complete |
| M3  | Single-model runtime                          | -             | M2         | M4                  | Complete |
| M4  | Guards and budgets                            | -             | M2         | M3                  | Complete |
| M5  | Evidence gate and ledger                      | -             | M3, M4     | -                   | Complete |
| M6  | Planning workflow                             | -             | M5         | -                   | Complete |
| M7  | Delivery workflow                             | -             | M6         | -                   | Complete |
| M8  | Serial read-only scouts                       | -             | M3, M6     | -                   | Pending  |
| M9  | Evidence-gated multi-model runtime            | -             | M3, M8     | -                   | Pending  |
| M10 | Re-evaluate the adapted model                 | -             | M9         | -                   | Pending  |
| M11 | Close out follow-ups                          | -             | M10        | -                   | Pending  |
| M12 | Retroactive Software Factory review           | -             | M11        | -                   | Pending  |

## Dependency Flow

```text
M1 -> M2
M2 -> M3 and M4 (parallel)
M3 + M4 -> M5 -> M6 -> M7
M3 + M6 -> M8
M3 + M8 -> M9
M9 -> M10 -> M11 -> M12
```

## Cross-Cutting Constraints and External Contracts

- Magpie runs local models only. It must not fall back to hosted inference or download models automatically.
- The initial model contract is an Ollama model named `inkling-2-mini-128k` with a 131072-token context window. Magpie prescribes the model; people cannot select another one.
- Keep each bird's configuration, model settings, sessions, and installed resources in that bird's own home. Shared behavior belongs in `@avandar/aiviary-core` and each bird opts into it.
- Magpie is a deliberately opinionated harness. Its default model-visible instructions, tools, skills, prompts, extensions, MCP servers, and other customization must be chosen by the harness. Personal or project-specific resources require an explicit CLI selection for that run or deliberate integration into the harness. Automatic discovery of ambient resources is excluded from the intended baseline.
- Account for the prompt, context, and token overhead of each harness-controlled resource. Evaluation configurations must be pinned and reproducible, so results can be attributed to deliberate changes rather than a person's environment.
- Preserve pi's stock prompt and declared tools unless a later milestone's measured evaluation approves a change. Disable ambient resource discovery independently of these stock behaviors.
- One model generates at a time by default. Later model roles must pass their own evidence gate before becoming defaults, and Magpie must not unload models it does not manage.
- A milestone may be implemented only in this repository. External systems are expressed as contracts, not as milestones owned elsewhere.
- The local adapter benchmark kept the base model: on the development machine the adapted build runs only on Ollama's llama.cpp runner, at about 2 generated tokens per second. The base `inkling-2-mini-128k` remains prescribed through M9; M10 re-evaluates the adapter after the harness is built out.

- M8 to M11 are delivered without Software Factory, to keep work moving. M12 reviews every milestone through it afterwards.
- Follow-up work that a milestone leaves behind goes in the [follow-up checklist](../magpie-follow-ups.md), which M11 closes out.

## M1: Offline MVP

- **Outcome:** Magpie is usable as a thin offline wrapper around bare pi with the prescribed local model and the selected failure-path extensions.
- **Dependencies:** None.
- **In scope:** The base model, a model lock, the loop-abort and read-directory guards from `pi-small-model-addons`, pinned `@sting8k/pi-vcc`, and explicit-only skill loading.
- **Out of scope:** Magpie's proposed workflow architecture, the write-versus-edit guard, additional model roles, and evaluation infrastructure.
- **Acceptance criteria:**
  - Magpie launches against the local prescribed model and cannot be switched to another model through its normal model-selection paths.
  - A missing model or unavailable local server produces an actionable error that names the fix.
  - The selected extensions run with pi's existing prompt and tools.
  - Ordinary Magpie launches disable automatic skill discovery, including machine-wide skills, Magpie home's skills, and every project's skills, even in trusted projects. Harness-owned and explicitly selected CLI skills still work.
  - A live coding check exercises a tool call and a file edit successfully.
- **Readiness & verification:** The local Ollama model contract is available, and the repository's standard checks pass.
- **Deferred to milestone spec:** Launcher integration, package declarations, extension pin representation, and focused automated test design.

## M2: Freeze the Baseline and Establish Evaluations

- **Outcome:** The M1 configuration is preserved as `magpie-legacy`, and a repeatable evaluation baseline can compare it with bare pi using the same prescribed model.
- **Dependencies:** M1.
- **In scope:** Before freezing the thin-wrapper behavior, close remaining ambient resource discovery paths in Magpie and establish a controlled bare-pi evaluation launcher. Use `smevals` for the inner evaluation and a fixed Terminal-Bench 2.1 subset as an external yardstick; capture task success and efficiency measures.
- **Out of scope:** New Magpie workflow features, custom evaluation infrastructure where `smevals` suffices, and changing the frozen baseline to improve its results.
- **Acceptance criteria:**
  - `magpie-legacy` remains runnable as the M1 baseline once its resource discovery is isolated, with that exact configuration frozen before later workflow changes.
  - Launch bare pi for evaluations through versioned CLI arguments or a dedicated evaluation-only wrapper around the pinned pi version. Invoke that pinned executable directly, without resolving the user’s installed `pi` from `PATH`. Give it an isolated agent home and disable machine-wide, agent-home, and project skill discovery (`--no-skills`). Disable ambient extensions, plugins, MCP servers, prompt templates, and personal or project context overrides as well. Keep the user's installed `pi` command, configuration, plugins, and skills available for ordinary work in other projects.
  - Use similarly isolated launches for `magpie-legacy`, retaining only its pinned harness resources. Declare any task-specific inputs explicitly for both arms. Record the complete resource set, exact launch arguments, pinned versions, and initial prompt/token overhead in each evaluation configuration.
  - Bare pi and `magpie-legacy` run the same fixed tasks, with the same prescribed local model and documented budgets.
  - Results include pass rate under a time limit and, on jointly solved tasks, wall-clock time, tool calls, and output tokens.
  - Evaluation results can be reproduced from versioned task and configuration inputs.
- **Readiness & verification:** M1 is available, the local model is stable, and the selected `smevals` workflow and Terminal-Bench subset can run on the target machine. See [M2 evaluation and integration evidence](../magpie-evaluations.md#integration-verification-at-4281b77).
- **Deferred to milestone spec:** Exact task selection, harness commands, result format, and repeat policy.

## M3: Single-Model Runtime

- **Outcome:** Magpie checks and manages its prescribed local model before and during a session without silently accepting an unavailable, misconfigured, or truncated runtime.
- **Dependencies:** M2.
- **In scope:** A single-model runtime boundary, model configuration and lock, preflight checks, context-integrity checks, session pinning, and runtime status.
- **Out of scope:** Loading multiple models, automatic downloads, model routing, and changing the model prompt or tool set.
- **Acceptance criteria:**
  - Startup verifies server health, model identity, effective context, and required runtime availability before work begins.
  - A failed check stops with an actionable diagnostic rather than continuing with a misleading configuration.
  - Magpie detects a material gap between locally estimated input and the server-reported input and reports possible truncation.
  - A session keeps its selected model available, and status reports model and context information.
  - Magpie manages only models it names and does not unload models owned by other tools.
- **Readiness & verification:** M2 provides a frozen baseline. See [M3 integration verification](../magpie-runtime.md#integration-verification-at-80049b4) for fresh checks and the retained earlier live evidence.
- **Deferred to milestone spec:** Runtime interface, server-specific operations, preflight thresholds, and status presentation.

## M4: Guards and Budgets

- **Outcome:** Failure-triggered safeguards and explicit work budgets bound damaging or unproductive runs without altering pi's prompt or declared tools.
- **Dependencies:** M2.
- **In scope:** Loop and repetition aborts, destructive-action protections, checkpoints, read-directory repair, shell timeouts, deterministic output caps, and wall-clock, turn, and no-progress budgets.
- **Out of scope:** Replacing pi's edit tool, model-authored summaries, thinking caps, and promoting the write-versus-edit guard beyond shadow observation.
- **Acceptance criteria:**
  - Repeated unproductive calls and verbatim response loops stop according to bounded rules.
  - Destructive actions are refused or require confirmation according to the agreed safety boundary.
  - Long-running commands and output are bounded while preserving access to complete output.
  - Budget exhaustion returns a useful hand-back with verified state and the reason for stopping.
  - The write-versus-edit guard remains observational, and read-before-edit remains log-only.
- **Readiness & verification:** The M1 baseline and representative failure cases support focused tests. See [M4 integration verification](../magpie-runtime.md#m4-integration-verification-at-b6a2e44) for fresh checks and retained prior evidence.
- **Deferred to milestone spec:** Guard thresholds, protected-path policy, checkpoint behavior, and output truncation details.

## M5: Evidence Gate and Ledger

- **Outcome:** Work is reported as complete only when the declared checks pass against the current workspace state, with a durable record of what was verified.
- **Dependencies:** M3, M4.
- **In scope:** Check declarations, baseline results, completion-time verification, a ledger tied to the workspace tree, bounded failure hand-back, and explicit unverified outcomes.
- **Out of scope:** Planning and review workflows, automatic acceptance of model claims, and broad evaluation redesign.
- **Acceptance criteria:**
  - Checks run at baseline and at task completion, with exit status and evidence tied to the current tree.
  - A failing check returns its output to the work session within a bounded retry policy.
  - A result without meaningful checks is labeled unverified and is never represented as a verified success.
  - Earlier passing evidence cannot certify a changed workspace.
- **Readiness & verification:** M3 supplies trustworthy runtime state, and M4 supplies checkpoints and bounded failure handling. See [M5 integration verification](../magpie-runtime.md#m5-integration-verification-at-4e97245) for fresh checks and retained earlier evidence.
- **Deferred to milestone spec:** Ledger persistence, check declaration format, retry limits, and output excerpts.

## M6: Planning Workflow

- **Outcome:** A person can choose the work depth, review grounded exploration, answer bounded clarification questions, and approve a spec and plan before implementation begins.
- **Dependencies:** M5.
- **In scope:** Read-only exploration, approach brainstorming in the thorough path, user questions, assumptions, acceptance criteria, implementation planning, and a single approval point.
- **Out of scope:** Executing implementation tasks, automated review, pull-request creation, and sub-agents that write to the workspace.
- **Acceptance criteria:**
  - Planning can explore and ask questions without making workspace changes.
  - Questions present bounded choices and a recommended default; dismissed questions are recorded as assumptions.
  - Specs state acceptance criteria and exclusions, and plans link every criterion to one or more tasks and verification methods.
  - The user approves the plan before any build work starts.
  - The chosen depth corresponds to a clear, documented workflow boundary.
- **Readiness & verification:** M5 can provide baseline check results and evidence records; the interaction can be exercised in an interactive terminal. See [M6 integration verification](../magpie-runtime.md#m6-integration-verification-at-7a0d216) for fresh checks and retained earlier evidence.
- **Deferred to milestone spec:** Session transitions, structured artifact schemas, depth options, and non-interactive behavior.

## M7: Delivery Workflow

- **Outcome:** An approved plan can be implemented, verified, reviewed, corrected within bounded stop rules, and presented for explicit pull-request approval.
- **Dependencies:** M6.
- **In scope:** Foreground implementation sessions, task checkpoints, completion-gate integration, review from unmet criteria and evidence, reproducible findings, bounded fixes, and a confirmed pull-request hand-off.
- **Out of scope:** Unapproved publishing or merging, automatic fixes for unreproduced findings, and unattended actions that cross the user's approval boundary.
- **Acceptance criteria:**
  - Build tasks follow the approved plan and are checked by the evidence gate.
  - Review findings include reproducible evidence; unverified findings are shown to the person and are not fixed automatically.
  - Fixes stop or roll back when they fail their reproduction or worsen the checkpointed suite.
  - Review and fix rounds stop at the defined limit and produce a hand-back.
  - Opening a pull request requires explicit confirmation, and its summary distinguishes verified from unverified work.
- **Readiness & verification:** M6 produces approved plans and criteria; M5 supplies the completion ledger. See [M7 integration verification](../magpie-runtime.md#m7-integration-verification-at-125f1b9) for fresh checks and the live runs.
- **Deferred to milestone spec:** Task execution boundaries, finding schema, fix-loop policy, and pull-request integration.

## M8: Serial Read-Only Scouts

- **Outcome:** Magpie can delegate bounded read-only exploration to a child process without compromising workspace safety or the one-generation-at-a-time policy.
- **Dependencies:** M3, M6.
- **In scope:** Read-only scout jobs with explicit tool allowlists, bounded time and output, citations, and parent-owned interpretation.
- **Out of scope:** Write-capable children, nested delegation, concurrent model generation, and making scouts mandatory before evaluation.
- **Acceptance criteria:**
  - A scout cannot write to the workspace or launch further children.
  - Scout results are bounded, cite relevant paths, and return control to the parent session.
  - Only one model generates at a time on the machine.
  - Evaluation determines whether scouts improve exploration enough to justify their latency and context costs before they become a default.
- **Readiness & verification:** M3 provides runtime controls, and M6 provides a planning workflow where read-only exploration can be measured.
- **Deferred to milestone spec:** Process lifecycle, tool allowlist, result size, cancellation, and evaluation thresholds.

## M9: Evidence-Gated Multi-Model Runtime

- **Outcome:** Magpie can load, release, and schedule additional local models under an explicit resource policy, adding a role only when evaluation shows a net benefit.
- **Dependencies:** M3, M8.
- **In scope:** Model manifests, reported memory budgets, helper load and release policy, serialized request scheduling, status for loaded and waiting models, and per-role evaluation gates.
- **Out of scope:** Hosted models, unmeasured parallel generation, evicting the active coder for a helper, and enabling a role without evidence.
- **Acceptance criteria:**
  - Additional models remain local and are loaded only when their role requires them.
  - The active coder is not evicted to load a helper, and memory policy leaves capacity for project work.
  - Requests serialize by default; any concurrent generation requires measured evidence that it is faster without degrading outcomes.
  - Each candidate role is enabled only after it meets its stated evaluation gate, including its resource and latency costs.
  - Magpie never unloads a model it does not manage.
- **Readiness & verification:** M3 provides the single-model runtime contract, and M8 establishes bounded child execution.
- **Deferred to milestone spec:** Resource budgets, load/unload policy, candidate-role order, and per-role evaluation design.

## M10: Re-evaluate the Adapted Model

- **Outcome:** A paired evaluation determines whether the adapted Inkling 2 Mini should replace the base model on the supported MLX runtime.
- **Dependencies:** M9.
- **In scope:** Merge the pi adapter into the full-precision Inkling 2 Mini base, import the merged model into Ollama with `ollama create --quantize nvfp4`, and run the paired evaluation from M2 against the base model using the pinned pi version.
- **Out of scope:** Changing the prescribed model without the decision rule in document 04 supporting the change, or changing the harness outside what the evaluation requires.
- **Acceptance criteria:**
  - The adapted model is served on the MLX runner with the same quantization and runtime contract as the base model.
  - The paired evaluation compares both models on the same tasks, budgets, and pinned pi version.
  - The prescribed model changes only if the adapted model satisfies document 04's decision rule; otherwise the base remains prescribed.
  - Once the decision is recorded, the local research models outside the model install manifest are removed: `ollama rm bench-inkling-pi-adapted-q8-128k bench-inkling-base-nvfp4-128k hf.co/harness-hub/Inkling-2-Mini-pi-adapted-GGUF:Q8_0`. If M10 is dropped, remove them then.
- **Readiness & verification:** M9 is complete, the evaluation from M2 is available, and both model builds can be run on the target MLX hardware.
- **Deferred to milestone spec:** The exact model merge and import commands, evaluation task set, repeat policy, and result format.

## M11: Close Out Follow-ups

- **Outcome:** The loose ends of M1 to M10 are each fixed, or dropped with a recorded reason.
- **Dependencies:** M10.
- **In scope:** Every item on the [follow-up checklist](../magpie-follow-ups.md), including those that M8 to M10 add. It covers command refusals and safety, publishing, undo and resume, the review loop, planning, messages, evaluation, live verification, tests, code cleanup, and documentation.
- **Out of scope:** New features, work assigned to M8 to M10, and the Software Factory review in M12.
- **Acceptance criteria:**
  - No item on the checklist is left open.
  - Each fixed bug has a test that failed before the fix.
  - `pnpm check` passes on the development machine.
- **Readiness & verification:** The repository's tests, the prescribed local model for the live items, and the evaluation machine for the evaluation items.
- **Deferred to milestone spec:** Order and grouping of the items, and which ones to drop. Publishing and safety items are the first candidates.

## M12: Retroactive Software Factory Review

- **Outcome:** Every milestone has gone through Software Factory review cycles, so work delivered without it has been reviewed after the fact.
- **Dependencies:** M11.
- **In scope:** Software Factory review cycles for each of M1 to M11, one milestone at a time, and a recorded answer to every finding.
- **Out of scope:** New features and rewriting published history.
- **Acceptance criteria:**
  - Each of M1 to M11 has a recorded Software Factory review.
  - Every finding is fixed, or accepted with a recorded reason.
  - The repository's standard checks pass after the last fix.
- **Readiness & verification:** Software Factory is available. The work landed without pull requests up to M7, so each review starts from commit ranges. These commits recorded each completion, and a range runs from the previous one:

  | Milestone | Completion commit                                                      |
  | --------- | ---------------------------------------------------------------------- |
  | M1        | `74eaae0`, with the follow-up fix `a3c2e16`                            |
  | M2        | `4f0e95b`                                                              |
  | M3        | `ccb0abc` (M3 and M4 ran in parallel, so their commits may interleave) |
  | M4        | `1f48173`                                                              |
  | M5        | `4da56d1`                                                              |
  | M6        | `19711c9`                                                              |
  | M7        | The commit on `main` that added this milestone                         |

- **Deferred to milestone spec:** How Software Factory is run on merged work, and how findings are recorded.
