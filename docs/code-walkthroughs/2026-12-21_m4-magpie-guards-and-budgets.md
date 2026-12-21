# Magpie M4: Run Guards, Private Checkpoints, and Budgets

<small>

> <table border="0">
> <tr><th colspan="2">Files</th><th colspan="2">Lines</th></tr>
> <tr><td>Changed (total)</td><td>132</td><td>Insertions (+)</td><td>31,940</td></tr>
> <tr><td>Added</td><td>122</td><td>Deletions (-)</td><td>41</td></tr>
> <tr><td>Deleted</td><td>0</td><td>Net change</td><td>+31,899</td></tr>
> </table>

</small>

## 1. Purpose

Even though Magpie pins its local Ollama model and checks prompt token counts before running tools, a coding run still had no safety, recovery, or budget limits. A local model repeating an identical failing edit reset the old loop extension's window and could run indefinitely without hitting any turn or wall-time cap, while final-only text loops escaped its stride-only stream check and its notices quoted assistant reasoning. A mistyped edit or shell command could modify `.env`, `.git`, Magpie's own home directory, or files outside the project without asking. When Magpie exited and removed its temporary launch directory, a stopped or failing run left no private backup of pre-edit project files and no readable copy of truncated bash output.

This change:

- Replaces the standalone loop extension with one per-run guard coordinator that attaches after Magpie's model lock (§4).
- Refuses edits or shell commands on protected paths and asks for fresh confirmation before risky file or Git operations (§5).
- Saves private pre-edit copies of workspace<sup>G24</sup> files outside the temporary launch directory and checks for verified file changes between turns (§6).
- Stops repeated tool calls and looping assistant text while passively logging overwrites and edits made without prior reads (§7).
- Caps bash command timeouts to remaining run time and copies truncated bash logs into private storage that survives exit (§8).
- Enforces 60-minute, 100-turn, and 20-unchanged-turn<sup>G18</sup> limits with one sanitized stop report, verified by real-CLI and live checks (§9).

## 2. Background technical context

```text
packages/
└── core/
birds/
├── magpie-legacy/
└── magpie/
    ├── extensions/
    │   └── magpieModelLock.ts       (changed)
    ├── vendor/
    │   ├── read-dir-redirect.ts
    │   └── repetition-loop-abort.ts (changed)
    └── src/
        ├── main.ts                  (changed)
        ├── runtime/
        │   └── bindSession/
        └── guards/
            ├── bindGuards/          (new)
            ├── safety/              (new)
            ├── checkpoint/          (new)
            ├── repetition/          (new)
            └── shell/               (new)
scripts/magpie-eval/baseline/__tests__/
└── baseline.wire.test.ts            (changed)
```

<small>

| Unit                       | What it is                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `core`                     | Shared `@avandar/aiviary-core` launcher running pi in disposable `<birdHome>/launch[-16hex]/`. `main.ts` calls `runBird`; `magpieModelLock.ts` logs via `Output`.                                                        |
| `magpie-legacy`            | Frozen baseline Magpie package kept unchanged in this repository. `baseline.wire.test.ts` runs it beside current Magpie to check launch-flag and request parity.                                                         |
| `magpieModelLock.ts`       | Pi extension loaded in every child Magpie session. Calls `bindSession` first, then passes the returned `ChildSession` (currency, abort signal, failure state) to `bindGuards`.                                           |
| `read-dir-redirect.ts`     | Vendored extension turning directory `read` calls into sorted 200-entry listings (`details.readDirRedirect`). `repetition` excludes redirects from read credit.                                                          |
| `repetition-loop-abort.ts` | Vendored loop detector formerly registered by `main.ts` as a standalone extension. `main.ts` drops it; `repetition` imports only its pure normalization and suffix helpers.                                              |
| `main.ts`                  | CLI entry point users run as `magpie`. Passes Magpie's locked Ollama model config and extension list to `runBird` in `core`.                                                                                             |
| `bindSession`              | Model-lock session module pinning Ollama, verifying prompt tokens, and latching process-wide runtime failures until restart. `magpieModelLock.ts` binds it before `bindGuards`.                                          |
| `bindGuards`               | Run coordinator enforcing 60m, 100-turn, and 20-unchanged-turn<sup>G18</sup> budgets, running tool gates, and emitting one sanitized hand-back<sup>G8</sup> on guard stops<sup>G7</sup>. Calls sibling `guards` modules. |
| `safety`                   | Pre-execution gate validating file targets, parsing `bash` commands, refusing protected paths, and prompting via `ctx.ui.confirm` for risky actions. Called by `bindGuards` before mutations.                            |
| `checkpoint`               | Snapshot module copying pre-edit workspace<sup>G24</sup> files to `<birdHome>/guards/run-<32hex>/` and checking changes at `turn_end`. Called lazily by `bindGuards` before the first mutation.                          |
| `repetition`               | Loop detector and shadow logger hashing tool calls, scanning assistant text and thinking, and logging counts via `pi.appendEntry`. Reset when `checkpoint` reports a file change.                                        |
| `shell`                    | Bash guard clamping timeouts to remaining run time and copying truncated logs to `<birdHome>/guards/run-<32hex>/spills/`. Called before `bash` and on `tool_result`.                                                     |
| `baseline.wire.test.ts`    | Parity suite comparing Magpie launch flags and first Ollama requests against `magpie-legacy` and wire goldens<sup>G22</sup>. Verifies Magpie drops only `repetition-loop-abort.ts`.                                      |

</small>

## 3. Shape of the solution

All production code changes live inside `birds/magpie` (leaving `@avandar/aiviary-core`, `birds/magpie-legacy`, and the frozen baseline manifests and wire goldens<sup>G22</sup> untouched), accompanied by one parity assertion update in `scripts/magpie-eval/baseline/__tests__/baseline.wire.test.ts` and updated documentation in `docs/`. Removing the standalone `birds/magpie/vendor/repetition-loop-abort.ts` registration from `birds/magpie/src/main.ts` leaves `birds/magpie/extensions/magpieModelLock.ts` as the single Magpie extension entry point: it registers the model-lock session hooks via `bindSession()` first, then registers all guard hooks on `pi` via `bindGuards()` using the returned `ChildSession`.

Every strand plugs into `bindGuards` in dependency order. The run coordinator and pre-execution tool pipeline (§4) manage one prompt through settlement<sup>G14</sup> and run the remaining subsystems in a fixed sequence. Safety checks, shell parsing, and interactive confirmation (§5) decide whether a `write`, `edit`, or `bash` call may run and return a prompt-free revalidation callback. Private working-file checkpoints<sup>G23</sup> (§6) save a pre-edit workspace<sup>G24</sup> baseline outside the disposable launch directory<sup>G5</sup> before the first admitted mutation and measure verified file changes at `turn_end`. Repetition checks and shadow observations<sup>G15</sup> (§7) stop tool or assistant text loops and record metadata-only `magpie-guards` entries. The shell guard (§8) clamps bash timeouts before execution and copies verified output spills<sup>G16</sup> at `tool_result`. Budget rules, sanitized hand-back<sup>G8</sup> reports, and real-CLI plus live checks (§9) tie progress and stop reasons to settlement across TUI, RPC<sup>G12</sup>, JSON, and print modes.

```mermaid
%%{init: {'themeVariables': {'fontSize': '18px'}, 'flowchart': {'defaultRenderer': 'elk', 'nodeSpacing': 50, 'rankSpacing': 65, 'wrappingWidth': 480}}}%%
flowchart TD
  A["1. Child extension entry<br/>extensions/magpieModelLock.ts registers bindSession<br/>then registers bindGuards once per session"]
  B["2. Run coordinator and gate pipeline<br/>bindGuards + createRun own wall timer, turns,<br/>unchanged streak, and fixed tool_call order"]
  C["3. Safety checks and consent<br/>createWorkspace, parseShellActions, authorize,<br/>fresh ctx.ui.confirm, post-wait revalidate"]
  D["4. Private checkpoint and progress<br/>capture under birdHome/guards/run-id,<br/>observe at turn_end, delta at settlement"]
  E["5. Repetition and shadow observations<br/>12-call window, 300-char stream scan,<br/>log-only rewrite and unread-edit entries"]
  F["6. Shell bounds and spill retention<br/>budget-clamped timeout before bash,<br/>validated spill copy into run-id/spills"]
  G["7. Settlement hand-back and exit<br/>agent_settled drains in-flight work, freezes counts,<br/>emits one sanitized report on guard stops"]
  A -->|"passes ChildSession"| B
  B -->|"verifies targets<br/>before first mutation"| C
  C -->|"returns target and<br/>revalidate callback"| B
  B -->|"checks before tools<br/>and on message events"| E
  B -->|"lazily captures once<br/>before first mutation"| D
  B -->|"clamps bash timeout<br/>and forwards results"| F
  B -->|"freezes counters<br/>and reads final delta"| G
  D -->|"resets streaks on<br/>verified change"| E
  D -->|"provides durable run<br/>directory for spills"| F
  D -->|"computes baseline delta"| G
  F -->|"supplies last<br/>shell failure<br/>and spill path"| G
```

> _One run coordinator in `bindGuards` owns every guard stop<sup>G7</sup> decision and composes safety, checkpoints, repetition, and shell bounds in a single fixed order rather than stacking independent extensions._
>
> **Diagram key**
>
> |                                          |                                                                                                                                        |
> | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
> | **ChildSession**                         | Handle returned by `bindSession()` exposing whether the session is current, blocked, latched, or aborted.                              |
> | **tool_call / turn_end / agent_settled** | Pi extension lifecycle hooks firing before a tool runs, after a turn's tools finish, and when a full prompt settles.                   |
> | **ctx.ui.confirm**                       | Pi's interactive yes/no dialog API in TUI and RPC<sup>G12</sup> modes, returning `true` only on explicit user approval.                |
> | **birdHome/guards/run-id**               | Private `0700` directory outside Magpie's disposable launch folder storing one run's checkpoint blobs, `manifest.json`, and `spills/`. |

## 4. One per-run guard coordinator attaches after the model lock and checks every tool call in a fixed order

This strand explains how Magpie attaches its run guards to pinned pi 1.8.0 without changing the first HTTP request sent to Ollama or overriding the model lock's permanent runtime latch<sup>G13</sup>. It answers how one prompt-to-settlement<sup>G14</sup> run is bounded, how `bindGuards` interacts with `ChildSession`, and why every tool call passes through eight ordered gates with repeated liveness checks.

### 4.1 Magpie removes the standalone loop extension and registers all guards after the session lock

In `birds/magpie/src/main.ts`, Magpie stops registering `vendor/repetition-loop-abort.ts` as a separate pi extension, leaving only `extensions/magpieModelLock.ts`, `vendor/read-dir-redirect.ts`, and `@sting8k/pi-vcc` (the pinned algorithmic compaction<sup>G4</sup> package that registers the non-mutating `vcc_recall` tool). Inside `birds/magpie/extensions/magpieModelLock.ts`, `magpieModelLock` calls `bindSession()` first and hands its returned `session` directly to `bindGuards()`:

**File: `birds/magpie/extensions/magpieModelLock.ts`**

```typescript {2,11-17}
export default function magpieModelLock(pi: ExtensionAPI): void {
  const { session } = bindSession({
    pi,
    owner: getProcessSessionOwner(),
    assertSession: assertBirdSession,
    getPackageDir: _readPackageDir,
    reportError: Output.error,
    reportWarning: Output.warning,
    onOneShotFailure: _markOneShotExit,
  });
  bindGuards({
    pi,
    session,
    packageDir: _readPackageDir(),
    reportError: Output.error,
    onOneShotFailure: _markOneShotExit,
  });
}
```

Both `bindSession` and `bindGuards` receive `_markOneShotExit`, which sets `process.exitCode = 1` when a non-interactive `print` or `json` run fails. Registering `bindGuards` after `bindSession` ensures every model-lock hook runs first on shared pi events (`before_agent_start`, `agent_start`, `turn_start`, `message_end`, `tool_call`, `agent_settled`, and `session_shutdown`). When the model-lock session sets a process-wide runtime latch<sup>G13</sup>, `session.getFailure()` becomes defined and `session.isBlocked()` becomes true; `bindGuards` checks those two methods at every hook entry and after every `await`, so a runtime latch always takes precedence and the guards never emit a duplicate hand-back<sup>G8</sup> on top of it.

`bindGuards` also registers a one-shot listener on `session.signal` alongside `session_shutdown`. When a session is replaced (`/reload`, `/new`, `/resume`, `/fork`) or shut down, `disposeController` clears any armed wall-time timer, disposes the active `Run`, and unsubscribes all 12 hooks idempotently so callbacks from a superseded extension instance can never mutate or abort the replacement session.

### 4.2 Each run spans one prompt through settlement, and any guard stop clears when the run settles

A single prompt in pi can span multiple retries, steering messages<sup>G17</sup>, queued follow-ups, compactions<sup>G4</sup>, and intermediate `agent_end` events before the agent reaches settlement<sup>G14</sup>. `bindGuards` therefore starts a `Run` on `before_agent_start` (falling back to the first `agent_start` if `before_agent_start` did not fire) and keeps that exact `Run` instance alive until `agent_settled`. Calling `_onRunStartHook` while an unsettled `activeRun` already exists updates `ctx` and rechecks budgets without resetting the wall clock, turn count, unchanged-turn<sup>G18</sup> streak, repetition window, or working-file checkpoint<sup>G23</sup>.

```mermaid
%%{init: {'layout': 'elk', 'themeVariables': {'fontSize': '18px'}}}%%
stateDiagram-v2
  [*] --> Idle
  Idle --> Active: before_agent_start or<br/>agent_start creates Run<br/>and arms 60m timer
  Active --> Active: turn_start, tool calls,<br/>turn_end, retries,<br/>steering, compaction
  Active --> Settling: agent_settled after<br/>natural answer
  Active --> Stopped: budget exhausted or<br/>repetition stop calls<br/>run.stop(reason) once
  Active --> Disposed: session_shutdown or<br/>session.signal abort
  Stopped --> Settling: agent_settled drains<br/>inFlightWork after<br/>started tools finish
  Stopped --> Disposed: session_shutdown or<br/>session.signal abort
  Settling --> Idle: freeze counters,<br/>measure final delta,<br/>report once if stopped,<br/>dispose Run
  Disposed --> [*]
```

> _Unlike a process-wide permanent runtime latch<sup>G13</sup>, a guard stop<sup>G7</sup> is scoped to one `Run` and clears at settlement<sup>G14</sup>, leaving interactive TUI and RPC<sup>G12</sup> sessions usable for the next prompt._
>
> **Diagram key**
>
> |                                       |                                                                                                               |
> | ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
> | **before_agent_start / agent_start**  | Pi hooks fired when a prompt starts; the first creates `Run` and later calls keep it across continuations.    |
> | **turn_start / turn_end**             | Per-turn pi hooks where Magpie counts turns and measures workspace<sup>G24</sup> progress after tool batches. |
> | **agent_settled**                     | Final pi hook fired once a prompt and all queued continuations finish.                                        |
> | **inFlightWork**                      | Tracked async `tool_result` and `turn_end` promises drained before settlement<sup>G14</sup> freezes counters. |
> | **session_shutdown / session.signal** | Pi exit hook and model-lock abort signal that dispose the active run when a session closes or reloads.        |

Recording a stop reason via `run.stop(reason)` is idempotent: the first terminal reason (`"wall-time"`, `"turn-limit"`, `"unchanged-turns"`, `"tool-repetition"`, or `"assistant-repetition"`) wins, cancels the wall-time timer, and calls `ctx.abort()` safely. Later tool admissions in the same run return `{ block: true, reason, terminate: true }`. When a model emits multiple tool calls in a single assistant turn, pi runs them as a batch and only aborts the batch on a `tool_call` hook's `terminate: true` hint if every call in that batch returns `terminate: true`. To stop mixed batches immediately, `run.stop(reason)` calls `ctx.abort()` directly; separately, the `tool_call` gate helpers increment `repetitionBlocks`, `safetyBlocks`, and `checkpointBlocks` when blocking a call (since blocked calls never reach `tool_result`). Tools that were already executing when the stop fired are allowed to finish, and `onAgentSettledHook` awaits `run.waitForInFlight()` before freezing counters and measuring the final baseline delta<sup>G1</sup>.

### 4.3 Every model-issued tool call passes through eight ordered checks before execution

A reader inspecting a tool guard often assumes that safety checks run once and immediately hand off to pi's tool executor. Here, two asynchronous waits sit between initial classification and execution (the interactive confirmation dialog and lazy working-file checkpoint<sup>G23</sup> capture), and either wait can let wall time expire, let the user cancel or reload the session, or let an external process swap a target file on disk. `evaluateToolCall` and `admitMutatingToolCall` therefore run an eight-step pipeline that rechecks session liveness after every `await` and revalidates file-target identity after checkpoint capture.

```mermaid
%%{init: {'themeVariables': {'fontSize': '20px'}, 'flowchart': {'wrappingWidth': 520, 'nodeSpacing': 50, 'rankSpacing': 28}}}%%
flowchart TD
  S1["Step 1. checkRuntimeBlock<br/>rejects disposed, stale, or latched sessions"]
  S2["Step 2. checkRunBudgetsForTool<br/>checks existing stop, abort,<br/>60m, 100 turns, 20 unchanged"]
  S3["Step 3. checkSynchronousRepetition<br/>hashes toolName and canonical args<br/>before timeout injection"]
  S4["Step 4. _getMutatingWorkspace<br/>mutating tools only: lazily validates<br/>cwd and launch layout"]
  S5["Step 5. _runSafetyAuthorization<br/>classifies targets, prompts ctx.ui.confirm,<br/>revalidates post-confirm"]
  S6["Step 6. _ensureSharedCheckpoint<br/>awaits one shared baseline capture<br/>under birdHome/guards"]
  S7["Step 7. _revalidateTargetAfterCapture<br/>rechecks target classification<br/>and POSIX dev/ino identity"]
  S8["Step 8. _applyBashTimeoutOrBlock and observations.admit<br/>clamps bash timeout in seconds;<br/>logs rewrite or unread-edit"]
  S1 --> S2 --> S3
  S3 -->|"read or other non-mutating tool"| AllowRead["Admit tool call"]
  S3 -->|"write, edit, or bash"| S4 --> S5 --> S6 --> S7 --> S8 --> AllowMut["Admit mutating call"]
```

> _Non-mutating tools exit after Step 3 without triggering workspace<sup>G24</sup> discovery or checkpoint capture; mutating calls (`write`, `edit`, `bash`) pass through five further steps, rechecking session liveness, stop state, and remaining wall time after every async wait._
>
> **Diagram key**
>
> |                        |                                                                                                                         |
> | ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
> | **ctx.ui.confirm**     | Interactive TUI/RPC<sup>G12</sup> yes/no confirmation prompt bounded to at most 60 seconds or remaining run wall time.  |
> | **birdHome/guards**    | Private `0700` storage directory outside the disposable launch folder holding run checkpoints and spills<sup>G16</sup>. |
> | **POSIX dev/ino**      | Kernel device and inode pair identifying a specific file or directory across symlink swaps or renames.                  |
> | **observations.admit** | Shadow logger appending metadata-only `rewrite` or `unread-edit` counters to the session log.                           |

#### Step 1. `checkRuntimeBlock`

Rejects the call immediately if the guard controller was disposed, the session was replaced, or the model-lock runtime is blocked or latched (checking `toolContext.isDisposed()`, `session.isCurrent()`, `session.isBlocked()`, and `session.getFailure()`). It returns either `undefined` or an immediate `{ block: true, reason }`. Without this step first, Magpie would waste I/O or display confirmation dialogs on a dead or latched session. It must precede all other steps.

#### Step 2. `checkRunBudgetsForTool`

Rejects the call if the run already stopped, the user cancelled (`ctx.signal?.aborted`), or any run budget (60-minute wall time, 100 turns, or 20 unchanged turns<sup>G18</sup>) is exhausted. On exhaustion it calls `run.stop(...)` and returns `{ block: true, reason, terminate: true }`. The strict `>` check on `MAX_RUN_TURNS` allows turn 100 to run its tool calls if permitted, whereas a tool call arriving past turn 100 is blocked. Without this check before repetition, an exhausted run could still increment repetition counters or prompt for confirmation.

#### Step 3. `checkSynchronousRepetition`

Calls `run.repetition.attempt(event)` synchronously before any timeout value is injected into `event.input`. On `"block"` it increments `repetitionBlocks` and blocks; on `"stop"` it also calls `run.stop("tool-repetition")` with `terminate: true`. Running before Step 8 ensures two identical `bash` calls with different remaining wall-time timeouts still hash to the same digest. Non-mutating tools (`read`, `vcc_recall`) return `undefined` here and proceed immediately, so read-only prompts never pay workspace<sup>G24</sup> or checkpoint startup cost.

#### Step 4. `_getMutatingWorkspace`

For `write`, `edit`, and `bash`, confirms the private launch package directory (`packageDir`, derived from `PI_PACKAGE_DIR` in §5.1) is available and lazily discovers workspace<sup>G24</sup> paths and Git roots once per run via `run.ensureWorkspace(...)`. Immediately after awaiting discovery, `revalidateAfterWait()` rechecks that this session is still the active session, the runtime lock is healthy, no stop or abort occurred, and wall time remains. Without memoization, concurrent tool calls in a single batch would repeatedly spawn `git rev-parse` probes; without `revalidateAfterWait()`, a cancellation during discovery could proceed to authorization.

#### Step 5. `_runSafetyAuthorization`

Calls `authorize({ workspace, event, ctx, remainingMs, isCurrent })`, which classifies targets, refuses protected paths, prompts interactively for confirmable actions, and revalidates targets after confirmation. Immediately after `authorize` resolves, `_runSafetyAuthorization` runs `revalidateAfterWait()`, then either increments `safetyBlocks` and returns a block or returns `{ ok: true, target, revalidate }`. Placing safety authorization before checkpoint capture guarantees a refused or declined command never triggers a 100 MiB workspace<sup>G24</sup> scan or creates an unnecessary checkpoint directory.

#### Step 6. `_ensureSharedCheckpoint`

Lazily captures one shared working-file checkpoint<sup>G23</sup> for the run via `run.ensureCheckpoint({ workspace, captureFn })` so concurrent mutating calls wait on the same baseline capture, then runs `revalidateAfterWait()`. If capture fails, it increments `checkpointBlocks` and blocks the tool. Running capture here guarantees no mutation executes without an intact baseline on disk.

#### Step 7. `_revalidateTargetAfterCapture`

Re-runs safety checks without prompting a second time by calling the `revalidate()` callback from Step 5, then runs `revalidateAfterWait()` again. It reclassifies the target and compares its live canonical path, file type, and POSIX `(dev, ino)` identity against the file-target identity captured when Step 5 approved the call. Without Step 7, an external process or earlier batch mutation could swap an approved path for a symlink to `.env` during the async checkpoint capture window in Step 6.

#### Step 8. `_applyBashTimeoutOrBlock` and `observations.admit`

Clamps `bash` timeouts to remaining run wall time (blocking zero, negative, or invalid values before writing `event.input.timeout`), and for `write` and `edit` records passive `rewrite` or `unread-edit` counts via `run.observations.admit({ event, target })`. Placing timeout clamping last ensures confirmation waits and checkpoint capture time are deducted from the bash timeout before execution starts, and placing observation logging last ensures blocked calls are never miscounted as admitted edits.

#### 4.3.1 Why a file swapped during confirmation or checkpoint capture cannot bypass safety checks

Every `await` in Steps 4, 5, 6, and 7 is paired with `revalidateAfterWait()`, and both Step 5 (after `ctx.ui.confirm`) and Step 7 (after `capture`) run `isTargetSnapshotUnchanged` on live `lstat` identities. For a worked example: suppose the model issues `write` to `/tmp/external.txt` while `ctx.cwd` is `/work/app`. Step 5 prompts the user and receives `true`, capturing `{ canonicalPath: "/tmp/external.txt", exists: false, ancestorIdentity: (dev1, ino9) }`. While Step 6 captures the working-file checkpoint<sup>G23</sup>, an external script creates `/tmp/external.txt` as a symlink pointing to `/work/app/.env`. Step 7 re-runs `classifyMutationTarget`, sees the protected `.env` hop, and blocks the write with `Target traverses protected symlink hop .env.` before pi opens the file.

Step 3 deliberately does not run safety checks on `read` or `vcc_recall`: the safety boundary guards model-issued mutations (`write`, `edit`, `bash`), leaving read access governed by stock pi and the vendor directory-listing extension (`read-dir-redirect.ts`).

## 5. Pre-execution safety checks refuse protected paths and require fresh confirmation for risky file or shell operations

Called at Steps 4 and 5 of the tool gate pipeline (§4.3), `birds/magpie/src/guards/safety/` protects sensitive local files and external directories from recognizable model mistakes without imposing a restrictive shell allowlist. It answers how Magpie derives its bird home<sup>G2</sup> safely, how segment-by-segment path walking and Git admin directory<sup>G6</sup> probes catch symlink and bare-repository tricks, how the shell parser tracks directory context across compound commands, and how interactive confirmations avoid spoofing.

### 5.1 Workspace setup derives Magpie's real home directory from `PI_PACKAGE_DIR` instead of `HOME`

Because `@avandar/aiviary-core` spawns pi with a disposable private `HOME` inside `<birdHome>/launch[-16hex]/home`, reading `process.env.HOME` inside the child would locate the disposable launch directory<sup>G5</sup> rather than Magpie's real bird home<sup>G2</sup>. When `runBird` launches pi, it sets `PI_PACKAGE_DIR` to `<birdHome>/launch[-16hex]/package`; `magpieModelLock.ts` passes that value as `packageDir`, and `createWorkspace()` in `birds/magpie/src/guards/safety/workspacePathHelpers/launchLayoutHelpers.ts` validates it directly:

**File: `birds/magpie/src/guards/safety/workspacePathHelpers/launchLayoutHelpers.ts`**

```typescript {4-15}
async function _buildValidatedLaunchLayout(
  packageDir: string,
): Promise<ValidatedLaunchLayout> {
  const realPackageDir = await getSafeRealDirectoryFromPath({
    path: packageDir,
    label: "packageDir",
  });
  if (basename(realPackageDir) !== "package") {
    throw new Error("packageDir must end with a package directory.");
  }
  const launchRoot = dirname(realPackageDir);
  if (!_LAUNCH_NAME_PATTERN.test(basename(launchRoot))) {
    throw new Error("packageDir parent must be launch or launch-<16 hex>.");
  }
  const birdHome = dirname(launchRoot);
  ...
}
```

`getSafeRealDirectoryFromPath()` verifies that every ancestor is a real directory without arbitrary symlink traversal (allowing only verified root-owned macOS `/var`, `/tmp`, and `/etc` system aliases), requires `packageDir` to end with `/package` under `launch` or `launch-<16 lowercase hex>`, derives `birdHome`, `childHome` (`<launchRoot>/home`), and `tmpDir` (`<launchRoot>/tmp`), probes filesystem case sensitivity through read-only same-mount inode comparison (`detectCaseInsensitive`), and runs bounded read-only Git discovery (`discoverGitRoots`) with `git --no-optional-locks rev-parse` and a sanitized environment (`LC_ALL=C`, `LANG=C`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`). `Workspace.cwd` is always canonical `ctx.cwd` even when Magpie runs inside a subdirectory of a larger Git repository, while `Workspace.git` separately records `topLevel`, `gitDir`, and `gitCommonDir` (including linked worktree administration directories) and distinguishes `"none"` (confirmed not-a-repo stderr) from `"error"`.

### 5.2 Path segment checks and Git directory probes refuse protected files, unsafe symlinks, and unreadable scans

`makeWorkspacePathFromInput()` separates pi file normalization (`mode: "pi-file"` and `"pi-read"`, which mirror pi's leading `@` strip, Unicode space handling, `~` expansion against `workspace.childHome`, and `file://` URL decoding) from literal shell paths (`mode: "shell-literal"`). It then calls `walkPathComponents()`, which walks every segment via `lstat` from the start directory rather than trusting `path.resolve()` or `fs.realpath()` alone:

- **Protected names are checked on raw input, lexical paths, and resolved symlink hops:** Protected components<sup>G10</sup> (`.git`, `.ssh`, `.gnupg`, `.aws`, `.env`, and `.env.*`) are checked on the raw input, the lexical path, and every resolved symlink hop while honoring per-mount case sensitivity. Non-protected dotfiles such as `.gitignore`, `.github`, and `.envrc` are allowed.
- **Ambiguous and unsafe filesystem entries are refused:** Dangling symlinks, symlink loops, hard-linked regular files (`nlink > 1`), malformed `file://` URLs, and non-regular special entries (FIFOs, sockets, devices) fail closed. For a file that does not yet exist, the walk records the nearest existing directory ancestor (`ancestorPath`, `ancestorIdentity`) so outside-workspace<sup>G24</sup> creation and post-wait revalidation still anchor to a concrete directory inode.
- **Protected roots and Git administration directories are always refused:** `classifyMutationTarget()` refuses direct mutation of the filesystem root, `workspace.cwd` itself, `workspace.birdHome` (including `childHome` and `tmpDir`), and workspace<sup>G24</sup> Git admin directories<sup>G6</sup> (`gitDir`, `gitCommonDir`, and their inode identities). It also walks ancestors of `target.ancestorPath` through `inspectDirectoryGitAdminStatus()`, which checks for Git administration markers (`HEAD` plus `objects` or `commondir`) and runs `git --no-optional-locks rev-parse --is-inside-git-dir` bounded by `GIT_CEILING_DIRECTORIES`. Any directory containing those Git administration markers whose probe fails or cannot be read returns `"indeterminate"` and is refused.
- **Destructive operations refuse protected ancestors and scan up to 10,000 descendants:** When `destructive: true` (for example `rm -rf` or `mv`), `_findDestructiveAncestorReason()` refuses any target that is an ancestor of `cwd`, `birdHome`, or workspace<sup>G24</sup> Git roots, and runs `findProtectedDescendant()` with raw-byte `opendir({ encoding: "buffer" })` up to 10,000 entries. If any descendant matches a protected component<sup>G10</sup>, is a nested bare or Git admin directory<sup>G6</sup>, has invalid UTF-8 bytes, triggers a read error, or exceeds 10,000 entries with entries remaining, classification refuses.

For a worked example, suppose a user runs `rm -rf ./parent` where `./parent/archive/repo.git` contains `HEAD` and `objects/`. `classifyMutationTarget` walks `./parent` cleanly, enters `_findDestructiveAncestorReason` because `destructive` is true, scans `./parent/archive/repo.git`, runs `inspectGitAdminRoot` on the directory containing those markers, gets `status: "inside"`, and returns `{ decision: "refuse", reason: "Refused destructive operation containing protected entry repo.git." }` before any dialog is shown.

### 5.3 Shell command inspection tracks working-directory changes and refuses ambiguous mutating commands

`tokenizeShell()` and `parseShellActions()` inspect bash commands without executing them. The tokenizer handles single/double quotes, backslash escapes, ANSI-C `$'...'` sequences, heredocs (scanning unquoted heredoc bodies for embedded substitutions while treating quoted heredoc bodies as inert data), and nested `$(...)`, `` `...` ``, `${...}`, `$((...))`, `<(...)`, and `>(...)` (bounding nested expansion scans at depth 32, while `parseShellActions()` bounds recursive nested script parsing at depth 8). Quoted strings that are not in command position are inert, and fd duplications (`2>&1`) plus `/dev/null` sinks are ignored.

**File: `birds/magpie/src/guards/safety/parseShellActions/directoryContextHelpers.ts`**

```typescript {5-14}
export function applyDirectoryChange(
  options: Readonly<ApplyDirectoryChangeOptions>,
): { ctx: CommandContext; changedCwd: boolean } {
  ...
  const target = _findStaticCdTarget(effectiveWords);
  const isPipeline = previousOperator === "|" || previousOperator === "|&";
  if (
    target === undefined ||
    isConditionalContext ||
    isPipeline ||
    trailingOperator !== "&&"
  ) {
    return { ctx: { ...ctx, hasUnresolvedCwd: true }, changedCwd: true };
  }
  ...
}
```

That directory-context rule distinguishes deterministic chains from ambiguous ones:

- **Deterministic chain allowed:** `mkdir -p out && cd out && touch a.txt` advances `cwdOverride` to `out` because `cd` is unconditional, static, not piped, and joined by `&&`. `touch a.txt` resolves to `<cwd>/out/a.txt` inside the workspace<sup>G24</sup> and is allowed.
- **Ambiguous directory shift refused:** `test -d out && cd out; rm a.txt` or `cd out; rm a.txt` sets `hasUnresolvedCwd: true` (because `cd` is conditional or separated by `;`, so `cd` may have failed and `rm a.txt` could target the wrong directory). `attachCommandContext` converts any subsequent mutating action under `hasUnresolvedCwd: true` into an `unresolved` action, which `_classifyShellAction` refuses before `buildActionBaseDir` runs.

Wrapper rules unwrap `env` (including `-C` directory overrides and `-S` splitting), `sudo`, `command`, `exec`, `builtin`, `bash`/`sh -c`, `xargs` (blocking piped `xargs` targeting mutating, Git, or shell executables such as `rm`, `mv`, `cp`, `git`, `find`, `sh`, or `bash`), and `find` (`-delete`, `-exec`, `-ok`). Command rules extract ordered `ShellAction` records for deletes (`rm`, `rmdir`, `unlink`, `find -delete`), both sides of `mv`, `cp` destinations (including implicit directory children and `-t`/`-T`/`--parents`), `tee`, `touch`, `mkdir` (respecting GNU `-Z`/`--context` arity so the directory operand is not swallowed), output redirects, and three guarded Git operations (`extractGitActions`): `git reset --hard`, forced `git clean` (`-f`/`--force`, plus each path operand), and force `git push` (`-f`, `--force`, `--force-with-lease`, `--force-if-includes`, `--mirror`, and `+` refspecs, carrying explicit `--repo`, remote, ref, and effective repo root).

Inside `_classifyBashCommand()`, every extracted action is classified before any confirmation dialog runs. **Refusal wins across the entire compound command**: `rm -rf ./build && echo x > .env.local` refuses on `.env.local` with zero confirmation prompts.

### 5.4 Interactive confirmation sanitizes prompt text and rechecks live targets after user approval

When an action requires confirmation (outside-workspace<sup>G24</sup> mutation, recursive delete, `git reset --hard`, forced `git clean`, or force push), `requestOperationConfirm()` enforces five rules:

1. **Interactive UI is required:** Only `ctx.mode === "tui"` or `"rpc"` with `ctx.hasUI === true` and `typeof ctx.ui?.confirm === "function"` may prompt. Headless `print` and `json` modes block immediately with `interactive confirmation is unavailable`.
2. **Prompt text is escaped and length-bounded:** `formatConfirmPrompt()` runs `escapeForDisplay()` (escaping `\` first so literal escape sequences cannot forge escaped control codes, then `\n`, `\r`, `\t`, ANSI/control bytes, line separators, zero-width, bidi overrides, and leading/trailing ASCII spaces as `\x20`). It rejects empty text or escaped text exceeding 80 action characters or 320 target characters.
3. **Confirmations time out cleanly and require literal `true`:** Calls `ctx.ui.confirm(title, message, { signal: ctx.signal, timeout: Math.min(60_000, remainingMs) })`. Only literal `true` approves; `false`, `undefined`, exceptions, timeouts, or post-wait liveness failures block.
4. **Each risky operation requires separate approval:** Compound commands iterate sequentially through `_confirmOperationsSequentially`; denying the second operation blocks the entire command without executing the first. Consent is never cached across calls or inferred from CLI flags.
5. **Live targets are revalidated immediately after approval:** Both `_confirmAndRevalidateFileTool` and `authorizeBashTool` re-run classification and `isTargetSnapshotUnchanged` immediately after `confirm` returns `true` (blocking if the file target changed while waiting) and return a prompt-free `revalidate()` closure for Step 7 after checkpoint capture.

## 6. Private checkpoints save pre-edit workspace files across exit and detect verified file changes between turns

Invoked lazily at Step 6 of the tool gate pipeline (§4.3), at `turn_end`, and at settlement<sup>G14</sup>, `birds/magpie/src/guards/checkpoint/` captures pre-edit workspace<sup>G24</sup> files and measures turn-to-turn progress. This section explains why Magpie writes a private manifest instead of calling `git stash create`, how file listing avoids silent fallbacks on Git errors, how streaming capture prevents TOCTOU corruption and partial manifests, and how `observe()` separates verified file changes from ignored-file edits or unreadable scan gaps.

### 6.1 Checkpoint file listing uses read-only Git or a confirmed plain-folder walk without falling back on Git errors

`enumerateDetailed()` checks `workspace.git.status` after asserting `workspace.cwd` is still the same directory inode (`assertWorkspaceCwdIntact`):

| `workspace.git.status` | Action                                                                                                                                                                                                                                 | Fallback allowed?                                                                                                                                                                                                                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"error"`              | Throws immediately                                                                                                                                                                                                                     | No                                                                                                                                                                                                                                                                                                |
| `"repo"`               | Runs `git --no-optional-locks ls-files -z --cached --others --exclude-standard -- .` (to list tracked and nonignored untracked files) and `--cached --stage -- .` (to identify tracked paths and `160000` gitlink submodules) at `cwd` | No: any Git failure, nonzero exit, truncated NUL stream, invalid UTF-8 bytes, or stderr access warning on active Git metadata or any non-excluded workspace<sup>G24</sup> path aborts (access warnings on excluded paths such as `.env`, `node_modules`, or `birdHome` are recorded as omissions) |
| `"none"`               | Re-runs `discoverGitRoots(workspace.cwd)` and requires `"none"` again, then walks `cwd` with raw-byte `opendir({ encoding: "buffer" })`                                                                                                | No: if a repo appeared or Git errored, throws                                                                                                                                                                                                                                                     |

Both Git and plain-folder enumeration apply the same exclusion rules and count skipped entries in `omissions` under six keys: `protected` (`.git`, `.ssh`, `.gnupg`, `.aws`, `.env`, `.env.*`, `birdHome`, and Git admin directories<sup>G6</sup>), `node_modules`, `symlink`, `hardlink` (`nlink > 1`), `special` (FIFOs, sockets, devices, non-regular files), and `nested-repo` (untracked nested `.git` dirs/files, nested bare repositories verified via `inspectGitAdminRoot`, and tracked `160000` gitlink submodules). Both modes reject invalid UTF-8 filenames, unsafe relative path segments, symlinked parent traversals, case-insensitive path collisions, and counts above `MAX_CHECKPOINT_FILES` (`10,000`). Plain folders have no `.gitignore` guarantee, so non-protected files matching `.gitignore` patterns in a non-Git folder are included.

### 6.2 Checkpoints store private blobs under Magpie's home directory and publish `manifest.json` atomically last

Because `@avandar/aiviary-core` removes the disposable launch directory<sup>G5</sup> (`<birdHome>/launch[-16hex]/`) when Magpie exits, working-file checkpoints<sup>G23</sup> live outside the launch root under `<birdHome>/guards/run-<32hex>/` even when Magpie runs with `--no-session`. `createPrivateRunStorage()` verifies `birdHome` identity, rejects symlinked or non-`0700` existing `<birdHome>/guards`, verifies `guardsDirectory` is not inside `launchRoot`, and creates `run-<32hex>/` and `files/` at mode `0700`.

Each present regular file is streamed through `inspectRegularFileAndHash()` within the `MAX_CHECKPOINT_BYTES` (`104,857,600` bytes / 100 MiB) cap:

**File: `birds/magpie/src/guards/checkpoint/fileCaptureHelpers.ts`**

```typescript {6-11}
export async function inspectRegularFileAndHash(
  options: Readonly<InspectRegularFileOptions>,
): Promise<CapturedRegularFileResult> {
  ...
  // Open with O_NOFOLLOW and O_NONBLOCK so symlink or FIFO swaps fail fast.
  const sourceHandle = await openFunction(
    absolutePath,
    fsConstants.O_RDONLY |
      fsConstants.O_NOFOLLOW |
      (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    return await _readAndVerifyOpenHandle({ ... });
  } finally {
    await sourceHandle.close();
  }
}
```

Opening with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` prevents blocking on a FIFO or following a last-moment symlink swap. Before open, after open, and after streaming (`pipeline` in 64 KiB chunks hashing SHA-256 and writing to an exclusive `O_CREAT | O_EXCL | O_NOFOLLOW` `0600` blob under `files/<32hex>`), `_assertRegularFileStatsMatch` verifies `nlink === 1n`, `dev`, `ino`, `size`, `mode`, `mtimeNs`, and `ctimeNs` on both the file handle and the path. Tracked Git paths already deleted on disk are verified absent via `assertTrackedPathStillAbsent` and recorded as `{ path, status: "absent" }`.

Only after every blob succeeds and `assertWorkspaceCwdIntact` passes a second time does `publishManifestAtomically()` validate the manifest against `CHECKPOINT_MANIFEST_SCHEMA` (version `1`), write `.manifest-<32hex>.tmp` exclusively at `0600`, hard-link it to `manifest.json` (failing rather than overwriting if `manifest.json` already exists), and unlink the temporary name. If any step fails, `cleanupFailedRunDirectory()` verifies the run directory inode and removes the entire incomplete directory so no partial working-file checkpoint<sup>G23</sup> is ever advertised.

### 6.3 Post-turn progress scans retain baseline paths across `.gitignore` changes and treat unreadable scans as unknown

At `turn_end` after a tool-bearing turn, `onTurnEndHook` calls `checkpoint.observe()` (serialized via `observeQueue` inside `_createCheckpointHandle`). Before the first mutating tool call triggers capture, read-only tool turns record `"pre-capture"`, which increments `unchangedTurns` without scanning disk.

Once captured, `rescanWorkspace()` enumerates the live workspace<sup>G24</sup> and also inspects every retained path<sup>G11</sup> (the union of original `baselinePaths` and `previousSnapshot.presentFiles`). Keeping retained paths ensures that adding a tracked or baseline file to `.gitignore` cannot hide a subsequent edit or deletion from progress or baseline delta<sup>G1</sup> accounting.

```mermaid
%%{init: {'layout': 'elk', 'themeVariables': {'fontSize': '18px'}, 'flowchart': {'wrappingWidth': 360}}}%%
stateDiagram-v2
  [*] --> Baseline: capture() sets<br/>previousSnapshot =<br/>baselineSnapshot
  Baseline --> Clean: observe() clean rescan<br/>returns changed<br/>or unchanged
  Baseline --> UnknownGap: rescan fails or retained<br/>path is incomparable
  Clean --> Clean: clean rescan compares<br/>mode, size, sha256<br/>against previousSnapshot
  Clean --> UnknownGap: rescan fails or retained<br/>path is incomparable
  UnknownGap --> Clean: next clean rescan<br/>sets previousSnapshot<br/>but still<br/>returns unknown
```

> _An unknown scan<sup>G19</sup> clears `previousSnapshot` so the first clean scan after a gap re-establishes a trusted comparison point without crediting unverified edits that happened during the gap._
>
> **Diagram key**
>
> |                      |                                                                                                                                 |
> | -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
> | **capture()**        | Captures the initial baseline before the first admitted mutation and initializes `previousSnapshot`.                            |
> | **observe()**        | Post-turn scan invoked at `turn_end` returning `"changed"`, `"unchanged"`, or `"unknown"`.                                      |
> | **baselineSnapshot** | Immutable file map from initial capture, used for settlement<sup>G14</sup> baseline deltas<sup>G1</sup>.                        |
> | **previousSnapshot** | Most recent clean workspace<sup>G24</sup> file map used to detect turn-to-turn changes; cleared on unknown scans<sup>G19</sup>. |
> | **UnknownGap**       | State after a failed scan or incomparable retained path<sup>G11</sup> where `previousSnapshot` is `undefined`.                  |

For a concrete worked example:

1. Capture records `app.ts` (`sha256: A`, `mode: 0644`). `previousSnapshot` holds `{ "app.ts": (0644, A) }`.
2. Turn 1 rewrites `app.ts` with identical bytes (updating mtime only) or runs a failed edit. `observe()` compares presence, mode, size, and SHA-256, ignores mtime, and returns `"unchanged"`; `unchangedTurns` increments and repetition history stays intact.
3. Turn 2 converts `app.ts` into a hard link (`nlink === 2`). `_inspectRetainedLeaf` marks `app.ts` as `"incomparable"` rather than `"absent"` (preventing a false deletion). `_runObservationStep` returns `"unknown"` and sets `previousSnapshot = undefined`; `bindGuards` increments both `unchangedTurns` and `unknownScanTurns`.
4. Turn 3 removes the extra hard link so `app.ts` is a normal regular file again (`sha256: B`). Because `previousSnapshot` is `undefined`, `_runObservationStep` stores the clean snapshot as the new `previousSnapshot` and returns `"unknown"` (not `"changed"`), incrementing `unchangedTurns` and `unknownScanTurns` again.
5. Turn 4 edits `app.ts` to `sha256: C`. Now `previousSnapshot` exists and differs from `C`, so `observe()` returns `"changed"`, resetting `unchangedTurns = 0`, `unknownScanTurns = 0`, and calling `repetition.progress()`.

Separately, `checkpoint.delta()` always compares a fresh rescan against the immutable `baselineSnapshot` without mutating `observe()` state. Reverting a file to its exact baseline bytes and mode yields `{ added: 0, changed: 0, deleted: 0 }`; any scan failure or incomparable retained path<sup>G11</sup> yields `"unknown"`.

## 7. Repetition guards stop looping tool calls and assistant text while edit habit logging stays passive

Called at Steps 3 and 8 of the tool gate pipeline (§4.3), on assistant message events, and reset whenever `checkpoint.observe()` (§6.3) reports a verified file change, `birds/magpie/src/guards/repetition/` (plus a two-character TypeScript adjustment in `birds/magpie/vendor/repetition-loop-abort.ts`) detects tool and text loops and logs shadow observations<sup>G15</sup>. It explains how tool-call cycles and streaming text loops are caught without flagging short table rows, and how passive edit logging stays invisible to the model.

### 7.1 Normalized tool-call hashes catch repeated calls and short cycles within a 12-call rolling window

`createRepetition()` in `birds/magpie/src/guards/repetition/createRepetition.ts` hashes each tool call before timeout injection by validating `toolName` and `input` with Zod, recursively sorting plain-object keys (omitting `undefined` properties), preserving array element order, tagging non-finite numbers, bigints, and cyclic references safely (`"[Circular]"`), and computing `SHA-256(JSON.stringify(toolName) + "\0" + canonicalInput)`.

- **Three identical calls within the last 12 calls trigger a block:** `recentDigests` retains the last `12` (`REPETITION_CALL_WINDOW`) call digests in admission order, including same-batch calls and previously blocked calls. Occurrence 3 or later (`REPETITION_CALL_BLOCK_THRESHOLD = 3`) of the same digest inside that 12-call window returns `"block"`. That single rule catches immediate 3-peat calls (`A, A, A`) and also catches the next call after two complete cycles of length 2 (`A, B, A, B, A`), length 3 (`A, B, C, A, B, C, A`), length 4 (`A, B, C, D, A, B, C, D, A`, where `A` hits positions 1, 5, and 9), and up to length 5 (`A, B, C, D, E, A, B, C, D, E, A`, where `A` hits positions 1, 6, and 11 inside the 12-call window, exceeding the 2-to-4-cycle spec floor).
- **Three repetition blocks without verified progress stop the run:** Every `"block"` increments `blocksSinceProgress`. On the 3rd block since verified workspace<sup>G24</sup> progress (`REPETITION_STOP_AFTER_BLOCKS = 3`), `attempt()` returns `"stop"` even if earlier blocked calls rolled out of the 12-call window, and `bindGuards` stops the run with `"tool-repetition"`. Only `repetition.progress()` (called when `checkpoint.observe()` returns `"changed"`) clears `recentDigests` and resets `blocksSinceProgress` to `0`. Safety denials never increment `blocksSinceProgress`.

### 7.2 Assistant stream scanning catches repeating text and replaces looping final messages before tools run

Rather than registering `birds/magpie/vendor/repetition-loop-abort.ts` as an extension, `createRepetition.ts` imports only its exported pure `__test` helpers (`streamedText`, `normalise`, and `repeatingSuffix`). The only edit to the vendor file itself is adding two erased TypeScript non-null assertions (`!` on two loop-indexed reads) so `pnpm type-check` passes under `noUncheckedIndexedAccess` when the file is imported directly from `src/`.

`message_start` (and `turn_start`) resets `checkedLength = 0` via `startMessage()`. During `message_update`, `_scanAssistantText` normalizes the concatenated assistant `text` and `thinking` blocks (excluding tool call arguments and ignoring non-assistant roles) and computes every crossed `300`-character stride (`REPETITION_TEXT_STRIDE`) since `checkedLength`:

**File: `birds/magpie/src/guards/repetition/createRepetition.ts`**

```typescript {8-25}
function _scanAssistantText(
  options: Readonly<{
    checkedLength: number;
    matchOptions: MatchMessageOptions;
  }>,
): { matched: boolean; updatedCheckedLength: number } {
  ...
  const checkpoints = _buildStrideCheckpoints({
    checkedLength: options.checkedLength,
    textLength: normalizedText.length,
  });
  const matchedCheckpoint = checkpoints.find((checkpoint) => {
    return _hasRepeatingSuffixAt({
      normalizedText,
      endPosition: checkpoint,
    });
  });
  if (matchedCheckpoint !== undefined) {
    return { matched: true, updatedCheckedLength: matchedCheckpoint };
  }
  const lastStride = checkpoints[checkpoints.length - 1];
  const updatedCheckedLength = lastStride ?? options.checkedLength;
  const shouldCheckEnd =
    (parsed.final || lastStride !== undefined) &&
    lastStride !== normalizedText.length;
  ...
}
```

Checking every crossed 300-character stride independently ensures that a large single SSE chunk carrying a repeating loop followed by a short trailing sentence cannot mask the loop at the stride boundary. At each check point, `_hasRepeatingSuffixAt` inspects the trailing `6,000` normalized characters (`REPETITION_TEXT_WINDOW`) and returns `true` only when `repeatingSuffix(windowTail, 3)` finds three consecutive copies of a primitive suffix<sup>G9</sup> (scanning upward from length 1 so the shortest repeating unit is returned, rather than grouping shorter rows into a longer pair) whose length is at least `64` characters (`REPETITION_TEXT_MIN_PERIOD`, minimum 192 normalized characters). Short structural repetition such as repeated markdown table rows or bullet separators under 64 characters is therefore allowed.

At `message_end`, `onMessageEndHook` preserves any existing `"error"` or `"aborted"` message untouched. If `message_update` already matched the current assistant message, or if the final check (`final: true`, catching a final-only 192-character repeat shorter than the 300-character live stride) matches, `onMessageEndHook` stops the run with `"assistant-repetition"` and returns an empty same-role replacement (`role: "assistant"`, `content: []`, `stopReason: "aborted"`, `errorMessage: "Request was aborted"`) so pi replaces the message in place before session persistence and before any tool calls in that message execute. Neither the replacement nor the hand-back<sup>G8</sup> ever quotes assistant reasoning text.

### 7.3 Passive edit logging records file rewrites and edits without prior reads as metadata-only session entries

`createObservations({ pi, cwd })` in `birds/magpie/src/guards/repetition/createObservations/createObservations.ts` tracks canonical paths of regular files successfully read by the stock `read` tool (`isError === false`, rejecting directory listings converted by `read-dir-redirect.ts` with `details.readDirRedirect`, failed reads, `bash` reads, and prior `write` calls). It resolves pi path aliases (`@`, Unicode spaces, `~`, `file://`, symlinks, and macOS read fallbacks for screenshot narrow no-break spaces before `AM.`/`PM.`, Unicode NFD forms, and curly apostrophes) using the shared helpers from `safety/` and stores case-folded keys when the mount is case-insensitive.

When `admitMutatingToolCall` admits a `write` or `edit`, `observations.admit({ event, target })` appends a metadata-only custom entry to the session log (hidden from model context, and kept in memory under `--no-session`) via `pi.appendEntry("magpie-guards", { kind, count })`:

- `kind: "rewrite"` whenever an admitted `write` targets an existing file (`target.exists === true`), regardless of prior reads.
- `kind: "unread-edit"` whenever an admitted `edit` targets a canonical path without a prior successful stock regular-file `read` in the current run.

Every path probe and `pi.appendEntry` call is wrapped in `try/catch`, so observation or logging failures never reject, never alter tool admission or results, and never inject text into model-visible messages.

## 8. Bash timeout limits and validated output retention keep shell commands bounded and full logs available after exit

Called at Step 8 before each `bash` call (§4.3) and on `tool_result` afterwards, `birds/magpie/src/guards/shell/` bounds bash execution time against remaining wall time and preserves full truncated bash outputs outside the disposable launch directory<sup>G5</sup> without trusting model-controlled command output.

### 8.1 Bash timeout clamping defaults to 120 seconds and caps at 600 seconds or remaining wall time

Immediately before admitting a `bash` call (Step 8 of §4.3), `makeTimeoutSecondsFromBudget({ requested, remainingMs })` computes `Math.min(requested ?? 120, 600, remainingMs / 1_000)` after Zod validation requiring positive finite numbers. Missing `timeout` defaults to `120` seconds, smaller positive timeouts such as `5` seconds are preserved verbatim, oversized requests such as `900` seconds are clamped to `600` (or lower if less than 600 seconds of run wall time remain), and zero, negative, non-finite, or wrong-typed timeout values return `undefined`, causing `_applyBashTimeoutOrBlock` to block the call before pi spawns the shell. Pi retains ownership of shell execution, process-group termination, and its native 2,000-line / 50 KiB UTF-8 tail preview.

### 8.2 Validated output retention copies truncated bash logs out of disposable launch temp storage

When bash output exceeds 2,000 lines or 50 KiB, pi writes the full raw output spill<sup>G16</sup> to `<birdHome>/launch[-16hex]/tmp/pi-bash-<16 lowercase hex>.log` and appends a terminal footer (`[Showing lines ... Full output: <path>]`). Because `@avandar/aiviary-core` deletes `<launchRoot>/tmp/` on exit, those pointers break after Magpie finishes.

`createShell()` and `retainSpill()` preserve genuine spills<sup>G16</sup> while refusing forged paths printed by shell commands:

- **Spill<sup>G16</sup> paths are trusted only from pi result metadata or matching same-call updates:** On ordinary or nonzero exits, `createShell` trusts `event.details.fullOutputPath` (rejecting conflicts if `structuredContent.full_output_path` disagrees, or if `details.fullOutputError` is present). On thrown timeouts or aborts where pi omits `details`, `createShell` relies on same-call `tool_execution_update` events tracked in `pendingSpillsByCallId` (`"saved"` -> `"conflicted"` if two different paths appear, or `"failed"` on update error) AND requires `matchSavedTerminalFooter` to match pi's exact terminal `[Showing ... Full output: <expectedPath>]` footer before retaining. A command that prints `[Full output: /etc/passwd]` has neither matching `details` nor matching same-call update metadata and is never opened.
- **Verified spills<sup>G16</sup> are copied no-follow with pre- and post-copy identity checks:** `retainSpill()` validates strict absolute syntax and `^pi-bash-[0-9a-f]{16}\.log$`, verifies the source parent is the exact canonical `<launchRoot>/tmp` directory, opens the source with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies `isFile()`, `nlink === 1n`, and current UID ownership, ensures `<birdHome>/guards/run-<32hex>/spills/` is `0700` and canonical, streams bytes into an exclusive `0600` destination `bash-<32hex>.log`, and re-checks temp directory identity, source handle/path stats, and destination byte size before and after closing. Any failure unlinks the uncommitted destination file.
- **Retained spill<sup>G16</sup> paths replace temp pointers across result fields, and failed copies hide raw errors:** On success, `createShell` rewrites the terminal footer in `content`, `details.fullOutputPath`, and `structuredContent.full_output_path` to the retained spill path while preserving `isError` and `usage`. On retention failure, invalid path, or metadata conflict, `makeSanitizedLossOutcome` replaces any matched footer with `Full output could not be retained`, removes invalid path keys from `details` and `structuredContent`, and omits raw filesystem error details.
- **The most recent nonzero exit or timeout is kept across later commands:** `createShell` records the most recent nonzero exit or timeout (`ShellFailure`, including `exitCode` or `timeoutSeconds`, optional `shellExitCode` when background children kept stdout open until timeout, and retained `outputPath` if available) and preserves it across later successful bash commands so settlement<sup>G14</sup> hand-back<sup>G8</sup> always surfaces the last failure.

## 9. Fixed run budgets stop runaway runs with one sanitized report, verified by real-CLI and live checks

Building on checkpoint progress (§6) and retained shell failures (§8), this strand covers run budget priority rules, sanitized settlement<sup>G14</sup> hand-back<sup>G8</sup> reports, real-CLI integration tests, baseline parity, follow-up prompt token costs, and live Ollama verification.

### 9.1 Three fixed run budgets tie-break in priority order and allow turn 100 to finish naturally

`findExhaustedBudget()` in `birds/magpie/src/guards/bindGuards/guardContextHelpers.ts` evaluates the three run budgets in fixed priority order so ties always report the first exhausted limit:

| Priority | Limit                    | Rule                                                                                                                                                                             | Checked at                                                                                                              |
| -------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1        | `wall-time` (`60m`)      | Monotonic `performance.now()` deadline (`WALL_BUDGET_MS = 3_600_000`) including confirmations and retries; armed via unreferenced `setTimeout` that re-arms if libuv wakes early | Timer callback, `before_agent_start`/`agent_start`, `turn_start`, `message_update`, `tool_call`, post-await, `turn_end` |
| 2        | `turn-limit` (`100`)     | Counts `turn_start` events (`MAX_RUN_TURNS = 100`); turn 100 finishes naturally, and a 101st turn or continuation stops before the next request                                  | `before_agent_start`/`agent_start`, `turn_start`, `tool_call` (`> 100`), `turn_end` when continuing (`>= 100`)          |
| 3        | `unchanged-turns` (`20`) | Counts consecutive tool-bearing turns without a verified workspace<sup>G24</sup> change (`MAX_UNCHANGED_TURNS = 20`); stops after the 20th before another request                | `before_agent_start`/`agent_start`, `turn_start`, `tool_call`, `turn_end` when continuing                               |

At `turn_end`, "when continuing" means tools ran on that turn, pi signaled `event.continue === true`, or steering/follow-up messages are queued (so a turn that finishes with a plain final answer is allowed to settle). User cancellation (`ctx.signal.aborted` or `stopReason === "aborted"`) alone never triggers a budget stop or guard hand-back<sup>G8</sup>.

### 9.2 When a run settles, Magpie drains in-flight work and emits one sanitized report for guard stops

At `agent_settled`, `onAgentSettledHook` detaches `controller.activeRun`, clears the wall-time timer, awaits `run.waitForInFlight()` (ensuring pending `tool_result` spill<sup>G16</sup> copies, read observations, and `turn_end` scans finish), freezes the run's final counters and metadata into `RunSnapshot`, and disposes the `Run` in `finally`. Only when `snapshot.stopReason !== undefined` and no runtime latch<sup>G13</sup> fired (`session.getFailure() === undefined`) does `_reportSettledGuardStop` invoke `makeHandBackFromRun(run)` to await `checkpoint.delta()` and emit one hand-back<sup>G8</sup> report:

- **Stop reports include sanitized counters, paths, and recovery hints without secrets or model text:** Includes stop reason (distinguishing `20 turns without verified progress` when `unknownScanTurns > 0`), formatted elapsed time, `turns=<n>/100`, `unchanged=<n>/20` (plus `(unknown_scans=<k>)` when nonzero), `guards: repetition_blocks=..., safety_blocks=...` (plus `checkpoint_blocks` when nonzero), escaped checkpoint directory and `added`/`changed`/`deleted` baseline delta<sup>G1</sup> (or `absent`/`unknown`), last shell failure with escaped retained spill<sup>G16</sup> path if present, literal `checks unverified` (because Magpie does not run or certify test suites on the user's behalf), and manual recovery `fix` text referencing `git status`, `git diff`, and `manifest.json`. Raw commands, credentials, file contents, assistant reasoning, and model claims are never included, and `_stripControlCharacters` strips control, line-separator, zero-width, and bidi code points after escaping paths.
- **Stop reports always write to stderr and set exit code 1 in one-shot modes only:** Always writes through `Output.error` on stderr so stdout remains valid JSON, text, or RPC<sup>G12</sup> protocol frames. In `print` and `json` modes, calls `onOneShotFailure()` (`process.exitCode = 1`) with no UI notification. In `tui` and `rpc` modes, also calls `ctx.ui.notify(..., "warning")` when interactive UI is available (`ctx.hasUI !== false`), leaves `process.exitCode` untouched, never calls `ctx.shutdown()`, and lets the next prompt start fresh.

### 9.3 Real-CLI integration, baseline parity, context-cost measurements, and live Ollama checks verify the guards

To verify real batch settlement<sup>G14</sup>, process-group kills, and RPC<sup>G12</sup> dialogs against pinned pi 1.8.0, `birds/magpie/src/runtime/__tests__/cliFixture/` received minimal additions (`thinking` and `toolCalls` SSE options, `respondToConfirm` on the RPC driver, and preserving `promisify.custom` on wrapped `child_process` helpers), and `birds/magpie/src/guards/__tests__/` adds 7 integration suites (25 tests) covering loops, safety, shell/read bounds, budgets/hand-back<sup>G8</sup>/RPC recovery, and passive edit logging. In `scripts/magpie-eval/baseline/__tests__/baseline.wire.test.ts`, `_assertCurrentOmitsOnlyLegacyLoopExtension` verifies launch-flag and request parity: `magpie-legacy` keeps `--extension .../vendor/repetition-loop-abort.ts` once while current `magpie` omits only that flag-and-path pair and leaves all sealed wire goldens<sup>G22</sup> identical.

First-request prompt and declared-tool parity was confirmed against the real CLI (`8,210` payload bytes, `2,053` estimated tokens, +0 bytes added, exact normalized `messages` and `tools` SHA-256 hashes, ordered tools `read, bash, edit, write, vcc_recall`). Follow-up context additions occur only when a guard blocks a call or retains a spill<sup>G16</sup> (`+46` to `+73` UTF-8 bytes / `+12` to `+18` estimated tokens for guard blocks; `+36` UTF-8 bytes / `+9` estimated tokens net above stock pi for a durable spill path relative to pi's disposable launch temp path).

Supervised live checks on Node `v24.19.0` against local Ollama `0.40.21` (recorded in `docs/magpie-runtime.md`, re-verified after code review at `4f22069e4ef68f683077c8393ce9b8e8ab74e7de`) confirmed:

- Unmodified cold-load preflight failed closed (`exit 1`) when host available memory (`30.3 GiB` / `31.6 GiB`) sat below Magpie's `32.0 GiB` cold-load floor<sup>G3</sup>, touching no scratch files and creating no `guards/` directory.
- With the already-installed model pre-loaded into GPU memory using a finite 10-minute `keep_alive` warm lease<sup>G21</sup> (entering the warm-lease path while host free memory sat below the 32.0 GiB cold-load floor<sup>G3</sup>), an unmodified interactive PTY run with `--no-session` reached the TUI status footer `ready · ollama/inkling-2-mini-128k · ?/131072 · 22.7 GiB`, read `canary.txt` and `status.txt`, edited `status.txt` from `STATUS=BEFORE` to `STATUS=AFTER`, updated the status footer's verified input token count through `4144/131072 · 24.7 GiB`, returned `M4-CANARY-71`, exited `0` on `/quit`, and left a private `0700`/`0600` `plain` working-file checkpoint<sup>G23</sup> retaining exact pre-edit `STATUS=BEFORE\n` bytes.

## 10. Interface changes

Magpie is a terminal and JSON/RPC<sup>G12</sup> CLI coding harness with no web GUI, so browser screenshots are not applicable; the user-visible changes are four terminal and RPC protocol text surfaces.

**Interactive confirmation dialog (`ctx.ui.confirm` in TUI and RPC<sup>G12</sup>).** Shown once per risky operation (outside-workspace<sup>G24</sup> mutation, recursive delete, `git reset --hard`, forced `git clean`, or force push) with a timeout capped at `min(60_000, remainingMs)` and reversible escaping of control, ANSI, bidi, and boundary-space characters:

```text
Title:   Magpie confirm: write outside workspace
Message: Allow write outside workspace on:
         /tmp/external-note.txt
```

**Sanitized settlement<sup>G14</sup> hand-back<sup>G8</sup> on stderr (`Output.error`).** Emitted once at `agent_settled` when a guard stops<sup>G7</sup> a run, leaving stdout clean and setting exit code `1` in `print` and `json` modes only:

```text
❌ magpie: Magpie stopped the run: unchanged tool-turn budget exhausted (20 unchanged turns); elapsed=12.4s; turns=21/100; unchanged=20/20; guards: repetition_blocks=0, safety_blocks=1; checkpoint=/home/user/.magpie/guards/run-0123456789abcdef0123456789abcdef, baseline delta: added=0, changed=1, deleted=0; last shell failure: exit 2 (retained output=/home/user/.magpie/guards/run-0123456789abcdef0123456789abcdef/spills/bash-fedcba9876543210fedcba9876543210.log); checks unverified.
  ⚠️ Inspect workspace state with `git status` and `git diff`, review /home/user/.magpie/guards/run-0123456789abcdef0123456789abcdef/manifest.json and retained output at /home/user/.magpie/guards/run-0123456789abcdef0123456789abcdef/spills/bash-fedcba9876543210fedcba9876543210.log to compare or selectively restore files manually, then run and verify checks yourself.
```

**Interactive UI warning notification (`ctx.ui.notify` in TUI and RPC<sup>G12</sup>).** In interactive modes, Magpie also sends the combined `message` and `fix` text as a `"warning"` notification so TUI and RPC clients surface the stop summary in-band without shutting down the session:

```text
Level: warning
Text:  Magpie stopped the run: unchanged tool-turn budget exhausted (20 unchanged turns); ...; checks unverified. Inspect workspace state with `git status` and `git diff`, review /home/user/.magpie/guards/run-.../manifest.json ... to compare or selectively restore files manually, then run and verify checks yourself.
```

**Rewritten bash spill<sup>G16</sup> footer (inside `tool_result` content, `details.fullOutputPath`, and `structuredContent.full_output_path`).** Replaces pi's disposable launch temp pointer with the durable path under `<birdHome>/guards/run-<32hex>/spills/`, or substitutes the sanitized loss label while stripping invalid path metadata if retention fails:

```text
Before (stock pi):     [Showing lines 2001-4000 of 4000. Full output: /home/user/.magpie/launch-0123456789abcdef/tmp/pi-bash-abcdef0123456789.log]
After (retained):      [Showing lines 2001-4000 of 4000. Full output: /home/user/.magpie/guards/run-0123456789abcdef0123456789abcdef/spills/bash-fedcba9876543210fedcba9876543210.log]
After (loss fallback): [Showing lines 2001-4000 of 4000. Full output could not be retained]
```

## 11. Decisions

- **Register all run guard hooks once inside `extensions/magpieModelLock.ts` immediately after the model-lock session binds, removing the standalone vendor loop extension.** Stacking independent pi extensions (including standalone `vendor/repetition-loop-abort.ts`) was rejected because multiple extensions compete over stop ownership and cannot separate failed edits from verified workspace<sup>G24</sup> changes. Reverse if pi introduces a native coordinated guard pipeline with shared progress state.
- **Refuse protected targets unconditionally and require fresh per-operation confirmation for recognizable risky actions instead of a shell allowlist or blanket denial.** A shell allowlist was rejected because it interrupts routine local coding commands, and blanket denial prevents supervised recovery when a user intentionally approves a risky action. Reverse if Magpie targets unattended non-interactive execution where interactive confirmation has no operator.
- **Capture private working-file checkpoints<sup>G23</sup> as raw `0600` blobs plus a `manifest.json` under `<birdHome>/guards/run-<32hex>/` instead of `git stash create` or a private Git index.** `git stash create` was rejected because it misses untracked files and plain directories, and a private Git index still requires a second fallback mechanism for non-Git folders. Reverse if Magpie restricts operation to Git repositories only.
- **Copy full truncated bash output logs into `<birdHome>/guards/run-<32hex>/spills/` while keeping pi's stock 2,000-line / 50 KiB preview instead of summarizing or shrinking previews.** Summarizing or shrinking previews was rejected because it alters model-visible output contracts and can hide stack-trace details, while stock launch temp paths disappear at process exit. Reverse if pi persists spill<sup>G16</sup> logs outside disposable launch directories<sup>G5</sup> natively.
- **Enforce fixed 60-minute wall-time, 100-turn, and 20-unchanged-turn<sup>G18</sup> budgets with manual recovery rather than 15-minute limits, automatic budget extensions, or automatic rollback.** Shorter 15-minute caps were rejected because local inference plus exploration legitimately runs longer, and automatic rollback was rejected because it can overwrite concurrent user edits. Reverse when benchmark evidence shows a different turn or duration ceiling improves task completion without increasing runaway waste.
- **Abort checkpoint or safety scans when Git fails, emits non-excluded stderr access warnings, or hits unreadable subdirectories or Git metadata instead of falling back to a plain directory walk.** Silent fallback was rejected because broken Git metadata would silently disable `.gitignore` exclusions and risk scanning ignored secrets or dependency trees. Reverse never without an explicit opt-in flag.
- **Reuse the pure `__test` suffix helpers from `birds/magpie/vendor/repetition-loop-abort.ts` (with two erased non-null assertions) instead of registering the vendor extension or reimplementing suffix detection.** Registering the vendor extension conflicts with single stop ownership, while reimplementing the normalization and primitive-suffix math duplicates tested logic. Reverse if the vendor file is removed from the repository.
- **Log existing-file overwrites (`rewrite`) and edits without a prior read (`unread-edit`) as passive session entries via `pi.appendEntry("magpie-guards", ...)` instead of blocking unread edits<sup>G20</sup>.** Blocking unread edits was rejected until shadow observations<sup>G15</sup> measure how often local models perform valid versus harmful blind edits. Reverse in a later milestone if shadow data confirms gating unread edits improves patch quality.

## 12. Deliberately not handled

- **OS-level sandboxing and indirect script effects:** The safety boundary catches recognizable accidents in model-issued `write`, `edit`, and `bash` calls, but compilers, test runners, package scripts, or interpreters invoked from `bash` that perform indirect filesystem or network mutations are outside shell-level inspection.
- **Concurrent execution races:** Post-confirm and post-capture revalidation narrow TOCTOU windows before execution, but concurrent external filesystem mutations racing with an already-running tool remain outside user-space guarantees.
- **Trusted extensions and user shell escapes:** Explicitly trusted extensions and user-entered `!` / `!!` shell escapes (pi's interactive shortcuts for running a shell command directly from the prompt) bypass model tool-call authorization.
- **Non-recoverable external or remote mutations:** Confirmation permits an outside-workspace<sup>G24</sup> write or remote force push to proceed, but working-file checkpoint<sup>G23</sup> recovery covers working-tree regular files under `cwd` only (not external files, excluded paths, Git index staging, refs, or remotes).
- **Automatic cleanup of `<birdHome>/guards/`:** Checkpoints and retained spills<sup>G16</sup> stay on disk after exit (including under `--no-session`) until the operator inspects and deletes finished run directories manually.
- **Benchmark certification and cold-load live run under low host memory:** Guard hand-back<sup>G8</sup> reports explicitly label checks unverified (benchmark certification belongs to a later milestone), and live interactive verification exercised the warm-lease<sup>G21</sup> path (pre-warming the model with a 10-minute lease) while host available memory sat `0.4` to `1.7 GiB` below the 32.0 GiB cold-load floor<sup>G3</sup> (`31.6 GiB` and `30.3 GiB` observed).

## 13. Open questions

1. **Checkpoint retention cleanup policy:** Checkpoints and bash spills<sup>G16</sup> under `<birdHome>/guards/run-<32hex>/` are currently kept indefinitely until manual `rm -rf`. Should a later milestone add an explicit `magpie guards prune` command or TTL cap, or keep cleanup strictly manual?
2. **Shadow observation<sup>G15</sup> graduation criteria:** `magpie-guards` entries currently log `{ kind, count }` for `rewrite` and `unread-edit` with no blocking. What threshold from benchmark traces should decide whether `unread-edit` graduates to a warning or a block?

<div style="page-break-before: always"></div>

## Appendix A. Manual testing

<small>

1. Confirm Node `>=22.19.0` is active (tested on `v24.19.0`) and run the repository check gate (format check, lint, type-check, and all tests) from the repository root:

   ```sh
   node -v
   SKIP_SKILLS_INSTALL=1 pnpm check
   ```

2. Run the guard unit and real-CLI integration suites explicitly, then run the launch-flag and first-request baseline parity test:

   ```sh
   SKIP_SKILLS_INSTALL=1 pnpm --filter @avandar/magpie test -- src/guards/
   ```

   ```sh
   SKIP_SKILLS_INSTALL=1 pnpm test:scripts -- scripts/magpie-eval/baseline/__tests__/baseline.wire.test.ts
   ```

3. Verify the real-CLI safety confirmation, first-request hash parity, and budget hand-back<sup>G8</sup> suites directly:

   ```sh
   SKIP_SKILLS_INSTALL=1 pnpm --filter @avandar/magpie test -- src/guards/__tests__/cliGuardsSafety.integration.test.ts src/guards/__tests__/cliGuardsBudgets.integration.test.ts
   ```

4. To exercise a supervised live read and edit against a local Ollama daemon serving the pinned `inkling-2-mini-128k` tag, create disposable project and `MAGPIE_HOME` directories outside the repository and launch Magpie in interactive mode (if host available memory is below 32.0 GiB, warm the tag with a finite 10-minute lease first via `POST http://127.0.0.1:11434/api/generate` with `keep_alive: "10m"`):

   ```sh
   REPO_ROOT="$(pwd)"
   SCRATCH="$(mktemp -d)"
   mkdir -p "$SCRATCH/project" "$SCRATCH/home"
   printf 'M4-CANARY-71\n' > "$SCRATCH/project/canary.txt"
   printf 'STATUS=BEFORE\n' > "$SCRATCH/project/status.txt"
   cd "$SCRATCH/project" && MAGPIE_HOME="$SCRATCH/home" node "$REPO_ROOT/birds/magpie/src/main.ts" --no-session
   ```

5. Wait for the status footer to report `ready · ollama/inkling-2-mini-128k · ?/131072 · <N.N> GiB`, then enter:

   > Read canary.txt and status.txt, update status.txt from STATUS=BEFORE to STATUS=AFTER, and reply with the canary value.

6. Confirm the reply names `M4-CANARY-71` and the footer updates with a numeric verified prompt token count, then exit with `/quit` (exit code `0`) and verify the edited files and private post-exit working-file checkpoint<sup>G23</sup>:

   ```sh
   cat "$SCRATCH/project/canary.txt"
   cat "$SCRATCH/project/status.txt"
   ls -la "$SCRATCH/home/guards/"
   cat "$SCRATCH/home/guards"/run-*/manifest.json
   ```

   - **Expected:** `canary.txt` still contains `M4-CANARY-71`, `status.txt` contains `STATUS=AFTER`, `$SCRATCH/home/guards/` and `run-*/` have mode `0700`, `manifest.json` has mode `0600` with `sourceMode: "plain"`, and the captured blob for `status.txt` retains the pre-edit `STATUS=BEFORE` bytes.

7. Remove the disposable scratch directory after verification:

   ```sh
   rm -rf "$SCRATCH"
   ```

</small>

<div style="page-break-before: always"></div>

## Appendix B. Glossary

<small>

| Term                                                           | Meaning                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1** Baseline delta                                          | The count of workspace<sup>G24</sup> files added, changed, or deleted compared against the working-file checkpoint<sup>G23</sup> captured before a run's first edit. A file reverted to its exact original bytes and permissions counts as zero change.                                                                                                               |
| **G2** Bird home                                               | Magpie's persistent home directory (default `~/.magpie`, overridable via `MAGPIE_HOME`), which stores Magpie's sessions and private guard artifacts independently of other birds and plain pi. Code refers to this path as `birdHome`.                                                                                                                                |
| **G3** Cold-load floor                                         | The minimum free host memory (32.0 GiB for Magpie's prescribed model) that Magpie requires before letting Ollama load the model from disk at startup.                                                                                                                                                                                                                 |
| **G4** Compaction                                              | Summarizing or trimming earlier conversation history to stay within the model's context window. In Magpie, `@sting8k/pi-vcc` compacts history algorithmically without calling the model.                                                                                                                                                                              |
| **G5** Disposable launch directory (launch root)               | The temporary `0700` directory (`<birdHome>/launch/` or `<birdHome>/launch-<16hex>/`) that `@avandar/aiviary-core` creates for each Magpie session to hold private configuration and temp files, and deletes when Magpie exits.                                                                                                                                       |
| **G6** Git admin directory (Git administration directory)      | A directory holding Git repository metadata, such as `.git`, a linked worktree admin directory, or a bare repository containing `HEAD` alongside `objects` or `commondir`. Magpie refuses edits or deletes inside these directories.                                                                                                                                  |
| **G7** Guard stop                                              | A run-scoped halt triggered when a run exhausts a budget or repeats tool calls or assistant text. Unlike a runtime latch<sup>G13</sup>, a guard stop clears at settlement<sup>G14</sup> so interactive sessions can accept the next prompt.                                                                                                                           |
| **G8** Hand-back                                               | The single sanitized diagnostic report Magpie writes to stderr (and displays in interactive UI) when a guard stops<sup>G7</sup> a run, summarizing the stop reason, baseline delta<sup>G1</sup>, last shell failure, and manual recovery steps.                                                                                                                       |
| **G9** Primitive suffix                                        | The shortest repeating substring at the end of normalized assistant text that is not itself composed of repeats of a shorter substring. Checking the shortest repeating unit prevents tables of many short identical rows from triggering text-loop stops.                                                                                                            |
| **G10** Protected component (protected path, protected target) | A sensitive path name (`.git`, `.ssh`, `.gnupg`, `.aws`, `.env`, or `.env.*`) or protected directory root (filesystem root, workspace<sup>G24</sup> root, bird home<sup>G2</sup>, or a Git admin directory<sup>G6</sup>) that Magpie unconditionally refuses to modify or delete.                                                                                     |
| **G11** Retained path                                          | A file path captured in the checkpoint baseline or present in the preceding turn's scan that Magpie keeps checking on later turns even if `.gitignore` rules change.                                                                                                                                                                                                  |
| **G12** RPC                                                    | Pi's JSON-RPC protocol mode, used when an external UI or test harness drives Magpie over structured stdin and stdout frames instead of an interactive terminal. Like TUI mode, RPC supports interactive confirmation dialogs and warnings when `hasUI` is enabled.                                                                                                    |
| **G13** Runtime latch                                          | The process-wide permanent failure state set by Magpie's model-lock session monitor when the local model, memory floor, or prompt token check fails. Once latched, all further model calls are blocked until Magpie restarts.                                                                                                                                         |
| **G14** Settlement                                             | The final `agent_settled` boundary where pi finishes all turns, retries, steering messages<sup>G17</sup>, follow-ups, and in-flight tool work for one prompt. Magpie freezes counters, measures the final baseline delta<sup>G1</sup>, and reports any guard stop<sup>G7</sup> at settlement.                                                                         |
| **G15** Shadow observation (shadow mode)                       | Logging model editing habits into private session entries via `pi.appendEntry` without blocking, warning, or altering tool execution or model-visible messages.                                                                                                                                                                                                       |
| **G16** Spill (spill file)                                     | The full raw output log (`pi-bash-<16hex>.log`) pi writes when a bash command's output exceeds its 2,000-line or 50 KiB preview limit. Magpie copies verified spills out of the disposable launch directory<sup>G5</sup> into `<birdHome>/guards/run-<32hex>/spills/` so they remain inspectable after exit.                                                          |
| **G17** Steering message                                       | A user message submitted while Magpie is still running a prompt, which pi injects between turns without ending the current run.                                                                                                                                                                                                                                       |
| **G18** Unchanged turn (unchanged-turn)                        | A tool-bearing turn whose post-turn workspace<sup>G24</sup> scan finds no verified file change since the previous turn, including pre-checkpoint read-only turns, failed edits, identical rewrites, and unknown scans<sup>G19</sup>. Twenty consecutive unchanged turns stop the run.                                                                                 |
| **G19** Unknown scan                                           | A turn-end workspace<sup>G24</sup> check that could not verify whether files changed because scanning failed, hit file or byte limits, or encountered an incomparable file (such as a newly hard-linked or symlinked retained path<sup>G11</sup>). Unknown scans count as unchanged turns<sup>G18</sup> and clear the previous snapshot until a clean scan resets it. |
| **G20** Unread edit (unread-edit)                              | A shadow observation<sup>G15</sup> recorded when the model runs an admitted `edit` call on a file it has not successfully read with the stock `read` tool earlier in the same run.                                                                                                                                                                                    |
| **G21** Warm lease (warm-lease)                                | A local Ollama model already resident in GPU memory with an active keep-alive expiry timer (such as a 10-minute lease), letting Magpie verify residency without performing a cold load from disk.                                                                                                                                                                     |
| **G22** Wire golden                                            | A frozen recorded baseline of Magpie's initial Ollama HTTP request payload and declared tool schemas, used by parity tests to confirm new guards add zero first-request prompt or tool overhead.                                                                                                                                                                      |
| **G23** Working-file checkpoint (working-file snapshot)        | A private owner-only copy of workspace<sup>G24</sup> regular files plus a `manifest.json` saved under `<birdHome>/guards/run-<32hex>/` before a run's first admitted mutation. It stays on disk after exit (including under `--no-session`) for manual inspection and selective recovery.                                                                             |
| **G24** Workspace                                              | The canonical directory where the user launched Magpie (`ctx.cwd`), which defines the boundary for inside-versus-outside safety checks and checkpoint scanning even when launched inside a subdirectory of a larger Git repository.                                                                                                                                   |

</small>
