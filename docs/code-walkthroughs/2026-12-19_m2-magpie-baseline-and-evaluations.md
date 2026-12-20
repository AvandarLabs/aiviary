# Magpie M2: Isolated Launches, Frozen Baseline, and Offline Paired Evaluations

<small>

> <table border="0">
> <tr><th colspan="2">Files</th><th colspan="2">Lines</th></tr>
> <tr><td>Changed (total)</td><td>421</td><td>Insertions (+)</td><td>100,517</td></tr>
> <tr><td>Added</td><td>405</td><td>Deletions (-)</td><td>208</td></tr>
> <tr><td>Deleted</td><td>0</td><td>Net change</td><td>+100,309</td></tr>
> </table>

</small>

## 1. Purpose

Magpie previously launched the underlying `pi` coding agent directly against the caller's environment and working directory, so project `.pi/` folders, global `~/.pi` settings, inherited credentials, or foreign sessions could alter a run silently. The repository also lacked a frozen Milestone 1<sup>G6</sup> Magpie baseline, a plain `pi` baseline with no bird wrapper, and an offline paired<sup>G8</sup> evaluation harness to test whether Magpie's Milestone 1 prompt addendum, model lock, safety guards, and virtual context compactor<sup>G17</sup> help or hurt local-model coding tasks on identical hardware.

This change:

- Adds opt-in isolated `pi` 1.8.0 launches, freezes Milestone 1<sup>G6</sup> Magpie as `magpie-legacy`, and adds a plain `bare-pi` baseline (§4).
- Freezes both comparison baselines, a fixed 11-pair<sup>G8</sup> task schedule, four local repair tasks, and leak-checked archive storage (§5).
- Runs each evaluation task serially in a networkless container with hard host-clock timeouts, single-turn local model proxying, and reconciled token accounting (§6).
- Adds offline asset staging, 8-step prompt-overhead calibration, and offline container grading with confirmed resource cleanup for local and Terminal-Bench<sup>G15</sup> tasks (§7).
- Adds crash-recoverable campaign<sup>G2</sup> execution, deterministic offline summary reporting across all 11 task pairs<sup>G8</sup>, and the five-command `pnpm magpie-eval` CLI (§8).

## 2. Background technical context

```text
packages/core/src/
├── runBird/         (changed)
└── isolatedPi/      (new)
birds/
├── magpie/          (changed)
└── magpie-legacy/   (new)
evals/magpie/        (new)
scripts/magpie-eval/
├── barePi/          (new)
├── evidence/        (new)
├── relay/           (new)
├── meter/           (new)
├── supervisor/      (new)
├── campaign/        (new)
└── report/          (new)
```

<small>

| Unit            | What it is                                                                                                                                                                                                                                                                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runBird`       | Shared CLI entry point that runs every bird command (`crow`, `magpie`, `magpie-legacy`). Routes birds opting into isolation to `isolatedPi` and leaves non-isolated birds on the direct `launch` path.                                                                                                                                                                             |
| `isolatedPi`    | Runs `@earendil-works/pi-coding-agent` 1.8.0 inside a per-launch private directory with verified file digests, strict flag validation, and bird-home session confinement. Called by `runBird` for isolated birds and directly by `barePi`.                                                                                                                                         |
| `magpie`        | The active local-model coding-agent harness (`~/.magpie`) with its prompt addendum, model lock, safety guards, and context compactor. Updated to launch through `isolatedPi` and block foreign session switches.                                                                                                                                                                   |
| `magpie-legacy` | Independent frozen Milestone 1<sup>G6</sup> Magpie package (`~/.magpie-legacy`) kept separate from future `magpie` edits. Serves as comparison arm<sup>G1</sup> B in paired<sup>G8</sup> evaluations.                                                                                                                                                                              |
| `evals/magpie`  | Committed evaluation inputs: sealed baseline manifests, request-fingerprint goldens, the 11-pair<sup>G8</sup> schedule, four local Node.js repair fixtures (`inner/`), the Harbor<sup>G4</sup> 0.30.0 adapter and Compose layout (`outer/`), and the online asset script (`runtime/prepare.sh`).                                                                                   |
| `barePi`        | Comparison arm<sup>G1</sup> A: runs plain `pi` 1.8.0 through `isolatedPi` with no extensions, branding, or themes against the same locked local model.                                                                                                                                                                                                                             |
| `evidence`      | Validates campaign<sup>G2</sup> archive files (`campaign.json`, `resources.json`, `attempts.jsonl`, `summary.json`) against strict schemas, scans bytes for leaked host data, and writes atomically outside Git.                                                                                                                                                                   |
| `relay`         | Local HTTP proxy between the container loopback forwarder and Ollama. Enforces one model turn at a time, lets a follow-up turn wait briefly after a stream's terminal `[DONE]` marker flushes to the client, and checks each slot's<sup>G12</sup> first request against a request-fingerprint golden<sup>G18</sup>.                                                                |
| `meter`         | Decodes Ollama streaming responses and `pi` JSONL events to reconcile authoritative token counts and tool calls per slot<sup>G12</sup>. Wired into `relay` and `supervisor`.                                                                                                                                                                                                       |
| `supervisor`    | Executes one evaluation slot<sup>G12</sup> under an exclusive machine lock in a networkless container with cgroup v2 timeout freeze and kill. Drains `relay` and finalizes `meter` before releasing the lock.                                                                                                                                                                      |
| `campaign`      | Executes scored `L3` (`smoke`) and `L4` (`run`) pairs<sup>G8</sup> after verifying prior gate preconditions (`L1`-`L3`), tracks crash-recovery reservations and resource ownership in `pair-markers.json`, and drives the `inner/` and `outer/` runners. Invoked by `pnpm magpie-eval` via `cli/`, which dispatches `stage/`, `calibration/`, `campaign/`, and `report/` per gate. |
| `report`        | Reduces `campaign.json`, `resources.json`, and `attempts.jsonl` into a deterministic `summary.json` completely offline, validating pair<sup>G8</sup> chronology and computing task-clustered bootstrap intervals.                                                                                                                                                                  |

</small>

## 3. Shape of the solution

This change divides into two coupled layers: an isolated bird-launch layer shared by everyday `magpie` usage and the frozen comparison arms<sup>G1</sup>, and an offline paired<sup>G8</sup> evaluation harness that runs, grades, and aggregates 22 serial task runs across both arms into a deterministic summary report without reading ambient developer configuration or leaking host data. Every strand builds on the one before it: core isolation (§4) makes both comparison arms runnable against the real `pi` bundle without host interference; pinned manifests, schedules, local fixtures, and leak-checked archive storage (§5) freeze what is compared and what is saved; the local Ollama relay<sup>G10</sup>, streaming token meter, and single-slot<sup>G12</sup> cgroup supervisor<sup>G14</sup> (§6) run one task slot safely and capture Ollama's final token usage across turn boundaries; offline staging, prompt-overhead calibration, local container grading with confirmed process cleanup, and Harbor<sup>G4</sup> container trials (§7) attach concrete tasks and verifiers to the supervisor; and crash-recoverable campaign<sup>G2</sup> execution, deterministic offline reporting, and the operator CLI (§8) sequence the five verification gates<sup>G16</sup> (`L1` through `L5`) end to end.

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 340}}}%%
flowchart TD
  A["1. Operator CLI (pnpm magpie-eval)<br/>dispatches stage (L1), calibrate (L2),<br/>smoke (L3), run (L4), report (L5)"]
  B["2. Campaign orchestrator and recovery<br/>enforces L1-L3 preconditions and serializes<br/>pair-markers.json for L3 smoke and L4 run"]
  C["3. Task drivers and process-group reapers<br/>L1 staging, 8-step calibration,<br/>smevals inner, Harbor 0.30.0 outer"]
  D["4. Single-slot supervisor and Ollama relay<br/>machine lock, cgroup v2 freeze/kill,<br/>serial turn handoff, SSE and pi token meter"]
  E["5. Isolated launch primitives in core<br/>verified pi 1.8.0, private PI_PACKAGE_DIR,<br/>magpie-legacy and bare-pi"]
  F["6. Sanitized evidence store and reducer<br/>leak-scanned JSON/JSONL archive<br/>and deterministic summary.json"]
  A -->|runs L1 stage,<br/>L2 calibrate| C
  A -->|runs L3 smoke,<br/>L4 run| B
  A -->|runs L5 report| F
  B -->|drives inner &<br/>outer pairs| C
  C -->|executes one slot| D
  D -->|launches arm| E
  B -->|persists attempts<br/>and summaries| F
  C -->|persists L1/L2<br/>evidence| F
  D -->|reports execution<br/>and usage| F
```

> _Ordinary `magpie` and `magpie-legacy` commands enter directly at layer 5 without loading any evaluation code, while `pnpm magpie-eval` drives layers 1 through 6 serially under one machine-wide lock and writes only sanitized evidence to the campaign<sup>G2</sup> archive._
>
> **Diagram key**
>
> |                           |                                                                                                                                                                                   |
> | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
> | **L1-L5**                 | The five sequential verification gates<sup>G16</sup>: `L1` stage, `L2` calibrate, `L3` smoke, `L4` run, and `L5` report.                                                          |
> | **`pair-markers.json`**   | Operational recovery file in the private sibling directory tracking completed pairs<sup>G8</sup>, invalid groups, active slot<sup>G12</sup> reservations, and resource ownership. |
> | **smevals<sup>G13</sup>** | Offline runner that drives and grades the four local Node.js inner<sup>G5</sup>-tier tasks.                                                                                       |
> | **Harbor<sup>G4</sup>**   | Offline runner that executes and grades the three Terminal-Bench<sup>G15</sup> 2.1 outer<sup>G7</sup>-tier container tasks.                                                       |
> | **SSE**                   | Server-Sent Events streaming responses returned by Ollama and decoded by the meter for authoritative token usage.                                                                 |
> | **PI_PACKAGE_DIR**        | Environment variable pointing `pi` at a per-launch private package directory so project `.pi/` folders are never read.                                                            |

## 4. Isolated `pi` 1.8.0 launches decouple Magpie and both evaluation baselines from ambient host state

This strand establishes the first layer of the system: preventing ambient project, user, and environment state from reaching `pi` 1.8.0, wiring `magpie` into that isolation path, freezing Milestone 1<sup>G6</sup> Magpie in `birds/magpie-legacy`, adding the plain `bare-pi` comparison arm<sup>G1</sup>, and proving isolation and signal cleanup against the real `pi` bundle.

### 4.1 Core verifies `pi` 1.8.0 file digests and isolates project `.pi/` discovery via a private launch directory

To keep ambient project `.pi/` directories and environment variables out of isolated runs without modifying `crow`, birds that opt into isolation (`BirdDefinition.isolation` or `runIsolatedPi`) bypass the direct unverified launch helpers (`prepareBirdHome()`, `findBirdResources()`, `buildPiArgs()`, `buildPiEnv()`, and `runPi()`) and pass through five core modules in `packages/core/src/`: `pinnedPi`, `privateLaunch`, `isolatedArgs`, `birdSessions`, and `isolatedPi`.

Before spawning anything, `resolvePinnedPi()` calls `resolvePiPackage()` and `resolvePiPackageRoot()`, verifies `@earendil-works/pi-coding-agent` version `1.8.0` and `bin.pi = dist/bundle/cli.js`, then checks the real path and SHA-256 digest of every extracted package file against `packages/core/src/pinnedPi/integrity.json` (anchored to the lockfile's SHA-512 tarball integrity, excluding top-level `node_modules`). Every file open uses `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and compares the opened file descriptor's `(dev, ino)` against the pre-open `lstat` result (`readVerifiedRegularFile`) to close symlink swaps and FIFO blocking.

`pi` 1.8.0 automatically inspects and migrates `<cwd>/.pi/` during startup using `package.json`'s `piConfig.configDir`. Patching `pi` would break upstream integrity, and changing `cwd` would break relative edits. Instead, `createPrivateLaunch()` allocates a `0700` per-launch private launch directory<sup>G9</sup> under `<home>/launch` (or `launch-<hex>` on collision for interactive birds; birdless evaluation mode refuses fallback directories because an occupied evaluation home signals reused state and breaks the deterministic `/run/m2/home/launch/package` path expected by the first-request wire golden<sup>G18</sup> (§5.1)), generates a random single-component name `.pi-isolated-<32 hex>` verified absent in `cwd` and every ancestor directory, writes a `0400` copy of `pi`'s `package.json` with only `piConfig.configDir` replaced, and symlinks only the six read-only runtime entries (`README.md`, `CHANGELOG.md`, `docs`, `examples`, `schemas`, `dist`) from the verified `pi` root.

**File: `packages/core/src/isolatedPi/isolatedPi.ts`**

```typescript {4-9,11-18}
export async function launchPreparedIsolatedPi(
  options: Readonly<LaunchPreparedIsolatedOptions>,
): Promise<number> {
  if (options.bird === undefined) {
    _assertBareEvalArgs(options.parsedArgs);
    await _assertFreshEvaluationHome(options.home);
  } else {
    _assertMatchingLockedModel(options.lockedModel, options.bird);
  }
  const pi = await resolvePinnedPi();
  return runWithPrivateLaunch({
    createLaunch: () => {
      return createPrivateLaunch({ home: options.home, cwd: options.cwd, pi });
    },
    run: (launch, shield) => {
      return _runInsidePrivateLaunch({ options, pi, launch, shield });
    },
  });
}
```

`runWithPrivateLaunch()` installs a `SIGINT`/`SIGTERM`/`SIGHUP` signal shield before creating the private launch directory<sup>G9</sup> and keeps it active until `launch.dispose()` finishes, preserving any primary launch error over a disposal error. Inside `_runInsidePrivateLaunch()`, `buildIsolatedEnv()` builds the child environment from scratch (copying only allowlisted terminal, locale, `TZ`, `PATH`, `SHELL`, `USER`, and `LOGNAME` keys, redirecting `HOME`, `USERPROFILE`, `XDG_*`, `TMPDIR`, `TMP`, and `TEMP` inside `launch.root`, setting `PI_PACKAGE_DIR`, `PI_CODING_AGENT_DIR`, `PI_OFFLINE=1`, and `PI_SKIP_VERSION_CHECK=1`, and adding `AIVIARY_BRAND` and `AIVIARY_BIRD_VERSION` for birds), `verifyPrivateLaunchBeforeSpawn()` re-checks every symlink and confirms `.pi-isolated-<hex>` is still absent in `cwd` and its ancestors, and `runPinnedPi()` spawns canonical `process.execPath` directly with `shell: false`.

Probing the real `pi` 1.8.0 bundle surfaced two concrete engine defects that required targeted fixes:

#### The Problem

First, `pi` 1.8.0 constructs its resource loader before handling `--help`, so running `pi --help` without discovery-disabling flags still read project `AGENTS.md` files. Second, fast session replacement or `ctx.reload()` invalidated extension UI contexts within 250 ms, causing `packages/core/extensions/branding.ts`'s delayed terminal-title timer to fire against a torn-down context.

#### The Solution

`runIsolatedEngineHelp()` forwards `ISOLATED_COMMON_FLAGS` (`--offline`, `--no-approve`, `--no-skills`, `--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--no-context-files`) alongside `--help` inside a fresh private launch directory<sup>G9</sup> without checking Ollama model readiness or writing `models.json`. In `packages/core/extensions/branding.ts`, `_createTitleReasserter()` cancels any pending 250 ms title timer on `session_shutdown`, calls `.unref()` on the timer, and guards `ctx.ui.setTitle()` against stale-context exceptions.

### 4.2 Isolated launches validate flags before I/O, rewrite literal `--agent-dir` prompts, and restrict sessions to the bird home

To reject unsafe flags and subcommands before touching the filesystem or network, `packages/core/src/isolatedArgs/isolatedArgs.ts` mirrors `pi` 1.8.0's `dist/cli/args.js` option grammar. It classifies unconditional value flags (such as `--append-system-prompt`, `--session`, `--extension`), conditional value flags (`--mode`, `--use-theme`, `--tui-mode`), `--print`/`-p` operands, and boolean flags; rejects `--agent-dir`, `--session-dir`, `--api-key`, ambiguous `--flag=value` syntax on known flags, nonlocal resource specifiers (`npm:`, `git:`, `http:`, `@scope`), and management subcommands (`auth`, `config`, `install`, `mcp`, etc.); and strips `-a`/`--approve` before a real `--` delimiter so callers cannot override `--no-approve` while preserving literal `--approve` arguments after `--`.

Because `pi` 1.8.0 scans raw `argv` for `--agent-dir` before parsing flag arguments, `resolveLocalInputs()` rewrites literal `--agent-dir` prompt values to a temporary file. If a user passes `--append-system-prompt --agent-dir`, `pi` would otherwise misread the prompt literal as a directory redirect.

```text
Input argv:
  ["--approve", "--append-system-prompt", "--agent-dir", "--", "--approve"]

Step 1 - tokenizeIsolatedArgs + parseIsolatedArgs:
  Strips leading "--approve" (before "--"); keeps "--append-system-prompt" with value "--agent-dir";
  keeps "--" delimiter and post-delimiter positional "--approve".
  Non-prompt flags with value "--agent-dir" are rejected outright.

Step 2 - resolveLocalInputs:
  Detects value === "--agent-dir" on a prompt flag and writes the literal bytes to a private 0600 file:
  "<launchRoot>/prompts/prompt-<24-hex>.txt" (using O_CREAT | O_EXCL via flag: "wx").

Forwarded argv to pi:
  [..., "--append-system-prompt", "<launchRoot>/prompts/prompt-<24-hex>.txt", "--", "--approve"]
```

For session confinement, `packages/core/src/birdSessions/birdSessions.ts` restricts `--session`, `--fork`, `--export`, `--session-id`, `-c`/`--continue`, and `-r`/`--resume` to `<home>/agent/sessions/` (and `<encoded-cwd>` for ID lookup, `--session-id`, continue, and resume). Every candidate `.jsonl` file is walked segment-by-segment with `lstat`, opened with `O_NOFOLLOW | O_NONBLOCK`, verified for matching `(dev, ino)`, and scanned up to 1 MiB for its JSONL session header (`type: "session"`, `id`, `cwd`) (required for every session flag except `--export`). For session-activating flags (`--session`, `--session-id`, `-c`, `-r`) and runtime switches, it also checks that the header's destination `cwd` is a safe existing directory free of the private launch directory's<sup>G9</sup> `.pi-isolated-<hex>` name. At runtime, `birds/magpie/extensions/magpieModelLock.ts` (and its frozen twin in `birds/magpie-legacy`) hooks `session_before_switch` and calls `assertBirdSession()` against `ctx.sessionManager.getSessionDir()` before `pi` opens the target file, cancelling foreign, symlinked, or dangling-symlink switches.

### 4.3 `magpie-legacy` freezes Milestone 1 alongside a plain `bare-pi` baseline, both verified by an end-to-end isolation probe that waits for child readiness before signaling

To compare M1<sup>G6</sup> against plain `pi` without coupling future M3+ work in `birds/magpie` to the baseline, `birds/magpie-legacy` freezes isolated `birds/magpie` from commit `6d53a52441eaafd565f6f7297b23d3a5fb84f06d` into an independent workspace package (`@avandar/magpie-legacy`, bin `magpie-legacy`, home `~/.magpie-legacy`, env prefix `MAGPIE_LEGACY_*`). `SYSTEM.md` (preserving its original `Magpie` wording) and all three files under `birds/magpie-legacy/vendor/` are byte-for-byte identical to the snapshot; `birds/magpie-legacy` never imports from `birds/magpie`, reads any evaluation manifest, or invokes Git at runtime.

Comparison arm<sup>G1</sup> A (`bare-pi`, in `scripts/magpie-eval/barePi/barePi.ts`) runs the exact same pinned `pi` 1.8.0 engine through `runIsolatedPi()` with `bird: undefined`, its own independent `writeBarePiModelsConfig()` writer (`ollama/inkling-2-mini-128k`, `131072` context, `32768` max tokens, `flag: "wx"`, mode `0600`), zero extensions, zero branding, and zero themes. `runBarePi()` rejects every CLI argument and TTY stdin, calls `assertUnoccupiedEvalHome()` so a slot<sup>G12</sup> never reuses preexisting state, validates piped stdin up to 1 MiB (non-empty, non-whitespace, NUL-free UTF-8), and launches with `["--mode", "json", "--print"]`.

`scripts/magpie-eval/launchProbe/` verifies both birds and `bare-pi` through the unmodified production launch path against the real `pi` 1.8.0 bundle (no test doubles or bypass flags). A Node `--import` preload (`observe.mjs`) intercepts sync/async filesystem operations, child process spawns, and network APIs (`fetch`, `http`, `https`, `net`, `tls`, `dgram`), redirecting only loopback port `11434` to an ephemeral in-process fake Ollama server and blocking all other outbound traffic. `createHostileFixture()` plants decoy configs, extensions, `AGENTS.md`, `CLAUDE.md`, `pi-vcc-config.json`, `PI_LOOP_*` variables, and dangling symlinks across `HOME`, `~/.pi`, all bird homes, ancestors, and the project tree, then snapshots modes, SHA-256 digests, and symlink targets before and after every launch scenario (help, TUI PTY, JSON print, RPC `switch_session`/`fork`/`reload`, `-c`/`--session`/`--fork`, signalled exits, and `--approve`).

To keep signal-cleanup tests deterministic under slow startup and guarantee zero leaked probe descendants, `scripts/magpie-eval/launchProbe/rpcSession/` is split into `rpcSession.ts`, `childReadySignalHelpers.ts`, and `childLifecycleHelpers.ts`. When `signalWhenChildReady` is set, `observe.mjs` appends each `role: "child"` ready event (with its `argv`) to a dedicated `child-ready.jsonl` file (`readyPath`), and `childReadySignalHelpers.ts` polls only newly appended bytes (`_pollIncrementalReady`) until an event matches `signalReadyChildSuffix` before sending the configured signal. For PTY launches, the Python `PTY_DRIVER` writes the forwarded POSIX signal number to `ptySignalAckPath` and `didPtyForwardSignal()` verifies that the wrapper actually received the expected signal before setting `signalDelivered: true`. On normal close, error, or timeout, `childLifecycleHelpers.ts` invokes `ensureProcessGroupExited()` from `scripts/magpie-eval/shared/processGroupUtils/processGroupUtils.ts` so every detached probe child and nested `pi` process group is confirmed gone (`ESRCH`) before the probe promise settles.

## 5. Evaluation inputs, baseline definitions, schedules, and saved archives are digest-pinned and leak-scanned

This strand establishes what the evaluation harness is allowed to compare, in what order, on which inputs, and what bytes may ever survive on disk. Every contract fails closed on mismatch or symlink traversal.

### 5.1 Committed baseline manifests and content-free request fingerprints detect drift before inference

To prevent unintended code, dependency, or prompt drift from invalidating comparisons, `scripts/magpie-eval/baseline/baseline.ts` records deterministic canonical JSON SHA-256 digests (`canonicalizeJson`) across five committed baseline files (sealed manifests and wire goldens<sup>G18</sup>):

- `evals/magpie/bare-pi.v1.json` (arm<sup>G1</sup> A manifest: `scripts/magpie-eval/barePi`, shared `packages/core` runtime tree, transitive lockfile SRI closure for `packages/core`, normalized argv/env, and wire golden<sup>G18</sup> hash)
- `birds/magpie-legacy/baseline.v1.json` (arm<sup>G1</sup> B manifest: pinned source commit `6d53a52441eaafd565f6f7297b23d3a5fb84f06d`, `birds/magpie-legacy` runtime tree, shared `packages/core`, transitive lockfile closure for `packages/core` + `birds/magpie-legacy`, `@sting8k/pi-vcc` per-file digests + `import.meta.resolve` check, ordered extensions, guard defaults, and wire golden<sup>G18</sup> hash)
- `evals/magpie/comparison.v1.json` (binds both arm<sup>G1</sup> IDs under `arms["bare-pi"]` and `arms["magpie-legacy"]`, `commonId`, shared `common` parameters, and `initialParityCheck`, which records that `magpie` and `magpie-legacy` produced the identical normalized wire SHA-256 `8f22e104...` at freeze commit `6d53a52441eaafd565f6f7297b23d3a5fb84f06d` with only five declared identity/presentation differences)
- `evals/magpie/goldens/bare-pi.v1.json` and `evals/magpie/goldens/magpie-legacy.v1.json` (content-free wire goldens<sup>G18</sup> storing only SHA-256 hashes and UTF-8 byte counts of request fields, ordered system prompt sections, and ordered tool schemas; zero raw prompt text)

`verifyBaseline(root)` recomputes all manifests from disk without following symlinks and asserts exact canonical equality before any calibration or scored run. Root `package.json` scripts and evaluation orchestration code are intentionally excluded from arm<sup>G1</sup> manifests (with evaluation tooling and specs hashed separately in campaign<sup>G2</sup> `cleanInputHashes.tooling` and `sourceHashes` during `stage`, while root `package.json` remains unhashed), so adding or fixing operator tooling does not invalidate the frozen arm identities. At runtime, `assertWire({ arm, request })` checks every initial scored `POST /v1/chat/completions` body against the arm's wire golden<sup>G18</sup> before forwarding bytes to Ollama, normalizing only the declared `packageDir` and `cwd` path substitutions inside `pi`'s `<docs>` and `<cwd>` system-prompt sections and rejecting any `.pi-isolated-<hex>` leakage or unexpected sampling/reasoning field.

### 5.2 A fixed 11-pair serial schedule pairs both arms across four local repair fixtures and three Terminal-Bench tasks

To eliminate task-selection and run-order bias, `evals/magpie/schedule.v1.json`, `evals/magpie/outer/tasks.v1.json`, and `scripts/magpie-eval/schedule/schedule.ts` lock a 22-slot<sup>G12</sup> (11-pair<sup>G8</sup>) serial comparison order (`A` = `bare-pi`, `B` = `magpie-legacy`) split into a fast local inner tier<sup>G5</sup> and a container-based outer tier<sup>G7</sup>, with alternating `AB`/`BA` arm<sup>G1</sup> ordering across rounds and fixed per-slot time ceilings:

- **Inner tier<sup>G5</sup> (8 pairs<sup>G8</sup>, 16 slots<sup>G12</sup>, 300 s agent / 60 s verifier per slot):** four zero-dependency ESM Node.js mini-repos under `evals/magpie/inner/fixtures/` (`inclusive-date-filter`, `stable-dedupe`, `csv-quoted-fields`, `cli-exit-status`), each run twice (Round 1 and Round 2 with flipped `AB`/`BA` order). Each fixture allows editing exactly one file under `src/`, carries only public tests in `fixtures/<id>/`, and keeps independent hidden `node:test` suites (`hidden/<id>.test.mjs`) and known-good reference fixes (`reference/<id>/`) strictly outside agent workspaces. `fixtures/fixtures.ts` validates every file, POSIX mode, and digest against `evals/magpie/inner/fixtures.v1.json` without following symlinks.
- **Outer tier<sup>G7</sup> (3 pairs<sup>G8</sup>, 6 slots<sup>G12</sup>):** three `terminal-bench/` tasks from Terminal-Bench<sup>G15</sup> 2.1 pinned by full Harbor<sup>G4</sup> `sha256:` content digests (`constraints-scheduling` at 1200 s / 1200 s; `log-summary-date-ranges` and `multi-source-data-merger` at 900 s / 900 s; 600 s container build ceiling).
- **Smoke interleaving:** Pair<sup>G8</sup> 1 (`inclusive-date-filter`, `AB`) runs immediately before Pair 2 (`constraints-scheduling`, `AB`) so `L3` smoke exercises both tiers before repeating inner<sup>G5</sup> rounds (Pairs 3-9) and finishing the remaining outer<sup>G7</sup> tasks (Pairs 10-11). `assertCanonicalSchedule()` and `assertNoTaskOverride()` reject any tampered digest, budget change, extra slot<sup>G12</sup>, or task/tier/model override.

### 5.3 Campaign archives reject unknown fields, scan every write and read for leaked host data, and write atomically

Retained campaign<sup>G2</sup> archives (`campaign.json`, `resources.json`, `attempts.jsonl`, and derived `summary.json`) live strictly in a private `0700` directory outside every Git repository with `0600` file permissions. `scripts/magpie-eval/evidence/` enforces three invariants on every write and read:

1. **No unconstrained strings or zero-filled unknowns (`schemas.ts`):** Every schema uses `z.strictObject` with bounded integers, SHA-256 patterns, prefixed logical IDs, `AIVIARY_BRAND_SHA256` instead of raw brand JSON, and deterministic container paths. Missing observations are encoded as tagged unknowns (`{ status: "unknown", reason }`), reserving `{ status: "observed", value: 0 }` exclusively for verified zero counts.
2. **Pre-write and post-read leak scanning (`leakScan.ts`):** Before creating or renaming any file (and again on read), `assertNoLeakedBytes()` walks every parsed key, string value, and UTF-8 byte sequence to reject host paths (`/Users/`, `/home/` outside `/run/m2`, `/tmp/`, `/private/var/`, `file://`, Windows paths, current `homedir()`), secrets/auth headers, `.pi-isolated-<hex>` tokens, control characters, NUL bytes, and any extra caller-supplied forbidden strings (`sentinels`). `formatSafeZodError()` strips received values and unknown key names from thrown diagnostics so error messages themselves never echo sensitive data.
3. **Logical tokens and separated scratch (`safePaths.ts`, `scratch.ts`, `atomicIo.ts`):** Host paths are never persisted; reproduction templates store `$INPUTS`, `$SCRATCH`, and `$CAMPAIGN` tokens expanded at runtime without following symlinks. Writes use `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` temporaries with `fsync` and atomic `rename`. Disposable native scratch directories are allocated under a separate root stamped with `.magpie-owned-scratch`, preventing cleanup from ever targeting retained evidence or unowned paths.

## 6. A single-slot supervisor runs each task in a networkless container with cgroup v2 cutoffs, serialized local model proxying, and reconciled token accounting

This strand is the core runtime pipeline that executes one ready evaluation slot<sup>G12</sup> (`runSlot` in `scripts/magpie-eval/supervisor/slotRunner.ts`) from dispatch through hard host-clock deadline, descendant termination, upstream usage drain, and reconciled accounting, together with the relay's<sup>G10</sup> post-`[DONE]` EOF handoff protocol.

**The structural fact before the steps:** The worker container has no network (`network_mode: none`), no writable runtime mounts, no privileges (`cap_drop: ["ALL"]`, `no-new-privileges:true`), and no access to host Docker or Ollama sockets. Model traffic reaches local Ollama only through a loopback-to-Unix-socket bridge running as forwarder UID `10002:10002` and an authenticated host relay<sup>G10</sup>, keeping the relay socket inaccessible to the unprivileged worker running as UID `10001:10001`. Timeout termination cannot rely on cooperative process signals or in-container `pkill` because a detached child spawned by UID `10001` could keep modifying `/app` after the wrapper exits. Instead, the supervisor<sup>G14</sup> pauses worker startup on a launch FIFO until UID `10001` is attached to a root-owned cgroup v2 leaf (`magpie-worker`), cuts downstream delivery independently of upstream draining, and freezes then kills the entire cgroup before unfreezing `/app` for grading.

```mermaid
%%{init: {'state': {'rankSpacing': 35}}}%%
stateDiagram-v2
  [*] --> Preflight: acquireMachineLock + isolation + residency
  Preflight --> RelayAndGate: startRelay + FIFO gate + cgroup attach
  RelayAndGate --> Running: open gate FIFO and start monotonic deadline
  Running --> DeliveryCut: exit, deadlineNs expired, or AbortSignal
  DeliveryCut --> FrozenKilled: cgroup freeze (frozen 1) -> cgroup.kill
  FrozenKilled --> StopUnconfirmed: cgroup.procs non-empty or op fault
  FrozenKilled --> Draining: cgroup.procs empty -> unfreeze for grading
  Draining --> Reconciled: upstream drain (<= 600s) + meter.finish
  StopUnconfirmed --> Draining: workspace stays frozen, fault recorded
  Reconciled --> [*]: close relay, release machine lock
```

> _Downstream delivery (`cutDelivery`) ends before cgroup termination and upstream drain, so no late model tokens reach the worker while the relay<sup>G10</sup> still captures the server's final usage frame._
>
> **Diagram key**
>
> |                             |                                                                                                    |
> | --------------------------- | -------------------------------------------------------------------------------------------------- |
> | **residency<sup>G11</sup>** | Verification that Ollama has the pinned model loaded at `131072` active context.                   |
> | **FIFO**                    | Named pipe that pauses worker startup until UID `10001` is attached to its cgroup v2 leaf.         |
> | **deadlineNs**              | Absolute host monotonic nanosecond deadline for the slot's<sup>G12</sup> agent time ceiling.       |
> | **cgroup.procs**            | Linux cgroup v2 process list; must read empty while frozen before `/app` is unfrozen for grading.  |
> | **StopUnconfirmed**         | Fault state entered when cgroup teardown cannot prove all worker processes exited; blocks grading. |

### 6.1 The single-slot execution pipeline (`runSlot`)

#### Step 1. `acquireMachineLock` and `preflightSlot`

`runSlot()` validates the `Slot` contract and stdin bytes, then either serializes on the caller's `campaignLock` (`runSeriallyOnLock`) or acquires the machine-wide `O_CREAT | O_EXCL` lock (`acquireMachineLock`). Next, `preflightSlot()` calls `assertContainerIsolation()` (enforcing profile-allowlisted mounts for `inner` vs `harbor-main`, rejecting Docker sockets, host homes, `.git`, `hidden`/`reference`/`solution`, writable runtime mounts, capabilities, or image digest drift), verifies cgroup v2 writeability, and calls `ensureModelResidency()` via `createPinnedOllamaClient()` to confirm model residency<sup>G11</sup>: the exact pinned `inkling-2-mini-128k` digest and active `131072` context length in Ollama `/api/tags` and `/api/ps` (warming once outside timing or rewarming on lost residency, and failing closed on same-name digest drift). Without this step, a concurrent calibration or second slot<sup>G12</sup> would contend for Apple Silicon GPU memory and corrupt latency measurements.

#### Step 2. `startRelay` and the container-side `startLoopbackForwarder`

`_startSlotRelay()` starts the supervisor<sup>G14</sup>-owned HTTP relay<sup>G10</sup> (`scripts/magpie-eval/relay/relayServer.ts`) pinned to a preflight-resolved local IP (`getLocalUpstreamFromUrl()` in `scripts/magpie-eval/relay/upstream.ts` allows only IPv4 loopback/RFC1918 or IPv6 loopback/ULA addresses, rejecting public IPs, `0.0.0.0`, and link-local metadata, while `assertSafeRequestHeaders()` in `headers.ts` rejects disallowed `Host` and proxy/routing override headers and upstream fetches reject `3xx` redirects) and wired directly into the streaming meter (`createMeter(slot.arm)`) via `onRequestStart`, `onRequestBytes`, and `onRequestEnd`. The relay exposes only filtered `GET /api/tags` and serial `POST /v1/chat/completions` (`409` on concurrent chat requests, with bounded serialization for a single post-`[DONE]` follow-up turn as detailed in §6.5), enforces constant-time `X-Magpie-Relay-Token` validation when bound on TCP, rejects duplicate JSON keys at any nesting depth (`strictJson.ts`), validates the first chat completion request (ordinal 1) against `assertWire()`, and forwards exact original bytes. On the container side, the `10002:10002` loopback forwarder (`startLoopbackForwarder()` in `forwarder.ts`, launched by the Compose stack outside `runSlot()`) bridges `127.0.0.1:11434` to a fresh per-slot<sup>G12</sup> `0600`/`0660` Unix socket inaccessible to worker UID `10001`.

#### Step 3. `executeUnderDeadline` and gated UID `10001:10001` worker launch

`buildDispatchDeadline()` computes the absolute monotonic `deadlineNs` from contract start (`explicitDeadlineNs` for outer<sup>G7</sup> Harbor<sup>G4</sup> runs or `nowNs - preCallLagNs` for inner<sup>G5</sup> runs, where `preCallLagNs` is the elapsed time between caller dispatch `startNs` and `runSlot` entry so lock wait and preflight lag count against the slot's<sup>G12</sup> budget rather than extending it); if already expired or aborted, worker launch is skipped. Otherwise, `execInWorkerCgroup()` launches `docker exec -i -u 10001:10001` with `/usr/bin/env -i PATH=/usr/bin:/bin`, pauses the worker on a launch FIFO, attaches its PID to `magpie-worker` (matching container `NSpid` and UID `10001` on Colima hosts via `colima ssh -- sudo sh -s --`, or via `docker exec -u 0` on native Linux with delegated cgroups), releases the FIFO, and hands off via `exec /usr/bin/env -i <sterile-arm-env> <arm-argv>`. Every worker stdout JSONL line feeds `meter.event(line)`. Without the launch FIFO and `env -i`, a worker could fork an untracked descendant before cgroup attachment or inherit container variables such as `PYTHON_VERSION` or `HOSTNAME`.

#### Step 4. `_raceWorkerAgainstDeadline` and `cutDelivery`

The supervisor<sup>G14</sup> races `handle.exitPromise` against the host monotonic deadline timer and optional `AbortSignal`. On exit, timeout, or abort, `relay.cutDelivery()` and `meter.markDeliveryCut()` fire immediately: every downstream client socket is destroyed (and any pending post-`[DONE]` waiter receives `503 relay_cut` with a 500 ms socket flush grace before forced destroy) and the listening endpoint/Unix socket is revoked so no further bytes can reach the worker, while any in-flight upstream Ollama HTTP stream remains open for measurement. Elapsed milliseconds (`getElapsedMs`) are computed against `deadlineNs` without clamping overdue exits into an in-budget pass; if a timer callback fires late after `deadlineNs`, `timedOut` is still `true`.

#### Step 5. `stopWorkerCgroup` (cgroup v2 freeze, kill, and empty-procs verification)

`_stopAfterRace()` cancels or joins any in-flight launch continuation (`cancelLaunch`, `waitLaunchSettled`) so a racing startup cannot release its launch FIFO late, then calls `stopWorkerCgroup()`. The cgroup driver writes `1` to `cgroup.freeze`, polls `cgroup.events` until `frozen 1`, writes `1` to `cgroup.kill`, and verifies `cgroup.procs` is empty while frozen before writing `0` to `cgroup.freeze` so offline grading can inspect `/app`. Container PID 1 and the `10002:10002` forwarder sit outside `magpie-worker` and stay alive. If `cgroup.procs` remains non-empty or a launch continuation fails to join, `stopWorkerCgroup()` leaves the cgroup frozen and returns `false` (setting `stopConfirmed = false` so `meter.recordProcessExit()` records `stop_unconfirmed`). If a freeze, kill, or unfreeze subprocess command itself fails, `cgroup.ts` drains raw stderr and `dockerExec.ts` discards it, both throwing `SafeBoundaryFaultError` with typed fault codes (`stop_unconfirmed` for Colima freeze/kill/unfreeze, `process_error` for other subprocess failures) rather than leaking raw stderr text.

#### Step 6. `_drainRelayWithClock` and `meter.finish`

Only after cgroup shutdown settles does `_runSlotWithRelay()` call `relay.drain()` up to the 600 s cap (`DEFAULT_DRAIN_TIMEOUT_MS`), allowing the already-started upstream generation to deliver its terminal SSE usage frame to the meter. Once drained (or timed out with `drainFailed: true`), `meter.recordProcessExit()` and `meter.finish()` reconcile token usage, tool calls, and coverage, and only then does `runSlot()` close the relay<sup>G10</sup> and release the machine lock.

### 6.2 Cgroup v2 freeze and kill prevent any detached worker process from modifying `/app` after the deadline

Step 3 attaches UID `10001` before releasing the launch FIFO, so every descendant inherits membership in `magpie-worker`. Step 5 freezes the entire cgroup until `frozen 1`, kills all members via `cgroup.kill`, and requires empty `cgroup.procs` before unfreezing. Even a detached background writer (`sh -c 'sleep 1; echo late > file' &`) is frozen and terminated before grading runs; if verification fails, the workspace stays frozen and grading is refused.

### 6.3 Holding the machine lock until Ollama's in-flight response finishes prevents cross-slot GPU contention

Step 1 holds the exclusive `O_EXCL` lock across all campaign<sup>G2</sup> destinations on the host, and Step 6 does not release that lock until the upstream Ollama stream has finished draining (or been closed at the 600 s cap). A timed-out slot<sup>G12</sup> whose model is still generating on Apple Silicon therefore cannot overlap with the next slot's prompt evaluation.

### 6.4 Reconciling Ollama token usage when timeout socket cutoff causes `pi` to log a synthetic zero-token error (`meter/reconcile.ts`)

`scripts/magpie-eval/meter/` decodes SSE streams with streaming UTF-8 decoding across chunk boundaries and retains only the final authoritative upstream `usage` frame per request ordinal (including compaction calls), rejecting streams that end without `[DONE]`, carry malformed frames, return HTTP `>= 400`, or report relay<sup>G10</sup> transport errors. Tool calls are tracked per `(turn, id)` so legitimate ID reuse across turns is allowed while unmatched `tool_execution_start`/`tool_execution_end` events or cardinality mismatches flag `accounting_incomplete`.

#### The Problem

During an earlier live evaluation run (Campaign<sup>G2</sup> v2, quarantined outside Git), a `supervisor_timeout` slot<sup>G12</sup> uncovered a race between Step 4 (`cutDelivery`) and Step 5 (cgroup freeze): after `cutDelivery()` severed the downstream socket, `pi` observed the broken connection before cgroup freeze completed and emitted an assistant `message_end` with `stopReason: "error"` and `0/0` token usage. Meanwhile, the upstream Ollama request finished draining and reported authoritative non-zero `prompt_tokens` and `completion_tokens`. Strict alignment previously flagged that `0/0` record against the drained upstream frame as a token conflict (`accounting_incomplete`), invalidating a valid measured timeout.

#### The Solution

`scripts/magpie-eval/meter/piEvents.ts` tags each parsed `pi` `message_end` with whether it arrived after `markDeliveryCut()` (`afterDeliveryCut: true`), and `reconcile.ts` checks that flag during alignment. When an upstream request was interrupted by cutoff, finished draining with authoritative terminal usage, and aligns with a post-cut `error`/`aborted` `0/0` `pi` record, `_getReconciledPiUsage()` ignores the synthetic `0/0` record and trusts the authoritative drained upstream usage. Any pre-cut error, non-zero mismatch, or non-error `0/0` record still fails closed as a conflict.

**File: `scripts/magpie-eval/meter/reconcile.ts`**

```typescript {5-13}
function _getReconciledPiUsage(
  request: Readonly<RequestTracker>,
  alignedPi: PiUsageRecord | undefined,
): PiUsageRecord | undefined {
  if (
    _hasAuthoritativeFinalUsage(request) &&
    request.interrupted &&
    request.drained &&
    alignedPi !== undefined &&
    _isPostCutZeroErrorUsage(alignedPi)
  ) {
    return undefined;
  }
  return alignedPi;
}
```

Worked example contrasting the boundary cases for request ordinal 2 (upstream final SSE frame after `[DONE]`: `promptTokens: 3200`, `completionTokens: 410`):

| Case                                | `request.interrupted` / `drained` | Aligned `pi` `message_end`                                                 | `_getReconciledPiUsage` output     | Final accounting verdict                                               |
| ----------------------------------- | --------------------------------- | -------------------------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------- |
| Post-cut socket sever before freeze | `true` / `true`                   | `afterDeliveryCut: true`, `stopReason: "error"`, `input: 0, output: 0`     | `undefined` (use drained upstream) | `observed` (`3200` prompt, `410` output), `coverage: "complete"`       |
| Pre-cut error during active run     | `false` / `false`                 | `afterDeliveryCut: false`, `stopReason: "error"`, `input: 0, output: 0`    | `alignedPi` (`0/0` != `3200/410`)  | `hasConflict: true` -> `unknown (unobserved)`, `accounting_incomplete` |
| Post-cut partial non-zero mismatch  | `true` / `true`                   | `afterDeliveryCut: true`, `stopReason: "error"`, `input: 3200, output: 12` | `alignedPi` (`12` != `410`)        | `hasConflict: true` -> `unknown (unobserved)`, `accounting_incomplete` |

Trailing post-cut `0/0` `error`/`aborted` `message_end` records (when `pi` attempts a new turn after `deliveryCut` and immediately receives `503 relay_cut`) are tolerated by the same `_isPostCutZeroErrorUsage` guard in `_sumReconciledRequests()`, while any other trailing `pi` usage flags a conflict.

### 6.5 Letting one follow-up model turn wait for Ollama to close the previous stream after `[DONE]` without allowing concurrent turns (`relay/chatStream/`)

This subsection explains the post-`[DONE]` relay<sup>G10</sup> handoff hardening in `scripts/magpie-eval/relay/chatStream/`, which splits chat forwarding across five focused modules (`chatStream.ts`, `createDoneSentinelTracker.ts`, `downstreamWriteHelpers.ts`, `bindDownstreamLifecycle.ts`, and `serialChatSlotHelpers.ts`).

#### The Problem

During the live integration run (`campaign-integration-97ee011`, `run-8b3b0d0a75ca` on `97ee011`, quarantined outside Git), row 20 (`outer-r1-02-log-summary-date-ranges`, `bare-pi`) halted with `accounting_incomplete` and `pair_incomplete`. When the OpenAI Node SDK (`openai@7.59.0`) read the terminal SSE `data: [DONE]` event, it closed its downstream HTTP response socket immediately and sent the next turn's `POST /v1/chat/completions` before Ollama closed the upstream TCP connection. Because the relay<sup>G10</sup> still held the previous turn's serial turn lock until upstream EOF, that benign post-`[DONE]` close could be classified as an interrupted stream and the sequential follow-up request could be rejected with `409 parallel_generation_denied`.

#### The Solution

The relay<sup>G10</sup> now tracks terminal `[DONE]` delivery with backpressure confirmation and allows at most one sequential follow-up turn to wait briefly for the finishing upstream EOF:

- **Protocol-exact sentinel detection (`createDoneSentinelTracker.ts`):** Scans decoded UTF-8 chunks in O(1) memory with a 64-character line cap, matching OpenAI 7.59.0 `SSEDecoder` rules: stripping at most one leading UTF-8 BOM per line, handling LF, bare CR, and split CRLF boundaries, ignoring comment lines (`:`), and firing only when a blank line closes an event whose sole `data:` payload equals the exact un-trimmed string `[DONE]`.
- **Flush-confirmed delivery and EOF error preservation (`downstreamWriteHelpers.ts`, `bindDownstreamLifecycle.ts`):** `writeDownstreamChunk()` marks `chat.doneSentinelDelivered = true` only after the chunk's `response.write` callback confirms success (or after `drain` when backpressured), never on raw chunk arrival. It tracks `pendingWrites` and `pendingPostSentinelWrites` so `awaitDownstreamEnd()` waits up to `min(drainTimeoutMs, 5_000) ms` for downstream `finish` and all write callbacks (including post-sentinel writes), preserving explicit write errors and classifying premature socket destruction with unconfirmed writes as a downstream error at EOF. Once `doneSentinelDelivered` is true, a normal client close before upstream EOF detaches downstream without setting `interrupted: true`.
- **Single bounded post-`[DONE]` waiter (`serialChatSlotHelpers.ts`):** `claimSerialChatSlot()` admits a follow-up request to wait on `active.onSettledWake` only when `active.doneSentinelDelivered === true`, no other waiter is queued, and `deliveryCut`/`closed` are false. The wait is capped at `min(drainTimeoutMs, 5_000) ms`; when `cutDelivery()` fires during the wait, `relayServer.ts` invokes the waiter's `onCut` hook, sending `503 relay_cut` with a 500 ms socket flush grace before forced close.

```mermaid
%%{init: {'layout': 'elk'}}%%
stateDiagram-v2
  [*] --> Idle
  Idle --> Streaming: first POST claims<br/>serial turn lock
  Streaming --> Streaming: concurrent POST<br/>gets 409
  Streaming --> PostDoneAwaitingEof: write callback or drain<br/>confirms [DONE] flushed
  PostDoneAwaitingEof --> WaitingFollowUp: one follow-up POST<br/>registers onSettledWake
  WaitingFollowUp --> WaitingFollowUp: second concurrent POST<br/>gets 409
  PostDoneAwaitingEof --> Idle: upstream EOF settles<br/>turn and releases lock
  WaitingFollowUp --> Streaming: upstream EOF wakes<br/>waiter (<= 5s) to claim lock
  Streaming --> Cut: cutDelivery severs<br/>downstream socket
  WaitingFollowUp --> Cut: cutDelivery sends<br/>503 relay_cut
  Cut --> [*]
```

> _A follow-up request can queue only after the active turn's `[DONE]` marker is confirmed flushed to the client, and at most one waiter may hold `onSettledWake` while waiting for upstream EOF._
>
> **Diagram key**
>
> |                   |                                                                                                                           |
> | ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
> | **[DONE]**        | Terminal Server-Sent Events `data: [DONE]` marker closing an Ollama chat completion stream.                               |
> | **onSettledWake** | Single removable wake callback on `ActiveChatState` invoked when the active turn finishes upstream EOF.                   |
> | **cutDelivery**   | Supervisor<sup>G14</sup> cutoff that severs active downstream sockets and sends `503 relay_cut` to any waiting follow-up. |

**File: `scripts/magpie-eval/relay/chatStream/serialChatSlotHelpers.ts`**

```typescript {13-35}
export async function claimSerialChatSlot(
  state: RelayState,
  response: RelayWritableResponse,
): Promise<boolean> {
  if (
    state.pendingPostDoneWaiter === undefined &&
    !state.chatClaimed &&
    state.activeChat === undefined
  ) {
    state.chatClaimed = true;
    return true;
  }
  const active = state.activeChat;
  if (
    state.pendingPostDoneWaiter !== undefined ||
    active === undefined ||
    !active.doneSentinelDelivered ||
    state.deliveryCut ||
    state.closed
  ) {
    sendJsonError(response, 409, "parallel_generation_denied");
    return false;
  }
  await _awaitFinishingChat(state, active, response);
  if (state.deliveryCut || state.closed) {
    sendJsonError(response, 503, "relay_cut");
    return false;
  }
  if (response.destroyed) {
    return false;
  }
  if (state.chatClaimed || state.activeChat !== undefined) {
    sendJsonError(response, 409, "parallel_generation_denied");
    return false;
  }
  state.chatClaimed = true;
  return true;
}
```

Worked example contrasting four concurrent or follow-up `POST /v1/chat/completions` arrivals while Turn 1 is still open upstream:

| Incoming request                                           | Turn 1 `doneSentinelDelivered` | `pendingPostDoneWaiter` | Relay outcome                                                                                 |
| ---------------------------------------------------------- | ------------------------------ | ----------------------- | --------------------------------------------------------------------------------------------- |
| Turn 2 arrives mid-stream before `[DONE]` flushes          | `false`                        | `undefined`             | Immediate `409 parallel_generation_denied`                                                    |
| Turn 2 arrives after `[DONE]` flushed, before upstream EOF | `true`                         | `undefined`             | Waits on `onSettledWake` (<= 5 s); claims the turn lock cleanly once Turn 1 hits upstream EOF |
| Turn 3 arrives while Turn 2 is already waiting             | `true`                         | Turn 2                  | Immediate `409 parallel_generation_denied` (strictly single waiter)                           |
| `cutDelivery()` fires while Turn 2 is waiting              | `true`                         | Turn 2                  | Turn 2 receives `503 relay_cut` (socket flushed <= 500 ms) and returns `false`                |

## 7. Offline staging, prompt-overhead calibration, and inner and outer task runners feed concrete workloads to the supervisor

This strand attaches concrete workloads and verifiers to the single-slot<sup>G12</sup> supervisor<sup>G14</sup> (§6) in gate order: offline `L1` asset staging and private caching (§7.1), `L2` 8-step prompt-overhead calibration (§7.2), `L3`/`L4` inner<sup>G5</sup> `smevals` grading with confirmed cleanup (§7.3), and `L3`/`L4` outer<sup>G7</sup> Harbor<sup>G4</sup> 0.30.0 trials (§7.4).

### 7.1 Online asset preparation stays in `prepare.sh` while offline L1 staging verifies and caches dependencies (`stage/`, `prepare.sh`)

Before calibration or any scored slot<sup>G12</sup> can run, `L1` staging verifies every offline dependency and populates an immutable sibling cache outside the retained campaign<sup>G2</sup> archive. Online asset acquisition is isolated strictly in `evals/magpie/runtime/prepare.sh`, which materializes pinned Terminal-Bench<sup>G15</sup> 2.1 tasks (`--export`), Linux Node `26.15.0` plus bundled `libatomic.so.1` with `$ORIGIN` ELF RUNPATH, a minimal read-only `workspace.tar.gz` (only `packages/core`, `birds/magpie-legacy`, `scripts/magpie-eval/barePi/{main,barePi}.ts`, `scripts/magpie-eval/relay/{forwarder,headers}.ts`, root `package.json`, and `node_modules`, excluding all eval drivers, graders, fixtures, and tests), inner<sup>G5</sup>/supervisor<sup>G14</sup> Docker image tarballs, pruned offline `uv` tool caches (`smevals@0.2.0`, `harbor@0.30.0`), and grading-only verifier assets (per-distro `apt` `curl` repos for Bookworm, Ubuntu Noble, and Debian Trixie, `uv 0.9.5`, standalone Python `3.13`, and offline wheels).

`stageInputs()` (`scripts/magpie-eval/stage/stage.ts`) never accesses the network. It validates an unoccupied `--out` destination under a reservation lock, checks Docker platform and every staged file/image digest against `evals/magpie/runtime/stage.v1.json`, verifies Harbor<sup>G4</sup> task content hashes via `evals/magpie/outer/verify_task.py`, and executes all `L1` controls: inner<sup>G5</sup> and outer<sup>G7</sup> positive controls (reference fixes pass grading) and negative controls (unmodified buggy tasks fail grading), `test_magpie_harbor.py`, live UID-10001 isolation/env/relay<sup>G10</sup>-denial checks across all four scored image/mount profiles (`l1Controls.ts`), and a forced-timeout detached-writer Harbor control verifying zero late writes after cgroup kill. Before writing `campaign.json` (`gates.L1 = "passed"`), `stageInputs()` copies and extracts verified assets into a private `0700` sibling directory (`.<basename>.magpie-runtime/staged/`), inspecting tar entries against path traversal and unsafe symlinks and recording full `extractedTrees` SHA-256 digests in `cache-manifest.json`. Neither `$CAMPAIGN` nor `cache-manifest.json` stores the host `--inputs` path; `smoke` and `run` verify `cache-manifest.json` at preflight and clone `uv-tools` caches into disposable per-slot<sup>G12</sup> scratch so `uvx` never mutates the immutable sibling cache.

### 7.2 Eight-step calibration measures each Milestone 1 Magpie layer's token overhead in one shared directory before running gate L2 isolation checks (`calibration/`)

Once `L1` staging passes, `L2` calibration (`evals/magpie/calibration.v1.json` and `scripts/magpie-eval/calibration/`) measures the exact UTF-8 byte and first-request server token cost of each M1<sup>G6</sup> layer without altering scored wrappers. Eight cumulative probe steps run serially with a fixed 14-byte neutral prompt (`Reply with OK.`): `0: bare`, `1: branding`, `2: theme`, `3: model-lock`, `4: dir-guard`, `5: loop-guard`, `6: vcc`, and `7: addendum`.

All eight steps plus a ninth separate unmodified `magpie-legacy` equivalence probe execute inside one shared temporary series root (wiping `home` and `app` fresh before each step) rather than eight distinct `mkdtemp` paths. Sharing one root ensures every probe receives byte-identical `cwd` and `PI_PACKAGE_DIR` strings inside `pi`'s `<docs>` and `<cwd>` system-prompt sections, eliminating spurious BPE token count drift from random temp-directory suffixes. `reconcileCalibrationSeries()` computes signed byte and server-token deltas between adjacent steps (permitting negative tokenizer-merge deltas and flagging order-dependent `section_interaction` or `zero_byte_token_shift` events), asserts that the delta sum equals `step 7 - step 0`, checks step 0 against `goldens/bare-pi.v1.json`, and checks step 7 against both `goldens/magpie-legacy.v1.json` and the separate unmodified `magpie-legacy` probe.

Before persisting `resources.json` and promoting `gates.L2 = "passed"`, `calibrate()` holds the same machine-wide lock as scored runs, rejects recalibration if any scored reservation, persisted attempt, or non-pending `L3`-`L5` gate exists (`assertCampaignNotPopulatedForCalibration`), runs `runLiveL2Controls()` (decomposed into `calibration/l2ControlProcess/{l2ControlProcess.ts,controlProcessVerifyHelpers.ts}`, which attaches `observe.mjs` to prove zero blocked outbound traffic, spawns detached control children and confirms POSIX process-group exit via `ensureProcessGroupExited()`, executes real disposable edit/tool calls on both arms<sup>G1</sup>, and exercises `vcc_recall` (the virtual context compactor's<sup>G17</sup> history-recall tool) against an on-disk legacy session), and asserts post-probe `/api/ps` residency<sup>G11</sup> with exact pinned model digest and `131072` active context. In the final verified live run (Campaign<sup>G2</sup> v4, `run-0d62c900adbb` on `050c51f61c1f4691581c0c4d7687f2be58fe4de6`), M1<sup>G6</sup> added exactly `+2895` bytes and `+951` initial server tokens (`+889` from `vcc`, `+62` from `SYSTEM.md` addendum, and `0` from branding, theme, model-lock, dir-guard, and loop-guard), matching every one of the 11 scored pairs<sup>G8</sup>.

### 7.3 Inner `smevals` tasks enforce single-file edits, grade offline in fresh containers, and confirm process-group and staging cleanup (`innerGrade/`, `inner/`)

Inner<sup>G5</sup>-tier repair tasks are driven and graded offline by the smevals<sup>G13</sup> runner (`uvx --offline smevals@0.2.0 run`), coordinated by `scripts/magpie-eval/inner/inner.ts` and `scripts/magpie-eval/inner/smevalsCli/{smevalsCli.ts,nativeProcessRunnerHelpers.ts}` so agent workspaces never see hidden tests or reference fixes. No-argument executable runners (`evals/magpie/inner/runners/{bare-pi,magpie-legacy}.mjs`) validate `SMEVALS_MODEL`, `SMEVALS_TASK`, `SMEVALS_PROMPT`, `SMEVALS_TASK_FIXTURE`, and canonical `SMEVALS_RUN_DIR`, then signal the parent over a private per-slot<sup>G12</sup> `0600` Unix control socket. The parent runs `stagePublicFixture()`, `runSlot()`, and `snapshotFixture()` in parent memory so runner environments and container boundaries never overlap.

`snapshotFixture()` confirms `stopSlot()` before inspecting `/app` without following symlinks (`lstat` and `O_NOFOLLOW`), comparing every path and POSIX mode against `fixtures.v1.json`. It rejects path escapes, symlinks, special files, hard links (`nlink > 1` or duplicate `(dev, ino)`), added/removed files, mode changes (even on the editable file), edits to non-editable files, and unreadable/unsearchable `EACCES`/`EPERM` directories, recording a clean `scope_violation` instead of throwing. Validated regular bytes of the sole editable file are saved non-executably (`0600`) under `<runDir>/.magpie-snapshot/`.

`gradeFixture()` (invoked by `evals/magpie/inner/graders/check.mjs`) delegates container execution to the decomposed `scripts/magpie-eval/innerGrade/dockerGrader/` package (`dockerGrader.ts`, `boundedUtf8StreamHelpers.ts`, `createGradingStageRoot.ts`, `gradingResourceTrackingHelpers.ts`). It reconstructs a fresh workspace from the verified public fixture plus the validated submission bytes and injects `evals/magpie/inner/hidden/<id>.test.mjs` only inside a fresh read-only, `--network none`, `--cap-drop ALL`, `no-new-privileges:true`, UID `10001` grading container under one 60 s ceiling. Four hardening guarantees close grading-cleanup and stream-boundary edge cases:

- **Bounded UTF-8 stream capture with EOF finalization (`boundedUtf8StreamHelpers.ts`):** Caps stdout and stderr to `1 MiB` on complete Unicode code-point boundaries, buffering any trailing 1-3 byte incomplete UTF-8 prefix across chunks. At child EOF, `finalizeBoundedStream()` decodes any leftover trailing prefix as `U+FFFD` if it fits within the cap or sets `truncated = true` when it would overflow, so incomplete output is never silently dropped.
- **Canonical non-symlink staging mount roots (`createGradingStageRoot.ts`, `supervisor/dockerEnv/dockerMountTempRootHelpers.ts`):** The parent resolves one canonical bind-mountable root (`~/.cache/avandar-magpie-docker-tmp` on macOS via `os.userInfo().homedir` so sterile `HOME` overrides stay under Colima-mounted `$HOME`, or `os.tmpdir()` on Linux) and exports it via `MAGPIE_INNER_GRADER_STAGING_ROOT`, rejecting any symlink or non-directory at the dedicated macOS cache leaf, enforcing `0700` when the dedicated macOS cache root is selected, preserving permissions on unrelated shared temp parents, and requiring strict direct-child containment.
- **Parent-owned container and staging tracking (`gradingResourceTrackingHelpers.ts`):** `dockerGrader.ts` runs the `docker` CLI inside the caller's process group (`detached: false`), appends each host staging directory to `MAGPIE_INNER_GRADER_STAGING_DIRS_FILE` upon creation and each container name to `MAGPIE_INNER_GRADER_CONTAINERS_FILE` before launch, and awaits `removeAndConfirmDockerContainer()` (`docker rm -f` followed by `docker inspect` absence) on timeout or abort before resolving.
- **Confirmed native process-group and resource reaping (`nativeProcessRunnerHelpers.ts`, `shared/processGroupUtils/processGroupUtils.ts`):** `spawnNativeProcess()` spawns `uvx` in its own detached POSIX process group and confirms on exit or error that (1) the entire process group reports `ESRCH` via `ensureProcessGroupExited()` (using referenced poll timers and a reserved post-`SIGKILL` confirmation window so `SIGTERM` grace never starves `SIGKILL` verification), (2) every container in `MAGPIE_INNER_GRADER_CONTAINERS_FILE` is removed, and (3) every staging dir in `MAGPIE_INNER_GRADER_STAGING_DIRS_FILE` is removed only after container removal succeeds. `spawnNativeProcess()` tags confirmed-cleanup spawn errors (such as `ENOENT` or synchronous `E2BIG`) in `CONFIRMED_CLEANUP_PRIMARY_ERRORS`, and `runTrackedNativeProcess()` checks that set so primary launch failures reject cleanly while teardown resolves and releases ownership and the lock, whereas unconfirmed cleanup rejects teardown and keeps durable ownership and the lock held.

Exact `node --test` TAP counts are checked against each fixture's public + hidden totals: a hanging submission is classified as a measured loss (`complete: true`, `reward: 0`, `verifierStatus: "timeout"`), whereas a missing snapshot, broken image, cleanup failure, or partial test collection is classified as `complete: false` (`outcome: "incomplete"`, unscored). If `smevals run` crashes before writing `grades/default/grade.yaml` while `run.yaml` and `.magpie-snapshot/snapshot.json` remain intact, `recoverMissingInnerGrade()` invokes native `smevals grade` once without `--regrade`.

### 7.4 Outer Harbor 0.30.0 trials bridge model traffic through sidecars and reconcile pytest stdout against CTRF JSON (`outer/`)

Outer<sup>G7</sup>-tier Terminal-Bench<sup>G15</sup> 2.1 tasks bridge `uvx --offline harbor@0.30.0 run` (`scripts/magpie-eval/outer/outer.ts`) to the host supervisor<sup>G14</sup> via `evals/magpie/outer/magpie_harbor.py` (`MagpieAgent` subclassing `BaseAgent`) and pinned `job.yaml` / `compose.yaml`:

- **Three-container sidecar layout (`compose.yaml`):** `main` runs the digest-pinned task image with `network_mode: none`, read-only `/opt/m2/workspace` and `/opt/m2/bin`, and `0700` tmpfs `/run/m2/home` owned by `10001:10001` (preserving the task image's default user so Harbor's<sup>G4</sup> `Verifier.verify()` runs unmodified). A `loopback` sidecar (`network_mode: "service:main"`, `user: "10002:10002"`, `read_only: true`, `cap_drop: ["ALL"]`) binds `main`'s `127.0.0.1:11434` to an in-VM Docker volume socket `/run/m2/relay/slot.sock`, and a `forwarder` sidecar (`10002:10002`, `extra_hosts: ["host.docker.internal:host-gateway"]`) checks `assertSafeRequestHeaders()` and forwards requests with `X-Magpie-Relay-Token` to the host TCP relay<sup>G10</sup> without ever exposing the token to `main`.
- **`/app` provisioning and shielded cancel (`magpie_harbor.py`):** In the first live run (Campaign<sup>G2</sup> v1, quarantined outside Git), all 6 outer<sup>G7</sup> rows failed because `/app` inside Terminal-Bench<sup>G15</sup> images was owned by `root` (`0755`), blocking UID `10001` from creating output files. `MagpieAgent.setup()` now runs non-recursive `chown 10001:10001 /app && chmod 0755 /app` (preserving input files and modes), and the host supervisor<sup>G14</sup> verifies writability via a disposable UID-10001 write-and-remove check before dispatch. `MagpieAgent.run()` verifies Harbor's<sup>G4</sup> canary<sup>G3</sup>-stripped instruction SHA-256 (after Harbor removes Terminal-Bench's leading anti-contamination canary comment) while the supervisor feeds raw `instruction.md` bytes, permits offline verifier replay (`evals/magpie/outer/replay.py`, which installs per-distro local `apt` `curl`, `curl-shim`, `uv 0.9.5`, Python `3.13`, and wheels only when `--stop-confirmed`) strictly on confirmed cgroup stop, and wraps `asyncio.CancelledError` in `asyncio.shield()` to cancel the slot<sup>G12</sup> and raise `MagpieStopUnconfirmedError` (mapped to `should_grade: false` in `job.yaml`'s `override_error_policy`) if shutdown is unconfirmed.
- **Process-group teardown (`harborProcess.ts`, `outer.ts`):** `spawnHarborProcess()` launches `uvx` in a detached POSIX process group, discards unbounded stdout/stderr, propagates `AbortSignal` (`SIGTERM` -> `SIGKILL`) to the full process group, and shares one single-flight idempotent teardown sequence between `runOuter`'s `finally` and campaign<sup>G2</sup> signal handling so Compose projects (labelled `dev.avandar.magpie.outer_slot`) and creator processes are confirmed gone before releasing the machine lock.

After Harbor<sup>G4</sup> writes `result.json`, `scripts/magpie-eval/outer/verifierParse.ts` reconciles test counts across Common Test Report Format JSON (CTRF, `ctrf.json`) and pytest stdout without being fooled by bootstrap log noise or multiple pytest invocations in a verifier script.

**File: `scripts/magpie-eval/outer/verifierParse.ts`**

```typescript {12-26}
export function reconcileVerifierSources(
  options: Readonly<{ ctrfJson?: string; stdoutText?: string }>,
): { counts?: VerifierTestCounts; conflict: boolean } {
  const ctrf = _parseCtrfSummary(options.ctrfJson);
  if (ctrf.malformed) {
    return { conflict: true };
  }
  const pytest = _parseFinalPytestSession(options.stdoutText ?? "");
  if (pytest.conflict) {
    return { conflict: true };
  }
  if (ctrf.counts !== undefined && pytest.counts !== undefined) {
    return _verifierCountsAgree(ctrf.counts, pytest.counts)
      ? { counts: ctrf.counts, conflict: false }
      : { conflict: true };
  }
  if (ctrf.counts !== undefined) {
    if (
      pytest.hasPriorSession ||
      (pytest.expectedSelected !== undefined &&
        ctrf.counts.collected !== pytest.expectedSelected)
    ) {
      return { conflict: true };
    }
    return { counts: ctrf.counts, conflict: false };
  }
  ...
}
```

Worked example of `reconcileVerifierSources()`:

| Input `stdoutText`                                                                          | Input `ctrfJson`                 | `_parseFinalPytestSession`                      | Verdict                                                                                      |
| ------------------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `=== test session starts ===\ncollected 3 items\n=== 3 passed in 0.4s ===`                  | `tests: 3, passed: 3, failed: 0` | `counts: {3, 3, 0}`, `hasPriorSession: false`   | Accepted (`{3, 3, 0}`); matches `reward: 1`                                                  |
| `=== test session starts ===\ncollected 3 items` (no terminal `=== ... ===` summary banner) | `tests: 3, passed: 2, failed: 1` | `expectedSelected: 3`, `hasPriorSession: false` | Accepted (`{3, 2, 1}`); single-session CTRF matches `collected - deselected`                 |
| Prior `=== 1 passed in 0.1s ===` followed by `collected 3 items` with no summary banner     | `tests: 3, passed: 3, failed: 0` | `expectedSelected: 3`, `hasPriorSession: true`  | Conflict (`undefined` -> `grader_failed`); earlier session could have overwritten CTRF       |
| `collected 3 items / 1 deselected / 2 selected\n=== 2 passed in 0.2s ===`                   | `tests: 3, passed: 3, failed: 0` | `counts: {2, 2, 0}`                             | Conflict (`undefined` -> `grader_failed`); CTRF disagrees with anchored final pytest session |

## 8. Campaigns recover from crashes via serialized slot reservations and replay deterministic summaries offline

This strand ties all five verification gates<sup>G16</sup> (`L1` through `L5`) together with crash-safe recovery, serialized teardown and summary persistence inside the machine lock, offline deterministic summary generation verified on Campaign<sup>G2</sup> v4, and a scriptable operator CLI.

### 8.1 Sequential `L1`-`L5` verification gates serialize slot reservations, resource ownership, and shutdown summaries inside the machine lock (`campaign/`)

A campaign<sup>G2</sup> moves strictly forward through five gates (`L1` stage, `L2` calibrate, `L3` smoke, `L4` run, `L5` report). `scripts/magpie-eval/campaign/` separates retained sanitized evidence in `$CAMPAIGN` from operational recovery state in `.<basename>.magpie-runtime/pair-markers.json`, decomposed into `recovery.ts`, `pairExecution.ts`, `campaignFinalize.ts`, `campaignTeardown.ts`, `campaignState/{campaignState.ts,evidencePersistenceHelpers.ts}`, `innerSlot/{innerSlot.ts,innerNativeOwnershipHelpers.ts}`, and `slotDispatch/{slotDispatch.ts,slotSetupHelpers.ts,runInnerNativeReport.ts}`.

```mermaid
%%{init: {'state': {'rankSpacing': 35}}}%%
stateDiagram-v2
  [*] --> Uninitialized
  Uninitialized --> L1Passed: stage verifies offline<br/>assets, sibling cache,<br/>and L1 controls on<br/>unoccupied --out
  L1Passed --> L2Passed: calibrate passes 8 steps,<br/>legacy equivalence,<br/>L2 controls, and<br/>131072 context
  L2Passed --> L3Passed: smoke validates inner<br/>pair 1 before outer<br/>pair 2 with Harbor<br/>verifier execution
  L3Passed --> L4Passed: run confirms 11 valid<br/>pairs (8 inner, 3 outer,<br/>0 missing slots)
  L4Passed --> L5Passed: report replays offline<br/>with unchanged pins and<br/>byte-identical summary.json
  L5Passed --> [*]
```

> _Each verification gate<sup>G16</sup> advances only after its full precondition set passes; once scored reservations or attempts exist, `calibrate` refuses to overwrite `L2` provenance, and `report` promotes `L5` only after offline replay matches retained `summary.json` bytes._
>
> **Diagram key**
>
> |                         |                                                                                                                             |
> | ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
> | **L1Passed-L5Passed**   | Sequential verification gate<sup>G16</sup> states (`L1` stage, `L2` calibrate, `L3` smoke, `L4` run, `L5` report).          |
> | **--out**               | Operator CLI flag naming the private campaign<sup>G2</sup> archive directory (`$CAMPAIGN`).                                 |
> | **Harbor<sup>G4</sup>** | Offline runner that executes and grades the three outer<sup>G7</sup>-tier Terminal-Bench<sup>G15</sup> 2.1 container tasks. |
> | **summary.json**        | Deterministic offline report reduced from `campaign.json`, `resources.json`, and `attempts.jsonl`.                          |

Within `L3` and `L4`, each scheduled pair<sup>G8</sup> follows a separate append-only reservation and attempt-group lifecycle so crashes never drop attempt history or replay already-valid pairs:

```mermaid
%%{init: {'state': {'nodeSpacing': 90, 'rankSpacing': 70}}}%%
stateDiagram-v2
  [*] --> Pending: scheduled pair (AB or BA)
  Pending --> Reserved: write slotReservations +<br/>ownershipRecords<br/>in pair-markers.json
  Reserved --> ValidRow: complete measured<br/>pass, loss, guard<br/>abort, or timeout
  Reserved --> FaultRow: infra fault, crash,<br/>or teardownUncertain
  ValidRow --> PairCommitted: both arms valid<br/>and pair-consistent<br/>(never replayed)
  ValidRow --> GroupInvalidated: peer arm faults<br/>or pair check fails
  FaultRow --> GroupInvalidated: retain row in<br/>attempts.jsonl and<br/>halt immediately
  GroupInvalidated --> Reserved: after repair, rerun<br/>both arms under<br/>attemptGroup + 1
  PairCommitted --> [*]
```

> _Valid completed pairs<sup>G8</sup> (including valid losses and timeouts) are never replayed, while faulted or interrupted rows stay append-only in `attempts.jsonl` and force a clean retry of both arms<sup>G1</sup> in a new `attemptGroup`._
>
> **Diagram key**
>
> |                       |                                                                                                                                                      |
> | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
> | **slotReservations**  | Pre-dispatch array in `pair-markers.json` claiming `(pairId, attemptGroup, arm, actualOrder)` before launch.                                         |
> | **ownershipRecords**  | Pre-start array in `pair-markers.json` naming active scratch, Compose, or native process resources so crash recovery cleans only owned state.        |
> | **teardownUncertain** | Fail-closed flag persisted on an ownership record when container or process shutdown cannot be confirmed; blocks future dispatch and keeps the lock. |
> | **attemptGroup**      | Monotonic per-pair<sup>G8</sup> attempt counter incremented when an invalidated pair is rerun after fault repair.                                    |

Before dispatching any model or native container, `prepareAndReserveSlot()` (`slotSetupHelpers.ts`) verifies lock ownership, races read-only model residency<sup>G11</sup> lookups against the campaign<sup>G2</sup> `AbortSignal` (`_awaitResidencyOrAbort`), passes the campaign `AbortSignal` into `warmModel(signal)` (combined with the 60 s timeout via `AbortSignal.any` in `shared/ollamaClient.ts`) while registering any admitted warm-up inside `runWhileLockHeld()` so teardown waits for warm-up settlement before releasing the lock, allocates tracked scratch, and writes durable `slotReservations` (`pairId`, `attemptGroup`, `arm`, `actualOrder`, `reservedAtUtc`) and pre-start `ownershipRecords` entries into `pair-markers.json`. During slot<sup>G12</sup> setup, `prepareScratchSubdirsAndCache()` drains all concurrent scratch-subdir creations and `uv-tools` cache clones via `Promise.allSettled` inside `runWhileLockHeld()` before propagating a failure so a sibling clone cannot recreate deleted scratch after cleanup. For inner<sup>G5</sup> slots, both `innerNativeOwnershipHelpers.ts` (for `smevals run`) and `runInnerNativeReport.ts` (for native `smevals report`) persist durable `native_process` ownership before spawning the child and settle ownership and attempt fault codes (`stop_unconfirmed` / `grader_failed`) from the confirmed cleanup outcome independently of Compose teardown.

Three serialization invariants in `evidencePersistenceHelpers.ts`, `campaignTeardown.ts`, and `campaignFinalize.ts` prevent out-of-order writes during crashes or `SIGINT`/`SIGTERM`/`SIGHUP` interruption:

- **Serialized `pair-markers.json` queue (`persistPairMarkers`):** Every marker update chains onto `state.pairMarkersWriteQueue` and builds its snapshot from live mutated `ExecutionState` at write time (skipping once `lockReleased` is true), so a delayed earlier write can never regress a faulted reservation or drop `invalidGroups`.
- **Tracked ordinary writes (`saveOrdinaryEvidence`, `drainInFlightEvidenceWrites`):** All ordinary evidence writes (`attempts.jsonl`, smoke/partial/final `summary.json`, and L3/L4 `campaign.json` promotions) refuse admission once interruption starts (`isExecutionInterrupted`) and register admitted writes in `state.inFlightEvidenceWrites` until settlement.
- **Lock-bounded signal summary publication (`runActiveTeardownsAndRelease`, `_finalizeCampaignPhase`):** On signal interruption, `campaignTeardown.ts` drains all active teardowns (including `runWhileLockHeld` setup/warm-up barriers), marks any unconfirmed ownership records `cleanup_failed` (`stop_unconfirmed`) while retaining the machine lock, awaits `drainInFlightEvidenceWrites()`, and publishes and caches `state.signalSettledSummary` strictly before releasing the machine lock. `_finalizeCampaignPhase()` awaits `signalCleanupPromise` and returns `signalSettledSummary` directly without ever writing evidence after lock release, protecting any newly started campaign<sup>G2</sup> process that acquires the lock immediately afterward.

On the next run, `inspectAndRecoverCampaign()` checks the machine lock without auto-deleting stale locks, validates all arm<sup>G1</sup> manifests, `schedule.v1.json`, `calibration.v1.json`, `sourceHashes`, `cleanInputHashes` (the SHA-256 pins of committed manifests, wire goldens<sup>G18</sup>, fixtures, schedule, evidence schema, and evaluation tooling), and persisted `resources.json` (`verifyPersistedCalibration`), fails closed if any `teardownUncertain` record remains, settles any unfinished `slotReservation` into an append-only `"interrupted"` fault row in `attempts.jsonl`, and validates the global contiguous 1-based `actualOrder` history (`validateAttemptChronology`). During `smoke` (`L3`), `_assertInnerSmokeValidated()` recomputes `buildReport()` after Pair<sup>G8</sup> 1 (`inclusive-date-filter`) before permitting Pair 2 (`constraints-scheduling`), and promotes `L3 = "passed"` only when Pair 2 carries actual Harbor<sup>G4</sup> verifier execution (`collected > 0`, numeric reward, native trial ID). `run` (`L4`) promotes `L4 = "passed"` only after confirming 11 valid pairs (8 inner<sup>G5</sup>, 3 outer<sup>G7</sup>, 0 missing slots<sup>G12</sup>).

### 8.2 Offline reporting validates pair chronology and computes deterministic task-clustered bootstrap intervals (`report/`)

`buildReport()` (`scripts/magpie-eval/report/report.ts`) operates 100% offline from `campaign.json`, `resources.json`, and `attempts.jsonl`. It enforces unique calibrated arm<sup>G1</sup> `configId` pins (each arm's configuration SHA-256 recorded in `resources.json`), contiguous global `actualOrder` chronology (rejecting interleaved pairs<sup>G8</sup>, out-of-order retries, post-completion retries, or skipped smoke pairs), and strict pair matching on `pairId`, `attemptGroup`, task digest, `fixtureOrInstructionHash`, `verifierHash`, `taskBytes`, and canonical `pairOrder`. Duplicate valid attempt groups for one pair are rejected rather than selecting best-of.

`evaluateAttemptOutcome()` recomputes `timedPass` from first principles (`exitCode === 0`, `signal === null`, `terminalReason === "normal_stop"`, neither timeout flag, `elapsedMs <= agentSeconds * 1000`, `coverage === "complete"`, and `reward === 1`), keeping measured losses, guard aborts, and timeouts in the denominator and reporting verifier passes after timeout separately under `successAfterTimeout`. Efficiency metrics (wall ms, requested tool calls, and output tokens: arm<sup>G1</sup> means, `B - A` signed deltas, magnitudes, and relative percentage change vs nonzero A mean) are computed strictly on jointly solved pairs<sup>G8</sup>.

For descriptive uncertainty [1], `scripts/magpie-eval/report/bootstrapDraws.ts` and `bootstrapStats.ts` run a deterministic task-clustered bootstrap: `xorshift32` [2] resets to seed `20261218` independently per tier (`inner`, then `outer`), executes `10000` draws sampling `K` task IDs with replacement in canonical schedule order (keeping both arms<sup>G1</sup> and all rounds of a sampled task with multiplicity), sorts usable draw statistics, linearly interpolates at `(n - 1) * 0.025` and `(n - 1) * 0.975`, and omits any interval with fewer than two contributing source tasks.

**File: `scripts/magpie-eval/report/bootstrapDraws.ts`**

```typescript {7-18}
function _runTierBootstrapDraws(
  taskBuckets: ReadonlyArray<{ task: TaskId; pairs: NormalizedPair[] }>,
  computeJoint: boolean,
): MetricDrawBuckets {
  ...
  const taskCount = taskBuckets.length;
  let state = BOOTSTRAP_SEED >>> 0;
  Array.from({ length: BOOTSTRAP_DRAWS }).forEach(() => {
    const sampled: NormalizedPair[] = [];
    Array.from({ length: taskCount }).forEach(() => {
      state = xorshift32Step(state);
      const index = Math.floor((state / UINT32_MODULO) * taskCount);
      taskBuckets[index]!.pairs.forEach((pair) => {
        sampled.push(pair);
      });
    });
    ...
  });
  return buckets;
}
```

Worked example for the 3-task outer tier<sup>G7</sup> (`K = 3`, canonical tasks `0: constraints-scheduling`, `1: log-summary-date-ranges`, `2: multi-source-data-merger`, starting at `state = 20261218`):

- **Draw 1:** `xorshift32Step` yields `658396846` (`floor(658396846 / 2^32 * 3) = 0`), then `1352133435` (`0`), then `334194083` (`0`). The draw resamples task `0` three times (`[0, 0, 0]`), contributing its pair<sup>G8</sup> with multiplicity 3.
- **Draw 2:** continuing from `334194083`, `xorshift32Step` yields `2495118220` (`1`), `3808394088` (`2`), and `3218983297` (`2`). The draw resamples tasks `[1, 2, 2]`, computing `passRateDeltaPp` across all 3 sampled pairs<sup>G8</sup> and efficiency deltas across whichever of those 3 are jointly solved.

`summarySha256` hashes the canonicalized body of `summary.json`, so reordering rows in `attempts.jsonl` produces byte-identical summary hashes. On the final clean scored code revision `050c51f61c1f4691581c0c4d7687f2be58fe4de6` (Campaign<sup>G2</sup> v4, `run-0d62c900adbb`, recorded separately in `docs/magpie-evaluations.md`), all five gates `L1` through `L5` passed with zero faults, zero `accounting_incomplete`, zero retries, and complete `relay_and_pi` coverage across all 22 rows (`summarySha256` `0128d2bd...`, retained `summary.json` SHA-256 `6a2bfb3f...`, byte-identical across L4 output, in-place L5 replay, and sterile empty-destination offline replay):

| Tier                                    | Valid pairs | `bare-pi` timed pass | `magpie-legacy` timed pass | Wall time delta (`B - A`)                                  | Requested calls delta (`B - A`)           | Output tokens delta (`B - A`)                         |
| --------------------------------------- | ----------- | -------------------- | -------------------------- | ---------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------- |
| Inner<sup>G5</sup> (4 tasks x 2 rounds) | 8 / 8       | 8 / 8 (100%)         | 8 / 8 (100%)               | `-12656.50 ms` (`-22.92%`, 95% CI `[-23010.50, -5181.75]`) | `-0.125` (`-3.03%`, 95% CI `[-0.375, 0]`) | `-573.625` (`-26.66%`, 95% CI `[-1159.50, -155.875]`) |
| Outer<sup>G7</sup> (3 tasks x 1 round)  | 3 / 3       | 3 / 3 (100%)         | 3 / 3 (100%)               | `+8803.33 ms` (`+6.55%`, 95% CI `[-23841, 27143]`)         | `-1.333` (`-17.39%`, 95% CI `[-3, 1]`)    | `+609.667` (`+11.39%`, 95% CI `[-266, 1575]`)         |

All outcomes carry the descriptive-only scope notice (`descriptive_local_subset_no_general_advantage_or_leaderboard_claim`). Prior live campaigns<sup>G2</sup> (`campaign-v1` with outer<sup>G7</sup> `/app` permissions failure, `campaign-v2` halted on the `meter` timeout-drain reconciliation bug, `campaign-v3` completed on `f3f6a86` prior to the post-`[DONE]` relay<sup>G10</sup> and process-reaping hardening, and `campaign-integration-97ee011` halted at row 20 on the post-`[DONE]` relay EOF/409 race) remain archived untouched outside Git as historical evidence.

### 8.3 The `pnpm magpie-eval` CLI enforces non-interactive flags and replays L5 summaries without Docker or Ollama (`cli/`, `main.ts`)

`scripts/magpie-eval/main.ts` and `scripts/magpie-eval/cli/` expose `pnpm magpie-eval <stage|calibrate|smoke|run|report>`. `parseEvalEnv()` validates `process.env` once via Zod (passing `DOCKER_HOST`, `UV_PYTHON_INSTALL_DIR`, local `MAGPIE_OLLAMA_UPSTREAM`, `NO_COLOR`, and `PATH`, while rejecting disallowed model/task/tier/gate override variables with exit `2`). `parseEvalArgs()` uses strict `node:util` `parseArgs`, requires `--out` on all five commands, permits `--inputs` only on `stage`, and opens interactive prompts only when both `stdin` and `stderr` are TTYs (otherwise printing usage and the exact answering invocation to stderr and exiting `2`). Machine-readable JSON goes strictly to stdout; progress, safe `--verbose` diagnostics, and sanitized error messages (`formatCliFailure`, redacting host paths and raw stderr while preserving logical `$DOCKER_TMP/<relative-dir>/<filename>` recovery locations) go to stderr. `pnpm magpie-eval report --out <campaign>` executes gate `L5`, replaying `summary.json` offline without Docker, Ollama, sibling caches, or `--inputs` and asserting byte-for-byte equality with any retained `summary.json`.

## 9. Interface changes

All user-facing changes in this branch are command-line interfaces rather than graphical screens, so no GUI screenshots apply.

| Command                                                   | Behavioral change                                                                                                                                                                                                                                                                                                                       | Exit codes                                                                                               |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `pnpm magpie` (`magpie`)                                  | Runs isolated `pi` 1.8.0 via `runBird` with `isolation`; rejects `--agent-dir`, `--session-dir`, `--api-key`, `--flag=value` on known flags, nonlocal resource specifiers, and management subcommands (`auth`, `config`, `install`, `mcp`, etc.); runs `--pi-help` inside a private launch directory<sup>G9</sup> without model checks. | `0` success/help/version, `1` validation/readiness/runtime error, child exit or `128 + signal` on launch |
| `pnpm magpie-legacy` (`magpie-legacy`)                    | New independent frozen M1<sup>G6</sup> bird (`~/.magpie-legacy`, `MAGPIE_LEGACY_*`), discovered by `pnpm birds list`.                                                                                                                                                                                                                   | Same as `magpie`                                                                                         |
| `pnpm magpie-eval <stage\|calibrate\|smoke\|run\|report>` | New five-command operator CLI. Requires `--out <dir>` on all commands and `--inputs <dir>` on `stage` only. Interactive prompts open only when both stdin and stderr are TTYs; JSON goes strictly to stdout and diagnostics to stderr.                                                                                                  | `0` gate/report complete, `1` runtime/gate/incomplete fault, `2` invalid or missing non-TTY args/env     |

Sample non-TTY error surface (stderr, exit `2`) and machine-readable stdout contract:

```text
stderr (missing --out in non-TTY, after buildEvalHelp() usage block):
  ❌ pnpm magpie-eval: no campaign output directory was given. Pass --out <dir>.
    ⚠️ Retry with: pnpm magpie-eval report --out <dir>
  (with NO_COLOR=1: "ERROR pnpm magpie-eval: ..." and "  FIX: Retry with: ...")

stdout (pnpm magpie-eval report --out <dir>, exit 0, formatted JSON):
  {"schemaVersion":1,"runId":"run-...","contractId":"...","scheduleId":"...","complete":true,"completedPairs":11,"expectedPairs":11,"reasonCodes":["ok"],"status":"ok","exitCode":0,...}
```

## 10. Decisions

- **Prevent `pi` from reading or migrating project `.pi/` folders by launching it with a private `PI_PACKAGE_DIR` copy whose `configDir` is set to a random unused `.pi-isolated-<hex>` name, instead of patching `pi` or changing `cwd`.** Rejected patching `@earendil-works/pi-coding-agent` (breaks lockfile tarball integrity and upgradeability) and rejected launching in a temporary `cwd` (breaks relative tool paths and project editing). Reversal evidence: upstream `pi` ships a first-class flag that disables project `.pi/` discovery and migrations before resource loading.
- **Freeze Milestone 1<sup>G6</sup> Magpie as an independent `birds/magpie-legacy` workspace package rather than checking out an older Git commit at evaluation time.** Rejected runtime Git worktrees (violates offline, no-Git evaluation execution and couples future M3+ edits in `birds/magpie` to baseline stability). Reversal evidence: none during M2-M9; an intentional new baseline later introduces a new manifest and arm<sup>G1</sup> identity.
- **Supervise worker cgroup v2 from the Colima Linux VM host (`colima ssh -- sudo sh -s --`) under Colima contexts and via `docker exec -u 0` only on native Linux with delegated cgroups.** Rejected setting `privileged: true` or mounting `/sys/fs/cgroup` writable inside task containers, which weakens isolation and exposes cgroup controls to the container. Reversal evidence: Colima exposes safe non-privileged delegated cgroup v2 namespaces inside task containers.
- **Allow at most one sequential follow-up chat request to wait up to 5 s after the previous turn's terminal `[DONE]` marker flushes to the client, rather than aborting Ollama's stream early or permitting general concurrent requests.** Rejected tearing down the upstream HTTP response immediately upon client close (drops late upstream usage frames before EOF) and rejected removing the serial chat lock (would allow parallel model generations to contend for GPU memory and scramble request ordinals). Reversal evidence: both Ollama and the OpenAI SDK close upstream and downstream sockets synchronously on `[DONE]`.
- **Reap detached child process groups through `processGroupUtils` (shared by `launchProbe`, `calibration`, and `inner`, with an equivalent POSIX process-group reaper in `outer`'s `harborProcess.ts`) with a reserved post-`SIGKILL` confirmation window and parent-owned Docker/staging tracking files, rather than leader-only `child.kill()` or best-effort cleanup.** Rejected signaling only the immediate child PID (leaves detached `uvx`, `pi`, or `docker run` descendants running after timeout or `SIGINT` and lets grading containers outlive host teardown). Reversal evidence: all local subprocess runners move inside dedicated per-invocation OS sandboxes that reap descendants atomically on handle close.
- **Store staged runtime caches and crash-recovery markers in a private sibling directory (`.<basename>.magpie-runtime/`) outside `$CAMPAIGN` and encode host roots with `$INPUTS`/`$SCRATCH`/`$CAMPAIGN` tokens.** Rejected persisting host paths in `campaign.json`, which leaks personal filesystem prefixes into retained archives and prevents portable offline replay. Reversal evidence: campaign<sup>G2</sup> archives become strictly single-host artifacts with no privacy-sanitization requirement.
- **Keep faulted and interrupted attempts append-only in `attempts.jsonl` and rerun invalidated pairs<sup>G8</sup> in a new attempt group (`attemptGroup`) with an advancing global execution order (`actualOrder`).** Rejected deleting or overwriting failed rows in place, which destroys fault auditability and enables silent best-of selection across retries. Reversal evidence: none; append-only chronological provenance is required for replay integrity.
- **Compute efficiency deltas strictly on jointly solved pairs<sup>G8</sup> and emit descriptive clustered bootstrap intervals (omitted below two contributing tasks) rather than pooling unpaired attempts or claiming statistical significance.** Rejected comparing wall time or token counts on fast failures against slow solves, and rejected confirmatory inference on a 4-inner<sup>G5</sup> / 3-outer<sup>G7</sup> local subset. Reversal evidence: the benchmark grows to a statistically powered multi-task evaluation suite designed for inferential testing.

## 11. Deliberately not handled

- **M3+ Magpie harness optimizations:** `birds/magpie` receives only the isolated launch primitives and session confinement in M2; prompt, tool, and compactor improvements are deferred to later milestones now that the frozen M1<sup>G6</sup> baseline and evaluation harness exist.
- **General performance or Terminal-Bench<sup>G15</sup> leaderboard claims:** The 4 inner<sup>G5</sup> and 3 outer<sup>G7</sup> local tasks produce descriptive metrics and clustered bootstrap intervals only (`scopeNotice: "descriptive_local_subset_no_general_advantage_or_leaderboard_claim"`).
- **Automatic network downloads during `stage` or `calibrate`:** `stageInputs()` and `calibrate()` never pull Docker images, download Ollama models, or fetch Terminal-Bench<sup>G15</sup> tasks; online preparation stays exclusively in `evals/magpie/runtime/prepare.sh`.
- **Automatic resealing of baseline manifests or wire goldens<sup>G18</sup>:** `verifyBaseline()` fails closed on any source, closure, or wire drift and never refreshes manifests from current files or benchmark outcomes.
- **Cross-bird shared configuration:** Consistent with the repository's independent-bird invariant, `magpie` (`~/.magpie`, `MAGPIE_*`) and `magpie-legacy` (`~/.magpie-legacy`, `MAGPIE_LEGACY_*`) share no config files or environment variables.

## 12. Open questions

1. **Colima host SSH dependency for cgroup v2 supervision:** On macOS Colima, `cgroup.ts` shells into the Colima VM via `colima ssh -- sudo sh -s --` to manage `/sys/fs/cgroup/docker/<fullId>/magpie-worker`. Are you comfortable keeping passwordless `sudo` inside the local Colima VM as an evaluation host prerequisite, or should non-Colima macOS Docker Desktop contexts be explicitly documented as unsupported?
2. **Baseline maintenance budget when `@avandar/aiviary-core` evolves:** Because both `bare-pi.v1.json` and `birds/magpie-legacy/baseline.v1.json` hash the shared `packages/core` runtime tree, any non-test edit in `packages/core/src/` (even for `crow` or unrelated CLI helpers) will cause `verifyBaseline()` to fail until the manifests are intentionally reviewed and updated. Should `hashSharedCoreClosure()` in `scripts/magpie-eval/baseline/hashTree.ts` eventually narrow its `packages/core` hash scope to isolated-launch entry files, or is hashing the entire `packages/core` runtime tree the tighter guarantee you prefer?
3. **Retaining historical campaign<sup>G2</sup> quarantine notes in `docs/magpie-evaluations.md`:** Four historical campaigns (`campaign-v1`, `campaign-v2`, `campaign-v3`, and `campaign-integration-97ee011`) live outside Git while their quarantine and supersession notes are recorded in `docs/magpie-evaluations.md` beneath Campaign v4. Confirm whether you want those historical notes kept permanently in the runbook or pruned after M2 merges.

## 13. Sources

[1] B. Efron and R. J. Tibshirani, _An Introduction to the Bootstrap_. New York, NY, USA: Chapman & Hall, 1993.

[2] G. Marsaglia, "Xorshift RNGs", _Journal of Statistical Software_, vol. 8, no. 14, pp. 1-6, Jul. 2003. https://doi.org/10.18637/jss.v008.i14

<div style="page-break-before: always"></div>

## Appendix A. Manual testing

<small>

1. Confirm Node.js 22.19 or newer and pnpm are installed. On a fresh checkout, install dependencies with automatic skill installation skipped, then run the full repository check suite (format check, lint, type-check, workspace tests, and script tests):

   ```sh
   SKIP_SKILLS_INSTALL=1 pnpm install
   pnpm check
   ```

   Expected: exits `0` with all Vitest suites passing and zero lint, format, or TypeScript errors.

2. Run the offline Python unit tests for the Harbor<sup>G4</sup> 0.30.0 `MagpieAgent` adapter and offline verifier replay helper:

   ```sh
   uv run --offline --no-project --with harbor==0.30.0 python -B -m unittest discover -s evals/magpie/outer -p test_magpie_harbor.py
   ```

   Expected: exits `0` with all 11 adapter and replay unit tests passing.

3. Exercise the real-CLI isolation probe and child-ready signal gating against the pinned `@earendil-works/pi-coding-agent` 1.8.0 bundle, post-`[DONE]` relay<sup>G10</sup> EOF serialization, detached process-group reaping, baseline drift verification, and `magpie-legacy` CLI discovery:

   ```sh
   npx vitest run scripts/magpie-eval/launchProbe/__tests__/launchProbe.test.ts scripts/magpie-eval/launchProbe/__tests__/launchProbe.signals.test.ts scripts/magpie-eval/relay/__tests__/relay.postDone.test.ts scripts/magpie-eval/shared/processGroupUtils/processGroupUtils.test.ts scripts/magpie-eval/baseline/__tests__/baseline.drift.test.ts scripts/magpie-eval/__tests__/legacyBinDiscovery.integration.test.ts
   ```

   Expected: exits `0`; hostile ambient configs, decoy `AGENTS.md`, foreign `switch_session` targets, and outbound network attempts outside loopback `11434` are blocked with zero protected-tree mutations, and post-`[DONE]` relay<sup>G10</sup> handoffs and process-group reaping pass.

4. Verify non-interactive CLI help and forbidden-flag rejection on `magpie`, `magpie-legacy`, and `pnpm magpie-eval`:

   ```sh
   pnpm magpie --help
   pnpm magpie-legacy --help
   pnpm magpie-eval --help
   pnpm magpie --agent-dir /tmp/bad
   pnpm magpie-eval report < /dev/null
   ```

   - **Before this change:** `magpie` forwarded ambient flags directly to `pi`, `magpie-legacy` did not exist, and `pnpm magpie-eval` did not exist.
   - **Now:** the three `--help` commands exit `0`; `pnpm magpie --agent-dir /tmp/bad` exits `1` before touching Ollama; `pnpm magpie-eval report < /dev/null` prints usage and the exact answering command to stderr and exits `2`.

5. Verify completely offline replay on any existing sanitized campaign<sup>G2</sup> directory (no Docker, no Ollama, no `--inputs` required):

   ```sh
   pnpm magpie-eval report --out /path/to/private/sanitized-campaign
   ```

   Expected: exits `0` for a complete 11-pair<sup>G8</sup> campaign<sup>G2</sup>, prints deterministic JSON summary output to stdout with `complete: true` and matching `summarySha256`, writes `summary.json` if absent, promotes `gates.L5` to `"passed"` if it was still pending after `L4`, and leaves an already-`L5`-verified archive unmodified.

6. Optional full live L1 through L5 execution (requires Docker/Colima, local Ollama with `inkling-2-mini-128k` at `131072` context, and private staging directories outside any Git repository):

   ```sh
   MAGPIE_UPSTREAM_TB_REV="12b7565679ce5006230b820666353673a133db93" bash evals/magpie/runtime/prepare.sh --inputs /tmp/magpie-m2-inputs
   pnpm magpie-eval stage --inputs /tmp/magpie-m2-inputs --out /tmp/magpie-m2-campaign
   pnpm magpie-eval calibrate --out /tmp/magpie-m2-campaign
   pnpm magpie-eval smoke --out /tmp/magpie-m2-campaign
   pnpm magpie-eval run --out /tmp/magpie-m2-campaign
   pnpm magpie-eval report --out /tmp/magpie-m2-campaign
   ```

</small>

<div style="page-break-before: always"></div>

## Appendix B. Glossary

<small>

| Term                                             | Meaning                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1** Arm (comparison arm)                      | One of the two agent configurations compared on every task in an evaluation: arm A is plain `bare-pi` and arm B is frozen `magpie-legacy`.                                                                                                                                                                                    |
| **G2** Campaign                                  | One end-to-end execution of the evaluation suite stored in a private output directory (`$CAMPAIGN`), progressing through verification gates<sup>G16</sup> `L1` through `L5` and recording its manifest pins, calibration data, attempts, and final summary.                                                                   |
| **G3** Canary                                    | An anti-contamination comment embedded at the top of Terminal-Bench<sup>G15</sup> task instructions so benchmark prompts can be detected if leaked into training data. Harbor<sup>G4</sup> strips this line before passing the instruction to the agent, while the supervisor<sup>G14</sup> feeds raw `instruction.md` bytes. |
| **G4** Harbor                                    | The offline container evaluation runner (`harbor@0.30.0`) that executes and grades the three outer<sup>G7</sup>-tier Terminal-Bench<sup>G15</sup> 2.1 tasks.                                                                                                                                                                  |
| **G5** Inner tier (inner)                        | The fast local subset of the evaluation schedule consisting of four zero-dependency Node.js repair tasks run twice each (8 pairs<sup>G8</sup>, 16 slots<sup>G12</sup>) and graded offline in fresh Docker containers via smevals<sup>G13</sup>.                                                                               |
| **G6** M1 (Milestone 1)                          | The initial Magpie release containing its `SYSTEM.md` prompt addendum, model lock, directory and loop safety guards, and virtual context compactor<sup>G17</sup>, frozen in `birds/magpie-legacy` as comparison arm<sup>G1</sup> B.                                                                                           |
| **G7** Outer tier (outer)                        | The heavier container-based subset of the evaluation schedule consisting of three pinned Terminal-Bench<sup>G15</sup> 2.1 tasks run once each (3 pairs<sup>G8</sup>, 6 slots<sup>G12</sup>) through Harbor<sup>G4</sup>.                                                                                                      |
| **G8** Pair                                      | Two consecutive evaluation slots<sup>G12</sup> on the same task and identical inputs, one for `bare-pi` (arm<sup>G1</sup> A) and one for `magpie-legacy` (arm B), run in a fixed `AB` or `BA` order.                                                                                                                          |
| **G9** Private launch directory                  | A temporary `0700` per-launch directory created by `isolatedPi` holding a modified copy of `pi`'s `package.json` (`PI_PACKAGE_DIR`) with a random unused `configDir` name so `pi` never discovers or migrates project `.pi/` folders.                                                                                         |
| **G10** Relay                                    | The supervisor<sup>G14</sup>-owned local HTTP proxy that sits between a container's loopback forwarder and local Ollama, enforcing one active model turn at a time, validating the first request's fingerprint, and streaming responses to the token meter.                                                                   |
| **G11** Residency (model residency)              | Confirmation via Ollama's `/api/tags` and `/api/ps` endpoints that the exact digest-pinned `inkling-2-mini-128k` model is loaded in memory with a `131072`-token active context window before a slot<sup>G12</sup> starts.                                                                                                    |
| **G12** Slot                                     | One single-arm<sup>G1</sup> execution of one scheduled evaluation task inside a networkless container under the machine lock and a fixed host-clock time ceiling.                                                                                                                                                             |
| **G13** Smevals                                  | The offline evaluation runner (`smevals@0.2.0`) that drives and grades the four local Node.js inner<sup>G5</sup>-tier repair tasks.                                                                                                                                                                                           |
| **G14** Supervisor                               | The host-side single-slot<sup>G12</sup> runner (`scripts/magpie-eval/supervisor/slotRunner.ts`) that acquires the machine lock, enforces container isolation and cgroup v2 timeout termination, drains the Ollama relay<sup>G10</sup>, and finalizes token accounting.                                                        |
| **G15** Terminal-Bench                           | The external benchmark suite (Terminal-Bench 2.1) supplying the three digest-pinned outer<sup>G7</sup>-tier container tasks executed through Harbor<sup>G4</sup>.                                                                                                                                                             |
| **G16** Verification gate                        | One of the five sequential campaign<sup>G2</sup> checkpoints (`L1` stage, `L2` calibrate, `L3` smoke, `L4` run, `L5` report) that must pass in order before the campaign can advance.                                                                                                                                         |
| **G17** Virtual context compactor (VCC)          | The `@sting8k/pi-vcc` extension bundled in Milestone 1<sup>G6</sup> Magpie that compacts long conversation context and registers the `vcc_recall` tool for retrieving compacted history.                                                                                                                                      |
| **G18** Wire golden (request-fingerprint golden) | A committed content-free JSON digest file recording SHA-256 hashes and byte counts of an arm's<sup>G1</sup> first `POST /v1/chat/completions` request structure, system prompt sections, and tool schemas without storing raw prompt text.                                                                                    |

</small>
