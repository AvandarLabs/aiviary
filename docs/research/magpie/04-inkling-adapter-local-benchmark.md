# Local benchmark: pi-adapted Inkling 2 Mini against the base model

Research for the magpie offline harness. Date: 2026-12-11.

**Status: interim. The benchmark is still running and there is no verdict
yet.** This document records the method, the measurements that are already
in, and what is still missing. It will be completed when the run finishes.
Until then magpie uses the base model, because the rule is to switch to the
adapted model only if it measurably does better here.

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

| Item | Value |
| --- | --- |
| Machine | Apple M4 Max, 128 GB memory |
| Model server | Ollama 0.40.21, MLX runner, fully on the GPU |
| Arm A (baseline) | The installed base model (NVFP4 quantization, about 20 GB) with a 131,072-token context window |
| Arm B (candidate) | The adapter merged into the base and quantized to `Q8_0` (27.82 GB), same context window |
| Arm C (stretch) | The unadapted base at `Q8_0`, to separate the adapter's effect from the quantization difference between A and B |
| Harness | Bare pi 1.5.0 as Harbor's built-in pi agent, inside each task's container, reaching the model server on the host. Default tools and prompt, no extensions |
| Request settings | pi's `openai-completions` API with a 32,768-token output limit. Harbor did not pass `--thinking` or sampling parameters. Session logs recorded `thinkingLevel` as `off`, although the server produced thinking text; `high` was the server default because no reasoning parameter was supplied, not a level pi set |
| Tasks | 18 tasks from Terminal-Bench 2.1. How they were selected will be recorded in the final version |
| Time limits | Each task's own agent time limit from the benchmark (for example 750 or 900 seconds), which was set for much faster hardware |
| Attempts | One per task per arm planned |
| Isolation | One model loaded at a time; one task at a time |

Per attempt the run records: pass or fail from the task's own verifier,
whether the agent timed out, wall-clock, tool calls, assistant turns, output
tokens, input and cached tokens, and tool or format errors.

Local measurements in this interim report come from the run's Harbor task
configurations, session and result records, the saved speed capture, and
Ollama CLI observations collected on 2026-12-11. Those machine-specific
records are not included in this public repository, so the snapshot is not a
replayable result bundle.

## What has been measured so far

### Speed and memory of the base model (arm A)

| Measure | Value |
| --- | --- |
| Cold load to ready | 8.0 seconds |
| Prompt processing | 515 tokens per second (one 4,123-token prompt) |
| Generation | 60.6 tokens per second (1,500 tokens) |
| Memory reported by the server just after load | 22 GB |
| Memory reported during the benchmark | 22 GB just after load; the server later reported about 46 GB during tasks |

What these imply for a local agent:

- A cold 20k-token prompt costs about 40 seconds before the first new token,
  and a cold 100k-token prompt over three minutes. Anything that discards the
  server's cached conversation is expensive.
- A turn that uses the full 32k output allowance takes about nine minutes, so
  a limit on turns does not limit time.
- One model with a 131k window can hold well over twice its file size in
  memory over a long working session.

### Early task results for arm A

| Task | Verifier | Agent time | Tool calls | Output tokens | Input tokens (cached) | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `fix-git` | Pass | 102 s | 14 | 4,259 | 96,527 (75,325) | Finished well inside its limit |
| `overfull-hbox` | Pass | 750 s (timed out) | 21 | 17,490 | 272,334 (219,136) | The agent hit the task's time limit, but the work it had done already satisfied the verifier. Four commands failed; the single reported format-error hit was `python3: command not found`, not a malformed tool call |

Other arm A attempts in the interim snapshot:

| Task | Verifier | Agent time | Status |
| --- | --- | --- | --- |
| `cobol-modernization` | Fail | 900 s (timed out) | Score 0 |
| `log-summary-date-ranges` | Pass | About 78 s | Complete |
| `regex-log` | Pass | Not reconciled | Complete |
| `sqlite-db-truncate` | Fail | Timed out | Score 0 |
| `git-multibranch` | Pending | In progress | Not scored yet |

This is not the benchmark's complete task status. At this snapshot, the
results file still contains only the first two tasks even though later attempts
have results or are running. Do not infer the final pass rate from it. The
initial rows show that bare pi with the base model works end to end on this
stack, with native tool calls and thinking. About four fifths of input tokens
were served from the server's cache in an ordinary session, which is the
property the architecture is designed to protect.

### Arm B

The benchmark's local merged `Q8_0` GGUF copy had about 6.0 GB of its 27.82 GB
file. Separately, the Ollama pull for
`hf.co/harness-hub/Inkling-2-Mini-pi-adapted-GGUF:Q8_0` had stopped at about
18 GB of 27 GB and was resumed. Whether Ollama can serve that model with
working tool calls and thinking is not yet confirmed. If it cannot, the
fallback is to serve it with llama.cpp, which the adapter's card documents.

## What a result can and cannot show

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
  NVFP4. Only arm C separates them.
- **pi version.** The run uses pi 1.5.0. This repository now pins pi 1.8.0,
  and the adapter's publisher evaluated with pi 1.7.0. The comparison is
  paired within one version, so the verdict should carry over, but the
  evaluation milestone must repeat it on the pinned version.

## Decision rule

Use the adapted model only if it is not worse than the base on pass rate
beyond noise, and is clearly better on at least one of time to solve, tool
calls, or output tokens on jointly solved tasks, or is clearly better on pass
rate. Otherwise keep the base model. The adapted model's larger memory
footprint is weighed separately, per machine class.

## Pending

1. The remaining arm A tasks.
2. Arm B: confirm it runs with tool calls and thinking, then the same tasks.
3. Arm C if time allows.
4. The paired analysis and the verdict.
5. The exact model reference to install if the verdict is to use the adapter.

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
and generation token counts and durations.
