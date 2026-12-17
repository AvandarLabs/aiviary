# Magpie: a pi harness for small local models (architecture proposal)

Status: proposal, version 2. Date: 2026-12-11. It supersedes a first draft that
was taken apart in an [adversarial review](../research/magpie/05-adversarial-review.md).
The offline MVP (M1) is implemented. The remaining architecture is proposed;
implementation status and delivery order are in the
[roadmap](../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md).

Supporting research:

- [01: existing harnesses and plugins](../research/magpie/01-existing-harnesses.md)
- [02: benchmarks and evaluation tooling](../research/magpie/02-benchmarks-and-evals.md)
- [03: the model, its adapters, and the local runtime](../research/magpie/03-model-and-runtime.md)
- [04: local adapter benchmark](../research/magpie/04-inkling-adapter-local-benchmark.md)
- [05: adversarial review](../research/magpie/05-adversarial-review.md)

## What magpie is

Magpie is a coding agent built on the pi coding agent that runs only local
models. Its model is prescribed: Inkling 2 Mini (26.4B parameters), which is
also the largest model it will ever run. People do not choose models.

It is a thorough engineering agent, not a prototyping toy. By default it
explores the codebase, asks questions, proposes approaches, writes a spec and
a plan, implements, verifies, reviews, fixes, and opens a pull request. Any
step can be switched off.

The design in one sentence: **leave the model alone inside pi's own loop, and
put everything the model is known to be bad at into code at the edges of that
loop.**

## The evidence the design rests on

Each point links to the research document that supports it.

1. **Stock pi is the only pi configuration measured with this model, and none
   of the surveyed plugins has a published comparison against bare pi.** The
   author of the most developed harness says that comparison "isn't
   published". (The model card also reports the model under other harnesses,
   such as mini-swe-agent and bash-only loops.)
   ([01](../research/magpie/01-existing-harnesses.md),
   [02](../research/magpie/02-benchmarks-and-evals.md))
2. **The fine-tuned pi adapter makes the model do less work per task.** With a
   generous time budget its accuracy is unchanged ("It does not make the
   model more capable when time is unlimited"); under a 1-hour limit the
   saved work becomes a significant accuracy gain. It was trained inside pi,
   so the effect of any change to pi's prompt or tools on the adapted model
   is unmeasured. ([03](../research/magpie/03-model-and-runtime.md))
3. **Removing the free-form loop cost accuracy on large dense models.** In the
   one matched study, pipelines in which the harness chose every step scored
   3.5 to 8.5 points below a free-form agent with dense 27B and 31B models on
   easy repository tasks, while using several times fewer tokens. Inkling 2
   Mini is a different kind of model (5.4B effective active parameters), and
   that study did not test a process whose phases are harness-owned but
   whose steps are free-form. We found no study that does.
   ([02](../research/magpie/02-benchmarks-and-evals.md))
4. **Interventions that add no new information have a poor record on long
   tasks; executed feedback has a good one.** In one harness's Terminal-Bench
   run, all 11 tasks that hit its thinking cap failed and its ten
   most-corrected tasks failed (the author notes this does not prove the
   interventions caused the failures, and that corrections do help on short
   exercises). Most tasks that reach a turn cap fail.
   ([01](../research/magpie/01-existing-harnesses.md),
   [02](../research/magpie/02-benchmarks-and-evals.md))
5. **Review by a model is weak, and worse when ungrounded.** Model reviewers
   missed most planted errors. A second model was not shown to beat one
   fresh-session review by the same model, although the two together caught
   more than two same-model reviews. Structured but unexecuted evidence
   raised false rejections along with catches.
   ([02](../research/magpie/02-benchmarks-and-evals.md))
6. **The model's own card lists its limits:** reasoning loops, weak adherence
   to detailed instructions and conventions, destructive actions without
   confirmation, inaccurate reports of its own work, and decline over long
   conversations. ([03](../research/magpie/03-model-and-runtime.md))
7. **Local physics.** On the development machine the base model processed a
   4,123-token prompt at about 515 tokens per second and generated at about 61. If those rates hold, an uncached 100k-token prompt costs over three
   minutes before the first new token, and a turn that uses the full 32k
   output allowance about nine minutes of generation. The server reported 22
   GB for the model just after loading and 46 to 48 GB during long runs.
   Ollama truncates an over-long prompt silently. For a custom endpoint, pi
   folds any mid-session prompt or tool change into the start of the
   conversation, which discards the server's cached prefix.
   ([03](../research/magpie/03-model-and-runtime.md),
   [04](../research/magpie/04-inkling-adapter-local-benchmark.md))
8. **A local evaluation cannot resolve small accuracy differences.** The
   adapter's publisher needed 89 tasks with three attempts each for intervals
   of about 5 to 6 points. ([02](../research/magpie/02-benchmarks-and-evals.md))

## Principles

1. **Bare pi is the incumbent.** The coding session keeps pi's system prompt,
   tool names, schemas, and result formats. Magpie adds text in only two
   places: the first message of a session, and the result of something that
   has already failed (a blocked call, a failing check).
2. **The harness owns the edges; the model owns the work.** The edges are:
   when a session starts and what it starts with, what must be handed in,
   what proves it, when to stop, and what needs a person.
3. **Executed evidence decides.** "Done" and "this is a bug" are claims. They
   count when a command the harness ran says so.
4. **Freeze each session.** The prompt and the tool set are fixed when a
   session starts. Context is append-only. No model, effort, or tool changes
   mid-session. Magpie deliberately selects its default resources. Personal
   and project-specific customization must be supplied explicitly via CLI or
   encoded in the harness. Ambient discovery is outside the intended default
   resource set. M2 establishes the isolated configurations and accounts for
   the prompt and token cost of each resource.
5. **One resident model, one generation at a time.** More models enter only
   through an evidence gate.
6. **Stop early and hand back.** A stuck task is returned to the person with a
   summary written by code, not ground on.
7. **Defaults are earned.** A mechanism first runs in shadow mode, logging
   when it would have acted. It becomes a default when the logs show it fires
   on real problems and the evaluation shows it is not worse.
8. **The person picks the depth.** Magpie does not guess how much process a
   request deserves.

## Architecture

```text
            person
              |  picks depth, answers questions, approves once, confirms the PR
              v
   +--------------------------------------------------------------+
   | Process engine      plan session -> build session -> review  |
   |   artifacts: context note, spec, plan, ledger, findings, PR  |
   +--------------------------------------------------------------+
   | Evidence gate       harness-run checks, ledger keyed to tree |
   +--------------------------------------------------------------+
   | Guards and budgets  failure-path hooks, time and turn limits |
   +--------------------------------------------------------------+
   | pi's own loop       unchanged prompt, tools, and formats     |
   +--------------------------------------------------------------+
   | Runtime             model lock, preflight, context integrity |
   +--------------------------------------------------------------+
              |
              v
        local model server (one resident model)

   Evaluation runs across all of it: bare pi, magpie-legacy, magpie.
```

### 1. Runtime: one prescribed model, checked before work starts

- **Model manifest.** Magpie ships a manifest naming its one model: the
  server's model name, the context window, the output limit (32k tokens per
  turn, matching the adapter's evaluation), effort `high`, and the
  `openai-completions` API. The launcher writes pi's model configuration into
  magpie's own home on every start.
- **Model lock.** The launcher sets the model and restricts the selectable set
  to it. An extension reverts any change made through pi's model screen.
  Model flags on the command line are refused with an explanation.
- **Preflight.** Before the first prompt: the server answers; the model is
  present; after preloading, the effective context window equals the
  manifest's; the model is fully on the GPU. A failed check stops with the
  exact command that fixes it. Magpie never downloads a model on its own.
- **Context integrity.** At each turn end, compare a local token estimate
  with the input count the server reports. A large gap is the signature of
  silent truncation: stop and say so.
- **Session pinning.** Preload at session start and keep the model loaded for
  the session, so that a person reading a plan for six minutes does not come
  back to an unloaded model.
- **Status.** The footer shows the model, context used, and the memory the
  server reports.
- **A runtime boundary.** Everything server-specific (list, show, loaded
  models, preload, release, health) sits behind one small interface with an
  Ollama implementation. A llama.cpp router implementation can be added and
  evaluated later without touching the rest.
- **Good neighbor.** Magpie manages only the models it names and never
  unloads a model another tool loaded.

### 2. Guards and budgets: act only on failure

Everything in this layer is a `tool_call`, `tool_result`, or turn-boundary
hook. None of it changes the prompt or the declared tools.

| Mechanism                       | What it does                                                                                                                                                    | Starts as                                                                                                                                          |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Loop abort                      | Blocks a call repeated without any workspace change in between; ends the run after repeated blocks. Aborts a response that degenerates into verbatim repetition | Enforced                                                                                                                                           |
| Destructive-action confirmation | Asks before recursive deletes, hard resets, force pushes, and writes outside the workspace. Protected paths are refused                                         | Enforced                                                                                                                                           |
| Checkpoint                      | A git snapshot before each build task, so a bad task can be rolled back                                                                                         | Enforced                                                                                                                                           |
| Read-directory repair           | Returns the listing when the model reads a directory                                                                                                            | Enforced                                                                                                                                           |
| Shell timeout                   | Supplies a default when the model gives none (pi's shell tool has no default)                                                                                   | Enforced                                                                                                                                           |
| Output caps                     | Long output is cut deterministically (the tail of a command, the failing lines of a test run) with the full text saved to a file the model can read             | Enforced                                                                                                                                           |
| Write-on-existing guard         | Refuses `write` on a file that exists and points to `edit`                                                                                                      | Shadow: pi's own prompt says to use `write` "for new files or complete rewrites", so a rewrite is legitimate behavior the adapter was trained with |
| Read-before-edit                | Notes an edit to a file the model has not read                                                                                                                  | Log only                                                                                                                                           |

**Budgets** come in three currencies, checked in this order: wall-clock,
turns, and turns without a workspace change. When one runs out, the run stops
and code assembles a hand-back: what was verified, the diff against the
checkpoint, the last failing check, and which guards fired. The person can
extend once, roll back, or take over.

**Deliberately absent**: thinking caps, correction nudges, per-turn skill
cards, a replacement edit tool, and summaries of tool output written by a
model. Each either has a negative signal in the research or rewrites what the
adapted model reads.

### 3. Evidence gate and ledger

- **Checks are declared, not assumed.** The plan lists the commands that
  prove the work (tests, lint, type-check, build). At the start of a run the
  harness runs them once to record a baseline, so pre-existing failures are
  known.
- **The completion gate.** When the model goes idle at the end of a task,
  the harness runs that task's checks itself and appends a **ledger** entry:
  command, exit code, an excerpt of the output, the git tree hash, and the
  time. If a check fails, the output is handed back and the model continues,
  at most twice. A task is done only when passing entries match the current
  tree.
- **No checks, no silent pass.** If a project has no meaningful checks for a
  change, the run says "unverified" in its summary and in the pull request.

This is the smallest part of the design that delivers most of the value: it
answers the model card's warning that the model "may not report the outcome
of its work accurately", and it needs no new tool.

### 4. Process engine: depth, sessions, and artifacts

**Depth** is chosen by the person:

| Depth            | Sessions                                                                         | Use                   |
| ---------------- | -------------------------------------------------------------------------------- | --------------------- |
| `quick`          | One: build, with the completion gate                                             | A small, clear change |
| `standard`       | Plan, build, review                                                              | Ordinary work         |
| `full` (default) | Standard, plus proposed approaches, a separate spec approval, and a pull request | The thorough path     |

Individual steps can also be switched off (for example review, or opening the
pull request).

**Sessions.** A session is one pi conversation with a frozen prompt and tool
set.

1. **Plan session.** Read-only, enforced by blocking write calls, not by
   removing tools. The model explores, then asks at most three questions,
   each with suggested answers. In `full` depth the first question offers up
   to three approaches with their trade-offs: this is the brainstorm. The
   model then submits a spec and a plan through two tools whose schemas force
   the required fields. The person approves in one sitting.
2. **Build session.** A fresh session whose first message carries the
   approved plan and the context note. It has exactly bare pi's tools. Tasks
   run in order; each gets a checkpoint, then the completion gate.
3. **Review session.** A fresh session that sees the spec, the diff, and the
   ledger, and reports findings through a schema. One round.
4. **Fix.** Verified findings become tasks in a build session, under stop
   rules.
5. **Pull request.** A templated description, a confirmation from the
   person, and then the request is opened.

The three-session split is a hypothesis, not a settled default. The argument
for a fresh build session is the model card's warning about long
conversations; the argument against is that the only nearby evidence
disfavors breaking work into stages. The engine supports both a fresh build
session and continuing in the plan session, and the first workflow
experiment decides which becomes the default. Per-task sessions are an
option for large plans, to be justified by measurement.

**The engine is command-driven.** pi allows a session to be replaced only
from a command handler, so the engine advances through commands (start, next,
resume, skip, status, abort) and keeps its state in a run file. A run can be
interrupted and resumed.

**The person is asked once.** Questions and approvals happen in one sitting at
the end of the plan session. After that the run is unattended until the pull
request confirmation. Without a terminal, questions are answered from the
exploration and recorded as assumptions at the top of the plan, and the run
stops before building unless told to continue.

**The artifact contract.** Each session hands the next one a small artifact,
and the harness checks what can be checked.

| Step         | Artifact                                     | What the schema forces or the harness checks                                                                         |
| ------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Explore      | A context note, kept short                   | Every quoted `path:line` exists. Check commands are run once as the baseline                                         |
| Clarify      | Decisions                                    | Options, a recommended default, and what would change the answer. A dismissed question becomes a recorded assumption |
| Spec         | Acceptance criteria and what is out of scope | Each criterion has an id, a statement, and how it is checked: a command, a test, or "manual"                         |
| Plan         | Tasks                                        | Each task names its files, the criteria it serves, and its verify command. Every criterion is covered by a task      |
| Build task   | A commit                                     | The harness-run verify command exits 0                                                                               |
| Verify       | A ledger entry                               | Command, exit code, tree hash, excerpt                                                                               |
| Review       | A finding                                    | A quotation that exists in the code, a reproduction command, expected and observed results                           |
| Pull request | A description                                | A table of criteria against ledger entries, the assumptions, unverified findings, and files changed outside the plan |

### 5. Review and fixing that can be trusted

- **Review starts from gaps, not from the diff alone.** The reviewer is given
  the acceptance criteria that lack a passing ledger entry. A diff by itself
  hides what was left out.
- **A finding needs a reproduction that the harness runs.** It must fail on
  the current code (and, for a claimed regression, pass on the base). A
  finding that cannot be reproduced is labeled unverified, shown to the
  person, and never fixed automatically.
- **The fix loop has stop rules.** A fix must turn its reproduction green
  without making the suite worse than the checkpoint, or it is reverted. The
  loop ends after two rounds, on a repeated finding, or when the budget runs
  out, and hands back with the ledger.
- **Same model, fresh context.** A second reviewer model is not assumed to
  help; it is a later experiment.

### 6. Sub-agents

- **Serial, read-only scouts first.** A scout is a child pi process with an
  explicit tool allowlist, no ability to spawn further children, and a
  wall-clock limit that kills its whole process group. It returns a bounded,
  cited report, so exploration does not fill the parent's context.
- **Write work stays in the foreground**, where confirmations and steering
  work.
- **One generation at a time**, including across magpie processes on the same
  machine.
- Scouts become a default only if the evaluation shows the parent session is
  better off: for example, that its cached prefix survives the child's run.

### 7. More than one model

The runtime is built so that a second model is a manifest entry plus a
policy, not a redesign. The policy:

- A memory budget per machine, taken from what the server reports, with room
  left for the project's own builds and tests.
- The coder is never evicted for a helper.
- A helper loads when first needed in a session and is released at the
  session boundary, or sooner if memory is tight.
- Requests queue in the harness, so models do not generate at the same time
  unless a measurement shows that is faster.
- The footer shows what is loaded and what is waiting.

Candidates, in the order they would be tried, each with the result it must
show to become a default:

| Role                                                              | Gate                                                                                            |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Embedding model for code search                                   | Finds the right file more often than plain text search on the evaluation's localization tasks   |
| A second reviewer loaded only for review                          | Better precision on seeded bugs than a fresh-context review by the main model, net of swap time |
| The preview adapter or a lower effort for cheap calls             | Faster at equal quality on those calls, without disturbing the main conversation's cache        |
| A small gate model, or per-request adapters on a llama.cpp router | A measured gain that pays for the second runtime                                                |

### 8. Evaluation

Two tiers, one set of configurations
([details](../research/magpie/02-benchmarks-and-evals.md)).

| Tier            | Tool                                                                                                               | Purpose                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| Inner loop      | smevals, with a small task suite we own: repository tasks with hidden tests, and workflow tasks that score process | Decide whether a change ships             |
| Outer yardstick | Harbor, on a fixed subset of Terminal-Bench 2.1                                                                    | Check gains against an external benchmark |

Configurations: bare pi with the base model; bare pi with the adapted model;
**magpie-legacy** (the first milestone, frozen); **magpie**; optionally
little-coder on the same model.

M2 will invoke the pinned pi executable in an isolated agent home, with
automatic user and project skill, extension, MCP, prompt, and context discovery
disabled. Magpie’s comparison will use its pinned harness resources. The user's everyday pi installation and resources remain
available. Task-specific inputs are versioned and explicitly supplied in both
configurations.

Measurements include initial prompt and resource token overhead, pass rate
under a fixed time budget that matches real use, wall-clock time, tool calls
and output tokens on jointly solved tasks. Also capture guard firing rates,
edit failures, compactions and process checks (questions asked when facts were
missing, criteria with passing ledger entries, files changed outside the plan,
reproduced findings over all findings, and hand-backs by reason).

Changes are evaluated in a few bundles, not one switch at a time, and judged
on firing rate, efficiency, process checks, and not being worse on pass rate.

## The first milestone and the legacy baseline

The first milestone is deliberately none of the above. It is magpie as a thin
wrapper: bare pi, the prescribed local model with a model lock, explicit-only
skill loading, and the selected existing plugins. It exists so that magpie is
usable immediately and so that the architecture has an honest baseline to beat.

Which plugins, given that none is proven on this model:

| Choice                                                                                                      | Why                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two failure-path guards from pi-small-model-addons (repetition loop and read-directory), pinned to a commit | They act only when the model misbehaves, target limits the model card names, keep no state outside the session, and use only documented hooks                                                                                                                                                                                          |
| Not that package's write-versus-edit guard                                                                  | It blocks whole-file rewrites that pi's own prompt permits, and its hint names parameters (`old_string`, `new_string`) that pi 1.8.0's `edit` does not have. It returns later, in shadow mode                                                                                                                                          |
| pi-vcc (`@sting8k/pi-vcc`), pinned                                                                          | Compaction without a model call (about 1 ms by its own measurement), where pi's default spends a model call on the only GPU                                                                                                                                                                                                            |
| Not little-coder                                                                                            | It replaces pi's prompt, stops pi from loading project context files (injecting the nearest `AGENTS.md` once, capped, instead), patches pi at launch, pins an older pi range, and is tuned for a 32k context with 4k outputs. No comparison of it with bare pi is published. It is better used as a comparison point in the evaluation |
| Not pi-minimal-subagents                                                                                    | A clean design with no published task results and a single day of commits. Sub-agents arrive with the architecture, behind a gate                                                                                                                                                                                                      |
| Not pi-llama                                                                                                | Obsolete: pi ships that support                                                                                                                                                                                                                                                                                                        |

The second milestone closes the remaining ambient resource discovery paths
before freezing that configuration as **magpie-legacy**. Every later change
to magpie is judged against it and against isolated bare pi.

## What changed from the first draft

| First draft                                           | Now                                                        | Why                                                                              |
| ----------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Five model roles, up to four models                   | One resident model; others through a gate                  | Memory, the shared GPU, cache loss, and no evidence of benefit                   |
| Ten phases, a session or sub-agent per phase and task | Three sessions; the single-session variant is tested first | The only matched evidence at this size is against heavy staging                  |
| Triage by a small model                               | The person picks the depth                                 | A model-run gate is one more thing that can be wrong                             |
| Hash-anchored edit tool                               | pi's own `edit`; measure edit failures                     | It changes what the adapted model was trained on, for a small and uncertain gain |
| Thinking budget, skill cards, model-written summaries | Removed                                                    | Negative or missing evidence; each rewrites the model's context                  |
| Review findings with a written refutation             | Findings with a reproduction the harness runs              | Unexecuted structure raises false rejections                                     |
| A switch per mechanism                                | Shadow mode, then a few bundles                            | A local evaluation cannot resolve many small effects                             |
| Approvals along the way                               | One sitting, then unattended                               | Idle gates on a slow model waste the person's time and unload the model          |
| A magpie-specific adapter                             | Not planned                                                | Needs server GPUs and a reward the workflow does not have                        |

## What is still unproven

1. **Whether any of this beats bare pi on task success.** It is designed not
   to lose, and to win on process and safety. Only the evaluation can say.
2. **Whether phases cost accuracy** at this model size. The first workflow
   experiment tests it.
3. **Whether the guards fire often enough on this model to matter.** Shadow
   logs will show.
4. **How the adapted model behaves in magpie's sessions**, whose first
   message differs from a bare pi task.
5. **What the full workflow costs in time** on real hardware. If the default
   depth is too slow to be used, the default should change.

## Feasibility, plainly

- Offline models only, a forced model, a thorough gated workflow, sub-agents,
  and multi-model support with load and unload policy are all feasible.
- Hosted-agent speed is not. Single benchmark tasks already take 2 to 12
  minutes on the development machine; a full run is estimated at tens of
  minutes to hours.
- Parallel sub-agents will not make it faster on one GPU. They isolate
  context.
- The model will fail most of the hardest tasks (it scores 5.6% on the
  hardest published terminal benchmark). The harness's job there is to
  notice and hand back.
- Self-review will miss defects. The design limits the damage a wrong finding
  can do; it does not make review reliable.

## Sources

All claims are sourced in the research documents linked at the top. The pi
behaviors this design depends on are from pi 1.8.0's bundled documentation:
`docs/extensions.md` (tool and turn hooks, `agent_before_settle`,
command-only session control, tool exposure), `docs/models-configuration.md`
(mid-conversation system messages), `docs/models.md` (compatible endpoints),
and `docs/compaction.md`.
