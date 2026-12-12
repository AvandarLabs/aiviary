# Inkling 2 Mini, its pi adapters, and the local runtime

Research for the magpie offline harness. Date: 2026-12-11.

This document covers the model magpie is built around, the two fine-tuned pi
adapters for it, the local servers that can run it, and what running more than
one model at a time really costs. It ends with what is and is not feasible.

Companion documents: [01: existing harnesses](01-existing-harnesses.md),
[02: benchmarks and evals](02-benchmarks-and-evals.md),
[04: local adapter benchmark](04-inkling-adapter-local-benchmark.md).

## Inkling 2 Mini

Source: the `thinkingmachines/Inkling-2-Mini` model card.

| Property             | Value                                                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider and license | Thinking Machines Lab, Inc., Apache 2.0                                                                                                                           |
| Released             | 2026-11-20                                                                                                                                                        |
| Parameters           | 26.4B total, 3.4B active; 5.4B "effective active parameters per token", because each of the two extra passes through the looped layers adds about 1.0B            |
| Architecture         | 24-layer decoder with sparse mixture-of-experts feed-forward layers (8 of 128 experts per token); the middle 12 layers are looped three times with shared weights |
| Modalities           | Text and image in, text out                                                                                                                                       |
| Context window       | Up to 1M tokens. Attention is "a hybrid of local and global layers"                                                                                               |
| Checkpoint           | About 20 GB, mixed NVFP4 and MXFP8 precision                                                                                                                      |
| Stated hardware      | Apple silicon with 32 GB or more memory, an NVIDIA DGX Spark, or other GPUs with 32 GB or more VRAM recommended                                                   |
| Reasoning            | Effort levels from `none` to `max`; the adapter card gives `high` as its chat-template default, and `ollama show` reports `high` for the installed base model     |

### The model's documented limits, and what each asks of a harness

The card's "limitations specific to it" section reads like a requirements list
for a harness.

| The card says                                                                                                                                                                                                                               | What a harness should do about it                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| "Repetitive reasoning": it "sometimes became stuck in long reasoning loops, or repeatedly re-checked its own work without making progress, particularly when debugging code". The card recommends "limits on output tokens and agent turns" | Budgets per phase, loop detection, and a stop-and-report path instead of unbounded retries                                |
| "Agentic reliability": "less reliable than larger models at following detailed instructions and project conventions"                                                                                                                        | Put the process in code, not in a long prompt. Check conventions with tools (lint, tests, formatters), not with reminders |
| It "may take destructive actions, such as deleting or overwriting files, without confirmation"                                                                                                                                              | Guards on destructive tool calls, checkpoints before edits, confirmation for irreversible actions                         |
| It "may not report the outcome of its work accurately"                                                                                                                                                                                      | Never accept "done" on the model's word. The harness runs the checks and reads the exit codes                             |
| "Knowledge and factual accuracy": "more likely than larger models to state incorrect information with confidence"                                                                                                                           | Require evidence for claims in reviews; prefer reading the code or docs over recall                                       |
| "degraded performance in long multi-turn conversations"                                                                                                                                                                                     | Short, fresh contexts per phase, with state kept in files                                                                 |
| "Setting reasoning effort to its minimum does not fully disable reasoning"                                                                                                                                                                  | Do not assume `none` is free. Measure it                                                                                  |
| "Support for looped models in local runtimes is new, and speed varies by runtime and hardware"                                                                                                                                              | Measure speed on the actual machine; keep the runtime replaceable                                                         |

The card also recommends that deployers "run agentic workloads in a sandbox,
and require confirmation before destructive or irreversible actions".

## The two pi adapters

Hugging Face's `harness-hub` organization publishes LoRA adapters trained with
reinforcement learning inside pi. The method, as its blog post describes it
for an earlier model: "the harness runs exactly as it ships, and the trainer
learns from the exact tokens it produced".

|                                        | `Inkling-2-Mini-pi-adapted`                                                                                                                                 | `Inkling-2-Mini-pi-adapted-preview`                           |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Reasoning effort trained and evaluated | `high` (the default)                                                                                                                                        | `none`                                                        |
| Published                              | 2026-11-30                                                                                                                                                  | 2026-11-27                                                    |
| Training tasks                         | 531 agentic coding tasks and 900 cybersecurity tasks from UltraTerminal, 100 steps                                                                          | 1,050 Harbor tasks (bug fixing and terminal tasks), 200 steps |
| LoRA                                   | Rank 32 on the attention projections                                                                                                                        | Rank 32 on the attention projections                          |
| Reward                                 | Verifier result, plus a tool-efficiency bonus and a length penalty on solved rollouts                                                                       | Not detailed on the card                                      |
| GGUF repository                        | Merged `Q8_0` file (27.82 GB) and the adapter alone as F16 (about 27 MB)                                                                                    | The adapter alone as F16                                      |
| Headline                               | Same accuracy with a generous budget; 22 to 33% fewer tool calls and about 40% fewer output tokens; +12.7 points on Terminal-Bench 2.1 under a 1-hour limit | Accuracy changes within noise; 27% and 39% fewer tool calls   |

The numbers are in [document 02](02-benchmarks-and-evals.md).

### Which one is appropriate

`Inkling-2-Mini-pi-adapted` (not the preview), for four reasons:

1. It is the later, fuller release. Its card calls the preview "the earlier"
   adapter and lists it only as the "effort `none` adapter".
2. It matches the model's default reasoning effort, so nothing has to be
   forced at the server or in pi.
3. Its GGUF repository includes a merged single file (as well as the adapter
   alone), which is the form a model store can pull by reference. The preview
   ships only as an adapter that must be applied on top of a separately
   downloaded base file.
4. Its evaluation is more thorough: three attempts per task on Terminal-Bench
   (one on SWE-bench Pro), paired intervals, several time budgets, and a
   contamination check.

The preview remains interesting for one purpose: cheap, fast calls at effort
`none`. That is an experiment for later, not a starting point.

### Cautions that come with the adapter

- **Quantization.** The GGUF card says the adapter "was trained on the base
  model's own weights" and that the closer the base GGUF is to them, "the
  closer you get to the trained behavior". It calls `Q8_0` "a good default"
  and says `IQ4_NL` and `NVFP4` "are smaller, but drift further from what the
  adapter learned against". The merged file was made by merging the adapter
  into the BF16 base and then quantizing to `Q8_0`. It is 27.82 GB, the same
  size as the unadapted `Q8_0` file; the NVFP4 GGUF is 17.63 GB and the build
  Ollama installs is about 20 GB. The extra 8 to 10 GB is the price of the
  higher-precision quantization, not of the adapter, which is 27 MB.
- **Not re-evaluated in GGUF form.** The published scores come from vLLM
  serving the adapter as a runtime LoRA.
- **Settings.** The card says to use the `openai-completions` API ("without it
  pi uses the Responses API, which this adapter was not trained or evaluated
  with"), to keep effort at `high`, and to give pi at least 32k output tokens
  per turn.
- **Harness coupling.** Given the training method, the adapter learned from
  what bare pi put in front of the model: its system prompt, its tool names
  and schemas, its result formats. (This is an inference from the method; the
  Inkling cards say only that training ran in pi.) The Qwen experiments in
  [document 02](02-benchmarks-and-evals.md) show the gains partly survive a
  change of harness, but that was measured on another model. Every change
  magpie makes to the prompt or the tool surface moves the adapted model away
  from what it was trained on, by an unknown amount. This is the strongest
  argument for keeping pi's native tools and prompt intact and for measuring
  every deviation.
- **Effort is fixed by the adapter.** The card says: "Do not set
  `reasoning_effort` to `none`: for that, use the preview adapter." A merged
  file cannot drop the adapter, so calling the adapted model at other effort
  levels is outside what was trained and has to be measured before it is
  relied on.

## Local runtimes

### Ollama

What is installed on the development machine (observed directly on
2026-12-11, Ollama 0.40.21, Apple M4 Max with 128 GB):

- `inkling-2-mini:latest`, 20 GB, architecture `inkling2_loop`, quantization
  `nvfp4`, with Ollama's own `inkling2` renderer and parser, and capabilities
  `completion`, `vision`, `tools`, and `thinking`.
- Thinking levels `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`
  (and plain `true` or `false`), default `high`.
- Loaded with a 131,072-token context it ran on Ollama's `mlx` runner, fully
  on the GPU. `ollama ps` reported 22 GB just after loading and about 46 GB
  during later tasks; the reported size grows with the conversations being
  cached.

What Ollama's documentation says about lifecycle and concurrency:

| Topic                          | Behavior                                                                                                                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default context                | The FAQ gives a server default of 4,096 tokens, changed with `OLLAMA_CONTEXT_LENGTH` or `num_ctx` (the Modelfile reference lists the `num_ctx` parameter default as 2,048). Either way a coding agent must set it           |
| Over-long prompts              | Not in the documentation, but measured by a little-coder contributor: Ollama truncates silently and reports the input token count after truncation (see [document 01](01-existing-harnesses.md))                            |
| Keep-alive                     | A model stays loaded 5 minutes after its last request by default. `keep_alive` on a request, or `OLLAMA_KEEP_ALIVE` on the server, changes that: a duration, `-1` to keep it loaded, `0` to unload right after the response |
| Explicit control               | `ollama stop <model>` unloads; an empty request preloads; `ollama ps` shows what is loaded, its memory, and when it expires                                                                                                 |
| Several models at once         | Allowed when they fit in memory. `OLLAMA_MAX_LOADED_MODELS` defaults to 3 per GPU. With GPU inference, "new models must be able to completely fit in VRAM to allow concurrent model loads"                                  |
| When a new model does not fit  | New requests queue; "as prior models become idle, one or more will be unloaded to make room"                                                                                                                                |
| Parallel requests to one model | `OLLAMA_NUM_PARALLEL`; on MLX with Metal the default is chosen conservatively from available memory. Parallel requests multiply the context memory                                                                          |
| Conversation cache on MLX      | Conversation state is cached "to make returning to long conversations faster, including after switching models or restarting Ollama"; `OLLAMA_KV_CACHE_POLICY` is `balanced`, `lean`, or `warm`                             |
| Speculative decoding           | The Modelfile parameter `draft_num_predict` sets draft tokens per step. Separate draft models default to 4; "embedded MTP tensors require setting this parameter"                                                           |
| Derived models                 | A Modelfile with `FROM <model>` and `PARAMETER` lines creates a named variant, for example one with a larger `num_ctx`                                                                                                      |

pi reaches Ollama through `models.json` as an OpenAI-compatible endpoint
(`http://localhost:11434/v1`, `"api": "openai-completions"`).

### llama.cpp router

pi has first-class support for the llama.cpp router (`llama serve` started
without a model): `/llama` loads, unloads, and downloads models, and `/model`
selects among them. From the llama.cpp server documentation:

| Topic                    | Behavior                                                                                                                                                                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Router limits            | `--models-max` (default 4) caps loaded models, least recently used first. `--models-memory-margin` (off by default) makes the router track device memory and unload idle models until the new one fits; if it still does not fit, it is loaded anyway. A model that is serving requests is never unloaded |
| Explicit control         | `POST /models/load` and `POST /models/unload`; `--no-models-autoload` turns automatic loading off                                                                                                                                                                                                         |
| Idle sleep               | `--sleep-idle-seconds` (off by default) unloads the model and its cache after inactivity and reloads on the next request                                                                                                                                                                                  |
| LoRA at request time     | Adapters loaded with `--lora` can be scaled per request through a `lora` field. Requests with different LoRA settings are not batched together                                                                                                                                                            |
| Speculative decoding     | Off by default. `--spec-type` selects a method, with a separate draft model or a model's built-in multi-token-prediction head                                                                                                                                                                             |
| Embeddings and reranking | The same binary can serve them when started for that purpose with a suitable model. Both are off by default                                                                                                                                                                                               |
| Classification           | pi can use chat models on the router as classifiers, reading answers from next-token probabilities                                                                                                                                                                                                        |

The per-request LoRA scaling is the notable capability: with the adapter
loaded as a separate file (not merged), one copy of the base weights could
serve the adapted model for coding and, at scale 0, the unadapted model for
other calls. The preview adapter is a second small LoRA file that could be
loaded the same way. Neither needs a second 20 to 28 GB model in memory.

A caution about the development machine: its installed `llama-server` is an
old build (b5270, from 2025) whose help output lists none of the router,
idle-sleep, or speculative-decoding flags above. The documentation describes a
much newer binary.

### Comparison

|                                                             | Ollama                                                                                                                                                                                                                                                                                 | llama.cpp router                                                                                                             |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Already the owner's model install path                      | Yes                                                                                                                                                                                                                                                                                    | No                                                                                                                           |
| Inkling 2 Mini support confirmed on the development machine | Yes for the base build, natively, on the MLX runner. The adapted `Q8_0` GGUF works once given Ollama's `inkling2` renderer and parser, but runs on the llama.cpp runner at about 2 generated tokens per second, too slow to use ([document 04](04-inkling-adapter-local-benchmark.md)) | Not checked. The model card lists llama.cpp as supported; the locally installed `llama-server` build is older than the model |
| Integration with pi                                         | Generic OpenAI-compatible endpoint                                                                                                                                                                                                                                                     | Built in, with `/llama` model management and classifier support                                                              |
| Load and unload control                                     | Keep-alive, `ollama stop`, automatic eviction of idle models                                                                                                                                                                                                                           | Explicit endpoints, model-count and memory-margin limits, idle sleep                                                         |
| One base, several adapters                                  | No documented per-request LoRA                                                                                                                                                                                                                                                         | Yes                                                                                                                          |
| Tool-call and reasoning parsing for Inkling                 | Ollama's own renderer and parser                                                                                                                                                                                                                                                       | The chat template in the GGUF                                                                                                |

Recommendation: start on Ollama, because it is the installed, working path and
the one the model manifest on the target machines already uses. Keep every
runtime-specific call (list, load, unload, health, context size) behind one
small boundary so that the llama.cpp router can be tried later as an
evaluated alternative. The reasons to revisit it would be per-request LoRA and
classifier support, if evaluations show that roles beyond the main coder are
worth having.

## Running more than one model

The request is to allow several offline models at once, with loading and
unloading handled intelligently. That is feasible. The limits are physical.

### What a second model costs

1. **Memory.** Weights plus the cached conversation. Observed: the base model
   with a 131k context window went from 22 GB just after load to about 46 GB
   during later tasks. A second large model would need a similar amount again, and the
   `Q8_0` build starts about 8 GB higher. Small helpers should be much
   cheaper, but their size has to be read from the actual model files; none
   was measured here.
2. **The GPU is shared.** Two models generating at the same time on one GPU
   compete for it (an inference, not a documented figure). The sourced
   observation is little-coder's, for two requests to one server: its
   sub-agents run serially because two children "contend for the same local
   model server and finish slower than one". Expect context isolation from
   parallel work, not speed, until measured otherwise.
3. **Swap time.** When models do not fit together, switching means unloading
   one and loading the other. little-coder's README says an automatic switch
   on a single llama.cpp backend "can mean a 15-second stall mid-thought".
   Load time on the development machine is measured in
   [document 04](04-inkling-adapter-local-benchmark.md).
4. **Cache loss.** pi's documentation notes that switching models between
   turns "loses the prompt cache". Ollama's MLX runner caches conversation
   state "including after switching models or restarting Ollama", so how much
   has to be re-read after a switch on this stack is unknown and must be
   measured.

### Roles a second model could fill

| Role                                                              | Candidate                                                                                                       | Why it might earn its memory                                                                                                                                                                               | Status                                                         |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Main coder                                                        | Inkling 2 Mini at effort `high`: the adapted build if the local benchmark supports it, the base build otherwise | The model magpie is built around                                                                                                                                                                           | Required                                                       |
| Cheap structured calls (titles, commit messages, short summaries) | The same model in a separate short request, possibly at a lower effort                                          | No extra memory and no swap. Whether a side request disturbs the main conversation's cache, and how the adapted model behaves below effort `high`, are both unmeasured                                     | Measure first                                                  |
| Embeddings for code search                                        | A small embedding model                                                                                         | Tiny; lets the agent find code before it knows a symbol name                                                                                                                                               | Only if retrieval proves useful in evaluation                  |
| A gate or classifier                                              | A 2B to 4B model                                                                                                | "SWE-Verifier" shows a small trained gate that triggers extra verification on fewer than 4% of steps can add about 1.7 points. pi's classifier support for chat models is specific to the llama.cpp router | Research option                                                |
| Second reviewer                                                   | A second coding model of similar size                                                                           | A cross-model review finds partly different errors, but "lightweight cross-model reviewers offered no advantage over same-model review" (see [document 02](02-benchmarks-and-evals.md))                    | Weak case. Costs a full swap on machines that cannot hold both |

The ordering principle: **start with one model, and add a second only when an
evaluation shows it beats the same call made with the main model.** The study
in [document 02](02-benchmarks-and-evals.md) concludes that harness-managed
control flow "makes small models usable below 4B", and its free-form scores
for the smallest models are near zero, so any small helper should be called
for single, structured answers, never run as a free-form agent.

### What "smart" loading means in practice

- **A memory budget per machine**, computed from installed memory, with
  headroom for the operating system and the project's own tooling (builds,
  tests, containers).
- **The main model stays loaded for the whole session.** It is never evicted
  to make room for a helper.
- **Helpers load on first use in a phase and are released at the phase
  boundary**, or immediately when memory is tight.
- **One generation at a time by default.** A queue in the harness, so that
  sub-agents and helpers do not compete with the main loop for the GPU.
- **Health checks before work starts**: is the server up, is the model
  present, is the effective context window what the harness assumes.
- **A visible status**: what is loaded, how much memory it holds, what is
  queued.

### Machine classes

These are estimates from the one measurement above and the file sizes, not
measured fits.

| Machine                     | Memory      | Estimate                                                                                                                                                                                                                         |
| --------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Large laptop or workstation | 128 GB      | One large model with a long context comfortably. A second large model probably fits only while both conversations are short, since each can grow past 40 GB, and the machine also needs memory for builds, tests, and containers |
| Minimum per the model card  | 32 GB       | The card says the 20 GB checkpoint runs here. The adapted `Q8_0` file alone is 27.82 GB before any context, so it probably does not                                                                                              |
| In between                  | 48 to 64 GB | One large model. A long conversation may need a smaller context window than 131k. Two large models only by swapping                                                                                                              |

A machine that cannot hold the `Q8_0` merged model needs either the base model
or the adapter applied to a smaller quantization of the base, which the
adapter's card warns will drift from the trained behavior. That choice should
be made per machine class by measurement.

## Speed levers worth measuring

| Lever                        | Evidence                                                                                                                                                                                                                                                                                         | Where it would be set                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| The pi adapter               | About 40% fewer output tokens and 22 to 33% fewer tool calls per solved task (model card)                                                                                                                                                                                                        | Model choice                                                                       |
| Speculative decoding         | The adapter card reports 2.1 times faster single-request generation with a separate DSpark drafter model under vLLM, keeping 97% of the base model's acceptance length. Separately, the base repository ships a multi-token-prediction head (`mtp.safetensors`); no speed-up from it is reported | Runtime configuration. Whether either is usable in the local runtime is unverified |
| Prompt-cache discipline      | little-coder's cache regression; pi's incremental prompt patching                                                                                                                                                                                                                                | Harness design: never rewrite the start of the conversation                        |
| Shorter contexts             | Fewer tokens to re-read after any cache miss                                                                                                                                                                                                                                                     | Fresh sessions per phase, compaction that does not need a model call               |
| Lower effort for cheap calls | The model card warns `none` still reasons somewhat                                                                                                                                                                                                                                               | Per-call thinking level                                                            |

## Feasibility of what was asked

| Request                                                                                                   | Verdict                             | Notes                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Work only with offline models                                                                             | Feasible                            | The model server and every model call stay on the machine. Network use by tools (fetching dependencies, opening a pull request) is separate and should stay under the person's control                                                                                                                                                                |
| Force the model choice                                                                                    | Feasible, with a caveat             | The launcher can set the model, restrict the selectable set, and an extension can revert any change. pi's documentation describes no way to remove the `/model` screen itself, and this repository avoids patching pi on purpose                                                                                                                      |
| Use the adapted model only if it benchmarks better                                                        | Feasible, with an honest limit      | Its publisher reports equal accuracy and better efficiency. A local benchmark of a few hours can confirm or contradict the efficiency claim, but cannot resolve accuracy differences of a few points. On the development machine the adapted build could only be served at about 2 tokens per second, so magpie keeps the base model. See document 04 |
| Several models at once with smart loading                                                                 | Feasible                            | Bounded by memory and one shared GPU. Expect isolation, not speed-up, from parallel work                                                                                                                                                                                                                                                              |
| Sub-agents                                                                                                | Feasible                            | Serial by default on one GPU. Each child pays its own prompt-processing cost                                                                                                                                                                                                                                                                          |
| A thorough workflow: explore, brainstorm, ask, specify, plan, implement, review, fix, open a pull request | Feasible as a harness-owned process | The model can do each step. What it cannot be trusted to do is follow the whole process from instructions alone, or judge its own work without evidence. Review must rest on executed checks                                                                                                                                                          |
| Speed comparable to hosted agents                                                                         | Not feasible                        | On server GPUs the adapter card reports a median time to solve of 8 minutes per Terminal-Bench 2.1 task for the adapter and 12 for the base model, with a generous budget. A full workflow on local hardware will take tens of minutes to hours per feature                                                                                           |
| Solving the hardest tasks                                                                                 | Not feasible today                  | The base model scores 5.6% on Terminal Bench v4.0 under mini-swe-agent, and base and adapter both score 10% on a 10-task Terminal-Bench 4.1 subset under pi with 2 hours per task. The harness should detect a stuck task and hand it back, not grind                                                                                                 |

## Sources

- `thinkingmachines/Inkling-2-Mini` model card:
  <https://huggingface.co/thinkingmachines/Inkling-2-Mini>
- `harness-hub/Inkling-2-Mini-pi-adapted` model card:
  <https://huggingface.co/harness-hub/Inkling-2-Mini-pi-adapted>
- `harness-hub/Inkling-2-Mini-pi-adapted-preview` model card:
  <https://huggingface.co/harness-hub/Inkling-2-Mini-pi-adapted-preview>
- `harness-hub/Inkling-2-Mini-pi-adapted-GGUF` model card and file list:
  <https://huggingface.co/harness-hub/Inkling-2-Mini-pi-adapted-GGUF>
- `ggml-org/Inkling-2-Mini-GGUF` file list:
  <https://huggingface.co/ggml-org/Inkling-2-Mini-GGUF>
- Ollama local FAQ: <https://docs.ollama.com/faq>
- Ollama Modelfile reference: <https://docs.ollama.com/modelfile>
- llama.app server guide: <https://llama.app/docs/serve>
- llama.cpp server README:
  <https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md>
- pi 1.8.0 bundled documentation: `docs/models.md`, `docs/llama-cpp.md`,
  `docs/virtual-models.md`
- little-coder README (sub-agent concurrency and model handover notes) and
  `.pi/extensions/context-watchdog/local-estimate.ts` (Ollama truncation):
  <https://github.com/itayinbarr/little-coder>
- Lewis Tunstall, "Introducing harness adapters" (Hugging Face blog,
  2026-11-20): <https://huggingface.co/blog/harness-adapters-at-scale>
- "SWE-Verifier": <https://arxiv.org/abs/2610.30284>
- Local observation: `ollama show inkling-2-mini`, `ollama list`,
  `ollama ps`, and `llama-server --version` and `--help` on the development
  machine, 2026-12-11
