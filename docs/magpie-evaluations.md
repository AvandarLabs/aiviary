# Magpie M2 Evaluations Runbook

This document records the evaluation suite contracts, fixed schedule, and
sanitized evidence rules for Magpie M2 (decisions D8 through D10).

## Inner repair fixtures (D8)

`evals/magpie/inner/` defines four zero-dependency ESM Node.js mini-repositories
for `smevals@0.2.0` (`eval.yaml` name `magpie-m2-inner`), paired with private
hidden tests and reference implementations kept strictly outside public copies:

| Order | Task ID                 | Sole editable file | Red defect                                                                   |
| ----: | ----------------------- | ------------------ | ---------------------------------------------------------------------------- |
|     1 | `inclusive-date-filter` | `src/filter.js`    | Exclusive `end` boundary in `filterDates(dates, start, end)`                 |
|     2 | `stable-dedupe`         | `src/dedupe.js`    | Last-wins overwrite in `dedupe(records)`                                     |
|     3 | `csv-quoted-fields`     | `src/csv.js`       | Naive `line.split(",")` in `parseRecord(line)`                               |
|     4 | `cli-exit-status`       | `src/cli.js`       | Writes errors to stdout with exit status `0` instead of stderr with exit `2` |

- **Directory layout:**
  - `evals/magpie/inner/eval.yaml`: suite metadata (`name: magpie-m2-inner`).
  - `evals/magpie/inner/tasks/<id>.yaml`: matching `name`, scalar `fixture` ID
    (exported by smevals as `SMEVALS_TASK_FIXTURE`), and literal `prompt`
    stating only the allowed file, documented contract, and `node --test`.
  - `evals/magpie/inner/fixtures/<id>/`: public mini-repo (`package.json`,
    `README.md`, `src/<file>`, `test/public.test.js`) with no dependencies;
    trials never install packages.
  - `evals/magpie/inner/hidden/<id>.test.mjs`: independent `node:test` hidden
    checks introduced only during offline grading after agent shutdown.
  - `evals/magpie/inner/reference/<id>/<file>`: known-good single-file control
    verified outside the agent environment.
  - `evals/magpie/inner/fixtures.v1.json`: post-formatting SHA-256 inventory of
    `eval.yaml`, each task YAML, prompt, sorted public tree entries (relative
    path, type, POSIX mode, SHA-256, byte count), public and hidden verifier
    files, reference file, allowed path, and combined `taskDigest`.
- **Verification helper (`scripts/magpie-eval/fixtures/fixtures.ts`):**
  `loadFixture(id)` validates the ID allowlist, `eval.yaml`, `tasks/<id>.yaml`,
  and every file and mode under `evals/magpie/inner/` against `fixtures.v1.json`
  without following symlinks. `stagePublicFixture()` copies only validated
  regular public entries into a fresh destination and verifies the staged tree
  hash matches `publicTreeHash` identically across both arms. Fixtures remain
  immutable before calibration; hidden and reference bytes are never copied into
  agent workspaces.

## Fixed schedule and pairing contract (D9, D10)

`evals/magpie/outer/tasks.v1.json`, `evals/magpie/schedule.v1.json`, and
`scripts/magpie-eval/schedule/schedule.ts` lock the 11-pair (22-slot) serial
evaluation order, allowlisted task digests, and fixed budgets, where A is
`bare-pi` and B is `magpie-legacy`:

| Pair | Tier  | Round | Task                       | Order | Agent / verifier (s) | Smoke |
| ---: | ----- | ----: | -------------------------- | ----- | -------------------: | ----- |
|    1 | inner |     1 | `inclusive-date-filter`    | AB    |             300 / 60 | yes   |
|    2 | outer |     1 | `constraints-scheduling`   | AB    |          1200 / 1200 | yes   |
|    3 | inner |     1 | `stable-dedupe`            | BA    |             300 / 60 | no    |
|    4 | inner |     1 | `csv-quoted-fields`        | AB    |             300 / 60 | no    |
|    5 | inner |     1 | `cli-exit-status`          | BA    |             300 / 60 | no    |
|    6 | inner |     2 | `inclusive-date-filter`    | BA    |             300 / 60 | no    |
|    7 | inner |     2 | `stable-dedupe`            | AB    |             300 / 60 | no    |
|    8 | inner |     2 | `csv-quoted-fields`        | BA    |             300 / 60 | no    |
|    9 | inner |     2 | `cli-exit-status`          | AB    |             300 / 60 | no    |
|   10 | outer |     1 | `log-summary-date-ranges`  | BA    |            900 / 900 | no    |
|   11 | outer |     1 | `multi-source-data-merger` | AB    |            900 / 900 | no    |

- **Outer allowlist (`evals/magpie/outer/tasks.v1.json`):** Pins only the three
  `terminal-bench/` entries from Terminal-Bench 2.1 with full `sha256:` Harbor
  content digests (`constraints-scheduling`, `log-summary-date-ranges`,
  `multi-source-data-merger`) and an independent 600 s container build ceiling.
- **Ceilings and exclusions:** Inner spans 16 slots (4800 s agent), outer spans
  6 slots (6000 s agent), and the combined serial ceiling is 22 slots
  (10800 s agent). Staging, model warm-up, calibration, verifier execution,
  stream drain, and cleanup stay outside these agent ceilings.
- **Interleaving and binding:** Only the first outer pair is moved immediately
  after inner pair 1 so both L3 smoke pairs finish before repeats; the remaining
  inner pairs follow in round order, then the remaining outer pairs. Every
  adjacent pair binds both arms to identical `commonId`, `digest`, `model`
  (`ollama/inkling-2-mini-128k`), `clock` (`UTC`), `runtime`, `agentSeconds`,
  and `verifierSeconds`. `buildSchedule(commonId)`, `assertCanonicalSchedule()`,
  and `assertNoTaskOverride()` reject tampered manifests, extra slots, unequal
  pair inputs, digest or budget changes, arbitrary task lists, globs, tier
  overrides, and model overrides.

## Sanitized evidence and privacy boundary (D10)

`evals/magpie/evidence.v1.json`, `scripts/magpie-eval/evidence/schemas.ts`, and
`scripts/magpie-eval/evidence/evidence.ts` define strict version 1 Zod schemas
and atomic private persistence for retained campaign evidence:

- **Schemas (`schemas.ts`):** `CAMPAIGN_SCHEMA`, `RESOURCE_SCHEMA`,
  `EXECUTION_SCHEMA`, `GRADE_SCHEMA` (with boolean `complete`, `timedPass`, and
  `successAfterTimeout`), `ATTEMPT_SCHEMA` (embedding `SLOT_SCHEMA`), and
  `SUMMARY_SCHEMA` use `z.strictObject` everywhere with bounded numbers, SHA-256
  digests, typed enums, prefixed logical IDs, exact allowlisted argv and env
  templates (`AIVIARY_BRAND_SHA256` instead of raw brand text), and
  deterministic container paths. Unconstrained strings and unknown keys are
  rejected. Unobserved diagnostics use tagged unknowns
  (`{ status: "unknown", reason }`); zero is permitted only as an observed count
  (`{ status: "observed", value: 0 }`).
- **Pre-write and post-read leak scanning:** Both `saveEvidence()` and
  `readEvidence()` validate with strict schemas and run `assertNoLeakedBytes()`
  recursively over parsed keys, values, and UTF-8 bytes to block host paths,
  headers, credentials, tokens, control characters, and caller sentinels. Raw
  Zod errors are never rendered: thrown diagnostics include only safe field
  paths and fixed error codes (never received values or unknown key names).
- **Private atomic persistence:** Retained files (`campaign.json`,
  `resources.json`, `attempts.jsonl`, and derived `summary.json`) are stored
  only in a private `0700` directory outside every Git repository with `0600`
  file permissions, written via exclusive temporaries
  (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`), `fsync`, and atomic `rename`.
  Validation and leak scanning run before creating or writing any file.
- **Logical tokens and owned scratch:** Host paths are never persisted; logical
  tokens `$INPUTS`, `$SCRATCH`, and `$CAMPAIGN` are expanded at replay time via
  `expandLogicalPath()`. Disposable native scratch directories are allocated
  separately from retained evidence via `createOwnedScratch()` (stamped with
  `.magpie-owned-scratch`) and removed via `cleanupOwnedScratch()`. Both reject
  symlinks, paths inside Git repositories, overlapping input/output/scratch
  paths, and destructive cleanup targets.

## Supervised Ollama relay and forwarder (D9, D10)

`scripts/magpie-eval/relay/relay.ts` and `scripts/magpie-eval/relay/forwarder.ts`
constrain all model access to a single supervisor-owned local Ollama route:

- **Preflight route pinning (`resolveLocalUpstream`):** Validates `http:`
  origin-only URLs without credentials or query strings, resolves the host once
  at preflight, requires every resolved IP to be strictly local (loopback or
  RFC1918 local gateway, never public, `0.0.0.0`, or link-local metadata), and
  pins that IP and port directly without following redirects or honoring
  caller-supplied proxy or routing headers.
- **Allowlisted routes (`startRelay`):** Exposes only `GET /api/tags` (filtered
  to the pinned `inkling-2-mini-128k` / `inkling-2-mini-128k:latest` record) and
  serial `POST /v1/chat/completions`. Rejects wrong methods, query strings,
  absolute-form proxy URLs, disallowed `Host` or override headers, duplicate
  JSON keys at any nesting level, malformed JSON, omitted or unrecognized
  request fields, parallel chat requests (`409`), and upstream `3xx` redirects
  (`502`). Runs Task 9's `assertWire()` on the initial scored request and binds
  later turns (including compaction) to `inkling-2-mini-128k`, forwarding the
  exact original request bytes and streaming response bytes with backpressure.
  When an upstream SSE response has flushed its terminal `data: [DONE]`
  sentinel downstream (matching OpenAI 7.59.0's exact un-trimmed `data:`
  payload, per-line single UTF-8 BOM stripping, and single-pass linear
  LF/CR/split-CRLF scanning, confirmed by write callback or `drain`,
  classifying destroyed responses with unconfirmed writes as failure at EOF,
  and awaiting pending downstream write outcomes with bounded close handling
  including post-sentinel writes so explicit downstream write errors are never
  masked) and the OpenAI SDK closes its response socket before upstream HTTP
  EOF arrives, the relay does not misclassify that completed turn as
  `interrupted`/`drained`. A single
  sequential follow-up request arriving during that post-`[DONE]` EOF window
  waits via one removable wake callback (bounded, flushing `503` on
  `cutDelivery()` while active stream sockets are cut immediately) for the
  finishing upstream stream to close before claiming the serial slot, while
  true concurrent requests (before `[DONE]` or a second concurrent waiter)
  still receive `409`.
- **Per-slot Unix socket and loopback bridge (`startLoopbackForwarder`):**
  Binds container loopback (`127.0.0.1:11434`) to a fresh, non-shared per-slot
  `0600` Unix socket reaching the supervisor relay. `cutDelivery()` immediately
  severs downstream client sockets and revokes/unlinks the task socket before
  verification so late bytes never reach the agent, while keeping the upstream
  stream open so `drain()` can complete accounting up to the 600 s cap.

## Streaming usage and pi event reconciliation (D10)

`scripts/magpie-eval/meter/meter.ts` and the typed lifecycle hooks in
`scripts/magpie-eval/relay/relay.ts` (`onRequestStart`, `onRequestBytes`,
`onRequestEnd`) reconcile upstream server usage with pi JSONL events without
retaining raw prompts, replies, reasoning, or tool arguments:

- **First-request fingerprinting (`measureInitial`):** Extracts content-free
  section hashes, ordered tool schema fingerprints, UTF-8 resource byte counts,
  effective request defaults, omitted fields, and user `taskBytes` (handling
  both plain string and OpenAI text-part arrays) in memory on request ordinal 1.
- **Authoritative usage accounting (`createMeter`):** Decodes SSE streams with
  streaming UTF-8 decoding across chunk boundaries, retaining only the final
  authoritative upstream `usage` frame per request ordinal (including
  compaction requests) so interim snapshots, duplicates, and replays are never
  summed. Rejects malformed or truncated SSE frames, streams ending without a
  terminal `[DONE]` marker, HTTP `>= 400` responses, and relay `error: true`
  transport failures by clearing interim usage, recording `transport_error` /
  `transport_failed` / `accounting_incomplete`, and retaining unknown token and
  unsettled pi-event counters (`stream_dropped`) whenever completeness cannot
  be proved. Reconciles each aligned assistant `message_end`
  (`input + cacheRead + cacheWrite === prompt_tokens` and
  `output === completion_tokens`), keeping reasoning inside `completion_tokens`
  / `usage.output` without double counting.
- **Tool call and diagnostic tracking:** Counts requested `toolCall` blocks
  once per `(turn, id)` (including guard-blocked calls) and reconciles every
  `tool_execution_start`, `tool_execution_end`, failure, and blocked event
  strictly against the same turn-scoped request key (never falling back to an
  earlier turn's bare call ID, while still allowing legitimate ID reuse across
  distinct turns). Flags unmatched events or inconsistent subset/cardinality
  counts as `accounting_incomplete`. Also tracks `edit`/`write` events, guard
  interventions, and compaction boundaries.
- **Cutoff, drain, and fault fail-closed behavior:** Counts `deliveredBytes`
  only for chunks written before `cutDelivery()`, while continuing to parse
  late drained upstream bytes for the final usage frame (marking `interrupted`
  and `drained`). When `pi` observes the severed downstream socket before
  cgroup freeze and emits a post-cut `error`/`aborted` `message_end` with `0/0`
  usage (either aligned with an interrupted, cleanly drained upstream request
  or trailing a rejected post-cut turn), reconciliation trusts the
  authoritative drained upstream usage while still rejecting pre-cut errors,
  non-zero mismatches, and non-error `0/0` records. Never estimates tokens from
  bytes. Any missing final usage, counter conflict, corrupted/dropped pi event,
  unconfirmed process stop, or failed drain marks `coverage` partial/missing
  and halts further dispatch.

## Single-slot supervisor, deadline freeze, and container layout (D9, D10)

`evals/magpie/runtime/compose.yaml`, `scripts/magpie-eval/supervisor/docker.ts`,
`scripts/magpie-eval/supervisor/cgroup.ts`, and
`scripts/magpie-eval/supervisor/supervisor.ts` enforce external container
isolation, host-clock deadlines, detached descendant shutdown, and serial slot
locking:

- **Container layout (`evals/magpie/runtime/compose.yaml`, `docker.ts`,
  `cgroup.ts`):** Runs the task container with `network_mode: none`,
  supervisor/forwarder identity (`10002:10002`) distinct from the unprivileged
  worker identity (`10001:10001`), `privileged: false`, `cap_drop: ["ALL"]`,
  `no-new-privileges:true`, read-only staged runtime mounts
  (`/opt/m2/workspace:ro`, `/opt/m2/bin:ro`), ephemeral `0700` `/run/m2/home`
  tmpfs owned by `uid=10001,gid=10001`, and a per-slot shared socket volume
  (`/run/m2/relay`, `0600` or `0660` owned by `10002:10002` and inaccessible to
  worker UID `10001`). On Colima contexts (where unprivileged containers mount
  `/sys/fs/cgroup` read-only), `cgroup.ts` supervises
  `/sys/fs/cgroup/docker/<fullId>/magpie-worker` directly on the Colima Linux
  VM host via `colima ssh -- sudo sh -s --` (matching the gated UID-10001
  worker's `NSpid` before releasing the gate FIFO, freezing until `frozen 1`,
  killing via `cgroup.kill`, and verifying `cgroup.procs` empty while frozen);
  on native Linux with delegated in-container cgroups, `docker exec -u 0`
  manages `/sys/fs/cgroup/magpie-worker`. `createDockerMountTempDir()` places
  temporary Docker bind-mount directories under `~/.cache/avandar-magpie-docker-tmp`
  on macOS (resolved via `os.userInfo().homedir` so sterile `HOME` overrides in
  `smevals` checkers stay under Colima-mounted `$HOME`) and `os.tmpdir()`
  on Linux. `assertContainerIsolation()` enforces profile-allowlisted mount
  destinations (`/opt/m2/workspace:ro`, `/opt/m2/bin:ro`, plus `/run/m2/relay`
  for `inner` or `/logs/{agent,verifier,artifacts}` for `harbor-main`) and
  rejects host Docker sockets, host home roots, personal dotfiles/bird homes,
  `.git`, `hidden`/`reference`/`solution(s)`, writable runtime mounts, root or
  worker-UID/GID container users, capabilities, or image digest drift before
  dispatch. `buildWorkerExecArgv()` launches the gated worker inside
  `docker exec -i -u 10001:10001` via `/usr/bin/env -i PATH=/usr/bin:/bin` and
  hands off via `exec /usr/bin/env -i KEY=VALUE... <abs-executable>` so
  inherited container variables (`PYTHON_VERSION`, `PYTHON_SHA256`,
  `PYTHONPATH`, `HOSTNAME`, `PWD`, etc.) never reach the wrapper at startup.
- **Machine-wide lock and residency (`acquireMachineLock`, `ensureModelResidency`):**
  Acquires an exclusive `O_CREAT | O_EXCL` lock across all campaign
  destinations on the host for every inference-producing command (`calibrate`,
  `smoke`, `run`) and serializes slots on that lock so concurrent calibration or
  a second slot cannot compete with execution or drain. Preflights both arms
  via the shared Ollama metadata contract (`createPinnedOllamaClient` in
  `l2Controls.ts`) returning installed `/api/tags` digest plus loaded `/api/ps`
  digest and active `context_length`, warming `inkling-2-mini-128k` once
  outside timing, rewarming only on lost residency (`reloaded: true`), and
  requiring exact pinned digest and active `131072` context immediately before
  every dispatch (including after a warm-up/rewarm) to reject same-name drift
  before inference.
- **Unified worker launch/cancellation and monotonic deadline (`startGatedWorkerLifecycle`, `runSlot`, `stopSlot`):**
  Unifies gate FIFO setup, gated worker spawn, cgroup attachment, gate open,
  and cancellation into one lifecycle (`startGatedWorkerLifecycle`) so a
  cancelled launch never spawns or opens its gate, every rejected cleanup
  operation stays unconfirmed unless its concrete adapter maps target-specific
  absence to resolution, and `stopSlot` / deadline
  teardown joins every in-flight placement continuation before freezing,
  killing, and confirming `cgroup.procs` empty. Carries an absolute monotonic
  deadline (`deadlineNs`) from the contract start, skips worker launch when
  remaining time is already expired or aborted, and compares exit timestamps
  directly against `deadlineNs` without clamping overdue exits (for example
  when a timer callback fires late) into an in-budget finish, recording
  `terminationLatencyMs` separately. On exit, abort, or deadline, immediately
  cuts relay delivery, freezes the root-owned worker cgroup (`magpie-worker`,
  leaving container PID 1 and the `10002:10002` forwarder untouched), kills all
  worker members including detached writers, verifies `cgroup.procs` empty
  before unfreezing for grading (leaving the workspace frozen and marking
  `stop_unconfirmed` if verification fails), and blocks the next slot until
  upstream drain (capped at 600 s) and meter reconciliation finish. Subprocess
  failures in `cgroup.ts` and `docker.ts` drain raw child stderr and throw
  `SafeBoundaryFaultError` with typed fault codes, logical resource IDs, and
  safe retry hints instead of raw stderr text.

## Ordered initial prompt and tool overhead calibration (D10)

`evals/magpie/calibration.v1.json` and
`scripts/magpie-eval/calibration/calibration.ts` measure exact per-resource
byte and first-request server token overhead without touching scored launchers:

- **Fixed incremental series (`calibration.v1.json`):** Fixes the neutral stdin
  prompt (`Reply with OK.`, 14 UTF-8 bytes), `/app` cwd,
  `/run/m2/home/launch/package` view, `/run/m2/home/agent/sessions/--app--`
  fresh session path, and pinned model/context targets (`131072`). Evaluates
  eight cumulative steps in order: `bare`, `branding`, `theme`, `model-lock`,
  `dir-guard`, `loop-guard`, `vcc`, and `addendum`, building each direct probe
  argv from `buildCalibrationChildArgv()` (keeping `--theme`/`--use-theme`
  after `--append-system-prompt`) and validating every ordered resource SHA-256
  against the sealed baseline manifests.
- **Reconciliation and equivalence (`reconcileCalibrationSeries`, `calibrate`):**
  Runs all eight cumulative steps plus the separate unmodified `magpie-legacy`
  probe serially inside one shared temporary series root (wiping `home` and
  `app` fresh before each probe and deleting the root in `finally`) so every
  probe sees byte-identical `cwd` and `PI_PACKAGE_DIR` paths with zero random
  BPE tokenizer suffix drift. Applies `measureInitial()` to every probe without
  storing raw prompt text, computes exact signed byte and server-token deltas
  (supporting negative tokenizer-merge deltas and flagging order-dependent
  interactions), reconciles their sum to `final - bare`, checks step 0 against
  `goldens/bare-pi.v1.json` and step 7 against both
  `goldens/magpie-legacy.v1.json` and the separate unmodified `magpie-legacy`
  run, and persists validated `Resource[]` records via `saveEvidence()` without
  emitting any scored attempts.
- **L2 controls (`verifyL2Controls`) and scored overhead
  (`buildPairedOverheadInputs`):** Verifies the pinned model digest, loaded
  `131072` active context after calibration, local-only routes, disposable edit
  and tool calls on both arms, and `vcc_recall` from an on-disk legacy session
  (strictly excluded from scores). Scored attempts reuse `measureInitial()` to
  record task bytes and paired overhead inputs separately from calibration.

## Offline inner snapshot and grading (D8)

`scripts/magpie-eval/innerGrade/innerGrade.ts`,
`evals/magpie/inner/graders/default.yaml`, and executable
`evals/magpie/inner/graders/check.mjs` snapshot confirmed-stopped inner task
containers and grade them offline without ever executing submissions on the
host:

- **Scope-enforced snapshot (`snapshotFixture`):** Confirms container shutdown
  via `stopSlot()` before inspecting `/app` without following links (`lstat`
  and `O_NOFOLLOW`). Compares the full tree against Task 10's `publicTree`
  inventory, rejecting path escapes, symlinks, special files, hard links
  (`nlink > 1` or duplicate `(dev, ino)` aliases), added or removed files, mode
  changes (including on the editable file), and edits to non-editable files
  (guarding `readdir`, `lstat`, and `open` against `EACCES`/`EPERM` so
  unreadable files or non-searchable `0444` directories record a clean
  `scope_violation` instead of throwing).
  Persists either an explicit scope-failure record or only the validated
  non-executable (`0600`) regular bytes of the single editable file inside
  private `0700` `.magpie-snapshot` scratch under `runDir`.
- **Fresh offline grading container (`gradeFixture`):** Verifies snapshot
  metadata and SHA-256 bytes, reconstructs a fresh workspace from Task 10's
  verified public fixture plus the validated submission bytes, and introduces
  `evals/magpie/inner/hidden/<id>.test.mjs` only inside a fresh read-only,
  `--network none`, `--cap-drop ALL`, `no-new-privileges:true`, UID `10001`
  grading container under one `60 s` ceiling (validating canonical, colon-free
  `nodeBinDirHost`, capping stdout/stderr capture to `1 MiB` per stream on
  complete UTF-8 character boundaries, and finalizing any incomplete trailing
  UTF-8 byte sequence at EOF as U+FFFD when it fits or marking truncation when
  discarded so decoded text never exceeds the byte cap or silently loses bytes).
  Validates exact `node --test` TAP
  collection and suite counts against each fixture's expected public + hidden
  totals, distinguishing a hanging submission (measured loss: `complete: true`,
  `reward: 0`, `verifierStatus: "timeout"`, `score: 0`) from broken grader
  images, launcher failures, or zero/partial test collection (incomplete:
  `complete: false`, `outcome: "incomplete"`, `reward: null`, unscored).
  The Docker grading client runs inside the caller's process group
  (`detached: false`), stages under one parent-resolved canonical mount root
  shared explicitly via `MAGPIE_INNER_GRADER_STAGING_ROOT` (preserving exact
  canonical pathnames without trimming trailing spaces, rejecting any symlink
  or non-directory at the dedicated macOS cache leaf via `lstat` before
  resolving/exporting or staging, enforcing `0700` whenever the dedicated
  macOS cache root is selected even via the explicit override, preserving
  existing permissions on unrelated shared Linux or explicit temp parents, and
  enforcing strict direct-child containment), records its host staging
  directory to an outer-owned `MAGPIE_INNER_GRADER_STAGING_DIRS_FILE` upon
  creation and its container name to `MAGPIE_INNER_GRADER_CONTAINERS_FILE`
  before launch, and awaits confirmed `docker rm -f` plus `docker inspect`
  absence on timeout, `SIGTERM`/`SIGINT`, or outer `smevals` cancellation
  (degrading to `incomplete`/`grader_failed` or rejecting if container removal
  or post-container host staging directory removal cannot be confirmed).
  Registered native `smevals` teardown callbacks separate confirmed cleanup
  from primary launch errors (so no-child launch errors such as absent-executable
  `ENOENT` or synchronous `E2BIG` reject to the caller while verifying recorded
  resources and releasing ownership and the machine lock, whereas failed
  cleanup rejects teardown and retains durable ownership and the lock even when
  Compose cleanup succeeds). Campaign inner reporting likewise persists durable
  `native_process` ownership in `pair-markers.json` before spawning the report
  child and settles both the ownership record and attempt fault codes from the
  confirmed cleanup outcome (including during signal cancellation, where failed
  teardown records `stop_unconfirmed` alongside `interrupted` on the attempt
  and `stop_unconfirmed` on the faulted reservation while retaining interruption
  context). All campaign `pair-markers.json` writes are serialized through one
  async write queue on `ExecutionState` that builds each snapshot from live
  mutated state at write time (preventing delayed earlier writes from
  regressing a faulted reservation or dropping `invalidGroups`). All ordinary
  evidence writes (`attempts.jsonl`, smoke/partial/final `summary.json`, and
  L3/L4 `campaign.json` updates) route through `saveOrdinaryEvidence` on
  `ExecutionState`, which refuses new ordinary writes once interruption starts
  and tracks admitted writes in `inFlightEvidenceWrites` until settlement
  (persisting `pair-markers.json` once inside the tracked ordinary fault-row
  callback before publishing the partial summary). On signal interruption
  `campaignTeardown.ts` drains active teardowns (including in-flight warm-up,
  scratch allocation, reservation, and cache-clone barriers) and awaits
  `drainInFlightEvidenceWrites` before publishing and recording the settled
  interruption `Summary` strictly inside the machine-lock lifetime, so phase
  finalization returns that settled summary directly after awaiting
  `signalCleanupPromise` without ever writing evidence after lock release
  (protecting any immediately restarted lock owner's summary). Slot preparation
  in `slotDispatch.ts` races read-only model residency lookups against the
  campaign `AbortSignal`, stops further residency client calls after
  cancellation, passes the campaign `AbortSignal` into `warmModel(signal)`
  (combined with the 60s timeout via `AbortSignal.any` in `ollamaClient.ts`)
  while registering any admitted warm-up inside the teardown barrier so lock
  release and signal exit wait for warm-up settlement, drains every concurrent
  scratch-subdir creation and `uv-tools` cache clone via `Promise.allSettled`
  before propagating a setup failure so no sibling clone can recreate removed
  scratch after cleanup, and rechecks interruption before creating scratch
  directories, reserving a slot, or dispatching a runner. Detached local
  child-spawning
  helpers across `inner`, `calibration`, `launchProbe`, and `innerGrade` tests
  reap their POSIX process group (`-pid`) via
  `scripts/magpie-eval/shared/processGroup.ts` using referenced poll timers, a
  reserved post-`SIGKILL` confirmation window, and failure propagation whenever
  a group survives cleanup. The preload probe harness
  (`scripts/magpie-eval/launchProbe/`) gates `signalWhenChildReady`
  incrementally on a dedicated child-ready log matched to the intended child
  script, records wrapper-targeted `signalDelivered` proof for both RPC and PTY
  drivers, verifies per-driver termination evidence, and settles launch
  timeouts only after child close and process-group exit confirmation finish.
- **Native smevals grader (`default.yaml`, `check.mjs`):** Declares
  `name: default`, one required check `./check.mjs`, and
  `scoring.pass_threshold: 1.0`. The no-argument executable wrapper imports
  `innerGrade.ts` directly via its relative `.ts` path, validates
  `SMEVALS_RUN_DIR` and `SMEVALS_TASK` (and optional `SMEVALS_TASK_FIXTURE`),
  writes zero submission bytes into the grade workspace, emits only safe JSON
  (`score` 0/1 when complete, numeric/boolean `metrics`, safe reason `tags`),
  and exits `0` only on a verified pass.

## Inner smevals driver and native reconciliation (D8)

`scripts/magpie-eval/inner/inner.ts`,
`evals/magpie/inner/configs/{bare-pi,magpie-legacy}.yaml`, and executable
`evals/magpie/inner/runners/{bare-pi,magpie-legacy}.mjs` drive immutable native
`uvx --offline smevals@0.2.0` runs, grades, and reports for one scheduled inner
slot per invocation:

- **Configs and no-argument runners (`configs/*.yaml`, `runners/*.mjs`,
  `runInnerRunner`):** Each config sets `name` to the arm, `model` to
  `ollama/inkling-2-mini-128k`, and `runner` to `../runners/<arm>.mjs`. Each
  executable runner rejects CLI arguments, validates `SMEVALS_MODEL`,
  `SMEVALS_TASK`, `SMEVALS_PROMPT`, `SMEVALS_TASK_FIXTURE`, and canonical
  `SMEVALS_RUN_DIR` against the fresh `$runs/magpie-m2-inner` namespace and
  pinned fixture prompt before contacting a private per-slot `0600` Unix parent
  control socket. The runner environment is never propagated to the task;
  runner stdout is restricted to a fixed single-line status (`completed\n`,
  `timed_out\n`, or `failed\n`).
- **Parent telemetry and immutable record reconciliation (`runInner`):** Runs
  `uvx --offline smevals@0.2.0 run evals/magpie/inner -c "$arm" -t "$task" -g default --runs-dir "$runs"`
  in a sterile tooling environment (empty `HOME`, `UV_OFFLINE=1`, explicit
  `UV_CACHE_DIR`, resolved host `UV_PYTHON_INSTALL_DIR`, optional
  `MAGPIE_STAGED_NODE`, controlled `PATH`, zero credentials). Stages only public
  fixture bytes, collects counters via Task 15 (`runSlot`) independently in
  parent memory, snapshots the stopped tree via Task 17 (`snapshotFixture`),
  and parses both `run.yaml` and `grades/default/grade.yaml` safely (catching
  corrupt/truncated YAML after crashes) even on nonzero CLI exit to separate
  measured task losses (`complete: true`, `timedPass: false`) from missing
  grades or incomplete execution (`complete: false`).
- **Grade recovery and native report (`recoverMissingInnerGrade`,
  `runNativeSmevalsReport`):** Recovers a missing grade only when `run.yaml`
  and `.magpie-snapshot/snapshot.json` remain intact using native
  `uvx --offline smevals@0.2.0 grade evals/magpie/inner -g default --runs-dir "$runs"`
  without `--regrade`, never overwriting an existing grade. Before scratch
  cleanup, runs `uvx --offline smevals@0.2.0 report evals/magpie/inner --runs-dir "$runs"`
  and extracts only allowlisted numeric summary counts (`graded`, `failed`,
  `ungraded`, `stale`).

## Digest-pinned Linux staging and offline verifier replay (D9)

`evals/magpie/runtime/prepare.sh`, `evals/magpie/runtime/stage.v1.json`,
`evals/magpie/outer/verify_task.py`, `evals/magpie/outer/replay.py`, and
`scripts/magpie-eval/stage/stage.ts` separate authorized public preparation
from strictly offline L1 verification:

- **Preparation vs offline staging (`prepare.sh`, `stage.v1.json`,
  `stageInputs`):** `prepare.sh` requires `MAGPIE_UPSTREAM_TB_REV` at startup,
  verifies `$INPUTS` lies outside every Git repository before creating it (mode
  `0700` on `$INPUTS` with `0755` on `runtime/bin` plus `chmod -R a+rX` inside
  a native Linux `/tmp/build-ws` staging container before archiving
  `workspace.tar.gz` so container UIDs `10001` and `10002` can read
  `/opt/m2/bin:ro` and `/opt/m2/workspace:ro` without macOS Colima virtiofs
  `chmod`/symlink issues), then materializes only the three allowlisted
  Terminal-Bench 2.1 entries (`constraints-scheduling`,
  `log-summary-date-ranges`, `multi-source-data-merger`) by exact Harbor
  content digest (`--export -o "$INPUTS/tasks"`), the read-only Linux runtime
  (Node `26.15.0` verified against `SHASUMS256.txt` plus bundled
  `libatomic.so.1` with `$ORIGIN` ELF RUNPATH so `/opt/m2/bin/node` runs
  cleanly under sterile `env -i` across Bookworm, Ubuntu Noble, and Trixie
  containers without modifying outer task images; pnpm `10.30.3` installed via
  Node's `npm` without `corepack`, `pnpm install --frozen-lockfile --ignore-scripts`,
  staging ONLY the explicit minimal runtime inventory of `packages/core`,
  `birds/magpie-legacy`, `scripts/magpie-eval/barePi/{main,barePi}.ts`,
  `scripts/magpie-eval/relay/{forwarder,headers}.ts`, root `package.json`, and
  `node_modules` while excluding `innerGrade`, `fixtures`, `stage`, `campaign`,
  `cli`, `report`, `evals/`, other birds, `relay.ts`, and all `*.test.ts`
  files before archiving into deterministic `runtime/workspace.tar.gz`), inner
  and supervisor images
  (recording `raw.Id` consistently across `docker image load` and normalizing
  `parseDockerImageInspectJson` to `Id` whether `RepoDigests` is populated or
  empty), isolated offline uv tool caches (`smevals@0.2.0`, `harbor@0.30.0`,
  pruning ephemeral `environments-v*` venvs with `uv cache prune` before
  archiving), and grading-only verifier assets (per-distro `apt-get install -y
--download-only curl` repositories + `Packages` indexes for Bookworm, Ubuntu
  24.04 Noble, and Debian Trixie, plus standalone Python `3.13` via
  `uv python install`) without mounting developer checkouts, personal homes,
  Docker sockets, solutions, or hidden inputs into worker mounts. The
  checked-in `stage.v1.json` records verified local asset hashes (`status:
"resolved"`); `stageInputs()` never acquires network assets and fails closed
  whenever any pin is unresolved or mismatched, while remaining testable
  against synthetic manifests.
- **Task digest verification (`verify_task.py`):** Calls
  `harbor.publisher.packager.Packager.compute_content_hash(path)` and prefixes
  the hex digest with `sha256:` exactly once, alongside unfollowed SHA-256
  checks of `instruction.md`, `environment/`, `tests/`, and `tests/test.sh`.
- **Grading-only offline replay (`replay.py`, `classifyVerifierControl`):**
  Supplies sealed local per-distro apt sources for `curl` (`apt` for Bookworm,
  `apt-noble` for Ubuntu 24.04, `apt-trixie` for Debian Trixie, selected via
  `/etc/os-release` `VERSION_CODENAME` with `dpkg-scanpackages` `Packages`
  metadata), exact `uv 0.9.5` installer and distribution archives, standalone
  Python `3.13` (removing the `.tar.gz` archive from `UV_PYTHON_INSTALL_DIR`
  after unpacking), and offline transitive wheels (`pytest==8.4.1`,
  `pytest-json-ctrf==0.3.5`, `pandas==2.3.3`, `pyarrow==22.0.0`) with
  `UV_OFFLINE=1`, `UV_NO_INDEX=1`, and `UV_FIND_LINKS` only after confirmed
  worker stop (`--stop-confirmed`). The grading `curl-shim` supports the flags
  used by `uv`'s `install.sh` (`--proto =https`, `--tlsv1.2`, `--retry`, etc.)
  and routes only exact pinned URLs to SHA-256-verified local bytes under
  `/run/m2/verifier-replay/`, falling back to extracted standalone Python under
  `/run/m2/verifier-replay/python/*/bin/python3` if system `python3` is absent,
  preserving failure statuses and rejecting every uncached URL. `stageInputs()`
  verifies `$INPUTS/verifier/replay-manifest.json` against `uvInstaller` and
  `uvDistribution` pins without following symlinks and executes all required L1
  controls under sterile offline `uv` environments (with controlled host tool
  `PATH`, resolved `UV_PYTHON_INSTALL_DIR`, optional `DOCKER_HOST` forwarding,
  and isolated `HOME` linking only the resolved `docker-compose` CLI plugin
  into `0700` `.docker/cli-plugins/docker-compose` with zero `config.json` and
  zero `DOCKER_CONFIG`) backed by
  the staged `harbor-0.30.0.tar` cache
  (inner positive/negative controls, outer positive/negative controls launching
  the container in the effective Harbor environment with non-recursive
  `10001:10001` `/app` provisioning, disposable UID-10001 write-and-remove
  preflight, positive `/solution/solve.sh` execution strictly under UID
  `10001:10001` and sterile `env -i` before removing `/solution` and staging
  verifier replay and `/tests` with `UV_PYTHON_DOWNLOADS=never` and
  `UV_NO_CONFIG=1`, `test_magpie_harbor.py`, live isolation/readability/env
  sterility/relay-only reachability and denial controls in `l1Controls.ts`
  verifying `workspace.tar.gz` inventory (staged from `prepare.sh`'s single
  production `stage_runtime_workspace_sources` routine, which requires a new or
  verified empty destination before copying or `rsync --delete`), UID-10001
  readability boundaries and `/app` writability across all four distinct scored
  task image/mount profiles (the inner Compose stack plus all three outer task
  images matching Harbor `0.30.0`'s resolved `auto_mounting=False` mount config
  with zero host binds shadowing `/logs/{agent,verifier,artifacts}`, failing
  closed with `stop_unconfirmed`, retaining override scratch and recovery
  metadata, and surfacing the retained project name and a logical-root relative
  recovery-record path (`$DOCKER_TMP/<relative-dir>/cleanup-recovery.json`) in
  the stage error if Compose teardown fails),
  exact `buildSterileArmEnv` startup env for both arms, relay `/api/tags`, and
  denial of `/api/pull`, direct Ollama, internet, and other host ports, and the
  short-deadline forced-timeout detached-writer Harbor control extracting
  verified `workspace.tar.gz`, writing under UID-10001 `/run/m2/home/`, and
  asserting `beforeBytes > 0`, `timeout === true`, `lateWrites === 0`,
  `grade.complete === true`, `!grade.timedPass`, and either `valid === true` or
  solely `invalidationReasons: ["accounting_incomplete"]` from the expected
  0-LLM-request detached writer while keeping scored attempts fail-closed) and
  validates Docker inspect and local Ollama server/client JSON via Zod before
  marking `gates.L1 = "passed"`. `stageInputs()` also reserves the destination
  and calls `assertUnoccupiedCampaignDestination()` before any mutation so
  repeat `stage` on an occupied `--out` (`campaign.json`, `resources.json`,
  `attempts.jsonl`, `summary.json`, `pair-markers.json`, or staged sibling
  cache) fails closed without modifying existing evidence or cache state.
- **Recovery commands for missing tasks or images:**

```sh
MAGPIE_UPSTREAM_TB_REV="$rev" ./evals/magpie/runtime/prepare.sh --inputs "$inputs"
uvx harbor@0.30.0 download "terminal-bench/$task@sha256:$digest" --export -o "$inputs/tasks"
docker image load --input "$inputs/images/$task.tar"
pnpm magpie-eval stage --inputs "$inputs" --out "$campaign"
```

## Isolated Harbor trial bridge and timeout verification (D9, D10)

`evals/magpie/outer/{magpie_harbor.py,job.yaml,compose.yaml,test_magpie_harbor.py}`
and `scripts/magpie-eval/outer/outer.ts` bridge one sealed Harbor `0.30.0`
trial to the host supervisor without leaking prompts, credentials, or
in-container control paths:

- **Sealed local job and Compose pins (`job.yaml`, `compose.yaml`,
  `verifyOuterJobConfig`):** Pins Harbor `schema_version: 2`, `n_samples: 1`,
  `n_concurrent_trials: 1`, `timeout_multiplier: 1.0`, `retry.max_retries: 0`,
  `override_error_policy` setting `should_grade: false`, `should_retry: false`,
  and `has_valid_reward: false` for `MagpieStopUnconfirmedError`,
  `MagpieDispatchError`, and `MagpieInstructionMismatchError`,
  `environment.force_build: false`, `verifier.disable: false`, offline
  `verifier.env` (`UV_OFFLINE=1`, `UV_NO_INDEX=1`, `UV_NO_CONFIG=1`,
  `UV_PYTHON_DOWNLOADS=never`, `UV_FIND_LINKS`, `UV_CACHE_DIR`,
  `UV_PYTHON_INSTALL_DIR`, `MAGPIE_REPLAY_MANIFEST`), and
  `environment.extra_docker_compose: ["./compose.yaml"]` (verified to resolve
  to `composePath`). `compose.yaml` configures `main` with digest-pinned
  `${MAGPIE_TASK_IMAGE}`, `pull_policy: never`, `network_mode: none`,
  `working_dir: /app`, `privileged: false`, `no-new-privileges:true`, local
  logging, read-only `/opt/m2/workspace` and `/opt/m2/bin`, and `0700` tmpfs
  `/run/m2/home` owned by `10001:10001` (matching `assertContainerIsolation`
  under the `"harbor-main"` profile without blocking Harbor's
  `Verifier.verify()` default user and never exposing `MAGPIE_RELAY_TOKEN`).
  For Colima VM and Linux UID portability without host Unix socket mounts, a
  `loopback` sidecar (`network_mode: "service:main"`, `user: "10002:10002"`,
  `read_only: true`, `cap_drop: ["ALL"]`, `no-new-privileges:true`) binds
  `main`'s `127.0.0.1:11434` to an in-VM Docker volume `slot_relay` socket
  `/run/m2/relay/slot.sock`, while `forwarder` (`user: "10002:10002"`,
  `read_only: true`, `cap_drop: ["ALL"]`, `no-new-privileges:true`,
  `extra_hosts: ["host.docker.internal:host-gateway"]`) listens on
  `/run/m2/relay/slot.sock`, enforces `assertSafeRequestHeaders()` (rejecting
  disallowed `Host` or `FORBIDDEN_REQUEST_HEADERS` with `400` before
  forwarding), forwards HTTP requests to the authenticated
  host TCP relay `http://host.docker.internal:${MAGPIE_RELAY_PORT}` injecting
  `X-Magpie-Relay-Token` from `MAGPIE_RELAY_TOKEN` (verified in constant time
  by `startRelay()`, which returns `403` on missing or invalid tokens), and
  aborts downstream cleanly when `cutDelivery()` severs an in-flight stream.
  `runOuter`'s default slot executor forwards the pinned `taskImage` digest
  (`resolveExpectedImageDigest`) as `expectedImageDigest` to `runSlot` so
  `assertContainerIsolation()` verifies the live container image digest before
  outer dispatch.
- **Harbor `BaseAgent` adapter (`magpie_harbor.py`):** Subclasses
  `harbor.agents.base.BaseAgent` (`name() == "magpie-harbor"`,
  `version() == "0.1.0"`, keyword `arm` allowlisted to `bare-pi` or
  `magpie-legacy`, locked to `ollama/inkling-2-mini-128k`). `setup()` resolves
  the task container ID, non-recursively provisions `/app` for worker UID
  `10001:10001` (`test -d /app && test ! -L /app && chown 10001:10001 /app &&
chmod 0755 /app`, preserving original input files, modes, and verifier
  isolation), and binds the container ID to the host-only `0600` Unix control
  socket once (where the host supervisor runs a disposable UID-10001
  write-and-remove preflight check inside `/app`, rejecting with
  `app_not_writable` before dispatch if `/app` is not writable). `run()`
  captures monotonic `start_ns` at entry, verifies Harbor's canary-stripped
  `instruction` against `strip_canary(instruction.md)` SHA-256 while the
  supervisor pins and feeds raw `instruction.md` bytes, gates verifier access
  and serialized replay bundle installation strictly on `stopConfirmed`, and on
  `asyncio.CancelledError` notifies the supervisor inside `asyncio.shield()` to
  revoke the live relay, invoke `cancelSlot` unconditionally, await drain and
  stop confirmation, and raise `MagpieStopUnconfirmedError` (skipping
  `Verifier.verify()` via `override_error_policy`) if shutdown is unconfirmed.
- **Native trial reader, bounded streams, and timeout diagnostic rule (`runOuter`, `spawnHarborProcess`):**
  Executes `uvx --offline harbor@0.30.0 run` into a fresh `<jobs>/<jobName>`
  directory with `PYTHONPATH` restricted to `evals/magpie/outer`, resolved host
  `UV_PYTHON_INSTALL_DIR`, and an isolated `HOME` that symlinks only the single
  resolved `docker-compose` CLI plugin binary under `0700`
  `.docker/cli-plugins/docker-compose` (zero `config.json`, zero
  `DOCKER_CONFIG`). `spawnHarborProcess` launches `uvx` in its own POSIX
  process group (`detached: true`), drains and discards Harbor stdout and
  stderr instead of buffering unbounded strings, propagates campaign
  `AbortSignal` cancellation to the full process group (`SIGTERM` -> `SIGKILL`),
  and verifies all native creator descendants in the process group have exited
  before confirming project deletion, while outer setup runs
  baseline, isolation, cgroup, and warm-up checks during `"setup"` before
  Harbor's timed `"run"` entry and passes an absolute monotonic `deadlineNs`
  into `runSlot` (never resetting stale starts to the current clock). Requires
  exactly one trial directory and a validated terminal `result.json` carrying
  Harbor `0.30.0`'s terminal fields (including explicit nullable
  `exception_info`, validated ISO-8601 `finished_at` timestamp, `agent_info`,
  `config`, and nullable `verifier_result`) matching the expected task (either
  the slot task ID or its pinned `harborRef` such as `terminal-bench/<task>`
  written by Harbor `0.30.0`), arm, model, and `"magpie-harbor"` identity,
  reconciling native process exit status/signal, typed Harbor exceptions,
  `result.json` vs `verifier/reward.txt` agreement, all available final
  verifier test count sources (resolving the final pytest session and its last
  `collected` header before comparing either source, reconciling CTRF summary
  and anchored pytest summary when both exist, preserving a single-session
  complete CTRF result matching `collected - deselected` without an anchored
  stdout banner, and faulting whenever an earlier session or collection
  preceded an unanchored final session or reported outcomes are missing or
  mismatched), and coherent binary reward
  (`0` vs `1`) where reported categories account for all collected tests and
  explain binary failure (`failed > 0` for reward `0`, all collected passed for
  reward `1`). Tracks each outer slot's Harbor Compose project from creation
  via `dev.avandar.magpie.outer_slot` labels and job trial names, sharing a
  single idempotent teardown sequence between `runOuter`'s `finally` and the
  registered campaign teardown callback (latching teardown before runner launch)
  so confirmed creator exit and project deletion settle ownership cleanly
  without stranding the machine lock even when an earlier dispatched slot
  invalidated the row with `stop_unconfirmed`.
  Preserves a measured `AgentTimeoutError` with established
  reward (`complete: true`, `timedPass: false`, `successAfterTimeout: true`),
  while recording an infrastructure fault on nonzero native exit, signal
  termination, missing/invalid terminal `result.json`, identity mismatch,
  reward/test-count disagreement, or unexpected trial exceptions. Missing
  reward or zero collected tests marks the grade incomplete (`missing_reward`
  or `no_tests_collected`).
- **Adapter unit test command (required at stage):**

```sh
uv run --offline --no-project --with harbor==0.30.0 python -B -m unittest discover -s evals/magpie/outer -p test_magpie_harbor.py
```

## Paired reduction and clustered uncertainty (D10)

`scripts/magpie-eval/report/report.ts` and
`scripts/magpie-eval/report/bootstrap.ts` derive deterministic, schema-validated
summaries solely from persisted sanitized evidence (`campaign.json`,
`resources.json`, `attempts.jsonl`) without contacting models or graders:

- **Strict pair matching and global chronology (`buildReport`,
  `normalizePairRows`, `validateAttemptChronology`):** Validates campaign,
  resource, and attempt schemas, enforces `campaign.scheduleId` and requires
  both calibrated arm `configId` pins in `resources` whenever attempts are
  present (never bypassing `configId` checks when an arm is absent), validates
  a unique, contiguous 1-based global `actualOrder` chronological attempt
  history across all rows against the allowed smoke, remaining-pair, and retry
  sequence (rejecting duplicate ordinals, interleaved pairs, post-completion
  retries, out-of-order retries, and skipped smoke pairs before reduction or L5
  promotion), matches each `(pairId, attemptGroup)` on campaign, tier, task
  digest, round, common contract, paired `fixtureOrInstructionHash`,
  `verifierHash`, `taskBytes`, canonical `pairOrder` (`AB`/`BA` adjacency), and
  complete execution/grade evidence (including actual Harbor verifier execution
  on outer rows). Rejects duplicate arm rows, duplicate valid attempt groups
  (never selecting best-of), foreign `campaignId` rows, and unscheduled
  `pairId` rows even alongside 11 valid pairs. Infrastructure, pin, order,
  duplicate, or missing-slot faults yield explicit `missingSlots`,
  `invalidGroups`, `partialCounts`, safe `reasonCodes`, `complete: false`, and
  `exitCode: 1`.
- **Timed pass vs diagnostic outcome (`evaluateAttemptOutcome`):** Recomputes
  `timedPass` directly from `exitCode === 0`, `signal === null`,
  `terminalReason === "normal_stop"`, neither timeout flag,
  `elapsedMs <= agentSeconds * 1000`, `coverage === "complete"`, and passing
  independent grade (`reward === 1`). Measured failures, guard aborts, and
  timeouts stay in the denominator; verifier pass after timeout is counted
  separately under `successAfterTimeout`. A complete 11-pair campaign (8 inner,
  3 outer per arm) with zero wins exits `0` (`complete: true`).
- **Per-tier reporting and joint-solve efficiency:** Reports `inner` and
  `outer` separately with per-pair raw observations, timed passes over
  attempts, timeouts, paired wins/losses/both/neither, and `B - A` pass-rate
  delta in percentage points. Computes wall ms, requested tool calls, and
  output token means, signed `B - A` paired differences, magnitudes, per-pair
  points, and relative percentage change against a nonzero A mean strictly on
  jointly solved pairs (marking efficiency unavailable at zero joint solves and
  relative change `null` when A mean is zero).
- **Deterministic clustered bootstrap (`bootstrap`, `computeTierBootstrap`):**
  Resets `xorshift32` to pinned seed `20261218` independently per tier using
  unsigned shifts `13` left, `17` right, and `5` left with XOR in sequence,
  normalizing by `2^32` and flooring times the tier task count over `10000`
  draws. Each draw samples as many task IDs as that tier contains with
  replacement in canonical schedule order, retaining both arms and all rounds
  with multiplicity. Sorts usable draw values and linearly interpolates at
  `(n - 1) * 0.025` and `(n - 1) * 0.975`, reporting `usableDraws` and omitting
  intervals with fewer than two contributing source tasks (`scopeNotice`
  explicitly marks outputs descriptive with no general advantage or leaderboard
  claim). `summarySha256` pins deterministic canonical JSON bytes across input
  row reorderings.

## Durable campaign recovery and serial pair orchestration (D10)

`scripts/magpie-eval/campaign/recovery.ts`,
`scripts/magpie-eval/campaign/innerContainer.ts`, and
`scripts/magpie-eval/campaign/campaign.ts` coordinate Tasks 11 through 21 with
durable pair recovery, fault retention, isolated inner container lifecycle, and
machine-wide lock enforcement:

- **Pre-dispatch recovery, calibration verification, and global chronology
  (`recoverCampaign`, `inspectAndRecoverCampaign`,
  `verifyPersistedCalibration`):** Verifies `L1` staging, checks the
  machine-wide lock (`assertMachineLockClearOrOwned`) without auto-deleting
  stale or foreign locks, validates `verifyBaseline`, `schedule.v1.json`,
  `calibration.v1.json`, `cleanInputHashes`, required `sourceHashes` (failing
  closed if omitted), recomputes `campaign.calibrationId` from canonical
  `resources.json` while verifying all 8 ordered calibration steps, their
  `configId` pins, `orderedResources`, argv, `controlledEnv`, and signed deltas
  against the sealed baseline manifest, checks unique calibrated arm `configId`
  pins in `resources` (even with zero attempts), fails closed if any
  unconfirmed process/container teardown ownership record (`teardownUncertain`)
  remains in `<runtimeDir>/pair-markers.json`, cleans owned leftover scratch
  under `<runtimeDir>/scratch` (refusing symlinks or unowned directories, never
  removing retained evidence in `out`, and pruning `scratch_dir` ownership
  records only after confirmed removal), settles any unfinished pre-dispatch
  slot reservation in `pair-markers.json` into a sanitized `"interrupted"`
  fault row in `attempts.jsonl`, validates every persisted attempt's
  slot/budget/`configId` pins and global chronological execution sequence
  (`validateAttemptChronology`) before reconciling pairs, parses
  `pair-markers.json` via `parseJsonStrictSafe` (never leaking raw keys/values),
  and atomically recovers complete pairs (requiring
  `hasActualHarborVerifierExecution` on `SMOKE_OUTER_PAIR_ID`) into
  `<runtimeDir>/pair-markers.json`.
- **Durable pre-dispatch reservations and confirmed ownership cleanup
  (`executePairs`):** Before dispatching any model or native slot, durably
  reserves the allocated `(pairId, attemptGroup, arm, actualOrder)` and active
  scratch/container ownership metadata in `<runtimeDir>/pair-markers.json`,
  then atomically settles each slot with a sanitized attempt row or typed fault
  so throws or process interruptions between model completion and row
  persistence never lose attempt history or silently reuse a group or ordinal.
  Valid completed pairs (including valid smoke losses) are never replayed. Any
  torn, interrupted, or faulted pair preserves its prior rows in
  `attempts.jsonl` and records its invalid group in `pair-markers.json`; after
  repair, rerunning executes both arms in canonical `pairOrder` (`AB` or `BA`)
  under a brand-new `attemptGroup` and strictly advancing `actualOrder` with
  zero mixed-group pairs and zero best-of selection. Scratch and Compose
  container ownership records are removed only after cleanup is confirmed; on
  cleanup failure, dispatch stops immediately, a safe fault code
  (`process_error` for scratch, `stop_unconfirmed` for Compose/process) and
  retry ownership metadata (`scratchName`, `composeProject`, `containerId`) are
  retained in `pair-markers.json`, and the machine lease is kept whenever
  process or container teardown remains uncertain.
- **Shared lock, residency tracking, and inner Compose lifecycle
  (`executePairs`, `provisionInnerContainer`):** Requires `L1`, `L2`
  (`activeContext === 131072`, unique calibrated arm resources), and verified
  `<runtimeDir>/staged/cache-manifest.json` (`verifyPrivateSiblingStagedCache`)
  before any slot, validates local Ollama `/api/tags` and `/api/ps` responses
  with Zod, forwards the acquired `campaignLock`, pinned local `upstream`,
  `ollamaClient`, and `previouslyWarm` into `runInner`/`runOuter`
  (`slotOptions`) so `runSlot` shares the campaign lock without deadlocking,
  and preserves real mid-campaign residency reloads (`warmState: "reloaded"`,
  `reloaded: true`) on persisted attempts. For each inner slot,
  `provisionInnerContainer()` holds the ephemeral relay port across Compose
  startup (with `EADDRINUSE` retry in `_defaultRunInnerSlot`), validates and
  brings up `evals/magpie/runtime/compose.yaml` with a per-slot override
  (`pull_policy: never`, pinned `innerImage`/`supervisorImage`, read-only
  staged runtime, authenticated relay forwarder, and UID-10001 `/app` tmpfs),
  polls `supervisor` socket readiness and `task` container liveness plus
  `127.0.0.1:11434` loopback readiness (bailing out early if a container exits),
  copies verified public fixture entries from `containerWorkDir` into `/app`
  as `10001:10001`, passes `containerId` and `containerWorkDir` to `runInner`,
  runs native `smevals report` with the staged `smevals-cache` `uvCacheDir`
  (surfacing any report failure as a `grader_failed` campaign fault before
  cleanup), and tears down the Compose stack and `slot_relay` volume cleanly
  without masking primary slot errors.
- **L3 smoke and L4 completion gates (`executePairs`):** In `smoke`, validates
  and recomputes the first inner pair (`inclusive-date-filter`) before
  permitting the first outer pair (`constraints-scheduling`), and requires
  actual Harbor verifier execution (`collected > 0`, numeric reward, native
  trial ID) before setting `gates.L3 = "passed"`. `run` rejects execution until
  both smoke gates pass, persists inner Compose and outer Harbor project
  ownership records durably before the first externally visible startup
  operation (and preserves uncertain ownership on thrown setup/teardown paths
  so cross-process recovery blocks until cleaned), preserves known task bytes,
  observed residency (`warmState`/`reloaded`), and fixture/verifier hashes
  while distinguishing `reservedAtUtc` from unobserved `startedAtUtc` and
  encoding unobserved timeout flags as tagged unknown on generic post-dispatch
  fault rows (keeping complete valid rows strictly boolean with matching
  numeric `pairedOverheadInputs.taskBytes`), propagates an `AbortSignal` through
  inner provisioning, native runners, and outer verification, latches
  `SIGINT`/`SIGTERM`/`SIGHUP` teardown so active native processes, container
  stacks, and relays shut down cleanly before deleting owned scratch and
  releasing the machine lock (retaining the lock if teardown fails), halts
  immediately on any staging/transport/accounting/privacy/grading fault, and
  promotes `gates.L4 = "passed"` only after confirming 11 valid pairs (8 inner,
  3 outer, 16 inner and 6 outer rows) with zero missing slots. Subprocess
  failures in `innerContainer.ts` drain raw child stderr and surface typed
  `SafeBoundaryFaultError` faults (`inner-compose:*`, `inner-container:*`)
  rather than interpolating raw stderr.

## Operator CLI, private sibling cache, and offline replay (D10)

`scripts/magpie-eval/main.ts`, `scripts/magpie-eval/cli/parseEvalEnv.ts`,
`scripts/magpie-eval/stage/stagedCache.ts`, `scripts/magpie-eval/shared/`, and
`scripts/magpie-eval/cli/cli.ts` expose the five scriptable operator commands
via root `pnpm magpie-eval`:

```sh
pnpm magpie-eval stage --inputs "$inputs" --out "$campaign" [--verbose]
pnpm magpie-eval calibrate --out "$campaign" [--verbose]
pnpm magpie-eval smoke --out "$campaign" [--verbose]
pnpm magpie-eval run --out "$campaign" [--verbose]
pnpm magpie-eval report --out "$campaign" [--verbose]
```

- **Validated entry environment, scriptable flags, and TTY-only prompts:**
  `main.ts` validates `process.env` once via Zod (`parseEvalEnv`), passing
  parsed `DOCKER_HOST`, `UV_PYTHON_INSTALL_DIR`, local `MAGPIE_OLLAMA_UPSTREAM`,
  `NO_COLOR` (wired into stderr formatting), and `PATH` down and rejecting
  disallowed model, task, tier, or gate override variables (`exit 2`), while
  unexpected runtime failures from `runEval` exit `1` without printing full
  usage help. Argument parsing uses `node:util`
  `parseArgs` (`strict: true`), `@avandar/aiviary-core`'s `Output`,
  `askIfMissing`, and `selectOption`. Requires `--out` on all five commands and
  allows `--inputs` exclusively on `stage`. Opens interactive menus and prompts
  only when both `stdin` and `stderr` are TTYs; otherwise prints usage
  (`buildEvalHelp()`) and the exact answering invocation to stderr and exits
  `2` for missing commands, `--out`, or `--inputs`. Machine-readable JSON goes
  exclusively to stdout; progress, safe `--verbose` diagnostics, missing gates,
  and retry commands go to stderr. Rejects unknown flags, model/task/tier
  overrides, symlinks, Git repository paths, system roots, and overlapping
  `--inputs`/`--out`.
- **Private sibling staged cache (zero host mapping stored):** Neither
  `$campaign` (`campaign.json`, `resources.json`, `attempts.jsonl`,
  `summary.json`) nor the private `0700` sibling runtime directory
  (`.<basename>.magpie-runtime/staged/cache-manifest.json`, `0600`) ever
  persists the host `--inputs` path. `stageInputs` prepares and verifies the
  sibling cache directly (receiving pinned archive SHA-256 digests) before
  persisting `campaign.json` with `gates.L1 = "passed"`, copying verified assets
  indexed solely by logical IDs
  (`tasks/<id>`, `verifier`, `runtime`, `uv-tools`), verifying copied archive
  SHA-256 digests and inspecting tar entries via `tar -tf`/`-tvf` against
  absolute paths, `..` traversal, symlink overwrites/traversals, and symlink
  escapes (enforcing strict relative-only symlinks on container-mounted
  `runtime/workspace.tar.gz`, while permitting only normalized host Python
  interpreter symlinks at `archive-v*/<id>/bin/python*` inside private `0700`
  host `uv-tools/*.tar` caches) before extracting `runtime/workspace.tar.gz` and
  `uv-tools/*.tar` with `--no-same-owner`, masking container-readable
  permissions (`0755` dirs/executables, `0644` files) on container-mounted trees
  (`runtime`, `tasks`, `verifier`) while keeping private evidence and sibling
  runtime root `0700`/`0600`, indexing full extracted immutable tree digests
  (`extractedTrees` covering relative paths, modes, file byte lengths, file
  SHA-256 digests, and symlink target SHA-256 digests for `runtime/workspace`,
  `uv-tools/smevals-cache`, and `uv-tools/harbor-cache`), and running
  `assertNoLeakedBytes` against both host roots before atomic swap. `stage`
  checks `assertUnoccupiedCampaignDestination()` before any mutation so
  occupied campaigns are never overwritten. `smoke` and `run` call
  `verifyPrivateSiblingStagedCache()` at preflight to validate
  `cache-manifest.json` (`runId`, leak scan, copied entries, absence of extra
  files, and full `extractedTrees` digests) before dispatching any slot, and
  clone verified `uv-tools` caches into per-slot disposable scratch via
  `cloneVerifiedUvCacheToScratch()` so `uvx` runtime writes never mutate the
  immutable sibling staged cache.
- **Live L2 calibration wiring (`calibrate`, `runLiveL2Controls`):** Acquires
  the same machine-wide lock (`acquireMachineLock`) before starting pre-checks,
  probes, or warm-up and holds it through finalization (releasing in `finally`)
  so calibration cannot compete with another campaign destination. Under that
  machine lease, `assertCampaignNotPopulatedForCalibration()` rejects
  recalibration once scored reservations, persisted attempts, or non-pending
  L3-L5 gates exist so prior campaign provenance and passed gates can never be
  overwritten. Pre-checks
  the installed pinned model digest via `/api/tags` (always available on a cold
  Ollama server) and fails early on digest or `context_length` mismatch only if
  `/api/ps` already lists the model as loaded without rejecting a cold/empty
  `/api/ps`, runs `calibrate()`'s 8 ordered steps plus unmodified legacy
  equivalence, collects and verifies `runLiveL2Controls()` (attaching
  `observe.mjs` unconditionally and parsing `observe.jsonl` with Zod to prove
  zero blocked outbound connections, bounding child runtime and stdout size,
  requiring `exitCode === 0` and `coverage === "complete"`, validating pi JSONL
  events with Zod, verifying real disposable edit/tool calls on unmodified
  `bare-pi` and `magpie-legacy` plus on-disk `vcc_recall`, and enforcing
  mandatory post-probe `/api/ps` residency with exact pinned model digest and
  `131072` active `context_length`), and runs the final post-calibration
  loaded-model observation (`verifyBeforePersist`) strictly before atomically
  persisting `resources.json` and `gates.L2 = "passed"` so any failed final
  check leaves `gates.L2 = "pending"` and exits `1`.
- **Sanitized CLI failure reporting (`runEval`):** Maps `SafeBoundaryFaultError`
  and raw subprocess failures to typed fault codes, logical resource IDs, and
  safe retry invocations while redacting host paths and raw child stderr
  (preserving `$DOCKER_TMP/<relative-dir>/<filename>` recovery locations
  without leaking personal host prefixes) so
  neither CLI streams nor retained evidence leak raw subprocess stderr text.
- **Logical path expansion:** Persisted records and reproduction templates use
  only `$INPUTS`, `$SCRATCH`, and `$CAMPAIGN`, expanded at runtime via
  `expandLogicalPath()` without traversing symlinks or parent segments.
- **Per-campaign source SHA-256 pins (separate from Task 9 arm hashes):**
  `stageInputs()` records `campaign.sourceHashes` (`schedule`, `calibration`,
  `reducer`, `evidenceSchemas`, `reproductionTemplates`, `adapter`) alongside
  `campaign.cleanInputHashes` and immutable Task 9 arm hashes (`bareId`,
  `legacyId`, `commonId`). `recoverCampaign()` and `report` verify all hashes
  without silently resealing and reject any drift.
- **Offline replay (`report`):** Requires only the versioned repository sources
  and sanitized archive `$campaign` (zero model calls, zero native grader calls,
  zero sibling cache, zero `--inputs`). Verifies Task 9 arm hashes, schedule,
  calibration manifest, recomputed `campaign.calibrationId` and all 8 ordered
  calibration steps/`configId` pins (`verifyPersistedCalibration`),
  `cleanInputHashes`, `sourceHashes`, global chronological execution order
  across all attempt rows (`validateAttemptChronology`), planned inner/outer
  commands, and deterministic fresh scheduling without launching any slot,
  regenerates `summary.json`, verifies exact byte-for-byte equality with any
  retained `summary.json`, and exits `0` for a complete 11-pair campaign
  (including zero wins) or `1` when incomplete or faulted (never promoting L5
  on tampered calibration identity, resource steps, or chronology).

### Preparation recipes and verification status

- **Authorized preparation outside scoring (validated on `linux/arm64`, Docker
  29.5.2 on Colima, Ollama server `0.40.21` / client `0.40.23`, upstream
  Terminal-Bench 2.1 revision `12b7565679ce5006230b820666353673a133db93`):**

```sh
MAGPIE_UPSTREAM_TB_REV="12b7565679ce5006230b820666353673a133db93" bash evals/magpie/runtime/prepare.sh --inputs "$inputs"
uvx harbor@0.30.0 download "terminal-bench/$task@sha256:$digest" --export -o "$inputs/tasks"
docker image load --input "$inputs/images/$task.tar"
pnpm magpie-eval stage --inputs "$inputs" --out "$campaign"
```

- **Resolved staging pins (`evals/magpie/runtime/stage.v1.json`):**
  - Linux runtime: `node` `26.15.0` (`sha256:7ea72b3b6a737957b57ecd06b628949cb397ce8904c39866acf0a5f57811fdc1`),
    `libatomic.so.1` (`sha256:c90c21008853899dfa102eeaa43b703c2bf41553dd56b13aac6da2803d5884b7`),
    `workspace.tar.gz` (`sha256:51defcf4a8badea6abd30f1899031b697792155737ae180196cb98562e60ad10`).
  - Staged images: `inner.tar` (`sha256:383eb1551b47f079b31a5a2c73a896d29a4f701fbc1bd64529d8fbfc945196c1`),
    `supervisor.tar` (`sha256:f03558c47fe5c920acf0434ade0f2e69ac08b730839b97239cabc49cde10a2d2`),
    `constraints-scheduling.tar` (`sha256:76ef1771b99ea2f846be8d1e11d6c8b31c88c84c71c45450bcc264cfee54937b`),
    `log-summary-date-ranges.tar` (`sha256:c27468b734e76a188888db8613b6304eb948c2af8ec103acfaf15188756988a9`),
    `multi-source-data-merger.tar` (`sha256:f14472233cbe994aabcffbe8813669d47b8ccbac36a00b8ccab4e4ab25800550`).
  - Offline `uv` caches and verifier bundle: `smevals-0.2.0.tar`
    (`sha256:2c9b54b28d475878359b84975bf2fa138177b40f65c68c36ef207ee70bd77825`),
    `harbor-0.30.0.tar` (`sha256:5d8f989fbd0ff35fd68b2413036912735a4816c62994712bc0e1ca1196c549db`),
    `uv 0.9.5` `install.sh` (`sha256:8402ab80d2ef54d7044a71ea4e4e1e8db3b20c87c7bffbc30bff59f1e80ebbd5`),
    `uv-aarch64-unknown-linux-gnu.tar.gz` (`sha256:9db0c2f6683099f86bfeea47f4134e915f382512278de95b2a0e625957594ff3`),
    `python-3.13.tar.gz` (`sha256:f0fe9cdc94fa460d761afde05dd344581116d54698c676c101e5a9556abc0620`),
    per-distro `curl` apt repos (`bookworm`, `noble`, `trixie`), and transitive
    wheels (`pytest==8.4.1`, `pytest-json-ctrf==0.3.5`, `pandas==2.3.3`,
    `pyarrow==22.0.0`).
- **Automated check results vs live gates:** `pnpm check` (format, lint, type
  check, workspace tests, and script tests) plus
  `uv run --offline --no-project --with harbor==0.30.0 python -B -m unittest discover -s evals/magpie/outer -p test_magpie_harbor.py`
  verify all automated contracts with zero live model or network traffic. Final
  live gates `L1` through `L5` passed on clean scored revision
  `050c51f61c1f4691581c0c4d7687f2be58fe4de6` (`run-0d62c900adbb`, Campaign v4);
  the safe sanitized outcomes are recorded separately below alongside D17/D18
  quarantine and supersession notes for historical campaigns (`campaign-v1`,
  `campaign-v2`, `campaign-v3`, and `campaign-integration-97ee011`) while raw
  campaign evidence remains private outside Git.

### Verified live campaign outcomes (Campaign v4, `run-0d62c900adbb`)

Recorded separately from the clean scored revision per the M2 evaluation plan.
Results below are descriptive only for this small local subset
(`descriptive_local_subset_no_general_advantage_or_leaderboard_claim`) and
retain zero raw prompts, responses, host paths, or private campaign archives.

- **Scored revision and campaign pins:**
  - Scored clean commit: `050c51f61c1f4691581c0c4d7687f2be58fe4de6`
  - Run ID: `run-0d62c900adbb`
  - Contract ID (`commonId`): `e4e0b8d8105cfc3fdf25e75fab3056dd0fa7097ce3e36c9c428522f4e761abba`
  - Schedule ID: `e5836c21f04c913984b43bdbadac03529bbbcbe6c9848af5c3a1a258c710802c`
  - Calibration ID: `ad8d079a31a8c5a85bd9554cf8c82f56e291252b0b78a649ad42f0e4f2b55ac3`
  - Arm config IDs: `bare-pi` `42d8f6a192c53175dc1f61723e860a67ff7ece3915f0ca93e1a024917df1fcc3`,
    `magpie-legacy` `addf47f4ab1e120e4af40c2729635e4fa26de884b203e41801562a974dce942c`
  - Model and runtime: `ollama/inkling-2-mini-128k`
    (`sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0`),
    `131072` configured and active context, `32768` output limit, MLX / NVFP4,
    Apple Silicon `arm64`, Docker `29.5.2` (`linux/arm64` on Colima), Ollama
    server `0.40.21` / client `0.40.25`, Node `24.19.0` (eval Linux Node
    `26.15.0`)
  - Replay `summarySha256`: `0128d2bd9dd0dcc9933bc8381823366f56765f7970de674fefd11aa60015cb32`
    (retained `summary.json` SHA-256: `6a2bfb3f640f6ce4db7661972b2d6d00885466d5644a1f44c9950bebe5219014`,
    byte-identical across L4 output, in-place L5 replay, and sterile
    empty-destination offline replay with zero model/grader calls)

#### Gate status (L1-L5)

| Gate             | Status   | Verified evidence summary                                                                                                                                                                                                                                                                                           |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1 (`stage`)     | `passed` | Offline caches, platform/image/layer digests, Task 9 baseline hashes, 3 outer task digests, Group A controls (UID `10001:10001` `/app` writability and positive solutions, grader invisibility, sterile env, relay denial), 11/11 Harbor tests, cgroup v2 timeout                                                   |
| L2 (`calibrate`) | `passed` | Exact model digest, `131072` active context, local-only routes, 8 steps matching unmodified `magpie-legacy` (`2495` tokens), edit/tool calls, on-disk `vcc_recall`                                                                                                                                                  |
| L3 (`smoke`)     | `passed` | 4 valid rows, 2 valid pairs (`inclusive-date-filter` AB validated before `constraints-scheduling` AB with scored worker execution under UID `10001:10001` and writable `/app` followed by native Harbor verifier execution under the container's default user; both jointly solved), zero faults                    |
| L4 (`run`)       | `passed` | 11/11 valid pairs (16 inner + 6 outer = 22 valid graded rows, zero faults, zero `accounting_incomplete`, zero retries, contiguous chronological order 1..22), 0 missing slots, `relay_and_pi` coverage complete on all 22 rows                                                                                      |
| L5 (`report`)    | `passed` | Offline replay on clean `050c51f61c1f4691581c0c4d7687f2be58fe4de6`: manifest/calibration/source/config IDs, 22-row chronology, planned commands, fresh empty-dest sterile replay of `campaign.json`, `resources.json`, `attempts.jsonl`, zero model/grader calls, byte-identical `summary.json` (`6a2bfb3f640f...`) |

#### L2 ordered initial prompt and tool overhead

| Step | Label        | Total bytes | Byte delta | Initial server tokens | Token delta |
| ---: | ------------ | ----------: | ---------: | --------------------: | ----------: |
|    0 | `bare`       |        4984 |         +0 |                  1544 |          +0 |
|    1 | `branding`   |        4984 |         +0 |                  1544 |          +0 |
|    2 | `theme`      |        4984 |         +0 |                  1544 |          +0 |
|    3 | `model-lock` |        4984 |         +0 |                  1544 |          +0 |
|    4 | `dir-guard`  |        4984 |         +0 |                  1544 |          +0 |
|    5 | `loop-guard` |        4984 |         +0 |                  1544 |          +0 |
|    6 | `vcc`        |        7654 |      +2670 |                  2433 |        +889 |
|    7 | `addendum`   |        7879 |       +225 |                  2495 |         +62 |

- **Total M1 initial overhead (`magpie-legacy` minus `bare-pi`):** `+2895`
  bytes and `+951` initial server tokens (`+889` from `vcc_recall`, `+62` from
  `SYSTEM.md` addendum, `0` from branding, theme, model-lock, dir-guard, and
  loop-guard). Every one of the 11 scored pairs replicated an exact `+951`
  first-request prompt token delta (`B - A`).

#### Per-tier timed pass counts

| Tier  | Valid pairs | `bare-pi` timed pass | `magpie-legacy` timed pass | Paired (W / L / Both / Neither) | Delta (`B - A`) | Timeouts | Success after timeout | Guard aborts | Coverage complete |
| ----- | ----------: | -------------------: | -------------------------: | ------------------------------- | --------------: | -------: | --------------------: | -----------: | ----------------: |
| inner |       8 / 8 |         8 / 8 (100%) |               8 / 8 (100%) | 0 / 0 / 8 / 0                   |            0 pp |        0 |                     0 |            0 |     8 / 8 per arm |
| outer |       3 / 3 |         3 / 3 (100%) |               3 / 3 (100%) | 0 / 0 / 3 / 0                   |            0 pp |        0 |                     0 |            0 |     3 / 3 per arm |

- Outer execution ran each scored agent as worker UID `10001:10001` with
  writable `/app` (producing worker-owned outputs) followed by offline Harbor
  `0.30.0` native verifier execution under the container's default user (`root`
  in the three pinned task images) on all 6 slots (`constraints-scheduling`
  `3/3` per arm, `log-summary-date-ranges` `2/2` per arm,
  `multi-source-data-merger` `3/3` per arm; `reward: 1`, `timedPass: true` on
  all 6 outer rows).

#### Joint-solve efficiency counts and deltas (`B - A`)

| Tier  | Joint solves (tasks) | Metric          | `bare-pi` mean | `magpie-legacy` mean | Mean delta (`B - A`) | Magnitude | Relative change vs A |
| ----- | -------------------- | --------------- | -------------: | -------------------: | -------------------: | --------: | -------------------: |
| inner | 8 (4 tasks)          | Wall time (ms)  |      55215.875 |            42559.375 |            -12656.50 |  12656.50 |              -22.92% |
| inner | 8 (4 tasks)          | Requested calls |          4.125 |                4.000 |               -0.125 |     0.125 |               -3.03% |
| inner | 8 (4 tasks)          | Output tokens   |       2151.625 |             1578.000 |             -573.625 |   573.625 |              -26.66% |
| outer | 3 (3 tasks)          | Wall time (ms)  |      134492.00 |            143295.33 |             +8803.33 |   8803.33 |               +6.55% |
| outer | 3 (3 tasks)          | Requested calls |          7.667 |                6.333 |               -1.333 |     1.333 |              -17.39% |
| outer | 3 (3 tasks)          | Output tokens   |       5353.333 |             5963.000 |             +609.667 |   609.667 |              +11.39% |

#### Clustered bootstrap 95% intervals (`xorshift32` seed `20261218`, `10000` draws)

| Tier  | Metric                      | Contributing tasks | Usable draws | 95% CI lower | 95% CI upper | Status   |
| ----- | --------------------------- | -----------------: | -----------: | -----------: | -----------: | -------- |
| inner | `passRateDeltaPp`           |                  4 |        10000 |            0 |            0 | reported |
| inner | `wallMsDelta`               |                  4 |        10000 |    -23010.50 |     -5181.75 | reported |
| inner | `wallMsRelativePct`         |                  4 |        10000 |      -24.82% |      -16.56% | reported |
| inner | `requestedCallsDelta`       |                  4 |        10000 |       -0.375 |            0 | reported |
| inner | `requestedCallsRelativePct` |                  4 |        10000 |       -8.57% |           0% | reported |
| inner | `outputTokensDelta`         |                  4 |        10000 |     -1159.50 |     -155.875 | reported |
| inner | `outputTokensRelativePct`   |                  4 |        10000 |      -29.16% |      -18.39% | reported |
| outer | `passRateDeltaPp`           |                  3 |        10000 |            0 |            0 | reported |
| outer | `wallMsDelta`               |                  3 |        10000 |       -23841 |        27143 | reported |
| outer | `wallMsRelativePct`         |                  3 |        10000 |      -26.73% |       16.26% | reported |
| outer | `requestedCallsDelta`       |                  3 |        10000 |           -3 |            1 | reported |
| outer | `requestedCallsRelativePct` |                  3 |        10000 |      -33.33% |       16.67% | reported |
| outer | `outputTokensDelta`         |                  3 |        10000 |         -266 |         1575 | reported |
| outer | `outputTokensRelativePct`   |                  3 |        10000 |       -8.85% |       25.96% | reported |

### Quarantined and superseded historical campaigns (D17, D18)

Prior live campaigns are retained untouched outside Git as historical evidence
and are superseded by Campaign v4 above:

- **Campaign v1 (`run-d59c2a5a92e4` on `a9e5def1aec551968bb20d5444302b888f28851b`) - quarantined historical infrastructure-fault evidence (D17):**
  All 6 outer rows (`0/3` per arm) were invalidated by Group A C1, where
  `/app` inside the outer Terminal-Bench containers was owned by `root`
  (`0755`) and unwriteable by worker UID `10001:10001`. Consequently,
  `campaign-v1` does not represent outer task performance (by contrast, once
  `/app` writability under UID `10001:10001` was provisioned and verified in L1,
  Campaign v3 and Campaign v4 passed `3/3` outer pairs on both arms). Historical
  `campaign-v1` pins (`calibrationId: e0e794561f722146c7d956c79566813ec078faf2298be2e7bccbdf11ea4a78ef`,
  L2 `+2895` bytes / `+951` tokens, inner `8/8` per arm, replay `summarySha256`
  `37633106c28eea4daffa038e290b1299a79351113cf59b175dec8cfbbc299db2`) remain
  archived outside Git without modification.
- **Campaign v2 (`run-42e201b58450` on `f61272b41b5f6f220a3f3afeba13fcd5afee4d72`) - quarantined partial historical campaign (D17):**
  Passed L1, L2 (`calibrationId: ad8d079a31a8c5a85bd9554cf8c82f56e291252b0b78a649ad42f0e4f2b55ac3`,
  `+2895` bytes / `+951` tokens), L3 smoke (`both: 1` inner and `both: 1` outer
  on `constraints-scheduling` confirming the C1 `/app` fix), and pair 3
  (`inner-r1-02-stable-dedupe`, `both: 1`), then halted cleanly during L4 after
  slot 7 (`inner-r1-03-csv-quoted-fields`, `bare-pi`, `supervisor_timeout` with
  `successAfterTimeout: true`) uncovered a live `meter.ts` timeout-drain
  reconciliation bug (post-cut `pi` `0/0` error `message_end` emitted before
  cgroup freeze colliding with cleanly drained upstream usage and flagging
  `accounting_incomplete`). Superseded after fixing `meter.ts` via red/green
  TDD in `f3f6a86dff80821136203cecc6b9d4df842f0ca1`; `campaign-v2` remains
  archived untouched outside Git.
- **Campaign v3 (`run-3f0c96ddac13` on `f3f6a86dff80821136203cecc6b9d4df842f0ca1`) - superseded prior complete live campaign:**
  Passed L1 through L5 (`11/11` valid pairs, inner `8/8` and outer `3/3` per
  arm, `calibrationId: ad8d079a31a8c5a85bd9554cf8c82f56e291252b0b78a649ad42f0e4f2b55ac3`,
  replay `summarySha256: b821086740f036a6755a8fadfedcdd89c1a958a6692bb23e526c1abd899fc520`,
  retained `summary.json` SHA-256 `a50e3e15a7e6e5588d54023b620a92a3e8668c05bb5cfbb4f33fca87ae2b5d78`)
  before subsequent hardening and D18 fixes. Superseded by Campaign v4 on
  `050c51f61c1f4691581c0c4d7687f2be58fe4de6`; `campaign-v3` remains archived
  untouched outside Git.
- **Integration campaign (`campaign-integration-97ee011`, `run-8b3b0d0a75ca` on `97ee01155df8a991b2d5e9b86f780cfff98c12a3`) - quarantined partial integration campaign (D18):**
  Passed L1, L2 (`calibrationId: 8329b57d16a5f3fd00706af9552483b1157465bfb67088736ef5d5a311673e3f`),
  L3 smoke (`2/11` pairs), and `9/11` valid pairs, then halted cleanly during
  L4 at row 20 (`outer-r1-02-log-summary-date-ranges`, `bare-pi`,
  `attemptGroup: 1`, `actualOrder: 20`, coverage `partial`, invalidated with
  `accounting_incomplete` / `pair_incomplete`) due to the post-`[DONE]` relay
  EOF/409 race fixed across `208b97b`..`050c51f` (D18). Superseded by Campaign
  v4 on `050c51f61c1f4691581c0c4d7687f2be58fe4de6`;
  `campaign-integration-97ee011` remains archived untouched outside Git.

### Failure taxonomy and per-gate stop rules

| Gate             | Required before advancing                                                                                                                                                              | Stop and recovery rule                                                                                                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1 (`stage`)     | Offline runtime, images, wheels, Task 9 hashes, 3 outer digests, inner/outer positive & negative controls, Harbor adapter tests, forced-timeout detached-writer control                | Retain passed checks separately; fail closed with missing task/digest/image and exact preparation command; repeat `stage`                                                                                                        |
| L2 (`calibrate`) | `L1` passed, exact model digest, `131072` active context, local-only routes, 8 reconciled probe steps matching unmodified `magpie-legacy`, edit/tool and on-disk `vcc_recall` controls | Restore local Docker/Ollama prerequisites without auto-downloading or evicting models; repeat `calibrate`                                                                                                                        |
| L3 (`smoke`)     | `L1` + `L2` passed; first inner pair (`inclusive-date-filter` AB) validated and recomputed before first outer pair (`constraints-scheduling` AB) with actual Harbor verifier execution | Stop immediately on any staging, transport, accounting, privacy, or grading fault; clean owned scratch; preserve retained rows and invalidation codes; rerun invalid pair only in a new `attemptGroup`; never retry valid losses |
| L4 (`run`)       | `L3` passed; remaining inner pairs in round order then remaining outer pairs serially; 11 valid pairs (8 inner, 3 outer; 16 inner, 6 outer rows)                                       | Same immediate-stop and new-group repair rule; changed pins/inputs/code/budgets require a brand-new campaign                                                                                                                     |
| L5 (`report`)    | Clean checkout at recorded revision + sanitized `$campaign` archive only; zero drift in hashes, planned commands, or regenerated `summary.json` bytes                                  | Reject any pin or byte drift without silently resealing                                                                                                                                                                          |

- **Failure classes (`REASON_CODE_SCHEMA`):**
  - _Measured task outcomes (counted in denominator, never retried):_
    `task_failed`, `scope_violation`, `agent_timeout`, `supervisor_timeout`,
    `harbor_timeout`, `guard_abort`.
  - _Infrastructure / measurement / privacy faults (halt dispatch, invalidate
    attempt group, exit nonzero):_ `missing_grade`, `missing_reward`,
    `no_tests_collected`, `grader_failed`, `bootstrap_failed`, `staging_failed`,
    `transport_failed`, `accounting_incomplete`, `drain_failed`,
    `stop_unconfirmed`, `privacy_violation`, `wire_drift`, `pin_mismatch`,
    `pair_incomplete`, `invalidated_peer`, `model_unavailable`, `process_error`,
    `interrupted`, `unknown_fault`.
- **Limits:** Small local subsets (4 inner tasks x 2 rounds, 3 outer tasks x 1
  round) produce descriptive statistics and clustered bootstrap intervals only,
  omitting intervals with fewer than two contributing source tasks and making no
  general performance advantage or Terminal-Bench leaderboard claim.

### Integration verification at 4281b77

The integration checkout fast-forwarded from `97ee01155df8a991b2d5e9b86f780cfff98c12a3` to reviewed milestone tip `4281b77e167606ae932702c860ee83c72b92af0d`. The previously scored code revision `050c51f61c1f4691581c0c4d7687f2be58fe4de6` differs from that tip only in this document and the [M2 walkthrough](code-walkthroughs/2026-12-19_m2-magpie-baseline-and-evaluations.md). Campaign v4 results above are historical live scores at that code revision, not new integration scores.

Fresh integration verification passed Node 24.19.0 `pnpm check` (138 workspace and 353 script tests), 11 offline Harbor tests, real Magpie and legacy help and evaluation CLI argument checks, a separate bounded live Magpie file edit, and Node 26.15.0 signal regression tests (8 tests). A sterile offline replay of campaign v4 produced 11 valid pairs and the same summary file SHA-256 `6a2bfb3f640f6ce4db7661972b2d6d00885466d5644a1f44c9950bebe5219014`. Six pre-existing orphan test processes of unproven provenance remained untouched, with no new matching orphans observed.
