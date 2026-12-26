# Architecture

aiviary builds **birds**: AI agent harnesses that each feel like their own
program, built on the [pi coding agent](https://pi.dev) without forking it.
This follows the same approach as Feynman, which wraps pi the same way.

## Every bird is an independent agent

Birds share code, never configuration. `@avandar/aiviary-core` and the pinned pi
package are libraries every bird runs on; everything a person can configure
belongs to exactly one bird. Installing, configuring, or breaking one bird
never changes another, and none of them reads or writes plain pi's `~/.pi`.

| Configuration                                        | Where it lives                                                    | How a person changes it                       |
| ---------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------- |
| Settings (model, theme, keybindings, resource lists) | `~/.<bird>/agent/settings.json`, `keybindings.json`               | `/settings` inside the bird, or the files     |
| Logins and API keys saved with `/login`              | `~/.<bird>/agent/auth.json`                                       | `/login` and `/logout` inside the bird        |
| Sessions                                             | `~/.<bird>/agent/sessions/`                                       | `--continue`, `--resume`, `/new`              |
| MCP servers                                          | `~/.<bird>/agent/mcp.json`                                        | The file, or `/mcp` inside the bird           |
| Personal instructions                                | `~/.<bird>/agent/AGENTS.md`                                       | The file                                      |
| Installed pi packages, extensions, skills, prompts   | `~/.<bird>/agent/` (`npm/`, `extensions/`, `skills/`, `prompts/`) | `<bird> install <source>`, or the directories |
| Project trust decisions                              | `~/.<bird>/agent/trust.json`                                      | The trust prompt inside the bird              |
| Environment settings                                 | `<BIRD>_*` variables, such as `CROW_OFFLINE=1`                    | The shell                                     |
| Where all of the above lives                         | `<BIRD>_HOME` (default `~/.<bird>`)                               | The shell                                     |

Three things a bird reads are not bird configuration, and the design keeps
each one explicit:

- **The shell environment.** Ordinary variables, including provider keys such
  as `ANTHROPIC_API_KEY`, reach every program the shell starts, birds
  included. To give birds different accounts, use `/login` in each bird
  instead of an exported key. pi's own `PI_*` variables are the exception:
  the launcher drops every inherited one (they were set for plain pi or a
  parent session) and builds the bird's from its `<BIRD>_*` variables
  (`buildPiEnv` in `packages/core/src/launch/launch.ts`).
- **The project.** A repository's `AGENTS.md`, `.agents/skills`, and `.pi/`
  belong to the project. Birds can discover these resources according to
  their own policies. Magpie disables discovery of skills even in trusted
  projects.
- **Machine-wide skills** in `~/.agents/skills`. Each bird's skill policy
  decides whether it loads them (see below).

A change to aiviary must keep this true: never add a file, directory, or
variable that two birds read as configuration. Shared behavior goes in
`@avandar/aiviary-core` as code, and each bird opts into it from its own
package.

## How a bird runs

```
crow ──▶ birds/crow/src/main.ts ──▶ runBird (@avandar/aiviary-core)
                                       │ 1. resolve the home: $CROW_HOME or ~/.crow
                                       │ 2. prepare it: write the theme, select it once
                                       │ 3. find the bird's resources
                                       ▼
              node <pi>/cli.js --extension core/extensions/branding.ts
                               --extension birds/crow/extensions/*.ts
                               --append-system-prompt birds/crow/SYSTEM.md
                               --skill birds/crow/skills
                               --prompt-template birds/crow/prompts
                               <everything the person typed>
              env: PI_CODING_AGENT_DIR=~/.crow/agent
                   PI_<SETTING> from CROW_<SETTING> (inherited PI_* dropped)
                   AIVIARY_BRAND=<the brand as JSON>
                   PI_SKIP_VERSION_CHECK=1 unless CROW_SKIP_VERSION_CHECK says otherwise
```

pi is an ordinary dependency of `@avandar/aiviary-core` (pinned to an exact
version) and runs as a child process attached to the terminal. The bird exits
with pi's exit code. The core also exposes `parseBirdRequest` so an entry point
can apply the same help, version, and locked-model precedence before doing
bird-specific setup.

### Isolated launch primitives (opt-in)

Ordinary birds keep calling `resolvePiPackage()` and `runPi()` unchanged.
Birds and evaluation wrappers that opt into isolated execution use additional
internal helpers in `packages/core/src/`:

- **Pinned engine authentication (`src/pinnedPi/`):** `resolvePinnedPi()` reuses
  `resolvePiPackage()` for the core-relative lookup, then verifies
  `package.json` (`@earendil-works/pi-coding-agent`, version `1.8.0`, and
  `bin.pi = dist/bundle/cli.js` within the package root) plus the real path and
  SHA-256 digest of every extracted file against `src/pinnedPi/integrity.json`
  (recorded from the pnpm store distribution anchored to the lockfile's SHA-512
  tarball integrity, excluding top-level `node_modules`). Missing files, extra
  files, digest mismatches, and internal symlinks fail before spawn.
  `runPinnedPi()` (in `src/launch/launch.ts`) invokes the canonical
  `process.execPath` and verified real CLI path directly with an argv array, `shell: false`, and no PATH lookup for `pi`,
  global install, `npx`, or caller-supplied executable override.
- **Private package view (`src/privateLaunch/`):** `createPrivateLaunch()`
  validates the bird home against escaping `..` segments and unsafe symlink
  traversals, allocates an exclusive `0700` `launch` directory (using a fresh
  random `launch-<hex>` sibling only on real-directory collision for concurrent
  ordinary launches, and always giving `<home>/launch` on a fresh evaluation
  home), creates `agent/` and `package/`, copies the verified `package.json`
  with only `piConfig.configDir` changed to a random absent single component
  checked with `lstat` across `cwd` and its ancestors (including dangling
  links), and symlinks the pinned read-only `README.md`, `CHANGELOG.md`,
  `docs`, `examples`, `schemas`, and `dist` entries from the verified package
  root. Setting `PI_PACKAGE_DIR` to `package/` prevents pi's startup migrations
  and settings loads from reading or renaming project `.pi/` state without
  touching project or package files. `verifyPrivateLaunchBeforeSpawn()` rechecks
  the view and `configDir` absence immediately before spawn, and `dispose()` (as
  well as partial-creation failure handling) deletes only the owned launch tree.
- **Isolated argument parsing and local input resolution (`src/isolatedArgs/`):**
  `parseIsolatedArgs()` and `tokenizeIsolatedArgs()` mirror pi 1.8.0's
  `dist/cli/args.js` option-value consumption (including unconditional next-arg
  flags that can consume `--`, conditional `--mode`/`--use-theme`/`--tui-mode`,
  and optional `--print`/`--list-models` operands). Precedence is evaluated
  before any I/O: real `-h`/`--help`, `--pi-help`, standalone `-v`/`--version`,
  locked model flags (`--model`, `--models`, `--provider` in split, equals, and
  missing-value forms), then actionable errors for forbidden redirects
  (`--agent-dir`, `--session-dir`, `--api-key`), ambiguous equals forms on known
  flags, and management subcommands (`auth`, `config`, `install`, `remove`,
  `uninstall`, `update`, `list`, `mcp`). It also guards against pi's
  independent early `--agent-dir` scan in option-value positions and strips
  `-a`/`--approve` before the real `--` delimiter only. `resolveLocalInputs()`
  resolves explicit `--skill`, `-e`/`--extension`, `--prompt-template`,
  `--theme`, matching `--use-theme`, `--system-prompt`, `--append-system-prompt`,
  and `@file` arguments (including post-delimiter `@file` and `~`) against the
  original `cwd` and `userHome`, rejects nonlocal package specifiers and
  implicit sibling directories, materializes literal prompt values equal to
  `--agent-dir` into a private `0600` file when `promptDir` is supplied, and
  keeps literal text, argument order, and post-delimiter data intact with no
  state carried across launches. Ordinary `parseBirdRequest()` stays unchanged
  for opt-out birds.
- **Session confinement (`src/birdSessions/`):** `encodeSessionCwd()` mirrors pi
  1.8.0's `dist/core/session-manager.js` directory encoding (resolve `cwd`,
  strip one leading slash or backslash, replace every `/`, `\`, and `:` with
  `-`, and wrap in `--`). `resolveSessionArgs()` validates `home`, `agent/`,
  `sessions/`, and `<encoded-cwd>` without following symlinks, prepends one
  absolute `--session-dir <home>/agent/sessions/<encoded-cwd>` when
  `--no-session` is not passed (omitting `--session-dir` for deliberate
  `--no-session`, and preserving new sessions, `-c`/`--continue`, `-r`/`--resume`,
  `--session`, `--session-id`, and `--fork`, and never auto-resuming), and
  confines explicit path-based reads (including `--export`) to the bird's
  `agent/sessions` root. It rejects `..` traversal, prefix lookalikes, symlinked
  directories or `.jsonl` files (including dangling targets) in enumerated or
  selected paths before reading, foreign absolute paths, ambiguous session IDs,
  and invalid session IDs, opening verified headers with `O_NOFOLLOW` and inode
  checks. Before session replacement, `resolveSessionArgs()` and the exported
  `assertBirdSession()` (for the model-lock extension's `session_before_switch`
  hook) validate the target session's destination `cwd` and, when given the
  private view's `packageDir`, confirm via `readPrivateConfigDir()` that the
  generated `configDir` component is absent across that destination tree.

- **Isolated launcher (`src/isolatedPi/`):** Birds opt in by setting
  `BirdDefinition.isolation` (`writeModels` and `checkModel`) alongside
  `lockedModel` and an explicit ordered `extensionPaths` list. `runBird()`
  branches before ordinary home preparation, parses arguments once via
  `parseIsolatedArgs()`, serves `--help` and `--version` with no preparation or
  network, runs `--pi-help` inside a fresh private package view without calling
  `writeModels` or `checkModel`, and checks model readiness only before a real
  launch. `runIsolatedPi()` (and `IsolatedOptions`, exported from `src/index.ts`
  alongside additive `Output`, `askIfMissing`, and `selectOption`) composes the
  pinned engine check, private package view, sterile allowlisted environment
  (terminal, locale, `PATH`, and shell essentials only, private `HOME`,
  `USERPROFILE`, XDG roots, temp dirs, `PI_CODING_AGENT_DIR`, `PI_PACKAGE_DIR`,
  `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, and bird-only `AIVIARY_BRAND` /
  `AIVIARY_BIRD_VERSION`), exclusive `settings.json` (`enableAnalytics: false`),
  exclusive `models.json` via `writeModels`, generated theme written exclusively
  and passed with `--theme` / `--use-theme`, explicit ordered extensions
  (prepending core branding once without calling `findBirdResources()`),
  `SYSTEM.md` via `--append-system-prompt`, local input resolution (passing a
  private `promptDir` for literal `--agent-dir` prompts), and session
  confinement (passing `packageDir` for live `configDir` checks). The final argv
  emits the fixed discovery-disabling flags (`--offline --no-approve --no-skills
--no-extensions --no-mcp --no-prompt-templates --no-themes
--no-context-files`), `--model` and `--models`, then the resolved session
  arguments. Birdless calls accept only `--mode json --print` with a fresh,
  unoccupied home. `runPinnedPi()` forwards `SIGINT`, `SIGTERM`, and `SIGHUP`,
  waits for the child to exit, relays its exit code, and `runIsolatedPi()`
  disposes the private launch tree in `finally`. Ordinary opt-out birds remain
  unchanged; ordinary isolation does not sandbox commands a person runs or
  explicitly trusted local extensions.

Magpie opts into both `BirdDefinition.lockedModel` and
`BirdDefinition.isolation`. One frozen prescription (`MAGPIE_MODEL` in
`birds/magpie/src/model/prescription/prescription.ts`) drives `lockedModel` in
`birds/magpie/src/main.ts`, strict bare/`:latest` and SHA-256 digest matching,
and private registry generation; see [`docs/magpie-runtime.md`](magpie-runtime.md)
for the model contract, lock ownership, and deliberate digest replacement
policy. Instead of reading or merging persistent `~/.magpie/agent/models.json`
or `settings.json`, `writeMagpieModelsConfig()` projects only the provider and
model fields pi expects into an exclusive (`wx`, `0600`) Ollama-only
`models.json` inside each launch's `0700` private agent directory, targeting
loopback `http://127.0.0.1:11434/v1` for `inkling-2-mini-128k` (131072-token
context window, 32768 max tokens, `input: ["text"]`,
`compat.maxTokensField: "max_tokens"`), keeping runtime-only fields such as the
pinned digest and thinking default private. `checkMagpieModel()` gates every real launch before spawning pi by running
Magpie's direct loopback (`http://127.0.0.1:11434`) preflight sequence through
`createOllama()` and `ensureReady({ phase: "launch", ... })` (receiving
`fetch`, `Date.now`, `process.availableMemory`, and core `Output` callbacks
from `birds/magpie/src/main.ts`, closing its direct Undici dispatcher in
`finally`, and performing no background parent work): verifying `GET /api/tags`
(exact bare or `:latest` match, positive byte size, pinned SHA-256 digest),
`POST /api/show` (prescribed `inkling2_loop`/`nvfp4`/`mlx` build, required
capabilities, high thinking default, and a single `num_ctx 131072` directive),
and `GET /api/ps` (double-checked empty-resident cold-load admission requiring
`max(24 GiB, installed) + 8 GiB` available memory and finite `10m`
`POST /api/generate` preload, or warm verification skipping preload on healthy
long-lived/indefinite leases, followed by fresh `/api/ps` final proof) with
HTTP redirects denied and `--help`, `--version`, `--pi-help`, and rejected
flags remaining completely network-free. Magpie keeps
the base model prescribed through M9; M10 re-evaluates the adapter after the
harness is built out. `--model`, `--provider`, and `--models` are refused,
and Magpie's `magpieModelLock.ts` extension binds `bindSession()` (using one
process-wide owner on `Symbol.for("avandar.magpie.runtime.v1")`), guards
`session_before_switch` with `assertBirdSession()` (using
`ctx.sessionManager.getSessionDir()` and `PI_PACKAGE_DIR`) before opening the
target session without treating cancelled foreign switches as disposal,
verifies the full prescribed model contract via `isLockedModel()` and
`restoreMagpieModel()` before independently checking local residency on
`session_start`, reasserts the lock on `model_select` (aborting mid-generation
drift and never clearing a latched failure), wraps direct chat attempts with `installChatTransport()` and retains both a
detached process-lifetime fetch admission gate and a detached `SessionManager`
confinement gate (gating static opens/lists and prototype `getSessionDir`/fork
methods so detached interactive `importFromJsonl()` fails before copying any
foreign file into Magpie's session directory) across extension replacement
(`reload`, `new`, `resume`, `fork`, or failed `bindSession()` rollback via
`retainProcessAdmissionGate()` with single per-owner diagnostic reporting)
while retiring both gates only on final `quit` so failed reloads never leave
the child without provider or session-confinement enforcement, correlates
normal primary turns, retries, and overlapping auxiliary nonces via
`createTurnCorrelator()` and wire-stripped `before_provider_headers` tokens
(recognizing separate Magpie-issued nonces for compaction summaries while never
crediting headerless callers to primary attribution and failing stripped-header
turns closed as unverified), separates logical preparation holds from physical
in-flight streams so prepared turns never block solo auxiliary renewal, keeps
overlapping completions pending until required lease renewal succeeds, and
emits observed shortened-lease warnings once on both successful overlaps and
active-chat request failures, coordinates per-request estimation, stream usage and bare/`:latest` wire-model (`chunk.model`,
`message.responseModel`) observation, run-signal-aware post-chat verification
(`ctx.signal` into `session.complete()`, preserving ordinary cancellation
without latching), and compaction/settlement cleanup across
`before_provider_headers`, `before_provider_request`,
`after_provider_response`, `provider_stream_event`, `message_end`,
`session_compact`/`session_compact_failed`, `agent_settled`, and `tool_call`,
rejects wire-model contradictions, unverified, suspect truncated, or
unexpectedly failing assistant responses in place at `message_end` before
persistence or tool execution (replacing them with empty same-role error
content, marking any already-streamed text unreliable, and requiring a fresh
launch after correction), preserves ordinary transport errors, cancellations,
and verified `stopReason: "length"` recovery separately while failing
unrecovered one-shot runs and final truncated `print`/`json` answers nonzero
with incomplete-output diagnostics at `agent_settled`, publishes
`magpie-runtime` footer status (including the last verified reconciled input
count) via `ctx.ui.setStatus()`, emits sanitized `Output.error` diagnostics on
stderr, sets `process.exitCode = 1` for failed `json`/`print` one-shot runs
without calling `process.exit()` or shutting down blocked `rpc`/`tui` sessions,
and blocks generation (`input`, `before_agent_start`, `agent_start`,
`tool_call`, and chat sends) whenever the child is unready, detached, or
latched. Immediately after `bindSession()`, `extensions/magpieModelLock.ts` registers
the `--magpie-checks` string extension flag (`pi.registerFlag("magpie-checks",
{ type: "string", description: "JSON array of local checks" })`, with no
default), pins the first session-start `parseChecks(pi.getFlag("magpie-checks"))`
selection and canonical launch `process.cwd()` across replacements in the child
process keyed to the single `SessionOwner` (never rebasing on a resumed
session's cwd), and binds M4's run guards plus M5's evidence gate once via
`bindGuards()` (`birds/magpie/src/guards/bindGuards/bindGuards.ts`). That gives
each prompt run one wall-time timer (60 minutes), turn budget (100 turns,
allowing turn 100 to finish naturally before stopping ahead of request 101),
unchanged tool-turn budget (20 consecutive tool-bearing turns without measured
workspace progress), synchronous tool-call and streamed assistant text/thinking
repetition checks, pre-execution mutation safety classification and
per-operation confirmation, shared lazily memoized working-file checkpoints
under `<birdHome>/guards/run-<id>/`, bash timeout clamping and validated spill
retention, log-only edit habit observations, an awaited red-or-green baseline
pass before the first provider request, a private append-only `ledger.jsonl`
beside `manifest.json`, serial completion verification with at most two bounded
4 KiB repair continuations at `agent_before_settle`, a fresh final tree scan
and validated terminal `end` record before reporting once at `agent_settled`,
and sanitized stderr/UI verdicts while preserving M3's first refusal, permanent
latch, footer, and user cancellation semantics. Its explicit extension order is
core branding, `extensions/magpieModelLock.ts`, `vendor/read-dir-redirect.ts`,
and the resolved `@sting8k/pi-vcc` 0.13.1 entry (the standalone
`vendor/repetition-loop-abort.ts` registration was removed; M4's repetition
detector reuses only its pure text helpers from
`alisorcorp/pi-small-model-addons` commit
`e251d0bb5b650b30b395b61cd8de901533b3944a` without registering its handlers).
See [`docs/magpie-runtime.md`](magpie-runtime.md) for the complete M3
single-model runtime contract, M4 guard binding and budgets, M5 evidence gate
and ledger contract, M6 planning workflow, internal module boundaries, and
supervised live verification evidence on Ollama `0.40.21`.

### Opt-in Magpie planning workflow (`--magpie-plan`)

`birds/magpie/src/main.ts` reserves only a leading `--magpie-plan` (including
malformed `--magpie-plan=...` forms so planning errors never fall back to
ordinary coding) while keeping ordinary `runBird()` launches, brand, extension
order, locked model, and per-bird isolation unchanged. Planning runs
within `birds/magpie/src/planning/` (`invocationHelpers.ts`, `args/`,
`runPlanning/`, `review/`, `records/`, `applyAnswers/`, `workspace/`,
`baseline/`, `store/`, `decision/`, `readPolicy/`, `pinnedReadTool/`,
`conversation/`, `citations/`, and `sharedHelpers/`) without modifying
`@avandar/aiviary-core`, `birds/magpie-legacy`, or sealed M2 baselines:

- **Commands and states:** New runs (`--goal` or one literal after `--`,
  optional `--depth standard|full`, unchanged M5 `--magpie-checks`, optional
  `--baseline-run <id>`) and resume actions (`--resume <id>` with at most one
  of `--answers`, `--assume-defaults`, `--status`, `--approve <64-hex>`, or
  `--decline`, plus `--non-interactive`, standalone `--help`/`--version`)
  transition strictly through `questions` -> `pending` -> `approved` or
  `declined`. Only `--status` is permitted after a decision, and `--status`,
  partial `--answers`, `--decline`, and `--approve` run offline with zero model
  calls.
- **Read-only parent/child isolation:** The parent owns terminal prompts
  (`askIfMissing`, `selectOption`, `Output`, and `escapeForDisplay`), stdout
  single-JSON output, private state under `<MAGPIE_HOME>/plans/<id>/` (`0700`
  dirs, `0600` files), read-only workspace pinning, and detached historical M5
  baseline validation. When model generation is needed, it spawns Magpie itself
  with fixed internal RPC arguments (`--mode rpc --no-session
--magpie-plan-rpc <runId>.<nonce>`) and no user argv forwarding; the child
  pins deny-by-default read-only tool admission (`admitPlanningRead()`), keeps
  the prescribed `ollama/inkling-2-mini-128k` system prompt and tools
  unchanged, omits `vendor/read-dir-redirect.ts` from `extensionPaths` on
  planning RPC child launches (in addition to `vendor/read-dir-redirect.ts`
  self-disabling in planning mode), and emits authenticated `magpie-plan`
  readiness and settlement statuses. The parent closes and reaps the child on
  pause, failure, and before publishing any draft. `conversation/` launches,
  reads, and stops that child through `birds/magpie/src/rpcChild/`, the process
  code that M7 build children share. `store/` keeps the private state
  through `birds/magpie/src/privateRecords/`, the file code that also saves M7
  build records under `<MAGPIE_HOME>/builds/<id>/`.
- **M7 handoff boundary:** Planning never mutates the workspace, executes
  project checks, unlocks editing tools, or starts a build. Approving a pending
  draft writes one exclusive digest-bound `decision.json` receipt and exits;
  a build independently verifies and revalidates the approved receipt, frozen
  draft, targets, and current workspace tree before running its own checks.

### Opt-in Magpie build workflow (`--magpie-build`)

`main.ts` reserves a leading `--magpie-build` in the same way. A malformed form
is refused and never becomes a coding session. The workflow lives in
`birds/magpie/src/delivery/`, and is imported only for this command.

| Command                                        | What it does                                            |
| ---------------------------------------------- | ------------------------------------------------------- |
| `magpie --magpie-build <plan-id>`              | Builds an approved plan task by task                    |
| `magpie --magpie-build --resume <id>`          | Goes on with a stopped build at its first open step     |
| `magpie --magpie-build --resume <id> --status` | Shows a saved build without a model server              |
| `magpie --magpie-build --resume <id> --close`  | Ends a build without a model server and keeps its files |
| `magpie ... --resume <id> --open-pr <digest>`  | Opens the confirmed pull request, or goes on with that  |

If files changed since the build stopped, a resume lists them and asks. Without a
terminal it needs `--accept-changes`. `--base` and `--remote` are saved for the pull
request.

A finished build prepares one exact pull request, or says why it cannot, without the
network and without `gh`. A terminal then asks, with "Leave as is" first. A script confirms
with the digest of the pull request that it was shown. `--open-pr <digest>` checks that
nothing moved since then, and makes one branch, commit, push, and pull request. After a
failure or a crash the same command goes on where it stopped.

```text
magpie --magpie-build               parent: terminal, records, every decision
|- magpie --magpie-build-rpc        build child: all tasks in one conversation
|- magpie --magpie-build-rpc        another one for each fix, and for check runs
|- magpie --magpie-plan-rpc         review child: read-only, a new one per round
`- git, gh                          reads Git, and writes only a confirmed digest
```

The children run one after the other, never at the same time.

- **The parent decides, the child works:** The parent owns the terminal, the
  records, and every decision. One guarded child holds one conversation for all
  tasks. It edits files under the M4 guards and runs the plan's checks through
  the M5 gate, before and after each task.
- **A second model reviews the result:** It can only read. The parent runs the
  command of each problem it reports, and only a command that really fails starts a
  fix, in a child of its own. A fix that does not pass its checks is undone. There
  are at most two rounds.
- **Only records count:** The parent reads each step's ledger, scans the files,
  and compares the Git state itself. What the model says proves nothing.
- **A build never touches Git:** The child refuses commits, pushes, and `gh`. A
  branch, commit, or index that moves anyway stops the build.
- **State:** Each build is one private record under `<MAGPIE_HOME>/builds/<id>/`.
  One build at a time may work in a folder.

See "M7 Build Command" in [`docs/magpie-runtime.md`](magpie-runtime.md) for the
stage order, the messages, and how a build stops.

### Ordinary opt-in vs frozen baseline vs evaluation-only paths

aiviary separates three execution tiers that share `@avandar/aiviary-core` code
without ever sharing user configuration:

| Path                    | Entry points and home                                                                                            | Purpose and boundary                                                                                                                                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ordinary opt-in birds   | `birds/crow` (default discovery), `birds/magpie` (`~/.magpie`, `MAGPIE_*`, opts into `BirdDefinition.isolation`) | Interactive and print coding harnesses for daily work. Opt-in isolation strips ambient discovery and preserves per-bird sessions and explicit single-launch local flags (`--skill`, `-e`, `--theme`, `@file`).                                                                 |
| Frozen baseline bird    | `birds/magpie-legacy` (`@avandar/magpie-legacy`, `magpie-legacy`, `~/.magpie-legacy`, `MAGPIE_LEGACY_*`)         | Independent M1 snapshot sealed by `birds/magpie-legacy/baseline.v1.json` and `evals/magpie/goldens/magpie-legacy.v1.json`. Never imports from evolving `birds/magpie` and never reads evaluation manifests.                                                                    |
| Evaluation-only tooling | `scripts/magpie-eval/barePi/main.ts` (arm A wrapper) and `pnpm magpie-eval` (`scripts/magpie-eval/main.ts`)      | Sealed paired M2 harness (`stage`, `calibrate`, `smoke`, `run`, `report`). Calls birdless `runIsolatedPi()` with `--mode json --print` only, fresh on-disk per-attempt sessions, offline Docker containment, authenticated local Ollama relay, and sanitized non-Git archives. |

**Limits of isolation:** Ordinary bird isolation prevents pi startup migrations
and ambient configuration discovery, but does not sandbox arbitrary shell
commands a person runs or explicitly trusted local extensions. Evaluation-only
containment adds offline Docker (`network_mode: none`), root-owned worker
cgroups (`10001:10001`), per-slot relay revocation, and offline grading
containers, while still trusting the host Docker daemon, local Ollama server,
and prepared public benchmark images pinned by digest.

### What makes a bird its own program

| Piece              | Where                                                                     | How                                                                                                                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command name       | `birds/<bird>/package.json` `bin`                                         | `pnpm birds link <bird>` links it onto the PATH.                                                                                                                                                                                                                                                                                 |
| Home               | `~/.<bird>/agent`                                                         | `PI_CODING_AGENT_DIR`. Every piece of configuration lives here and is never shared (see above).                                                                                                                                                                                                                                  |
| Header             | `core/extensions/branding.ts`                                             | `ctx.ui.setHeader` draws the bird's picture beside its name in block letters (`src/header/header.ts` lays it out). The picture is drawn in the accent, and the cells its optional `artHighlight` mask marks are drawn in the theme's text color, so a picture can use two tones.                                                 |
| Title and status   | `core/extensions/branding.ts`                                             | `setTitle` and `setWorkingMessage`. pi rewrites its own title after startup and on a session rename, so the extension sets the bird's again just after.                                                                                                                                                                          |
| Theme              | `core/src/piTheme/piTheme.ts`                                             | pi's dark theme with every identity color pointed at the bird's palette, written to `~/.<bird>/agent/themes/<bird>.json` on every launch and selected once on a fresh home (isolated birds write it inside the private launch directory at `<launch>/agent/themes/<bird>.json` and pass `--theme` and `--use-theme` explicitly). |
| Instructions       | `birds/<bird>/SYSTEM.md`                                                  | Appended to pi's system prompt, so pi's tool guidance stays.                                                                                                                                                                                                                                                                     |
| Behavior           | `birds/<bird>/extensions/*.ts`, plus explicit extension paths when needed | pi extensions. Crow's `git-guard.ts` asks before every push, PR creation or merge, and hard reset. Magpie pins its local model and loads only its approved failure-path guards and compactor.                                                                                                                                    |
| Skills and prompts | `birds/<bird>/skills/`, `prompts/`                                        | Loaded with `--skill` and `--prompt-template` when the directory exists. Which other skills it sees is its skill policy (below).                                                                                                                                                                                                 |

The branding extension reads `AIVIARY_BRAND`. Without it (pi started any other
way) it does nothing, so plain pi is never rebranded.

### Known places that still say "pi"

pi's own strings that no extension hook reaches: the project-folder trust
prompt ("This allows pi to load..."), the "No models available" hint and its
documentation paths, and `--pi-help`. Changing them would need a fork or a
patch of pi, which this design avoids on purpose.

### Which skills a bird sees

The launcher explicitly passes each bird's packaged `skills/` directory
when it exists. The bird's `skillPolicy` (in `BirdDefinition`) determines
which additional skills pi discovers, unless discovery is disabled at launch.

| Policy                 | Also loads                                                                  | Birds                                                                                     |
| ---------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `everything` (default) | The bird's home skills, machine-wide `~/.agents/skills`, and project skills | Birds using pi's default discovery                                                        |
| `own-and-project`      | The bird's home skills and trusted project skills                           | crow, and brain's pigeon (brain renders its skills into the workspace's `.agents/skills`) |
| Explicit skills only   | Skills declared by the harness or supplied with `--skill` at launch         | magpie, magpie-legacy                                                                     |

Magpie and Magpie Legacy pass `--no-skills` on every session launch, so
auto-discovered skills from the user's home, the bird's home, project
`.agents/skills`, project `.pi/skills`, and installed packages add no skill
descriptions to their prompts. A person can deliberately load a skill for one
session with `magpie --skill path/to/SKILL.md`. Both birds opt into the isolated
launch policy described above, which disables every ambient resource discovery
path and preserves only explicit single-launch inputs.

`own-and-project` works through pi's own resource filter: the launcher adds
one exclusion, `!<home>/.agents/skills/**`, to the bird's `skills` setting on
every run, and removes it again if the policy changes. The absolute pattern
matches only the machine-wide directory, so the bird's own skills and project
skills are untouched, and every other entry in that setting stays the
person's.

## Packages

| Package                                             | Role                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core` (`@avandar/aiviary-core`)           | The launcher (`src/launch`, `src/runBird`), the bird's home (`src/home`), branding (`src/brand`, `src/header`, `extensions/branding.ts`), the theme (`src/piTheme`), and the setup tool (`src/setup`, `src/select`). `src/index.ts` is its public API.                                                                           |
| `birds/crow`, `birds/magpie`, `birds/magpie-legacy` | One bird each: `src/brand.ts`, `src/main.ts`, `SYSTEM.md`, and optional `extensions/`, `skills/`, `prompts/`. `birds/magpie-legacy` (`@avandar/magpie-legacy`, `magpie-legacy`, `~/.magpie-legacy`, `MAGPIE_LEGACY_*`) is the independent frozen M1 baseline snapshotted from isolated `magpie` (see `docs/magpie-baseline.md`). |
| `scripts/birds/birds.ts`                            | `pnpm birds`: finds every bird under `birds/` by its `bin` and runs the setup tool for them.                                                                                                                                                                                                                                     |

### Names

Everything this repository publishes goes under the `@avandar` npm scope,
which belongs to the `avandar` npm org. The scope says who publishes a package,
not who it is for: crow's focus on Avandar's processes belongs in its
description, not its name. A bird built elsewhere on `@avandar/aiviary-core`
is not an Avandar product and does not use the scope: brain's `pigeon` is
named by brain.

| What                            | Name                                                            | Example                             |
| ------------------------------- | --------------------------------------------------------------- | ----------------------------------- |
| A shared package in `packages/` | `@avandar/aiviary-<name>`                                       | `@avandar/aiviary-core`             |
| A bird in `birds/`              | `@avandar/<bird>`, with a `<bird>` command                      | `@avandar/crow`, `crow`             |
| A bird's Homebrew formula       | `<bird>` in the `AvandarLabs/homebrew-tap` tap (not set up yet) | `brew install avandarlabs/tap/crow` |
| The root workspace              | `aiviary`, private and never published                          |                                     |

Homebrew's own collection already has a `crow` formula (a C++ web framework),
so always install a bird by its full tap name.

## Running from source

Nothing is built. Every package runs from TypeScript with Node's type
stripping (Node 22.19 or newer, the same floor pi sets), and a linked bird
points at `birds/<bird>/src/main.ts` in this checkout. That works because a
workspace dependency resolves through its symlink to a real path outside
`node_modules`, where Node allows type stripping. It also means an edit takes
effect on the next run.

The same holds for a consumer outside this repository that links
`@avandar/aiviary-core` by path, which is how brain's `pigeon` uses it today.
Before a bird ships through Homebrew or npm, where its dependencies sit inside
`node_modules`, it needs a bundling step (for example, one `tsdown` bundle per
bird) that turns its source and `@avandar/aiviary-core` into JavaScript.

## Adding a bird

1. Copy `birds/magpie` to `birds/<name>` and rename the package
   (`@avandar/<name>`), its `bin`, and its `bird:link` / `bird:unlink`
   scripts.
2. Write `src/brand.ts`: the name, tagline, picture, block-letter banner (the
   current birds use figlet's "ANSI Shadow" font), palette, and working
   message. `src/brand.test.ts` checks it. The current pictures are drawn
   with quadrant block characters (`▘▝▖▗▀▄▌▐▚▞▛▜▙▟█`), which give each
   terminal cell a 2x2 grid of pixels, plus an `artHighlight` mask for the
   lighter tone (a magpie's white plumage, the glint in each eye). The header
   drops the picture on a terminal too narrow for it and the banner together,
   so a wider picture needs a wider terminal.
3. Write `SYSTEM.md`, and add `extensions/`, `skills/`, or `prompts/` as the
   bird needs them.
4. Add a `pnpm <name>` script at the root, run `pnpm install`, then
   `pnpm check`, and try it with `pnpm <name>`.
