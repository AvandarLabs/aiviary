# Adversarial review of the first magpie architecture

Research for the magpie offline harness. Date: 2026-12-11.

The first draft of the architecture ("version 1") was written from the
research in documents 01 to 03 and then handed to four independent reviewers:
two skeptics told to break it and two proponents told to defend only what
deserved defending. Three separate fact verifiers checked the research
documents at the same time. This document records what version 1 proposed,
what the reviewers said, how each point was ruled, and what changed. The
result is the [architecture proposal](../../proposals/magpie-small-model-harness.md).

Companion documents: [01: existing harnesses](01-existing-harnesses.md),
[02: benchmarks and evals](02-benchmarks-and-evals.md),
[03: model and runtime](03-model-and-runtime.md),
[04: local adapter benchmark](04-inkling-adapter-local-benchmark.md).

## Version 1 in brief

Version 1's idea was "the model owns the step, the harness owns the process".
It had eight components:

1. **Model runtime manager** with five roles: a coder (adapted Inkling 2 Mini
   at effort `high`), a scout (the same model with the preview adapter at
   effort `none`), a small 2B to 4B helper for triage and summaries, an
   embedder, and a reviewer from a second model family. Models were loaded
   and unloaded at phase boundaries, routed through a pi virtual model, with
   up to two scouts in parallel.
2. **Tool reliability layer**: guards and repairs, plus a hash-anchored edit
   tool replacing pi's `edit`, per-turn tool skill cards, and a thinking
   budget.
3. **Context engine**: algorithmic compaction with recall, artifacts as
   memory, long tool output summarized by the helper model, a semantic code
   index, and the project's `AGENTS.md` injected at the conversation tail.
4. **Workflow engine**: ten harness-owned phases (triage, explore, clarify,
   spec, plan, implement, verify, review, fix, pull request), with triage by
   the helper model and a fresh session or sub-agent per phase and per task.
5. **Sub-agents**: scout, implementer, reviewer, fixer.
6. **Verification**: harness-run checks, an evidence ledger, and
   schema-enforced review findings.
7. **Evaluation** with a switch per mechanism.
8. **A magpie-specific adapter** trained later.

## The panel

| Reviewer              | Brief                                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Evidence skeptic      | Test the thesis that bare pi with this model is already the strongest measured configuration and that most of version 1 makes it slower or worse |
| Systems skeptic       | Attack how version 1 behaves on one Apple GPU with finite memory, and what it costs to keep working                                              |
| Workflow proponent    | Make the strongest honest case for a harness-owned process, and improve it                                                                       |
| Reliability proponent | Defend and improve the guards, context handling, verification, and model runtime                                                                 |

All four read the three research documents and version 1, and could open the
primary sources. The systems skeptic also read the logs of the local
benchmark that was running at the time.

## Verdicts

- **Evidence skeptic**: "Bare pi is the only measured configuration for this
  model, not a proven best", but version 1 "adopts nearly everything research
  01 rated doubtful or unknown, with no controlled evidence above 9B, and will
  certainly be slower".
- **Systems skeptic**: "a sound process design sitting on an operations design
  that does not survive one Apple GPU". Cut to "one resident model and a
  shorter default path before building".
- **Workflow proponent**: the split "survives at phase granularity only". The
  evidence supports "gates, schemas, fresh sessions, and executed checks". It
  does not support "ten sessions, model-run triage, or findings trusted on
  text".
- **Reliability proponent**: keep what "acts only when the model misbehaves
  and leaves bare pi's prompt and declared tools byte-identical". Per-turn
  injection, tool replacement, and extra models "wait for paired local
  evals".

Skeptics and proponents converged far more than they disagreed.

## Objections and rulings

| #   | Objection                                                                                                                                                                                                                                                                        | Raised by                                               | Ruling                                                                                                                                                                                                        | Change                                                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Stage decomposition lost to a free-form agent at 27B and 31B in the only matched study. Ten phases with a session each repeats that shape                                                                                                                                        | Evidence skeptic                                        | Accepted in part. That study removed the free-form loop entirely, so it does not test harness-owned phases with a free-form loop inside. But it is the only evidence at this size and it points the wrong way | The process shrinks to three sessions by default (plan, build, review). Whether a fresh build session beats continuing in the plan session becomes the first workflow experiment, and the engine supports both |
| 2   | A hash-anchored edit tool replaces a tool the adapted model was trained on and changes what every `read` returns. Its large gains were against a patch format, not against string replacement                                                                                    | Both skeptics, conceded by the reliability proponent    | Accepted                                                                                                                                                                                                      | Keep pi's `edit`. Log edit failures in evaluation                                                                                                                                                              |
| 3   | A thinking budget has a negative signal (all 11 capped tasks failed, though the write-up notes that this does not prove the cap caused it) and fights an adapter evaluated with 32k output tokens per turn                                                                       | Evidence skeptic, conceded by the reliability proponent | Accepted                                                                                                                                                                                                      | Cut. Keep the abort on verbatim repetition, and turn and time budgets                                                                                                                                          |
| 4   | Five roles and up to four models contradict the research's own ordering, cannot fit together when one model's memory grows past 40 GB, and on Ollama, which documents no way to attach an adapter per request, a second adapter probably means a second full copy of the weights | Both skeptics                                           | Accepted                                                                                                                                                                                                      | One resident model. Multi-model support is a later runtime capability with an evidence gate per role                                                                                                           |
| 5   | A virtual model, per-phase tool changes, and per-turn cards all invalidate the server's cached prefix. For a custom endpoint pi folds later system messages into the head by default                                                                                             | Systems skeptic                                         | Accepted                                                                                                                                                                                                      | Freeze the prompt and tool set per session. No virtual model. Restrict a session by blocking calls, not by changing the declared tools mid-session                                                             |
| 6   | A switch per mechanism cannot be evaluated: the adapter's publisher needed 89 tasks with three attempts for intervals of about 5 to 6 points                                                                                                                                     | Evidence skeptic                                        | Accepted                                                                                                                                                                                                      | Mechanisms start in shadow mode (log when they would fire). They are judged on firing rate, efficiency, process checks, and not being worse, and ship in a few bundles                                         |
| 7   | Skill cards, helper-model summaries of tool output, and `AGENTS.md` moved to the tail each rewrite what the adapted model reads. A small model summarizing test output violates "evidence over assertion"                                                                        | Evidence skeptic, conceded by the reliability proponent | Accepted                                                                                                                                                                                                      | Cut all three. Truncate long output deterministically and keep the full text on disk. Use pi's native context files                                                                                            |
| 8   | Compaction replacement, a recall tool, and a semantic index solve problems of a 32k window. On the adapter card a run with a 256k window (and 64k output tokens per turn) scored no higher than the 131k run                                                                     | Evidence skeptic                                        | Accepted in part. The reliability proponent's counterpoint stands: when compaction does fire, pi's default is a slow model call on the only GPU                                                               | Defer the index. Log how often compaction fires first. Decide the compactor by a forced-compaction comparison                                                                                                  |
| 9   | Triage by a model adds a failure point, and pi's classifier support for chat models needs the llama.cpp router, not Ollama                                                                                                                                                       | Workflow proponent, systems skeptic                     | Accepted                                                                                                                                                                                                      | The person picks the depth: quick, standard, or full                                                                                                                                                           |
| 10  | Approvals scattered through a long run are worse than useless on a slow model: an idle gate past Ollama's five-minute keep-alive unloads the model                                                                                                                               | Systems skeptic, workflow proponent                     | Accepted                                                                                                                                                                                                      | Front-load the person into one sitting (questions, then one approval), then run unattended until the pull request confirmation. Pin the model for the session                                                  |
| 11  | No failure handling. A model that does not fit is queued while idle models unload; it is not reported as an error. A single 32k-token turn would take about nine minutes at the measured generation speed, so turn caps do not bound time                                        | Systems skeptic                                         | Accepted                                                                                                                                                                                                      | Preflight checks, wall-clock budgets with process-group kill, resumable run state, no automatic model downloads                                                                                                |
| 12  | Shared Ollama state strains the rule that each bird is independent: through pi's OpenAI-compatible path the context size comes from a derived model or a server setting in the shared store, and the default keep-alive and the queue limit are server-wide                      | Systems skeptic                                         | Accepted                                                                                                                                                                                                      | Magpie manages only the models it names, never unloads another tool's model, and keeps its run state, ledgers, and indexes in its own home or in the project                                                   |
| 13  | pi moved from 1.5.0 to 1.8.0 in about a month with breaking changes in most releases. Third-party extensions lag                                                                                                                                                                 | Systems skeptic                                         | Accepted                                                                                                                                                                                                      | Own the guards in the long run. Depend only on documented hooks. Run contract tests on each pi upgrade                                                                                                         |
| 14  | Two parallel scouts contradict "one GPU"                                                                                                                                                                                                                                         | Both skeptics                                           | Accepted                                                                                                                                                                                                      | Serial, read-only scouts only, introduced behind an evidence gate                                                                                                                                              |
| 15  | Headless implementer and fixer children cannot ask for confirmations                                                                                                                                                                                                             | Workflow proponent                                      | Accepted                                                                                                                                                                                                      | Write phases run as foreground sessions. Children are for read-only scouting                                                                                                                                   |
| 16  | A second-family reviewer rests on an unsourced claim. A study found lightweight cross-model reviewers no better than same-model review                                                                                                                                           | Workflow proponent                                      | Accepted                                                                                                                                                                                                      | Review uses the same model in a fresh session. A second reviewer is a later, gated experiment                                                                                                                  |
| 17  | A refutation written as text is unchecked evidence, which raises false rejections along with catches                                                                                                                                                                             | Workflow proponent                                      | Accepted                                                                                                                                                                                                      | A finding needs a reproduction command that the harness runs. Unreproduced findings are shown to the person and never fixed automatically                                                                      |
| 18  | A magpie adapter needs server GPUs and verifier-graded tasks; a workflow with human approvals has no such reward                                                                                                                                                                 | Evidence skeptic                                        | Accepted                                                                                                                                                                                                      | Removed from the architecture and the roadmap. Noted as a possible future project only                                                                                                                         |
| 19  | The write-on-existing guard may punish a legitimate shortcut: pi's `write` overwrites by design, pi's prompt allows it for "complete rewrites", and the adapter was rewarded for fewer tool calls                                                                                | Evidence skeptic                                        | Accepted                                                                                                                                                                                                      | The guard is left out of the first milestone's plugin set, starts in shadow mode in magpie proper, and is enforced only if logs show it prevents damage                                                        |

## What the proponents added

These were not in version 1 and are now part of the design.

| Addition                                                                                                                                                                               | Source                | Why                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------ |
| A context health gate: assert the effective context window after preload and stop if a local token estimate far exceeds the reported input                                             | Reliability proponent | Ollama truncates silently and reports the count after truncation                                 |
| A completion gate at pi's `agent_before_settle`: run the checks, record a ledger entry keyed to the git tree, and on failure hand the output back with one continuation, twice at most | Both proponents       | Smallest useful verifier; needs no new tool                                                      |
| Budgets in three currencies (wall-clock first, turns, turns without a workspace change) with a hand-back written by code                                                               | Reliability proponent | Failures cluster at caps, and twelve Terminal-Bench failures in little-coder's run were timeouts |
| A command-driven engine with state in a run file                                                                                                                                       | Workflow proponent    | pi allows session replacement only from command handlers                                         |
| An artifact contract that links each acceptance criterion to a check and each plan task to criteria                                                                                    | Workflow proponent    | Version 1 never linked criteria to checks                                                        |
| Fix-loop stop rules: a fix must turn its reproduction green without making the suite worse than the checkpoint, else it is reverted; stop after two rounds                             | Workflow proponent    | "Early stopping is essential" in the refinement study                                            |
| Brainstorming as the first clarifying question: up to three approaches with trade-offs                                                                                                 | Workflow proponent    | The owner asked for brainstorming; version 1 had none                                            |
| A default shell timeout and deterministic output caps                                                                                                                                  | Reliability proponent | pi's shell tool has no default timeout                                                           |
| Guards in shadow mode first                                                                                                                                                            | Both sides            | Lets firing rates be measured before any behavior changes                                        |

## Where the reviewers disagreed

| Question               | Positions                                                                                                                                       | Ruling                                                                                                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| How many sessions      | Evidence skeptic: one coder session from explore through implement. Workflow proponent: a fresh session per phase and per task                  | Three sessions by default, with the build session as one session for the whole plan. The single-session variant is the first experiment. Per-task sessions are an option for large plans, to be justified by measurement |
| Algorithmic compaction | Evidence skeptic: defer, the window rarely fills. Reliability proponent and systems skeptic: keep, because the alternative is a slow model call | Keep it in the first milestone's plugin set, since that milestone is by definition the existing plugins. For magpie proper, measure how often compaction fires and compare compactors under forced compaction            |
| Read-before-edit guard | Version 1: enforce. Reliability proponent: log only, since the model also reads files through the shell                                         | Log only                                                                                                                                                                                                                 |

## Errors the reviewers and verifiers found in the research

The three fact verifiers checked 510 atomic claims: 431 verified, 8 wrong, 55
imprecise, 13 unsupported, and 3 that could not be checked. The reviewers
found several more. All have been corrected in documents 01 to 03. The ones
that mattered:

| Document | Problem                                                                                                                                                                 | Correction                                                                                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 02       | The harness-decomposition table omitted Gemma 4 31B, and the text placed the accuracy loss "at the level of individual actions" although the study's pipeline is staged | Row added. The text now says the study does not test harness-owned phases with a free-form loop inside                                                               |
| 02       | Qwen3.8-27B's 73.0% was labeled as a pi result. The model card names pi only for Inkling 2 Mini in that row                                                             | Relabeled                                                                                                                                                            |
| 02       | A quotation about GGUF files was attributed to the wrong model card                                                                                                     | Attributed to the GGUF card, quoted exactly                                                                                                                          |
| 02       | "Published runs use data-center GPUs" ignored little-coder's laptop runs                                                                                                | Narrowed to the pi and Inkling comparisons                                                                                                                           |
| 02       | The first write-up of the cross-model review study overstated the benefit of a fresh review context                                                                     | Corrected: in that study's data the fresh-context gap was not significant (F1 28.6% against 27.1%, in a comparison that also changes whether the request is visible) |
| 03       | The adapter was said to be trained on full-precision weights                                                                                                            | It was trained on the base model's released weights; the merged file was made from the BF16 base                                                                     |
| 03       | Memory at a 131k context was given as 24 to 30 GB                                                                                                                       | Observed readings run from 22 GB after load to between 46 and 48 GB during long runs                                                                                 |
| 03       | "Use effort levels before adding models" ignored that the adapter card says not to run it at effort `none`, and that a merged file cannot drop the adapter              | Reworded to "start with one model" and marked as needing measurement                                                                                                 |
| 03       | Several memory estimates and runtime statements were written as facts                                                                                                   | Marked as estimates or inferences                                                                                                                                    |
| 01       | pi-llama's license, pi-vcc's section count, and several descriptions of little-coder mechanisms were imprecise                                                          | Corrected                                                                                                                                                            |
| 01       | pi was said to patch prompt changes incrementally to protect the cache                                                                                                  | True only for models that accept system messages mid-conversation, which is not the default for a custom endpoint                                                    |

Three findings were new information, not corrections, and changed the design:

1. little-coder's launcher patches the installed pi package at start, and its
   README's statement that small-model extensions switch off for large models
   has no implementation in the extension source.
2. pi-small-model-addons' write guard tells the model to use `old_string` and
   `new_string`, which are not the parameter names of pi 1.8.0's `edit`.
3. Ollama truncates an over-long prompt silently.

## Second verification pass

A second verifier checked this document and the proposal after they were
written: 93 claims, 64 verified, 4 wrong, 21 imprecise, 3 unsupported, and 1
that could not be checked. The wrong and unsupported ones were overstatements
in the proposal's summary of the evidence: "bare pi is the only measured
configuration" (other harnesses are on the model card), the adapter described
as buying no capability at all (it gains accuracy under a time limit), the
staging result applied to Inkling 2 Mini without qualification, and a memory
figure the verifier could not find in a saved file. All were reworded. Two
consequences were taken into the design: pass rate under a realistic time
limit is a primary outcome of the evaluation, and the three-session split is
stated as a hypothesis that the first workflow experiment decides, not as a
default the evidence supports.

## Did verification change the conclusions

Yes, in direction of travel more than in destination.

- **Unchanged**: bare pi is the baseline to beat; keep pi's tools and prompt
  intact; enforce with code; decide completion by executed checks; evaluate
  against a frozen legacy configuration and bare pi.
- **Changed**: version 1 treated phase-level structure as safe at this model
  size. The corrected reading is that it is untested, with the only nearby
  evidence pointing against heavy staging. Version 1 also assumed more models
  and more injected guidance would help. The corrected research and the local
  measurements say one model, a frozen prompt, and fewer sessions.
- **Sharpened**: review. Version 1 trusted structured findings. The evidence
  says model review misses most defects and that structure without execution
  increases false rejections, so every finding now needs a reproduction that
  the harness runs.

## Sources

Reviewer reports were produced in this research session and are summarized
above. Sources they introduced, each checked against the original:

- "When Does a Second Model Help? Cross-Model Review in LLM Verification":
  <https://arxiv.org/abs/2610.01471>
- "Groundability, Not Scale Alone: When Weak Reviewers Can Audit Strong Coding
  Agents": <https://arxiv.org/abs/2610.01023>
- little-coder `.pi/extensions/context-watchdog/local-estimate.ts` and
  `scripts/patch-pi.mjs`: <https://github.com/itayinbarr/little-coder>
- pi 1.8.0 bundled documentation: `docs/extensions.md` (command-only session
  control, `agent_before_settle`, tool exposure), `docs/models-configuration.md`
  (`supportsMidConvoSystemMessages`), `docs/compaction.md`, `docs/settings.md`
- All sources listed in documents 01 to 03
