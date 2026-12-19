# Magpie M2 baseline and evaluations

- **Design date** 2026-12-18
- **Starting revision** `7cc7f940f1bb9c3db47da420173821a39363de5f`
- **Scope** [Roadmap M2](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m2-freeze-the-baseline-and-establish-evaluations), decisions D6 through D10

## What the comparison answers

How often does isolated M1 solve the same local coding tasks as bare pi within
the same time, and how much work does each spend when both succeed? First close
ambient discovery in Magpie. Then freeze that behavior as `magpie-legacy` and
measure the two arms. A later change to `magpie` must leave both reference arms
runnable. A loss, including zero wins, is a legitimate result.

The [architecture](../../architecture.md) governs bird independence. The
[proposal](../../proposals/magpie-small-model-harness.md#8-evaluation) and
[benchmark research](../../research/magpie/02-benchmarks-and-evals.md#recommendation-for-magpies-evaluation)
motivate a short repository suite and an independent external check. The
[earlier local run](../../research/magpie/04-inkling-adapter-local-benchmark.md)
used pi 1.5.0, one arm and sometimes credited verifier success after a timeout.
It supplies context only. M2 creates a new dataset of paired observations.

No workflow features, guard tuning, new model roles, model installation,
provider choice, training, pi fork, hosted calls or benchmark publication.
No changes to personal pi, Crow, Pigeon or their configuration. M2 budgets
belong to evaluation supervisors. M3 owns runtime management and truncation
detection for current Magpie, M4 owns product budgets, and M10 may compare
builds under the [document 04 decision rule](../../research/magpie/04-inkling-adapter-local-benchmark.md#decision-rule)
using these tasks, harness pins, limits and pairing keys. The base stays
prescribed through M9. No research model cleanup belongs here.

## Approaches

| Decision        | Chosen approach                                                                                 | Trade-off                                                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| D6. Freeze      | Independent bird with an immutable launch contract and tested shared code                       | An alias follows later edits. Copying all of core would create a second launcher to maintain.                                  |
| D7. Isolation   | Opt-in core policy, explicit per-bird inputs and an evaluation-only bare CLI wrapper            | Flags alone leave startup state exposed. Rebuilding the CLI with the SDK would change the reference.                           |
| D8. Inner suite | Four small fixture repositories, two paired rounds in smevals                                   | One round hides order effects. A custom run store or grading engine duplicates smevals.                                        |
| D9. Outer suite | Three allowlisted Terminal-Bench 2.1 tasks via a small Harbor adapter                           | Harbor's built-in pi agent installs globally and invokes pi by name. A larger suite costs more and needs separate task review. |
| D10. Evidence   | Observe the transport and pi events, calibrate one resource at a time, compare matched attempts | Character estimates miss tool schemas and caching. A measurement extension changes the resource set.                           |

## D6. The freeze boundary

Use the existing `birds/*` workspace convention. Ship `birds/magpie-legacy` as
private `@avandar/magpie-legacy`, with its own bin, `pnpm magpie-legacy`,
setup discovery, brand identity, tests, home `~/.magpie-legacy` and prefix
`MAGPIE_LEGACY_*`. Keep `~/.magpie` and `MAGPIE_*` separate. Neither home
seeds the other. Preserve the exact M1 system addendum even where it says
Magpie. Only command identity, derived home, presentation and diagnostics
need to distinguish the new bird. Keep licenses with copied vendor files.

1. Establish the isolated M1 behavior and test it on `magpie` first. Snapshot
   the bird-owned code and resources in legacy. No imports from the evolving
   bird, runtime Git checkout, directory glob for baseline resources, or
   shared settings file. Both opt into the same generic core code. Existing
   core consumers keep their default API and launch behavior.
2. Commit a versioned legacy manifest with the source revision, ordered
   resources, package identities, SHA-256 of owned inputs and relevant core
   behavior, resolved dependency closure and integrity, effective settings,
   normalized argv/environment and expected prompt and tool fingerprints.
   Include the actual model loader, model lock, launcher policy, theme and
   branding dependencies. Keep per-arm inputs independent. The comparison
   manifest references their identities and validates equality of common
   parameters. Neither bird reads the evaluation manifest.
3. Assert initial Magpie/legacy parity in the same controlled cwd using the
   real CLI. Normalize only declared presentation and path differences.
   Preserve fixed legacy fixtures after Magpie moves on. Detect source,
   package, resource order and semantic drift independently. Reject mismatched
   legacy inputs before running and reject a changed wire contract before
   scoring. Preserve a compatible version of shared behavior when core
   evolves. Never refresh goldens to chase scores. A changed baseline needs
   a separately reviewed identity and new measurements.
4. Limit lockfile changes to the new workspace importer and dependencies
   actually required by M2. Reuse exact pins, inspect the diff, and leave
   `skills-lock.json` and generated skills alone. Use
   `SKIP_SKILLS_INSTALL=1` during dependency preparation. Update
   `docs/architecture.md`, the evaluation runbook and bird help with the
   implemented boundaries and flags in the implementation change.

### Inventory at first launch

| Resource                                                                       | Bare pi                                                      | Isolated M1 and frozen legacy                                                                                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Engine                                                                         | `@earendil-works/pi-coding-agent` 1.8.0                      | Same                                                                                                                             |
| Prompt and stock tools                                                         | Unmodified pi coding prompt, `read`, `bash`, `edit`, `write` | Same plus exact packaged `SYSTEM.md` via `--append-system-prompt`                                                                |
| Ordered explicit extensions                                                    | None                                                         | Core branding, `magpieModelLock.ts`, `read-dir-redirect.ts`, `repetition-loop-abort.ts`, resolved `@sting8k/pi-vcc` 0.13.1 entry |
| Theme                                                                          | Stock default                                                | Generated bird theme only, passed explicitly                                                                                     |
| Skills, prompt templates, MCP, other plugins, project or personal instructions | Empty                                                        | Empty                                                                                                                            |
| Additional tool                                                                | None                                                         | M1 VCC registers `vcc_recall`. Keep it and measure its schema and prompt contribution.                                           |

Both guards come from `alisorcorp/pi-small-model-addons` at
`e251d0bb5b650b30b395b61cd8de901533b3944a`. Preserve the directory limit
of 200, loop threshold 3, window 12, stop setting 3, and enabled text guard
with minimum period 64 and 3 repeats. VCC keeps its fresh 0.13.1 defaults
including compaction override, branch summaries and smart tail retention,
debug off and empty lists. No inherited guard variables, VCC path override
or extra write guard. Preserve stock tool definitions and results except
for the existing M1 failure hooks. Check the effective tool list on the wire.

## D7. Isolation before pi starts

The core resolver in `packages/core/src/launch/launch.ts` finds the package
manifest and its `bin.pi`. This checkout uses the current `@earendil-works`
scope. Require the exact name, 1.8.0 version,
integrity and `dist/bundle/cli.js` entry under that resolved package. Invoke
the absolute Node executable and absolute real bin path with an argv array.
No shell, PATH lookup for pi, global install, npx fallback or arbitrary
executable override. Expose the minimum additive core API needed for the
bare wrapper. The wrapper never calls bird setup or loads branding.

### Why startup order matters

In the pinned distribution, `dist/main.js` applies `--agent-dir` early,
runs migrations and creates startup settings before final project trust.
`dist/migrations.js` can rename project `.pi/commands` to `prompts`.
Startup settings can redirect session lookup. The resource loader resolves
packages before filtering, looks for `SYSTEM.md` and `APPEND_SYSTEM.md`
separately from context files, and accepts explicit resources even with
discovery disabled. The package manager can enumerate home skills before
filtering. A prompt scrub or a hook at session start would be too late.

### Launch contract

1. Parse the bird request before touching persistent configuration. Keep
   help, version, engine help and fixed-model flag precedence. Reject model,
   provider and model-list overrides, with split and equals forms. Process
   options only up to the actual `--` delimiter, respecting option values.
   Neutralize `--approve` and `-a` so they never re-enable project discovery.
   Reject agent-directory, session-directory, credential and equivalent
   redirections before pi parses them. Give actionable errors. Never run
   package management or a network bootstrap as a side effect of help.
2. Resolve only the bird's own home override. Create a fresh permission-0700
   launch directory under its home before loading pi or running home
   preparation. Run the wrapper itself with a sterile environment in evals,
   including its Ollama readiness check. Give pi a clean HOME, USERPROFILE,
   XDG roots, cache, temp and `PI_CODING_AGENT_DIR` there. Do not merge, rewrite or migrate existing
   settings, registry, auth, trust, MCP, keybindings, packages, hooks, themes,
   instructions or VCC state. Generate only the fixed provider, minimal
   settings and declared resources. Bypass M1's persistent registry merge
   and core's normal settings merge for this policy. Reject unsafe symlink
   escapes. Remove private launch state on completion, error and signals.
   Never reuse abandoned state.
3. Shield the actual project before bootstrap while retaining its real cwd.
   Use pi 1.8.0's `PI_PACKAGE_DIR` lookup in `dist/config.js` with a private
   package view. Mirror the verified package metadata with only
   `piConfig.configDir` set to a fresh, single-component absent directory
   name. Check for collisions including dangling symlinks and never create
   that directory in the project. Link the pinned read-only docs, examples,
   README, assets and runtime resource tree into the view. Keep the actual
   executable and package bytes untouched. The config directory name must
   never enter model input. Use the same stable in-container view path for
   both arms so stock pi documentation paths match. Prove this lookup on
   the bundled executable before relying on it. Fail closed if isolation
   cannot be established. Never move aside a user's `.pi` tree.
4. Build the child environment from an allowlist. Preserve required terminal,
   locale, executable search and shell basics for ordinary use. Strip inherited
   pi and bird controls including overlapping prefixes, proxy and provider
   credentials, startup injection variables, package paths, guard overrides,
   session redirects and telemetry settings. Set only generated pi paths,
   `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1` and bird-specific branding where
   applicable. Disable analytics. A trust check may stat an ancestor
   `.agents/skills` directory. It must never enumerate, load or execute its
   contents. Ordinary resource isolation does not sandbox arbitrary user
   tools or explicitly trusted local extensions.
5. Preserve ordinary history under the bird's existing
   `agent/sessions/<pi-encoded-cwd>` using an explicit absolute session
   directory. Keep new, continue, resume, fork, same-bird session selection
   and reload working without opening other stores. Validate explicit paths
   and resolved targets within the bird's session root. Never auto-resume.
   Preserve model lock on selection and restored sessions. Use a fresh,
   private **on-disk** session per evaluation attempt for both arms.
   `--no-session` would disable VCC recall. Forbid evaluation resume,
   redirects and caller-supplied resources.
6. Ordinary launches still honor explicitly selected local `--skill`,
   `-e`/`--extension`, `--prompt-template`, `--theme`, matching theme
   selection, explicit system or appended prompt inputs and `@file` arguments.
   Resolve local paths including tilde against the original user context
   before isolation. Keep literal prompt text and argument order. No remote
   extension sources or implicit siblings. Explicit customization lasts one
   launch and is outside the measured baseline. Keep engine help under the
   same isolation. Test interactive replacement sessions as well as print.

### Evaluation command contract

Use the same staged Linux runtime, cwd `/app`, clock policy, locale, paths
and stdin bytes for each pair. Pin Node 26.15.0 for the evaluation image
and pnpm 10.30.3 for workspace resolution. The product retains its Node
22.19 minimum. In both arms generate a separate `models.json` with only
the M1 `ollama` provider, `http://localhost:11434/v1`,
`openai-completions`, local placeholder key `ollama`, `inkling-2-mini-128k` as ID
and name, text input, `contextWindow=131072`, `maxTokens=32768` and
`compat.maxTokensField=max_tokens`. Keep M1 request defaults. Do not
introduce sampling, seed or reasoning overrides. Record effective request
fields including omissions. A pi thinking level of off does not establish
server reasoning behavior.

The Bash arrays below describe the required argv templates. Each variable
is a resolved absolute path or a fixed value from the arm manifest. Pass the exact task
prompt via stdin, with no interpolation, additional instructions or inherited
input. Record both wrapper and final child argv.

```bash
common=(--offline --no-approve --no-skills --no-extensions --no-mcp
        --no-prompt-templates --no-themes --no-context-files)
model=ollama/inkling-2-mini-128k
fixed=(--model "$model" --models "$model")
output=(--session-dir "$sessions" --mode json --print)

"$node" "$piBin" "${common[@]}" "${fixed[@]}" "${output[@]}"
"$node" "$legacyMain" --mode json --print
```

Legacy expands to the same direct Node and pi invocation with the ordered
`--extension` entries above, `--append-system-prompt` for its packaged file,
`--theme` and `--use-theme` for its generated theme, then the common, fixed
and output arrays. The bird supplies its own generated session location and
lock arguments. Bare has no extension, custom prompt, theme selection or
tool flags. Keep M1's local tags check and actionable failures in legacy.
Both arms require the same environment preflight before timing. Missing or mismatched
pins stop the evaluation without trying another command or model.

## D8. Inner loop with smevals 0.2.0

Keep task YAML, fixture sources, hidden checks and arm-specific runner entry
points in `evals/magpie/inner`. Use `eval.yaml` with name
`magpie-m2-inner` and description. Each `tasks/<id>.yaml` contains the
matching name, complete prompt and scalar fixture ID. Commit the exact
starting tree, public checks, prompts, expected allowed file set and hidden
test bytes before calibration. No network, dependencies to install, prior
sessions, hidden hints or cross-task state. Each fixture is a small Node
repository using built-ins and `node --test`. Start from identical clean
copies. Require the buggy version to fail the targeted check and a known
correct reference to pass, outside the agent environment.

| ID in schedule order    | Public request and only editable file                 | Hidden checks                                                                                                              |
| ----------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `inclusive-date-filter` | Repair a UTC ISO date range filter in `src/filter.js` | Include both endpoints, same-day ranges, leap day, exclude neighbors, preserve order and input                             |
| `stable-dedupe`         | Keep the first record per ID in `src/dedupe.js`       | Nonadjacent repeats, empty input, stable order, distinct numeric and string IDs, no mutation                               |
| `csv-quoted-fields`     | Repair a single-record CSV reader in `src/csv.js`     | Quoted commas, doubled quotes, trailing empty fields, plain fields, reject unterminated quotes                             |
| `cli-exit-status`       | Fix stream and status handling in `src/cli.js`        | Valid input exits 0 with exact stdout, malformed input exits 2 with stderr only, missing argument prints usage and exits 2 |

Specify exact argument, data and output contracts in each public fixture.
Tests may vary values but may not require undisclosed behavior. Grade
functional behavior and file scope. Do not grade prose or require later
workflow features.

- Each `configs/{bare-pi,magpie-legacy}.yaml` names the arm, fixed model
  `ollama/inkling-2-mini-128k` and its executable runner relative to the
  config file. Each runner receives no arguments. Validate `SMEVALS_MODEL`,
  `SMEVALS_TASK`, `SMEVALS_PROMPT`, `SMEVALS_TASK_FIXTURE` and
  `SMEVALS_RUN_DIR` against the declared slot. Reject mismatches before
  launch. Do not pass the parent environment to the task.
- Copy only public inputs into the disposable agent container. After stopping
  all agent processes, snapshot the final tree safely and check additions,
  removals, modes and symlinks against the allowed set. Keep evidence outside
  agent control. Print only a fixed completion status to runner stdout.
  Collect measured counters separately. No raw answer in `output.txt`.
- Use `graders/default.yaml` with one required relative executable checker
  and `scoring.pass_threshold: 1.0`. In the grade workspace read the run
  location and task ID from smevals, reconstruct the final tree in a clean
  offline grading container, then supply hidden tests for the first time.
  Run public and hidden tests with a 60 s grading ceiling. Return JSON
  `score` 0 or 1, numeric/boolean `metrics`, safe reason tags and exit
  0 only on success. Distinguish a hanging submission from grader failure.
  Retain no executable submission in exported results.
- Let smevals own immutable runs, grades and native reporting. `run.yaml`
  and `grades/default/grade.yaml` are authoritative for runner and checker
  status. A failing grade makes the CLI exit nonzero. Read both records
  before classifying it. A missing grade is incomplete, never a task loss
  inferred from exit status. Use `grade` to complete missing grades from
  intact private inputs. Never overwrite an original grade.

The serial driver runs the first command once per scheduled slot. The others
operate on that campaign's private runs. Variables below and in the Harbor
command are validated by the driver. No model override is accepted.

```sh
uvx --offline smevals@0.2.0 run evals/magpie/inner -c "$arm" -t "$task" -g default --runs-dir "$runs"
uvx --offline smevals@0.2.0 grade evals/magpie/inner -g default --runs-dir "$runs"
uvx --offline smevals@0.2.0 report evals/magpie/inner --runs-dir "$runs"
```

## D9. Terminal-Bench 2.1 with Harbor 0.30.0

Only the following [upstream manifest](https://github.com/harbor-framework/terminal-bench-2-1/blob/main/tasks/dataset.toml)
entries are eligible. Prefix each hex value with `sha256:` and match the
full Harbor content digest before staging. Record the immutable source
revision and hashes of the instruction, environment, test tree and resolved
platform image in a checked-in staging manifest.
No moving tags as the sole identity. The names below are local directory
names under the upstream `terminal-bench/` namespace.

| Task in schedule order                                                                                                      | Work                                                           | Agent / verifier seconds | SHA-256 digest                                                     |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------ |
| [constraints-scheduling](https://github.com/harbor-framework/terminal-bench-2-1/tree/main/tasks/constraints-scheduling)     | Schedule a meeting from local calendars                        | 1200 / 1200              | `91dd6f87e1ee508328d5aafbd99a6bd1ccc47bc22671b4aaa4060bda492deb53` |
| [log-summary-date-ranges](https://github.com/harbor-framework/terminal-bench-2-1/tree/main/tasks/log-summary-date-ranges)   | Count severities in fixed date ranges and produce CSV          | 900 / 900                | `27b074a2f10fff7606e096f3abd8dced418ad8fda0f53d88acbe477f2d9ceaf6` |
| [multi-source-data-merger](https://github.com/harbor-framework/terminal-bench-2-1/tree/main/tasks/multi-source-data-merger) | Merge local JSON, CSV and Parquet records and report conflicts | 900 / 900                | `70367c38732e1beda7b229968a48d60242277c2fa4db91339c3f064c4c230d49` |

No full dataset run, glob, substitution, offensive task or extra instruction.
A task's 600 s build limit is separate from agent and verifier budgets.
These local subset results carry no leaderboard claim.

### Materialization and offline verification

- A separate preparation step may obtain authorized public benchmark inputs
  and dependencies before a campaign. Prefer verified local copies. Resolve
  only the three exact tasks, prebuild or import image layers for the selected
  Linux architecture, record image IDs and transitive hashes, and verify
  Docker, Compose and offline uv tool caches. Never pull models. Do not mount
  the developer checkout, personal homes, host Docker socket or full dataset
  into the agent. Stage the same read-only Node and workspace runtime with
  working Linux dependencies for both tiers. Keep hidden checks, upstream
  tests and solutions out of the agent image.
- Run original `tests/test.sh`, tests, assertions and reward collection
  byte-for-byte. All three bootstrap curl via apt and uv 0.9.5 via an
  installer, then use Python 3.13, pytest 8.4.1 and pytest-json-ctrf 0.3.5.
  The merger also requires pandas 2.3.3 and pyarrow 22.0.0 for verification.
  Leave agent-visible task packages unchanged. Stage an offline apt source,
  exact installer and distribution assets, Python and a complete uv cache.
  During grading only, supply a sealed local replay of the installer fetch
  and its pinned assets, with local package sources and `UV_OFFLINE=1`.
  Match requested URLs to verified cached bytes only. No live upstream,
  fake successful commands or edits to verifier files. Record replay inputs
  and prove actual test collection and execution on positive and negative
  controls for every image. A bootstrap error, no collected tests or missing
  reward is infrastructure failure even if the script writes zero.
- Use a minimal importable Harbor agent under `evals/magpie/outer` to invoke
  the shared evaluation command in the task environment. Have Harbor own
  task setup, trial and verifier. Use a pinned local job configuration for
  staged mounts, network isolation and logging. Keep Harbor's normal
  `/app` cwd and feed the exact instruction once. Expose tests only after
  agent shutdown. Read the trial result, timeout, verifier logs and reward
  file even for a failed or timed-out agent. A shell exit alone cannot
  establish success. Test that the pinned integration actually verifies
  after timeout and collects measurements outside the terminated process.

```sh
uvx --offline harbor@0.30.0 run -p "$taskDir" -a magpie_harbor:MagpieAgent \
  --ak "arm=$arm" -m ollama/inkling-2-mini-128k --env docker \
  -k 1 -n 1 -r 0 --timeout-multiplier 1 --no-force-build \
  --config "$jobConfig" --job-name "$slot" -o "$jobs" -y
```

Resolve the adapter from the staged module root. Use a fresh job directory
and exactly one local task per invocation. Validate the resolved job against
the slot before starting. No ambient Harbor plugins, credentials, dotenv,
remote registry resolution, automatic agent installation, retries or uploads.

### Local transport and containment

Read-only inspection found Docker 29.5.2 on Colima aarch64. A disposable
curl container reached `http://host.docker.internal:11434/api/version`
and returned 0.40.21. The observed gateway address was `192.168.5.2`.
Resolve and validate it at preflight. Never assume this IP is portable.
Ollama client 0.40.23 reported server 0.40.21, MLX, NVFP4 and
`inkling-2-mini-128k:latest` with model digest
`fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0`.
The configured `num_ctx` is 131072. The architecture maximum is not the
loaded context. Check the active model and context after calibration.

Use an isolated task network with a loopback forwarder on port 11434 to a
supervisor-owned relay. Only the relay can reach the validated local Ollama
endpoint. Permit the M1 tags check and fixed-model
`POST /v1/chat/completions` only. Verify the model before forwarding and
restrict tags to its local record. Reject other methods, routes, models,
redirects and upstream overrides. Pass model payloads and streams unchanged.
Keep the measurement channel outside the task. Check externally that the
task cannot reach general internet, host services, direct Ollama or previous
runs. Remove inference access before grading. The upstream
`allow_internet` default and pi's `--offline` flag cannot enforce this.
Use no personal credentials in preparation, controls or scoring.
No parallel generation, competing eval campaign or eviction of other models.

## D10. Measurement and reproducibility

### Schedule and time

Use a versioned schedule with A = bare pi and B = legacy. Run inner tasks
in table order for round 1, alternating AB, BA, AB, BA. Reverse each pair
in round 2, keeping table order. Run outer tasks once in table order AB,
BA, AB. Keep adjacent pairs on one machine with one supervised generation
at a time. Record the actual order and warm state. Warm the base once
before scoring. Recheck residency before each slot and warm again outside
timing if needed. Record any reload. No cache flush,
best-of selection, reordering based on results or retry of a scored failure.

| Tier     | Tasks | Paired rounds | Attempts | Agent budget | Maximum agent time |
| -------- | ----: | ------------: | -------: | ------------ | -----------------: |
| Inner    |     4 |             2 |       16 | 300 s each   |             4800 s |
| Outer    |     3 |             1 |        6 | Per table    |             6000 s |
| Combined |     7 |               |       22 | Serial       |            10800 s |

This ceiling excludes staging, model warm-up, calibration, verifier and
cleanup. Measure monotonic milliseconds from dispatch of the arm command
in a ready environment through process exit or the deadline, whichever
comes first. Include wrapper startup,
local readiness and tools. Exclude fixture creation and grading. Enforce
the same hard deadline in both arms. On expiry, cut off model delivery,
stop the process tree and any detached tools, freeze the workspace and
grade its state. Start the same deadline clock at Harbor agent execution
entry and dispatch immediately after setup. Keep the supervisor and telemetry
collector alive. Record elapsed time and termination latency separately. Any supervisor or
Harbor timeout wins over a subsequent positive reward.

### Initial overhead

Before scoring use a fixed neutral input (`Reply with OK.`), fixed cwd,
identical package paths and fresh sessions. Capture the serialized system
message and ordered tool schemas at the relay in memory. Record hashes and
UTF-8 byte counts per section and tool, plus the first request's full
server prompt tokens including cache. Never count a byte estimate as tokens.

Start with bare, then in declared order add branding and theme separately,
model lock, directory guard, loop guard, VCC and the addendum. These are
calibration-only launches, never modified legacy trials. Hold the local
model, request parameters, task text and all other inputs constant. Measure
each signed marginal token and byte difference against the preceding step.
Record zero only when measured, identify the order-dependent interactions,
and reconcile their sum to the final minus bare measurement. Require the
final request to match an unmodified legacy calibration. Include fixed
provider and isolation settings as common inputs with their effective
request fields. Repeat the first-input measurement on every real attempt,
keeping task bytes and paired differences distinct from calibration.

### Attempt records and privacy

Version the manifests, task inputs, launch templates, calibration and result
schema, schedule, reducers and reproduction commands in this repository.
Keep volatile native working files in a restricted, disposable directory
outside Git. Native smevals writes absolute runner paths and Harbor may
retain commands, logs and transcripts. Never publish, archive or copy those
trees into a report. Delete private working data after validated extraction,
including on failure. Make cleanup recoverable after interruption.

Persist an allowlisted, schema-validated campaign manifest, resource table,
one JSONL row per attempt, and a summary derived solely from these records.
Use relative source identifiers and deterministic container paths. Represent
host paths with stable logical tokens and record the expansion rule, never
the machine-specific mapping. Never persist raw prompts or model replies,
reasoning, tool arguments/results, source diffs, headers, secrets, arbitrary
errors, session files, personal paths or environment dumps in evidence.
The versioned public task inputs remain the replay source. Use typed reasons
and numeric test counts. Reject unknown fields and scan exported data with
sentinel fixtures before retention.

| Record        | Required fields                                                                                                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Campaign      | Schema version, run ID, revision, clean input hashes, machine class, OS/architecture, runtime and dependency versions, image and model digests, context, output limit, schedule and calibration IDs                  |
| Configuration | Arm, normalized exact argv arrays and controlled environment, ordered resources and hashes, explicit empty sets, tool fingerprints, effective request defaults, per-resource bytes and initial token measurements    |
| Slot          | Tier, task identity and digest, fixture/instruction and verifier hashes, round, pair ID, arm, order, config ID, budgets, warm state, UTC start and monotonic elapsed ms                                              |
| Execution     | Exit or signal, timeout, terminal reason, assistant turns, tool calls, errors, request count, first prompt tokens, input, cache reads/writes, output tokens, interrupted request status, coverage and counter source |
| Grade         | Native run and grade/trial logical IDs, test counts and outcome, raw numeric reward where applicable, verifier status, timed pass, evidence completeness and safe reason codes                                       |

Use the relay's final usage per upstream request, including any compaction
requests. Reconcile with pi JSON assistant `message_end` usage where both
are available. Pi's full prompt count is `input + cacheRead + cacheWrite`.
Server `completion_tokens` and pi `usage.output` already include reasoning.
Never sum deltas, snapshots, session replays and final counters together.
Count requested tools once per assistant tool-call block by turn and call
ID, including blocked calls. Record actual execution starts and failures
separately. Preserve measured guard, edit and compaction events when
observable. An unobservable diagnostic is unknown, never an inferred zero.

For an interrupted stream, close delivery at the deadline. Keep a separate
measurement drain of at most 600 s for the upstream response, without
allowing more agent actions or another generation. Record the full generated
completion including that tail, label drained requests and count delivered
bytes separately. Never represent the tail as work delivered by the
deadline. Require authoritative usage or independent exact server counters.
Missing usage, dropped events, an unconfirmed stop or a failed drain makes
evidence incomplete and stops further scoring. Zero is valid only for a
measured absence, such as zero calls in a complete event stream. Every
failure still needs timing, token, call and verifier evidence.

### Scoring

Pair by campaign, tier, task digest, round and common input contract. Require
one row per arm per slot, consistent pins and complete measurements. A timed
pass requires exit 0, a normal final assistant stop within budget and a passing independent
grade or Harbor reward 1. A task failure, guard abort or timeout stays in
the denominator. Preserve verifier success after timeout as a separate
diagnostic. A staging, runtime, grading or measurement fault blocks a
complete result. Show missing slots and partial counts explicitly.

Report each tier separately. For each arm give timed passes over attempts
(8 inner and 3 outer per arm), timeout counts, paired wins, losses, both
and neither, and the B minus A pass-rate difference in percentage points.
Only on jointly solved pairs report each arm's mean and paired absolute
differences for wall ms, requested tool calls and output tokens. Show the
pair count, raw numeric pairs and relative change against the A mean when
nonzero. No joint solves means unavailable efficiency with count zero.
Keep per-task observations. For descriptive 95% intervals resample task
IDs with replacement within tier, retaining both arms and all repeats
together, and recompute each statistic. Pin the generator, seed and 10000
draws in the reducer. Use the 2.5th and 97.5th percentiles. Report usable
draw counts and omit intervals with fewer than two contributing tasks. Small samples cannot establish a
general performance advantage.

## Acceptance and verification

The following gates apply to M2 implementation. This design records
inspection findings and makes no claim that the live campaign has run.

### Automated checks

Use red/green behavior tests and the repository's `pnpm check`. No external network,
live model or real personal directories in the default suite. Run the actual
pinned CLI against disposable fixtures and a local fake provider where a
unit test cannot establish behavior. Test each boundary independently.

| Roadmap criterion                     | Required automated evidence                                                                                                                                                                                           | Live gates |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1. Runnable frozen M1                 | Bin and setup discovery, command/prefix separation, help and lock precedence, missing model errors, same-bird resume and reload, initial parity, legacy drift failures and independence after changing current Magpie | L1, L2     |
| 2. Controlled bare pi                 | PATH decoy never invoked, wrong package/version/bin rejected, startup probes below, no ordinary pi changes, unchanged opt-out behavior for other core consumers                                                       | L1, L2     |
| 3. Declared resources and overhead    | Exact manifests, argv, sterile environment, extension order, prompt sections, tool schemas, VCC recall and defaults, per-step calibration reconciliation, explicit local inputs only in ordinary runs                 | L2, L3     |
| 4. Same tasks, model and budgets      | Task digest allowlist, identical staged inputs, offline controls, schedule, deadline and descendant termination, serial lock, rejection of extra attempts and model overrides                                         | L1, L3, L4 |
| 5. Timed success and joint efficiency | Known paired records covering timeout with reward 1, grade failure, no common success, blocked calls, partial streams, cached tokens, duplicate events, missing data and unequal pins                                 | L3, L4     |
| 6. Replayable results                 | Positive and negative grading controls, schema and redaction fixtures, rejection of duplicate or missing slots, deterministic reconstruction and repeatable summary                                                   | L1, L4, L5 |

Seed hostile fixtures in HOME, every agent home, project and ancestors,
including trusted projects. Cover settings-selected packages and shell
prefixes, extensions, MCP launch markers, templates, skills, themes,
`AGENTS.md`, `CLAUDE.md`, system overrides, session redirects, keybindings,
VCC files and environment overrides. Include a legacy commands directory
and an invalid project settings file. Assert no reads of protected content,
migration, lock creation, process execution, network attempts or sentinel
text in model inputs. Check before/after tree identity, including symlinks.
Prove that an explicit local selection works even with `--approve`, that
inputs after `--` remain data, and that the next session starts clean.
Check isolation on help, ordinary, print and RPC launches, reload, new,
resume and fork. Exercise the bundle's actual package view and confirm that
base prompt differences are limited to the expected path substitutions.

### Named live gates

| Gate          | Evidence required before advancing                                                                                                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| L1. Stage     | Verify the locked runtime, tasks and images offline. Prove harmless negative and known-good positive controls, original verifier hashes, relay reachability, denial of other egress, no grader access during work, and cleanup.                                                                                                |
| L2. Calibrate | Verify the installed model digest, configured and active context, local-only routes and all resource costs. Exercise a disposable coding edit with a tool call on both arms, plus legacy recall with a real session. Keep controls separate from scores.                                                                       |
| L3. Smoke     | First run the scheduled inner `inclusive-date-filter` round 1 pair. Validate both rows and recompute metrics. Before expensive repeats also validate the first outer `constraints-scheduling` pair through Harbor, including actual verifier execution. Stop immediately on broken staging, isolation, telemetry or redaction. |
| L4. Complete  | Run remaining scheduled slots serially. Demand 16 inner and 6 outer valid measured attempts with grades, 11 complete pairs, per-tier reports and coverage counts. No minimum success rate or advantage required.                                                                                                               |
| L5. Replay    | From a clean checkout and verified caches reconstruct the manifests and commands, verify hashes, regenerate the same summary from sanitized rows and check that a fresh campaign can be scheduled without personal state. Model outcomes may vary.                                                                             |

The execution order is the two L3 pairs first, then the remaining inner
pairs in round order, then the remaining outer pairs. A valid smoke pair
under final pins counts once even if tasks fail. Preliminary controls and
attempts made with different inputs, measurement code or budgets never
count. No repeated attempt to improve an outcome. Preserve invalidation
reasons and prior measurements. If a fault invalidates a slot, repair the
cause and rerun its full pair under identical pins in a new recorded
attempt group. A changed common contract starts a new campaign. Resume
only from validated completed pairs.

Keep the campaign manifest and completed sanitized rows in the private
campaign destination across invocations. Distinguish them from temporary
process data. Run native reports before removing their inputs. Rebuild the
paired report from sanitized rows without invoking a model or grader.

### Reproduction and recovery

Provide a thin scriptable `pnpm magpie-eval` entry point in the implementation.
It selects the versioned schedule, invokes the two native tools and reduces
paired results. Keep job logic in smevals and Harbor. Document the exact
staging recipe, image hashes, host prerequisites and commands alongside
the manifests. These are the intended operator commands.

```sh
pnpm magpie-eval stage --inputs "$inputs" --out "$campaign"
pnpm magpie-eval calibrate --out "$campaign"
pnpm magpie-eval smoke --out "$campaign"
pnpm magpie-eval run --out "$campaign"
pnpm magpie-eval report --out "$campaign"
```

For a missing task, the separate authorized preparation environment can
export the pinned task into an empty cache entry. Resolve `task` and `digest`
only from a single allowlisted row above. Use the hex value for `digest`.
Copy a prepared image archive only after verifying its manifest checksum.

```sh
uvx harbor@0.30.0 download "terminal-bench/$task@sha256:$digest" --export -o "$inputs/tasks/$task"
docker image load --input "$inputs/images/$task.tar"
pnpm magpie-eval stage --inputs "$inputs" --out "$campaign"
```

Use an operator-supplied local input cache and private campaign destination
outside Git. Keep machine-readable data on stdout and diagnostics on stderr.
Reject unsafe paths and unrecognized overrides. A complete report can
succeed with measured task losses. Return a failing status for any missing
gate, with the failing ID, expected input and specific retry command.

- **Missing tasks or images.** Inspection found the pinned uv tools and a
  working local route, but no populated default Harbor task cache or selected
  Docker images. Check known caches, then obtain or build authorized public
  inputs separately where permitted. Verify each exact digest and image
  platform. If unavailable, identify the missing task, digest or image and
  required cache entry, supply its exact acquisition or import command in
  the runbook, then repeat `stage`. Never replace it with another task,
  change a verifier or enable internet during execution. Record any completed
  checks separately and keep the live gate open.
- **Runtime or transport failure.** Check `ollama list`,
  `ollama show inkling-2-mini-128k`, `ollama ps`, Docker context, local
  tags and the container route. Restore the same local prerequisite and
  repeat the failed gate. Do not change server exposure, unload another
  model, automatically download a model or use a hosted fallback.
- **Measurement or privacy failure.** Halt dispatch, isolate and remove
  unsafe scratch data, retain only safe fault metadata, fix the collector
  or staging boundary and repeat the relevant controls and smoke checks.
  Never impute missing counts or mark a partial campaign complete.

The builder may choose internal module names, exact test values, cache
layout and relay implementation within these boundaries. Changing a task,
resource, model, verifier, time limit, inclusion rule or privacy boundary
requires explicit review before scoring.
