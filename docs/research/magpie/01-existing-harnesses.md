# Existing pi harnesses and plugins for small local models

Research for the magpie offline harness. Date: 2026-12-11.

This document surveys the projects that already try to make the
[pi coding agent](https://pi.dev) work well with small local models, plus what
pi itself now ships. It records what each one is, how it is built, which ideas
are worth keeping, and how strong the evidence behind each idea is.

Companion documents:

- [02: benchmarks and evals](02-benchmarks-and-evals.md)
- [03: model and runtime](03-model-and-runtime.md)
- [04: local adapter benchmark](04-inkling-adapter-local-benchmark.md)
- [05: adversarial review](05-adversarial-review.md)
- [Architecture proposal](../../proposals/magpie-small-model-harness.md)

## Method

Each repository was cloned at its default branch head on 2026-12-11 and read
directly (README, manifest, extension source, benchmark docs). Star counts and
dates come from the GitHub API on the same day. pi's own behavior was read from
the documentation bundled in the `@earendil-works/pi-coding-agent` 1.8.0
package, the version this repository pins.

## Summary

| Project                                                                        | What it is                                                                                | Version read              | Activity                                   | License                                | Benchmarks of its own                             |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------ | -------------------------------------- | ------------------------------------------------- |
| [little-coder](https://github.com/itayinbarr/little-coder)                     | A full harness: pi plus a bundled extension set, skills, and a Python benchmark runner    | 1.20.0 (commit `89d4fa0`) | 2,762 stars, last push 2026-09-18          | Apache-2.0                             | Yes: Aider Polyglot, Terminal-Bench, GAIA         |
| [pi-small-model-addons](https://github.com/alisorcorp/pi-small-model-addons)   | A pi package: five guard and tool extensions, three skills                                | 0.4.1 (commit `e251d0b`)  | 18 stars, last push 2026-10-28             | MIT                                    | No task benchmarks                                |
| [pi-vcc](https://github.com/sting8k/pi-vcc)                                    | A pi package: algorithmic conversation compaction with no model calls, plus a recall tool | 0.13.1 (commit `8b5ab22`) | 634 stars, last push 2026-12-09            | MIT                                    | Yes: compaction recall and size, not task success |
| [pi-minimal-subagents](https://github.com/max-miller1204/pi-minimal-subagents) | A pi package: one `subagent` tool with three roles                                        | 0.1.0 (commit `0fa01cd`)  | 1 star, single day of commits (2026-07-15) | MIT                                    | No                                                |
| [pi-llama](https://github.com/huggingface/pi-llama)                            | A pi package: llama.cpp provider with model and context discovery                         | 0.1.0                     | 112 stars, archived                        | MIT in `package.json`; no license file | No                                                |

The one-line conclusions:

1. **little-coder is the only project with task benchmarks**, and its measured
   gain is against vanilla Aider on a 9.7B model, not against bare pi. Its
   author states that a little-coder versus raw pi comparison on the same
   model has not been published.
2. **pi-small-model-addons has the most transferable ideas per line of code**:
   guards that act only when the model misbehaves, and schemas that enforce
   what instructions cannot.
3. **pi-vcc solves a real local-inference cost** (compaction that takes
   milliseconds instead of a model call), with honest but narrow benchmarks.
4. **pi-minimal-subagents is a clean reference design**, not a proven tool.
5. **pi-llama is obsolete**: pi now ships llama.cpp router support itself.

## little-coder

### What it is

little-coder describes itself as "pi + 30-odd extensions + 30 skill markdown
files + a Python benchmark harness". It does not fork pi: pi is a dependency
(`@earendil-works/pi-coding-agent` `^0.83.0`), and a launcher script starts it
with a fixed configuration. The launcher does, however, apply small source
patches to the installed pi package on every start (`scripts/patch-pi.mjs`),
for things it "can't express through pi's extension API". At the commit read,
`.pi/extensions/` holds 36 directories (34 extensions plus a `_shared` helper
directory and a `hello` sample), and `skills/` holds 31 Markdown files: 15
tool cards, 13 knowledge cards (11 algorithm sheets plus a workspace-docs card
and an I/O wrapper card), and 3 protocols.

### How it launches pi

The launcher passes:

- `--no-extensions`, then one `--extension` flag per bundled extension, so by
  default the set that loads is the set that ships (a user extension
  directory and an environment variable can add more). The README says this
  keeps the cold-start context "around 7k tokens".
- `--no-context-files`, so the project's own `AGENTS.md` is not loaded as
  system prompt. Since v1.20.0 the nearest `AGENTS.md` (or `CLAUDE.md`) is
  injected once as a hidden message at the end of the conversation, capped at
  4,000 characters.
- `--system-prompt <its own AGENTS.md>`, which replaces pi's default system
  prompt with little-coder's instructions.
- `--thinking medium` for interactive sessions when the person did not pick a
  level.

It also keeps its own model registry (`models.json`) and per-model profiles in
`.pi/settings.json`. The shipped default profile is `max_tokens` 4096,
`thinking_budget` 4096, `temperature` 0.3, with a 32,768-token context window
on every shipped model entry.

### Mechanisms

| Mechanism                      | What it does                                                                                                                                                                                | Notes from the source and docs                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Write guard                    | `write` refuses on a file that already exists and returns the `edit` call shape to use instead                                                                                              | The paper reports it fired on about 57% of Aider Polyglot exercises                                                             |
| Read-before-edit guard         | `edit` refuses until the file was read, written, or edited earlier in the session                                                                                                           |                                                                                                                                 |
| Read guard                     | A read that would overflow the context is trimmed to its first 30 lines plus a "search instead" directive                                                                                   |                                                                                                                                 |
| Skill injection                | Per turn, picks tool usage cards by error recovery, then recency, then intent. Budget 300 tokens                                                                                            | The paper says cards are roughly 80 to 150 tokens; some current cards declare more (up to 210)                                  |
| Knowledge injection            | Scores algorithm cheat sheets against the prompt and injects matches. Budget 200 tokens                                                                                                     | Aimed at exercise-style problems                                                                                                |
| Thinking budget                | Estimates thinking tokens (characters divided by 3.5); past the budget it turns thinking off, queues a "commit to an implementation" nudge, and aborts the turn                             | Default 4096 tokens; 3000 on Terminal-Bench                                                                                     |
| Output parser                  | Nudges the model to reissue fenced blocks, `<tool_call>` tags, and bare JSON as native calls. It recognizes `<                                                                              | tool_call_start                                                                                                                 | >...`as Liquid/Pythonic text but cannot execute it; native conversion requires`llama.cpp --jinja` and the matching chat template | Fired 0 times on Terminal-Bench with Qwen3.6-35B-A3B, which used native tool calling |
| Quality monitor                | Detects empty, hallucinated, or looping responses and sends a correction                                                                                                                    | See "What its own data says" below                                                                                              |
| Turn cap                       | Hard limit on turns per task (40 on Terminal-Bench)                                                                                                                                         |                                                                                                                                 |
| Context watchdog               | Triggers pi's compaction mid-run at 80% of the window, and pauses if compaction frees too little. It also estimates tokens locally, because Ollama reports its input count after truncation | Written for the pi version little-coder pins. pi 1.8.0 itself checks the threshold "after tools finish" during a multi-turn run |
| Permission gate                | Shell allowlist; every command in a chain is judged; shell redirects that write files are refused                                                                                           | The README calls it "a speed bump", not a sandbox                                                                               |
| Plan Mode                      | Research with sub-coders, then 1 to 3 clarifying questions with suggested answers, then a written plan. `/implement` opens a fresh session seeded with the plan                             | Fresh session so research "does not eat the context the implementation needs"                                                   |
| Sub-coders (`dispatch`)        | Isolated child pi processes, read-only by default, returning a concise report                                                                                                               | Serial by default: two children "contend for the same local model server and finish slower than one"                            |
| Per-phase models               | `/plan-model` and `/action-model` with automatic handover                                                                                                                                   | README: on a single llama.cpp backend "a handover evicts and reloads weights", which can mean "a 15-second stall"               |
| Background jobs (`ShellStart`) | Long commands run in the background; the model declares wake conditions instead of polling                                                                                                  |                                                                                                                                 |
| Checkpoint                     | Snapshots files before `write` and `edit`                                                                                                                                                   |                                                                                                                                 |

The README states that the small-model extensions "auto-disable for large/cloud
models". A search of the extension source at this commit found no such gate,
so the statement should not be relied on.

One finding in the watchdog's source matters to any harness that uses Ollama.
A contributor measured that Ollama reports its input token count after
truncation: about 50k tokens sent to a model with a 32,768-token window came
back reported as 16,386, with "No error, and no indication anywhere in the
response". A context window smaller than the harness assumes therefore loses
context silently.

### What its own data says

The benchmark write-ups are unusually candid, and three of their findings
matter more for magpie than the headline numbers:

- On Terminal-Bench-Core v0.1.1 (Qwen3.6-35B-A3B), **all 11 tasks that hit the
  thinking budget failed**. The author notes this cannot distinguish "hard
  tasks fail anyway" from "cutting reasoning short causes failure".
- On the same run, **the 10 tasks with the most quality-monitor corrections
  all failed**. The write-up's reading: corrections help recover a bad turn,
  but "arrive too late" on long-horizon tasks.
- Raising the turn cap from 25 to 40 helped, yet **7 of the 8 tasks that still
  hit the cap failed**. Passing tasks used a median of 12 turns and failing
  tasks a median of 17.

A separate lesson came from a prompt-cache regression: per-turn skill and
knowledge blocks were originally appended to the system prompt, which
invalidated the cached prefix so the server re-read the whole history every
turn. v1.12.0 moved them to a message at the end of the conversation.

### Assessment for magpie

- **Strong ideas to keep**: tool-level invariants (write guard,
  read-before-edit), fresh session per phase seeded by a written artifact,
  serial sub-agents on one model server, event-driven background jobs,
  cache-stable injection at the conversation tail, capped clarifying questions
  with suggested answers.
- **Ideas that need evidence before adoption**: thinking-budget cuts, quality
  monitor nudges, per-turn skill cards, and algorithm cheat sheets. They were
  tuned for 9B to 35B Qwen models at a 32k context and 4k output cap. Inkling
  2 Mini's pi adapter was trained and evaluated at reasoning effort `high`,
  and its published evaluations used a 131k context and up to 32k output
  tokens per turn (see [document 03](03-model-and-runtime.md)), so several of
  these mechanisms would work against the conditions the adapted model was
  measured under.
- **Why not adopt little-coder wholesale**: it replaces pi's system prompt,
  disables project context files, pins its own pi version range, patches the
  installed pi package at launch, and carries its own branding and model
  registry. A bird in this repository is the
  aiviary launcher plus pinned pi, with its own home and brand, so wrapping
  little-coder would mean running a second launcher inside the first. It is
  better used as a comparison point in evaluation than as a base.

## pi-small-model-addons

### What it is

A small pi package (about 1,300 lines across its five extension entry files,
with a test suite that runs under Node's type stripping) that ports techniques from the
little-coder paper into pi's native extension and skill system. It is
installed from git (`pi install git:github.com/alisorcorp/pi-small-model-addons`);
it is not published on npm. It states it needs pi 0.68 or later and was
developed against 0.84.x.

### Extensions

| Extension               | Hook                                 | Behavior                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write-vs-edit-guard`   | `tool_call`                          | Blocks `write` on existing files, on paths under `.git/` and `node_modules/`, and on a path that was deleted through `bash` earlier in the session (closes the `rm` then `write` bypass). The block reason carries a concrete `edit` recipe                                                                                                 |
| `repetition-loop-abort` | `tool_call`, `message_update`        | Blocks a tool call repeated N times (default 3) or a repeating cycle of period 2 to 4, counted inside a window of recent turns (default 4 times the threshold) that is cleared by a turn that changes the workspace. The third block ends the run. Also aborts a turn whose streamed text or reasoning degenerates into verbatim repetition |
| `read-dir-redirect`     | `tool_result`                        | Turns the `EISDIR` error from `read` on a directory into the directory listing, so the model gets its answer in the same turn                                                                                                                                                                                                               |
| `report-finding`        | `registerTool`, `before_agent_start` | A `report_finding` tool whose schema makes the trace, the refutation attempt, and the confidence label mandatory. Mechanically checkable fields are checked: quoted source must exist in the cited file. Refuted claims persist across sessions                                                                                             |
| `semantic-code-search`  | `registerTool`                       | Embedding search over code using a local EmbeddingGemma 2 worker (Python, about 1.5 GB download, one-time setup)                                                                                                                                                                                                                            |

The three guards (`write-vs-edit-guard`, `repetition-loop-abort`,
`read-dir-redirect`) keep no state outside the session and use only hooks that
pi 1.8.0 documents. `report-finding` writes to `~/.pi/agent/claim-memory.json`
by default and `semantic-code-search` keeps its Python environment and indexes
under `~/.pi/agent/`, which would break the rule that a bird never touches
plain pi's home unless those paths are redirected.

One mismatch to know about: the write guard's block message tells the model to
pass `old_string` and `new_string`, and the `edit-over-write` skill uses the
same names. pi 1.8.0's `edit` tool takes `edits[].oldText` and
`edits[].newText`. The model sees the real schema in the tool declaration, so
the hint is misleading and not fatal, but it is a reason to own the guard text
in the long run. The guard also conflicts with pi's own instructions: pi
1.8.0's prompt tells the model to "Use write only for new files or complete
rewrites", so a whole-file rewrite that the guard blocks is behavior pi asks
for.

### Skills

`workspace-discovery`, `edit-over-write`, and `claim-verification`. Each pairs
with an extension: "The skill states the discipline; the extension enforces
it."

### Ideas worth keeping

1. **Enforce by schema, not instruction.** The README's observation is that
   small models "reliably adopt a skill's vocabulary without adopting its
   method". Mandatory tool arguments are validated by the runtime, so an
   incomplete finding is rejected before it executes.
2. **Repair the result instead of punishing the call** for harmless mistakes.
   A blocked call costs a turn; a repaired result does not.
3. **Define "stuck" as repetition without a workspace change**, not as a
   consecutive streak. The README documents a model that defeated a
   consecutive counter by issuing one throwaway command between repeats.
4. **Persist refutations.** The same false claim came back in a later session
   as a question the model then answered wrongly from memory.

### Evidence

No task benchmarks. `report-finding` is labeled "validated on one model" (a
30B dense local model, one codebase). The semantic search comparison is a
17-query sample on one repository. Treat every claim as a design hypothesis.

## pi-vcc

### What it is

An algorithmic conversation compactor: it builds the compaction summary by
extraction and formatting, with no model call. It takes over `/compact` and
automatic compaction (`session_before_compact`), can write branch summaries
(`session_before_tree`), and registers a `vcc_recall` tool that searches the
raw session file, so compacted history stays reachable by keyword, regex, or
entry number. The scoped npm package is `@sting8k/pi-vcc`; its peer range is
pi `>=1.0.0 <2.0.0`.

Naming hazard: the unscoped npm package `pi-vcc` (0.4.1, last published
2026-06-18) points at a different repository (`buihongduc132/pi-vcc`). The
maintained package is the scoped one.

### How it works

1. Pick the cut: everything before the kept tail is summarized.
2. Normalize messages into uniform blocks and drop noise.
3. Extract four sections (files and changes, commits, tracked commands, user
   messages) plus a ranked brief with a 1,100-token floor and a 2,000-token
   ceiling, with each tool call shortened to one line and a `(#N)` reference.
   The old builder used a fixed 120-line cap. Tracked commands are empty
   unless configured. (The README's comparison table says "up to 6 sections";
   the code at this commit builds these four.)
4. Merge into the previous summary on repeated compactions, with caps.

### Evidence

- README, over 1,884 real sessions: 97.6% median size reduction (89% at the
  10th percentile); compaction latency 1 ms median, 11 ms at the 90th
  percentile, 348 ms worst case.
- `benchmarks/README.md` compares the current ranked builder with the 0.3.18
  baseline on 790 non-empty sessions from a public dataset: paired median
  recall difference +0.0 points (paired mean -0.7 points; marginal medians
  72.0% for the baseline and 69.2% for the ranked builder), about 1.4 times
  the fact value per character, and a brief that is 11% smaller on the median
  session (35% by total corpus bytes). On held-out very large sessions absolute recall is low (about 17 to
  20%) because a brief of about 8k characters cannot hold thousands of facts.
- The benchmark measures how many extracted facts survive into the summary. It
  does not measure whether an agent completes more tasks.

### Why it matters locally

On a hosted model, model-written compaction costs money. On a local model it
costs the one thing in short supply: minutes of the only GPU, during which the
agent does nothing else. A deterministic compactor removes that cost and the
risk of a hallucinated summary. The trade is that the summary is a structured
extract, not a reasoned synthesis, and the model must use `vcc_recall` to get
detail back.

## pi-minimal-subagents

### What it is

One `subagent` tool, three bundled roles, about 1,200 lines.

| Role       | Purpose                                              | Default tools                                   | Write policy         |
| ---------- | ---------------------------------------------------- | ----------------------------------------------- | -------------------- |
| `scout`    | Codebase reconnaissance and context compression      | `read`, `grep`, `find`, `ls`, `bash`            | No `edit` or `write` |
| `reviewer` | Independent plan, code, architecture, and web review | Scout tools plus web tools from `pi-web-access` | No `edit` or `write` |
| `worker`   | Focused implementation and validation                | Local write tools plus the web tools            | Serialized           |

### Design choices

- Every child is a fresh, ephemeral pi process with no parent history, started
  with `--no-extensions`, `--no-skills`, and `--no-prompt-templates`, an
  explicit tool allowlist, and only the extension files its tools need.
- The model is passed explicitly to the child, so another session cannot
  change it through shared settings.
- Fan-out uses pi's own parallel tool calls; there is no chain or parallel
  DSL. A process-wide semaphore caps children (default 4) and a separate
  writer semaphore serializes workers (default 1).
- Fallback models are used only for provider, authentication, quota, network,
  timeout, or model-availability failures, never for ordinary task failures.
- Nested subagents are rejected.

### Evidence

None. The repository's own worklist has an open goal to benchmark it against
`pi-subagents`. It has one star and one day of history. Its value here is as a
compact, readable design: explicit allowlists, serialized writers, explicit
model passing, hard timeouts.

## pi-llama

Archived. Its README now opens with: "llama.cpp support is now built into Pi.
This extension is no longer needed." What it did (register a `llama-cpp`
provider from a running server and discover models and context windows) is in
pi itself.

## What pi itself ships (1.8.0)

These built-in capabilities change what a harness has to build.

| Capability                   | What it gives a harness                                                                                                                                                                                                                                                                                                                                                                   | Where documented                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| llama.cpp router support     | `/llama` loads, unloads, and downloads models; `/model` selects a loaded or sleeping one; pi "does not silently unload models"                                                                                                                                                                                                                                                            | `docs/llama-cpp.md`                                  |
| OpenAI-compatible endpoints  | Ollama, LM Studio, vLLM and others through `models.json` with `"api": "openai-completions"`, plus `thinkingLevelMap`, `samplingParams`, and `samplingParamsByThinkingLevel` per model                                                                                                                                                                                                     | `docs/models.md`                                     |
| Virtual models               | An extension registers a selectable model whose `route()` picks a physical model and thinking level per request, with persisted router state. Switching models between turns "loses the prompt cache"                                                                                                                                                                                     | `docs/virtual-models.md`                             |
| Decision (classifier) models | Typed `choice`, `bool`, and `score` questions answered with probabilities, through `ctx.modelRegistry.classify()`. Chat models on a llama.cpp router can serve as classifiers                                                                                                                                                                                                             | `docs/models.md`, `docs/llama-cpp.md`                |
| Run boundaries               | `agent_before_settle` is "the final actionable boundary": a handler can append entries and request one continuation. An aborted run skips it                                                                                                                                                                                                                                              | `docs/extensions.md`                                 |
| Tool hooks                   | `tool_call` can block a call or mutate its input in place; `tool_result` can rewrite the result, and rewrites chain across extensions                                                                                                                                                                                                                                                     | `docs/extensions.md`                                 |
| Context hooks                | `context` and `context_with_system` can rewrite the messages for one request; `before_agent_start` can change prompt sections. pi patches such changes in place only for models that accept system messages mid-conversation. For other models, which is the default for a custom endpoint, the change is folded into the leading system message, "which is a cache miss once per change" | `docs/extensions.md`, `docs/models-configuration.md` |
| Compaction hooks             | `session_before_compact` can cancel or supply the summary; `ctx.compact()` triggers it                                                                                                                                                                                                                                                                                                    | `docs/compaction.md`                                 |
| Sessions                     | `ctx.newSession()`, `ctx.fork()`, session tree with branches. Session control is available only to command handlers, "because they can deadlock if called from event handlers"                                                                                                                                                                                                            | `docs/extensions.md`                                 |
| Headless modes               | `--print`, `--mode json` (JSONL events), `--mode rpc`                                                                                                                                                                                                                                                                                                                                     | `docs/cli.md`                                        |
| Usage accounting             | `pi.appendUsage()` lets an extension record usage that session messages do not carry, such as a subagent's (new in 1.8.0)                                                                                                                                                                                                                                                                 | `docs/extensions.md`                                 |
| Example extensions           | `subagent/` (single, parallel, chain modes), `plan-mode/`, `question.ts`, `questionnaire.ts`, `permission-gate.ts`, `protected-paths.ts`, `git-checkpoint.ts`, `todo.ts`, `handoff.ts`                                                                                                                                                                                                    | `examples/extensions/`                               |

Two consequences:

- The provider plugin category (pi-llama, and to a degree pi-llama-swap) is
  largely absorbed by pi.
- Per-phase and per-role model routing does not need a custom mechanism: a
  virtual model is the supported way to do it, including router state that
  survives compaction and follows the session tree.

## Related projects (noted, not reviewed in depth)

- [mitsuhiko/pi-llamacpp](https://github.com/mitsuhiko/pi-llamacpp): a
  provider that manages its own llama.cpp runtime. It downloads or builds
  llama.cpp, downloads the selected GGUF on first use, starts `llama-server`,
  tracks client leases, and stops the server when pi shuts down. A useful
  reference for process lifecycle and reference counting.
- [pi-llama-swap](https://github.com/danielmeneses/pi-llama-swap): registers a
  provider from a running llama-swap instance and resolves per-model context
  windows.
- [pi-blackhole](https://github.com/k0valik/pi-blackhole): algorithmic
  compaction combined with observational memory. The compaction step makes no
  model call, but the memory part runs three background model workers, so it
  is not a zero-cost design. pi-vcc credits it for the `touched` recall mode.
- pi's bundled `subagent` example and the separate `pi-subagents` package:
  alternatives to pi-minimal-subagents.

## Concept inventory

Each idea, where it comes from, and how much evidence stands behind it for a
model of Inkling 2 Mini's size. "Measured" means a controlled comparison
exists; "observed" means the mechanism was seen firing; "anecdotal" means a
maintainer's report.

| Concept                                        | Source                          | Evidence                                                                                             | Fit for Inkling 2 Mini                                                                                                                                    |
| ---------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Write refuses on existing files                | little-coder, addons            | Observed (fired on about 57% of Polyglot exercises with a 9.7B model)                                | Plausible: acts only when the model overwrites, and the model card warns it may. Unmeasured on this model, where overwriting can be a legitimate shortcut |
| Read before edit                               | little-coder                    | Anecdotal                                                                                            | Good: failure-path only                                                                                                                                   |
| Loop detection keyed to workspace change       | addons                          | Anecdotal, with regression tests from real transcripts                                               | Good: the model card warns of repetitive reasoning loops                                                                                                  |
| Repair harmless tool mistakes in place         | addons                          | Anecdotal                                                                                            | Good: saves a turn, no prompt change                                                                                                                      |
| Mandatory-field schemas for findings           | addons                          | One model, one codebase                                                                              | Promising for review output                                                                                                                               |
| Algorithmic compaction with recall             | pi-vcc                          | Measured on fact recall, not task success                                                            | Promising: removes a slow local model call                                                                                                                |
| Fresh session per phase, seeded by an artifact | little-coder                    | Anecdotal                                                                                            | Good: the model card notes degraded performance in long conversations                                                                                     |
| Serial sub-agents on one server                | little-coder                    | Anecdotal                                                                                            | Likely required on one GPU                                                                                                                                |
| Explicit tool allowlist per child, no nesting  | minimal-subagents               | None                                                                                                 | Sound engineering                                                                                                                                         |
| Cache-stable injection at the tail             | little-coder                    | Observed as prefix invalidation before the fix (issue 73); no before-and-after hit rate is published | Required on a local server                                                                                                                                |
| Thinking budget cut-off                        | little-coder                    | Negative signal on Terminal-Bench (all 11 capped tasks failed)                                       | Doubtful: conflicts with the adapter's training regime                                                                                                    |
| Quality-monitor nudges                         | little-coder                    | Negative signal on long tasks                                                                        | Doubtful beyond loop detection                                                                                                                            |
| Per-turn tool skill cards                      | little-coder                    | Observed firing, no ablation                                                                         | Unknown: changes context every turn                                                                                                                       |
| Algorithm cheat sheets                         | little-coder                    | Observed firing, no ablation                                                                         | Poor fit: built for exercise benchmarks                                                                                                                   |
| Per-phase models with handover                 | little-coder, pi virtual models | Anecdotal                                                                                            | Useful only if a second model is actually better at a phase                                                                                               |
| Embedding code search                          | addons                          | A 17-query sample comparing two embedders, not embeddings against plain text search                  | Unknown: needs a second model in memory                                                                                                                   |

## Sources

- little-coder repository, README, `AGENTS.md`, `.pi/settings.json`,
  `models.json`, `bin/little-coder.mjs`, `scripts/patch-pi.mjs`,
  `.pi/extensions/thinking-budget/`, `.pi/extensions/subagent/spawn.ts`,
  `.pi/extensions/context-watchdog/local-estimate.ts`, and
  `docs/benchmark-*.md`:
  <https://github.com/itayinbarr/little-coder>
- Itay Inbar, "Honey, I Shrunk the Coding Agent" (2026-04-19):
  <https://itayinbarr.substack.com/p/honey-i-shrunk-the-coding-agent>
- little-coder issue 89, "General benchmark references":
  <https://github.com/itayinbarr/little-coder/issues/89>
- pi-small-model-addons repository, README and `extensions/`:
  <https://github.com/alisorcorp/pi-small-model-addons>
- pi-vcc repository, README and `benchmarks/README.md`:
  <https://github.com/sting8k/pi-vcc>
- npm registry entries for `@sting8k/pi-vcc`, `pi-vcc`, `little-coder`, and
  `pi-minimal-subagents`
- pi-minimal-subagents repository, README and `.pi/worklist.json`:
  <https://github.com/max-miller1204/pi-minimal-subagents>
- pi-llama repository README: <https://github.com/huggingface/pi-llama>
- pi 1.8.0 bundled documentation (`docs/extensions.md`, `docs/llama-cpp.md`,
  `docs/virtual-models.md`, `docs/models.md`, `docs/models-configuration.md`,
  `docs/compaction.md`, `docs/cli.md`) and `CHANGELOG.md`, from the
  `@earendil-works/pi-coding-agent` package
- mitsuhiko/pi-llamacpp, danielmeneses/pi-llama-swap, and k0valik/pi-blackhole
  READMEs
