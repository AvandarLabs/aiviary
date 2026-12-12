# Benchmarks and evaluation tooling for small-model coding harnesses

Research for the magpie offline harness. Date: 2026-12-11.

This document collects the published numbers that bear on one question: what
actually makes a small local model better at agentic coding, and how would we
know? It then reviews the tools available for running our own evaluation, so
that magpie's architecture can be judged against an existing harness and
against bare pi.

Companion documents: [01: existing harnesses](01-existing-harnesses.md),
[03: model and runtime](03-model-and-runtime.md),
[04: local adapter benchmark](04-inkling-adapter-local-benchmark.md).

## Reading guide: three kinds of evidence

| Kind                             | What it tells you                                                                   | Examples below                                        |
| -------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Matched-model harness comparison | The harness's contribution, with the model held fixed                               | little-coder versus Aider; "Who Should Own the Loop?" |
| Matched-harness model comparison | The model's or adapter's contribution, with the harness held fixed                  | Hugging Face harness adapters                         |
| Single-configuration score       | That one setup reaches a number. It cannot be compared with another source's number | Model-card rows, leaderboard entries                  |

Most published numbers are the third kind. The section "Why scores from
different sources cannot be compared" shows how large the gap between sources
is for the same model and benchmark.

## Harness evidence

### little-coder versus vanilla Aider (matched model)

Source: the little-coder paper and `docs/benchmark-baseline-aider.md`.

| System               | Model                                   | Aider Polyglot (225 exercises)              | Wall time    |
| -------------------- | --------------------------------------- | ------------------------------------------- | ------------ |
| little-coder         | Qwen3.5 9.7B, Q4_K_M, via Ollama        | 45.56% mean of two runs (46.22% and 44.89%) | 21.75 h mean |
| Vanilla Aider 0.86.2 | Same weights, same 32,768-token context | 19.11% (43 of 225)                          | 15.65 h      |

- Against little-coder's second run (101 of 225), 32 exercises were solved by
  both, 69 only by little-coder, 11 only by Aider, and 113 by neither.
- The two scaffolds did not run at the same temperature (0.3 for
  little-coder, 0 for Aider, each scaffold's default). The paper states this.
- The paper is explicit that its mechanism counts "are not formal ablations":
  they show each mechanism was active, not what the score would be without it.
- The baseline is Aider's whole-file edit format, which is a very different
  agent from pi. The comparison shows that scaffold fit matters for a 9.7B
  model. It does not show that little-coder beats bare pi.

### little-coder's other published runs (single configuration)

| Benchmark                               | Model                         | Result                       |
| --------------------------------------- | ----------------------------- | ---------------------------- |
| Aider Polyglot                          | Qwen3.6-35B-A3B via llama.cpp | 78.67% (177 of 225)          |
| Terminal-Bench-Core v0.1.1 (80 tasks)   | Qwen3.6-35B-A3B               | 40.0% (32 of 80), 6 h 50 min |
| Terminal-Bench 2.0 (89 tasks, 5 trials) | Qwen3.6-35B-A3B               | 24.6% ± 3.2                  |
| Terminal-Bench 2.0 (89 tasks, 5 trials) | Qwen3.5-9B                    | 9.2% ± 2.4                   |
| GAIA validation (165 tasks)             | Qwen3.6-35B-A3B               | 40.00% (66 of 165)           |

All on one laptop (i9-14900HX, 32 GB RAM, RTX 5070 Laptop with 8 GB VRAM).

### The missing comparison: little-coder versus bare pi

In [issue 89](https://github.com/itayinbarr/little-coder/issues/89) the author
writes that "a little-coder vs raw pi comparison on the identical local model
isn't published, and that's exactly the apples-to-apples number that isolates
the scaffold's contribution", and three weeks later that it is "the one thing
I have not published". No published benchmark of any plugin surveyed in
[document 01](01-existing-harnesses.md) compares it with bare pi on task
success.

### Who should own the loop: harness-managed control flow by model size

Source: "Who Should Own the Loop? Harness Decomposition for Small-Model
Repository Repair" (2026-10-08). The study compares a free-form agent
(Mini-SWE-Agent, bash only) with a harness-owned pipeline that splits repair
into localization, an executable reproduction signal, and the edit. It runs
eight open-weight models on the easy subset of SWE-bench Verified (180
instances).

End-to-end results with no oracle help (resolved rate, mean of 3 runs):

| Model         | Free-form agent | Harness-owned, model does every stage | Harness-owned, localization to Qwen 3.5 9B for solvers below 9B and 27B for others; reproduction always to Qwen 3.5 27B |
| ------------- | --------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Qwen 3.5 0.8B | 0.7%            | 3.7%                                  | 14.8%                                                                                                                   |
| Qwen 3.5 2B   | 16.1%           | 8.9%                                  | 23.0%                                                                                                                   |
| Qwen 3.5 4B   | 57.0%           | 41.9%                                 | 51.5%                                                                                                                   |
| Qwen 3.5 9B   | 64.8%           | 56.5%                                 | 61.1%                                                                                                                   |
| Qwen 3.5 27B  | 78.9%           | 70.4%                                 | 70.4% (it delegates to itself)                                                                                          |
| Gemma 4 E2B   | 5.0%            | 27.4%                                 | 39.8%                                                                                                                   |
| Gemma 4 E4B   | 14.6%           | 45.7%                                 | 53.7%                                                                                                                   |
| Gemma 4 31B   | 74.6%           | 66.9%                                 | 71.1%                                                                                                                   |

What the paper concludes, in its own words:

- "Harness-managed control flow makes small models usable below 4B. The
  advantage reverses above 9B, where free-form control regains a 2.5-5 point
  lead at 5-9x the tokens." (This is from the oracle-assisted comparison.)
- End to end, the delegated pipeline "concedes 3-6 points" at 4B and 9B "and
  at 27B 8.5 points, for ~5-6x fewer tokens".
- Its stated limitations: the easy slice only, where reference patches are
  largely single-file; two model families; one free-form harness.

What this means for magpie, read carefully:

- In the harness-owned arms the model "never chooses the next action": the
  harness calls it only at fixed generation points inside fixed stages. At
  the two largest sizes tested (Qwen 3.5 27B and Gemma 4 31B) that design
  lost to the free-form agent by 3.5 to 8.5 points, while using several times
  fewer tokens.
- Inkling 2 Mini does not map cleanly onto this size axis. It has 26.4B total
  parameters but 5.4B effective active parameters per token, and the study
  used dense Qwen and Gemma models. By its own model card's agentic coding
  scores it sits with Qwen3.8-27B, so the large end of the table is the more
  likely guide, but that is an inference.
- The study did not test the design magpie is considering: a process whose
  phases are owned by the harness while the model keeps a free-form loop
  inside each phase. Whether splitting work into phases costs accuracy at
  this size is an open question that our own evaluation has to answer first.

### Execution feedback versus pipeline shape

Source: "Feedback Over Form: Why Execution Feedback Matters More Than Pipeline
Topology in 1-3B Code Generation" (2026-04-23). On HumanEval and sanitized
MBPP with 1B to 3B models on a laptop:

- Self-refinement with execution feedback improved results by more than four
  standard deviations on both benchmarks.
- Refinement fixed many runtime errors but "rarely fixes logic errors".
- "Early stopping is essential - without it, every iteration is
  net-negative."
- Preliminary text-only pipeline experiments without execution feedback did
  not show gains at this scale; the paper calls those experiments preliminary.
  An evolutionary search over pipeline shapes mostly
  rediscovered the simple generate, execute, refine loop.

These are function-level tasks with very small models, so the transfer to
repository work at 26B is an inference, not a result. The direction agrees
with one of little-coder's Terminal-Bench observations: the ten tasks with the
most quality-monitor corrections all failed. The same write-up says the
mechanism pays off on the shorter Polyglot exercises.

### Selective verification

Source: "SWE-Verifier: Selective Verification for Cost-Efficient Coding
Agents" (2026-10-21). A verifier trained from Qwen3.5-4B scores the agent's
proposed action and triggers sampling of alternatives only when the score is
low. Under mini-swe-agent on the full 500-task SWE-bench Verified set it
raised resolution from 75.47% to 77.20% on MiniMax-M2.7 at 1.09 times the
cost, verifying fewer than 4% of steps. The cost figure assumes the local
verifier's own inference is free.

The relevant idea: a small second model can add value as a gate that scores
every action cheaply and triggers extra work rarely, instead of as a second
agent.

### Review by a second model, and by a weaker one

Two studies bear on how magpie should review its own work.

"When Does a Second Model Help? Cross-Model Review in LLM Verification" ran
900 review sessions over 30 artifacts with 150 planted errors, with three
reviewer models. Its findings, which the author calls tentative:

- A top-tier cross-model reviewer was "not significantly different in F1"
  from same-model review in a fresh session.
- The two found partly different errors (Jaccard overlap 41.2%), and one
  fresh-session same-model review plus one cross-model review matched more
  planted errors than two same-model reviews (56.7% against 42.7%). This was
  not significantly more than two reviews by the top-tier cross-model
  reviewer, so model difference and reviewer capability are not separated.
- "lightweight cross-model reviewers offered no advantage over same-model
  review".
- An earlier report by the same author found review in a fresh session ahead
  of review in the original conversation. In this paper's data the gap was
  small and not significant (F1 28.6% against 27.1%). The comparison also
  changes whether the request is visible.
- F1 ranges from 21.7 to 32.3% across the conditions in Table 2. These scores
  are low, but F1 alone does not establish how many planted errors were
  missed.

"Groundability, Not Scale Alone: When Weak Reviewers Can Audit Strong Coding
Agents" studied 411 execution-labeled traces. On 154 GPT-5.4 traces,
"structured but unchecked evidence raises both defect catch and
over-rejection." Findings:

- Organizing evidence makes a weak reviewer reject more of everything, good
  patches included.
- Shown only the patch, "an 8B reviewer accepts all nine target omissions":
  a diff alone hides what was left out.
- Given official execution evidence, five of six reviewers improved both
  catch and over-rejection.
- Its automated cascade uses generated tests that first fail on the
  unpatched repository.

Together: a second reviewer that is no stronger than the author is not a
reliable gain; a fresh context is cheap but its benefit is unproven; review by
a model misses most defects and, when handed more unchecked material, rejects
good work too; and review claims become trustworthy when they rest on
something that was executed.

### The edit tool as a variable

Source: "The Harness Problem" (Can Bölük, 2026-02-12). Changing only the edit
tool, across 16 models and 180 tasks with 3 runs each:

- The caption says line-hash anchored edits ("hashline") beat the patch format
  in 14 of 16 models. The printed patch deltas are positive for 15 of 16. The
  article also describes one model as going from 6.7% to 68.3%, but that
  anecdote does not match the printed table and is not a +64.6-point table
  delta.
- Against plain string replacement, which is what pi's `edit` does, the
  differences were smaller: positive for 11 of the 16 models, about +3.4
  points on average, and ranging from -8.3 to +11.3 depending on the model.

The lesson is that edit failures can hide a model's ability, so edit failure
rate is worth measuring. It is not evidence that replacing pi's `edit` would
help Inkling 2 Mini.

## Model and adapter evidence (harness held fixed at pi)

### Hugging Face harness adapters for Qwen3.8-27B

Source: "Introducing harness adapters" (Hugging Face blog, 2026-11-20). A LoRA
adapter is trained with reinforcement learning inside the unmodified harness;
the trainer learns from the exact tokens the harness produced.

| Harness | Benchmark              | Base  | Harness's own adapter | Efficiency gain shown beside the score |
| ------- | ---------------------- | ----- | --------------------- | -------------------------------------- |
| pi      | SWE-bench Pro, hard 51 | 40.0% | 64.0%                 | -60%                                   |
| pi      | Terminal-Bench 2.1     | 40.0% | 56.5%                 | -56%                                   |

(Thinking off, one attempt per task, temperature 0.8, on the tasks every run
graded: 50 to 51 on SWE-bench Pro and 82 to 85 on Terminal-Bench 2.1. For the
full sets, the post reports SWE-bench Pro increasing from 39.2% to 64.7% and
Terminal-Bench 2.1 gaining 16.3 points. Across the three harnesses it reports
56 to 72% fewer tool calls on SWE-bench Pro and 53 to 70% fewer on
Terminal-Bench 2.1. These table figures are not restricted to tasks both
models solve.)

Findings that matter for harness design:

- **Adapters are harness-specific but partly portable.** The pi adapter run
  under OpenCode matched OpenCode's own adapter on Terminal-Bench 2.1 (44.8%
  to 54.0%, against 46.4% to 52.4% for OpenCode's own); under Hermes Agent it
  kept about two thirds of the specialist's gain, "with the same ~45% cut in
  tool calls in both".
- **With thinking on, the accuracy gain shrinks.** Base Qwen3.8-27B with
  thinking already reaches 74.0% on SWE-bench Pro hard 51 under pi, and the
  merged adapter only ties it. The large gains above are with thinking off.
- **Out of distribution, the adapter neither helped nor hurt clearly.** On 300
  AutomationBench tasks under a different agent loop, base scored 23.0% and
  the pi adapter 27.0%, which the authors call within noise.
- **What was learned is mostly efficiency.** The authors report the adapted
  model reasons less, calls fewer tools, and succeeds first time more often,
  and they flag an open question about "reasoning leakage" into visible text.
- A reader reported training a pi adapter for LFM3-1.7B locally on a Mac
  Studio (M4 Max, 128 GB) with MLX in about 7.2 hours, and said they were
  exploring the same for Inkling 2 Mini. This is one person's comment on the
  blog post, not a reproduced result.

### The pi adapter for Inkling 2 Mini

Source: the `harness-hub/Inkling-2-Mini-pi-adapted` model card. Runs used pi
1.7.0, reasoning effort `high`, temperature 1.0, and a 100-step limit, served
with vLLM. Unless a row says otherwise the context was 131k tokens with up to
32k output tokens per turn; the 256k row used 64k output tokens per turn.
Terminal-Bench rows are three attempts per task; SWE-bench Pro is one.

| Benchmark                          | Budget            | Base  | Adapted | Difference (95% interval) |
| ---------------------------------- | ----------------- | ----- | ------- | ------------------------- |
| Terminal-Bench 2.1, avg@3          | 1 h per task      | 44.2% | 56.9%   | +12.7 ± 6.4               |
| Terminal-Bench 2.1, avg@3          | 4 h per task      | 58.1% | 61.0%   | +3.0 ± 4.7                |
| Terminal-Bench 2.1, avg@3          | 256k context, 4 h | 57.3% | 56.2%   | -1.1 ± 5.5                |
| SWE-bench Pro, hard 51             | 2 h per task      | 66.7% | 70.6%   | +3.9 ± 14.5               |
| Terminal-Bench 4.1, 10-task subset | 2 h per task      | 10.0% | 10.0%   | 0                         |

- The card's own summary: "Same accuracy, with much less work." Only the
  1-hour Terminal-Bench gains are statistically significant.
- The card adds: "It does not make the model more capable when time is
  unlimited." The 1-hour gain is concentrated on the 55 medium tasks (+14.5 ±
  8.3); on hard tasks it is +6.7 ± 9.6, within noise.
- In the 4-hour Terminal-Bench 2.1 evaluations, the 33 tasks both models
  solved in all three attempts used 22% fewer tool calls and 38% fewer output
  tokens. On the 13 SWE-bench Pro tasks both models solved, the adapted model
  used 33% fewer tool calls and 40% fewer output tokens.
- Under the 1-hour limit, agent timeouts dropped from 124 to 67 of 267
  attempts.
- The separate GGUF card states: "These GGUF files have not been re-evaluated
  through llama.cpp, and a quantized base will move the results further."

The earlier `-preview` adapter targets reasoning effort `none`: Terminal-Bench
2.1 (87 tasks) 54.0% to 56.3% and SWE-bench Pro hard 51 70.6% to 74.5%, both
within noise, with 27% and 39% fewer tool calls.

For a local agent the practical reading is: the adapter is a speed
improvement. On hardware much slower than the evaluation servers, a fixed
amount of patience from the person at the keyboard behaves like the 1-hour
budget, which is the one setting where the adapter's efficiency turned into a
statistically significant accuracy gain.

### Inkling 2 Mini's own model card

Source: `thinkingmachines/Inkling-2-Mini`. Selected coding rows:

| Benchmark and harness as labeled on the card        | Inkling 2 Mini | Qwen3.8-27B |
| --------------------------------------------------- | -------------- | ----------- |
| Terminal Bench v2.1, "Inkling 2 Mini in pi v0.83.0" | 71.6%          | 73.0%       |
| SWE-bench Verified, bash only                       | 79.2%          | 77.8%       |
| SWEBench Pro v2 (Hard), mini-swe-agent v2.4.6       | 77.9%          | 73.8%       |
| DeepSWE v1.1, mini-swe-agent v2.4.6                 | 48.2%          | 42.2%       |
| Terminal Bench v4.0, mini-swe-agent v2.4.6          | 5.6%           | 5.6%        |

The developer chose bare pi as the harness for Inkling 2 Mini's own
Terminal-Bench 2.1 score. The row's label names pi only for Inkling 2 Mini; the
card does not say which harness produced the other models' numbers in that
row. The card also reports scores under other harnesses (stirrup, OpenHands,
and bash-only loops) on other benchmarks.

## Why scores from different sources cannot be compared

The same model, the same benchmark, and the same harness family give very
different numbers depending on who ran them:

| Model                 | Benchmark                   | Source                       | Setup notes                                                        | Score |
| --------------------- | --------------------------- | ---------------------------- | ------------------------------------------------------------------ | ----- |
| Inkling 2 Mini (base) | Terminal-Bench 2.1 under pi | Thinking Machines model card | pi v0.83.0                                                         | 71.6% |
| Inkling 2 Mini (base) | Terminal-Bench 2.1 under pi | Hugging Face adapter card    | pi 1.7.0, 4 h per task, avg@3                                      | 58.1% |
| Inkling 2 Mini (base) | Terminal-Bench 2.1 under pi | Hugging Face adapter card    | pi 1.7.0, 1 h per task, avg@3                                      | 44.2% |
| Qwen3.8-27B (base)    | Terminal-Bench 2.1          | Thinking Machines model card | Harness not stated for this column                                 | 73.0% |
| Qwen3.8-27B (base)    | Terminal-Bench 2.1 under pi | Hugging Face blog            | Thinking off, 1 h per task, on the 82 to 85 tasks every run graded | 40.0% |

The adapter card says so directly: "Compare base and adapter only within this
card." Time budget, pi version, thinking level, serving stack, and sandbox all
move the number by tens of points. Any claim that magpie is better or worse
than another harness has to come from runs we make ourselves, on the same
machine, model build, and budgets.

## What no published benchmark measures

1. **Any surveyed plugin against bare pi** on task success.
2. **Any of the surveyed plugins with Inkling 2 Mini.** The model card
   reports the model under bare pi, mini-swe-agent, bash-only loops, stirrup,
   and OpenHands, but nobody has published a task-success run of this model
   with little-coder or any pi plugin from document 01.
3. **Process quality.** Every benchmark above scores a final state: tests pass
   or they do not. None scores whether the agent asked a question when the
   request was ambiguous, wrote a plan that matched what it built, reviewed
   its own diff, or opened a pull request that a person would accept. That is
   the behavior magpie is meant to add, so it needs its own measurements.
4. **Local wall-clock for this model.** The pi and Inkling comparisons were
   run on server GPUs. little-coder's runs are the exception: they report
   laptop wall-clock, for other models. Time to a result on the machine in
   front of the person is the cost that person actually pays.

## Evaluation tooling

### smevals

Source: Simon Willison's post of 2026-07-31 and the tool's README
(`uvx smevals docs`), version 0.2.0 on PyPI.

smevals is a small framework for running eval suites across configurations and
grading the results. Its vocabulary:

- An **Eval** is a directory with an `eval.yaml`, `tasks/`, `configs/`, and
  `graders/`.
- A **Config** names a model and a **Runner**: "a reusable CLI program that
  may send prompts directly to a model or build on an agent harness such as
  Codex or Pi."
- The Runner contract is a process with no arguments. It reads
  `SMEVALS_MODEL`, `SMEVALS_TASK`, `SMEVALS_PROMPT` (set only when the task
  has a prompt), and one `SMEVALS_TASK_<KEY>` per scalar task key; its working directory is the run
  directory; standard output becomes `output.txt`; other files it writes are
  kept as artifacts.
- A **Grader** is an ordered list of **Checks**, each run by a **Checker**
  (built-in, or any executable) that exits 0 for a pass and may print JSON
  with `score`, `metrics`, `tags`, `notes`, and `details`.
- Runs are immutable and stored per task, config, and model with a timestamp,
  so the same task can be run many times; grading is separate and repeatable.
- `smevals report` prints mean and standard error per config and model;
  `smevals serve` and `smevals build` give a web report.

Fit for magpie:

| Need                                                                  | smevals                                                                                                                                  |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Compare harness configurations on the same tasks                      | Yes: one Config per harness, each with its own Runner script                                                                             |
| Record extra metrics (tool calls, tokens, wall-clock, process checks) | Yes: Checker `metrics`, aggregated in reports                                                                                            |
| Repeat runs to estimate variance                                      | Yes: runs are timestamped and aggregated                                                                                                 |
| Provide tasks                                                         | No: we bring our own                                                                                                                     |
| Isolate a run from the machine                                        | Not built in. Our Runner would have to do it, for example by copying a fixture repository into the run directory or starting a container |
| Hide tests from the agent                                             | Not built in: a Checker can bring the hidden tests in at grading time                                                                    |

### Harbor and Terminal-Bench

Terminal-Bench 2.1 (89 tasks) uses the Harbor task format, and Harbor has a
built-in pi agent. A Harbor pull request
([#1614](https://github.com/harbor-framework/harbor/pull/1614)) describes
running pi with a custom provider by mounting a `models.json` into the task
container and pointing `PI_CODING_AGENT_DIR` at it. Third-party adapters also
exist: [badlogic/pi-terminal-bench](https://github.com/badlogic/pi-terminal-bench)
and [spersico/pi-harbor-adapter](https://github.com/spersico/pi-harbor-adapter),
the latter documenting how to mount a local pi agent directory, including
extensions, into the container. little-coder ships its own Harbor adapter
under `benchmarks/harbor_adapter/`.

Harbor's local runs need Docker, and each task runs in its own container. With
a local model server on the host, the container must be able to reach it.

Terminal-Bench is the benchmark with the most published pi numbers, which
makes it the right external yardstick. Its cost is time: the Hugging Face
evaluations allowed 1, 2, or 4 hours per task (6 hours in one 10-task row) on
server GPUs.

### Others

- little-coder's `benchmarks/` directory has an Aider Polyglot driver built on
  pi's RPC mode, plus Terminal-Bench and GAIA adapters. They spawn pi
  directly and load little-coder's extensions and prompt, so they would need
  adapting to drive another configuration.
- [harness-evals](https://www.npmjs.com/package/harness-evals) (npm, 0.2.18)
  describes itself as an "Agent-first coding-agent evaluation harness with
  Docker isolation, skills onboarding, and result reporting" and documents
  running its pi adapter against Ollama. Not evaluated here.

## Recommendation for magpie's evaluation

Use two tiers, both driven from one set of harness configurations.

| Tier            | Tool    | Tasks                                                                                                  | Purpose                                                                                                              | Cadence                   |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Inner loop      | smevals | A small suite we own: short repository tasks with hidden tests, plus workflow tasks that score process | Decide whether a mechanism ships. Cheap enough to rerun per change                                                   | Every architecture change |
| Outer yardstick | Harbor  | A fixed subset of Terminal-Bench 2.1                                                                   | Check that inner-loop gains are real on an external benchmark, and stay comparable in kind with published pi numbers | Per milestone             |

The configurations to compare, at minimum:

1. Bare pi with base Inkling 2 Mini.
2. Bare pi with the pi-adapted model.
3. magpie-legacy: the frozen first milestone (bare pi, the chosen model, and
   the best existing plugins).
4. magpie: the architecture under development.
5. Optionally little-coder pointed at the same model, since no one has
   published that comparison.

Rules that follow from the evidence above:

- **Pair everything.** Same tasks, same machine, same model build, same time
  budget, interleaved order. Report differences with intervals, as the adapter
  card does.
- **Report efficiency next to accuracy.** Tool calls, output tokens, and
  wall-clock on jointly solved tasks are where harness and adapter effects
  have actually shown up.
- **Fix a time budget that matches real use.** The adapter's only
  statistically significant accuracy gain appeared under a 1-hour limit.
- **Be honest about statistical power.** The adapter card needed 89 tasks
  with three attempts each to get intervals of about ± 5 to 6 points. A local
  suite will not resolve accuracy differences of a few points per mechanism.
  Judge mechanisms mainly on how often they fire, on efficiency, on process
  checks, and on not being worse; test changes in a few bundles, not one
  switch at a time.
- **Measure mechanisms, not just outcomes.** Log every guard firing, edit
  failure, compaction, and correction per run, so a mechanism that never fires
  or never helps can be removed.
- **Score process on workflow tasks** with deterministic checks where
  possible: was a question asked when the task omitted a required fact, do the
  tests pass, does the diff stay inside the planned files, was a review
  artifact produced, does the branch have a pull-request-ready description.

## Sources

- Itay Inbar, "Honey, I Shrunk the Coding Agent" (2026-04-19):
  <https://itayinbarr.substack.com/p/honey-i-shrunk-the-coding-agent>
- little-coder README and `docs/benchmark-baseline-aider.md`,
  `docs/benchmark-qwen3.6-35b-a3b.md`, `docs/benchmark-terminal-bench-v0.1.1.md`:
  <https://github.com/itayinbarr/little-coder>
- little-coder issue 89: <https://github.com/itayinbarr/little-coder/issues/89>
- "Who Should Own the Loop? Harness Decomposition for Small-Model Repository
  Repair" (2026-10-08): <https://doi.org/10.1145/3843282.3844442>
- "Feedback Over Form: Why Execution Feedback Matters More Than Pipeline
  Topology in 1-3B Code Generation" (2026-04-23):
  <https://arxiv.org/abs/2604.21950>
- "SWE-Verifier: Selective Verification for Cost-Efficient Coding Agents"
  (2026-10-21): <https://arxiv.org/abs/2610.30284>
- "When Does a Second Model Help? Cross-Model Review in LLM Verification":
  <https://arxiv.org/abs/2610.01471>
- "Groundability, Not Scale Alone: When Weak Reviewers Can Audit Strong Coding
  Agents": <https://arxiv.org/abs/2610.01023>
- Can Bölük, "The Harness Problem" (2026-02-12):
  <https://blog.can.ac/2026/02/12/the-harness-problem/>
- Lewis Tunstall, "Introducing harness adapters" (Hugging Face blog,
  2026-11-20): <https://huggingface.co/blog/harness-adapters-at-scale>
- `harness-hub/Inkling-2-Mini-pi-adapted` model card:
  <https://huggingface.co/harness-hub/Inkling-2-Mini-pi-adapted>
- `harness-hub/Inkling-2-Mini-pi-adapted-preview` model card:
  <https://huggingface.co/harness-hub/Inkling-2-Mini-pi-adapted-preview>
- `harness-hub/Inkling-2-Mini-pi-adapted-GGUF` model card:
  <https://huggingface.co/harness-hub/Inkling-2-Mini-pi-adapted-GGUF>
- `thinkingmachines/Inkling-2-Mini` model card:
  <https://huggingface.co/thinkingmachines/Inkling-2-Mini>
- Simon Willison, "smevals" (2026-07-31):
  <https://simonwillison.net/2026/Jul/31/smevals/>, and the smevals 0.2.0
  README (`uvx smevals docs`)
- Harbor pull request 1614:
  <https://github.com/harbor-framework/harbor/pull/1614>
- badlogic/pi-terminal-bench: <https://github.com/badlogic/pi-terminal-bench>
- spersico/pi-harbor-adapter: <https://github.com/spersico/pi-harbor-adapter>
- pi-vcc `benchmarks/README.md` (covered in document 01):
  <https://github.com/sting8k/pi-vcc>
