# Local benchmark: pi-adapted Inkling 2 Mini against the base model

Research for the magpie offline harness. Date: 2026-12-11.

**Verdict: keep the base model.** The adapted build works through Ollama on
the development machine, with thinking, tool calls, and file edits, but Ollama
serves it on its llama.cpp runner at 1.3 to 2.4 generated tokens per second,
against 60.6 for the base model on the MLX runner. At that speed the adapter
is unusable for magpie whatever its quality, so the paired task comparison
(Arm B) was not run. The adapter's effect on quality remains untested here.
Arm A, the base model, completed all 18 selected tasks.

Companion documents: [02: benchmarks and evals](02-benchmarks-and-evals.md),
[03: model and runtime](03-model-and-runtime.md).

## Question

Should magpie run `harness-hub/Inkling-2-Mini-pi-adapted` instead of the base
Inkling 2 Mini? The adapter's publisher reports equal accuracy with a
generous time budget and markedly less work per solved task
([document 02](02-benchmarks-and-evals.md)). Those results were measured
with vLLM on server GPUs, with the adapter applied at run time. The GGUF
build that a local machine would actually run was not re-evaluated by its
publisher. This benchmark checks the claim on the hardware, runtime, and
model builds magpie will use.

## Setup

| Item              | Value                                                                                                                                                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Machine           | Apple M4 Max, 128 GB memory                                                                                                                                                                                                                                                                                        |
| Model server      | Ollama 0.40.21, MLX runner, fully on the GPU                                                                                                                                                                                                                                                                       |
| Arm A (baseline)  | The installed base model (NVFP4 quantization, about 20 GB) with a 131,072-token context window                                                                                                                                                                                                                     |
| Arm B (candidate) | The adapter merged into the base and quantized to `Q8_0` (27.82 GB), same context window. Stopped after its smoke test (see below)                                                                                                                                                                                 |
| Arm C (stretch)   | The unadapted base at `Q8_0`, to separate the adapter's effect from the quantization difference between A and B                                                                                                                                                                                                    |
| Harness           | Bare pi 1.5.0 as Harbor's built-in pi agent, inside each task's container, reaching the model server on the host. Default tools and prompt, no extensions                                                                                                                                                          |
| Request settings  | pi's `openai-completions` API with a 32,768-token output limit. Harbor did not pass `--thinking` or sampling parameters. Session logs recorded `thinkingLevel` as `off`, although the server produced thinking text; `high` was the server default because no reasoning parameter was supplied, not a level pi set |
| Tasks             | 18 tasks from Terminal-Bench 2.1. The run was instructed to prefer easy and medium tasks a 26B model could plausibly solve within the limits; its exact selection method was not recorded                                                                                                                          |
| Time limits       | Each task's own agent time limit from the benchmark (for example 750 or 900 seconds), which was set for much faster hardware                                                                                                                                                                                       |
| Attempts          | One per task. Only Arm A ran the tasks                                                                                                                                                                                                                                                                             |
| Isolation         | One model loaded at a time; one task at a time                                                                                                                                                                                                                                                                     |

Per attempt the run records: pass or fail from the task's own verifier,
whether the agent timed out, wall-clock, tool calls, assistant turns, output
tokens, input and cached tokens, and tool or format errors.

Local measurements in this report come from the run's Harbor task
configurations, session and result records, the saved speed capture, and
Ollama CLI observations and server logs collected on 2026-12-11. Those
machine-specific records are not included in this public repository, so this
is not a replayable result bundle.

## Arm A: base model

### Speed and memory

| Measure                                       | Value                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------- |
| Cold load to ready                            | 8.0 seconds                                                               |
| Prompt processing                             | 515 tokens per second (one 4,123-token prompt)                            |
| Generation                                    | 60.6 tokens per second (1,500 tokens)                                     |
| Memory reported by the server just after load | 22 GB                                                                     |
| Memory reported during the benchmark          | 22 GB just after load; the server later reported about 46 GB during tasks |

What these imply for a local agent:

- A cold 20k-token prompt costs about 40 seconds before the first new token,
  and a cold 100k-token prompt over three minutes. Anything that discards the
  server's cached conversation is expensive.
- A turn that uses the full 32k output allowance takes about nine minutes, so
  a limit on turns does not limit time.
- One model with a 131k window can hold well over twice its file size in
  memory over a long working session.

### Results for all 18 tasks

The Arm A results below were collected from all 18 completed Harbor trial
records after `phaseA.sh` finished on 2026-12-11. The benchmark's `results.csv`
still contained only its original two rows, so the raw trial results and pi
event logs were used for this summary.

Arm A passed 12 of 18 tasks (66.7%). Nine attempts timed out, including three
that had already passed the task verifier. Across all attempts, 4,877,850 of
5,599,858 input tokens were cached (87.1%).

| Task                       | Verifier         | Agent time | Tool calls | Output tokens | Input tokens (cached) |
| -------------------------- | ---------------- | ---------- | ---------- | ------------- | --------------------- |
| `build-cython-ext`         | Pass (timed out) | 900 s      | 58         | 14,117        | 1,464,578 (1,361,885) |
| `cobol-modernization`      | Fail (timed out) | 900 s      | 32         | 20,308        | 470,880 (413,696)     |
| `constraints-scheduling`   | Pass             | 127.2 s    | 4          | 6,142         | 27,880 (14,336)       |
| `db-wal-recovery`          | Fail (timed out) | 900 s      | 10         | 2,063         | 38,372 (24,576)       |
| `extract-elf`              | Fail (timed out) | 900 s      | 20         | 24,701        | 323,174 (258,048)     |
| `fix-git`                  | Pass             | 102.4 s    | 14         | 4,259         | 96,527 (75,325)       |
| `git-leak-recovery`        | Pass             | 125.2 s    | 16         | 3,370         | 84,750 (57,344)       |
| `git-multibranch`          | Fail (timed out) | 900 s      | 28         | 16,318        | 356,532 (303,104)     |
| `log-summary-date-ranges`  | Pass             | 78.5 s     | 6          | 2,112         | 33,610 (20,480)       |
| `multi-source-data-merger` | Pass             | 83.3 s     | 6          | 4,317         | 30,394 (18,432)       |
| `nginx-request-logging`    | Pass             | 226.1 s    | 16         | 6,416         | 112,072 (86,016)      |
| `openssl-selfsigned-cert`  | Pass             | 128.5 s    | 15         | 6,495         | 99,706 (77,824)       |
| `overfull-hbox`            | Pass (timed out) | 750 s      | 21         | 17,490        | 272,334 (219,136)     |
| `polyglot-c-py`            | Fail (timed out) | 900 s      | 0          | 0             | 0 (0)                 |
| `regex-log`                | Pass             | 775.6 s    | 6          | 20,640        | 107,479 (77,824)      |
| `sanitize-git-repo`        | Pass (timed out) | 900 s      | 29         | 10,976        | 1,648,373 (1,511,424) |
| `sqlite-db-truncate`       | Fail (timed out) | 900 s      | 6          | 10,056        | 16,218 (4,096)        |
| `vulnerable-secret`        | Pass             | 874.4 s    | 19         | 31,769        | 416,979 (354,304)     |

These are single-attempt observations, not a stable estimate of pass rate.
The results show that bare pi with the base model can complete tasks
end-to-end on this stack, but the timeouts and failures leave substantial
room for improvement. The input-cache share is measured across these task
sessions, not a general guarantee for ordinary sessions.

## Arm B: adapted model

### Serving it through Ollama

`ollama pull hf.co/harness-hub/Inkling-2-Mini-pi-adapted-GGUF:Q8_0` installs
the merged file (27 GB), but as pulled it renders prompts from the file's own
chat template and Ollama reports only `completion` and `tools`, with no
thinking. The base model instead uses Ollama's built-in `inkling2` renderer and
parser. A derived model restores them:

```text
FROM hf.co/harness-hub/Inkling-2-Mini-pi-adapted-GGUF:Q8_0
RENDERER inkling2
PARSER inkling2
PARAMETER num_ctx 131072
```

With these lines Ollama reports `thinking` (levels `none` to `max`, default
`high`), matching the base model. An install step that writes only `FROM` and
`PARAMETER` lines cannot reproduce this model.

Applying the 27 MB adapter file to the installed NVFP4 base instead, which
would have kept the base's runner and quantization, is not possible: Ollama
0.40.21 rejects it with "LoRA adapters are no longer supported".

### Smoke test

The same one-shot task used for Arm A (fix a buggy `add` in a one-file Python
project), with bare pi 1.5.0 in JSON mode and an isolated pi home.

| Measure             | Arm A           | Arm B           |
| ------------------- | --------------- | --------------- |
| Outcome             | Fixed, verified | Fixed, verified |
| Assistant turns     | 4               | 4               |
| Tool calls          | 3               | 3               |
| Turns with thinking | 3 of 4          | 4 of 4          |
| Output tokens       | 439             | 280             |
| Wall-clock          | Not recorded    | 475 s           |

Thinking, native tool calls, and file edits all work for the adapted model.

### Speed

Ollama serves the GGUF on its llama.cpp runner, not the MLX runner the base
model uses.

| Measure            | Arm A (MLX runner)     | Arm B (llama.cpp runner)                          |
| ------------------ | ---------------------- | ------------------------------------------------- |
| Cold load to ready | 8.0 s                  | 11.1 s (llama-server start, from the server log)  |
| Prompt processing  | 515 tokens per second  | 26 to 36 tokens per second (a 6,119-token prompt) |
| Generation         | 60.6 tokens per second | 1.3 to 2.4 tokens per second (three requests)     |

The server log shows all 49 layers offloaded to the GPU, but 98 graph splits
(two per layer) and a 2.1 GB compute buffer on the CPU against 660 MB on the
GPU. That pattern means part of every layer runs on the CPU, most likely
because the llama.cpp build inside Ollama 0.40.21 lacks GPU kernels for some
of this architecture's operations. The cause was not confirmed further.

At 2 tokens per second, a 1,000-token turn takes about eight minutes, and
the tasks' limits are 750 to 900 seconds. Almost every attempt would have
ended at the limit, so the task comparison would have measured the runtime,
not the adapter.

## Limits of a local adapter comparison

These were written for the planned comparison and still apply to any later
one.

- **Efficiency is testable here.** On tasks both arms solve, differences in
  tool calls, output tokens, and time of the size the publisher reports (22
  to 40%) should be visible with 18 tasks.
- **Accuracy mostly is not.** With one attempt per task on 18 tasks, a pass
  rate difference of a few points is noise. The publisher needed 89 tasks
  with three attempts each for intervals of about 5 to 6 points.
- **Time limits favor the faster arm.** The tasks' limits were set for server
  hardware. On this machine more attempts will end at the limit, which is
  the setting where the publisher's adapter showed its only significant
  accuracy gain.
- **Arm A and arm B differ in two ways**: the adapter, and `Q8_0` against
  NVFP4. Only arm C separates them. On this machine they also differ in
  runner, which dominates everything else.
- **pi version.** The run uses pi 1.5.0. This repository now pins pi 1.8.0,
  and the adapter's publisher evaluated with pi 1.7.0. A later comparison
  should use the pinned version.

## Decision rule

Use the adapted model only if it is not worse than the base on pass rate
beyond noise, and is clearly better on at least one of time to solve, tool
calls, or output tokens on jointly solved tasks, or is clearly better on pass
rate. Otherwise keep the base model. The adapted model's larger memory
footprint and any speed difference are weighed separately, per machine class.

### Applying it

The task comparison was not run, so the quality part of the rule was never
tested. The separate speed consideration decides the outcome on its own: at
25 to 45 times slower generation and 14 to 20 times slower prompt processing
than the base model, the adapted build cannot do useful work within any
reasonable time budget on this machine. Magpie keeps the base
`inkling-2-mini-128k` model.

## Decision and planned re-test

Magpie keeps the base `inkling-2-mini-128k` model for now. After the harness is
fully built out, the roadmap's M10 will re-test the adapter through the
planned MLX route: merge the pi adapter into the full-precision Inkling 2 Mini
base, then import it with `ollama create --quantize nvfp4`. This matches Arm A's
quantization and avoids the llama.cpp runner that made the current adapted
build too slow.

M10 will run the paired evaluation above against the base model on the pinned
pi version. The adapted model replaces the prescribed base only if it meets
the decision rule in this document; otherwise Magpie continues using the
base.

An Ollama release whose llama.cpp runner keeps this architecture fully on the
GPU, or a separately served, newer llama.cpp, remains an alternative route to
reopen the question. That route would change Magpie's runtime contract and
would still need the paired evaluation and decision rule.

## Reproduction

Each attempt is one Harbor run of one Terminal-Bench 2.1 task with the pi
agent, pointed at the local model server:

```sh
uvx harbor run -p <terminal-bench-2-1 tasks> -i <task> -a pi \
  -m openai/<ollama model name> \
  --ak version=1.5.0 \
  --ak base_url=http://host.docker.internal:11434/v1 \
  --ak model_api=openai-completions \
  --ak context_window=131072 \
  --ak max_output_tokens=32768 \
  -o <output directory> -y
```

Speed was measured with Ollama's native chat endpoint, which reports prompt
and generation token counts and durations. Arm B's speed comes from the
llama.cpp runner's own timing lines in the Ollama server log during the smoke
test.

The smoke tests ran bare pi once in a directory holding the buggy file, with
`PI_CODING_AGENT_DIR` pointing at an isolated pi home whose `models.json`
declares the Ollama provider:

```sh
pi --mode json -p --model ollama/<ollama model name> \
  "The function add in calc.py is buggy. Fix it by editing the file."
```
