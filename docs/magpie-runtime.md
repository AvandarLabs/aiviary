# Magpie Runtime

Magpie owns its single-model runtime policy inside `birds/magpie`, independent
of `@avandar/aiviary-core`, `birds/magpie-legacy`, and the evaluation tooling
under `scripts/magpie-eval/`. This document tracks the model contract, lock
ownership, and runtime boundaries implemented for Magpie.

## Prescribed Model Contract

`MAGPIE_MODEL` in `birds/magpie/src/model/prescription/prescription.ts` is the
single frozen source of truth for Magpie's local model identity, loopback
endpoint, and request limits:

| Field            | Prescribed value                                                   | Exposure                         |
| ---------------- | ------------------------------------------------------------------ | -------------------------------- |
| `origin`         | `http://127.0.0.1:11434`                                           | Runtime-only (private)           |
| `provider`       | `ollama`                                                           | CLI lock and private registry    |
| `id`             | `inkling-2-mini-128k`                                              | CLI lock and private registry    |
| `digest`         | `fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0` | Runtime-only (private)           |
| `api`            | `openai-completions`                                               | Private registry                 |
| `baseUrl`        | `http://127.0.0.1:11434/v1`                                        | Private registry                 |
| `apiKey`         | `ollama`                                                           | Private registry                 |
| `contextWindow`  | `131072`                                                           | Private registry                 |
| `maxTokens`      | `32768`                                                            | Private registry                 |
| `input`          | `text`                                                             | Private registry (`["text"]`)    |
| `maxTokensField` | `max_tokens`                                                       | Private registry (`compat` only) |
| `thinking`       | `high`                                                             | Runtime-only (private)           |

Runtime-only fields (`origin`, `digest`, `thinking`, and top-level
`maxTokensField`) never appear on the generated provider or model entry. That
preserves the M2 wire contract for normal requests, including omitted reasoning
and thinking overrides on the provider configuration.

## Private Provider Registry

`writeMagpieModelsConfig()` in
`birds/magpie/src/model/MagpieModelHelpers/MagpieModelHelpers.ts` projects only
the required pi provider and model fields into `<launch>/agent/models.json`:

- Creates the private agent directory with mode `0700`.
- Writes `models.json` exclusively (`flag: "wx"`, mode `0600`) so existing
  registries are never read, merged, or overwritten.
- Targets the fixed loopback URL `http://127.0.0.1:11434/v1` with identical CLI
  model ID (`inkling-2-mini-128k`), `input: ["text"]`, and
  `compat.maxTokensField: "max_tokens"`.

## Target Identity Matching and Digest Pinning

`birds/magpie/src/model/prescription/prescription.ts` provides strict identity
helpers shared by Magpie's model and runtime checks:

- `MAGPIE_PRESCRIBED_BUILD` freezes the shared build metadata
  (`architecture: "inkling2_loop"`, `quantizationLevel: "nvfp4"`,
  `runner: "mlx"`, `requiredCapabilities: ["completion", "tools", "thinking"]`)
  consumed by both Ollama metadata decoding and readiness policy validation.
- `hasRemoteIndicator(record)` is the shared remote-field predicate used by
  both `selectTarget()` and Ollama metadata decoding to reject top-level or
  nested `details` remote indicators (`remote_host`, `remote_model`,
  `remoteHost`, `remoteModel`, `remote`).
- `isTargetName(name)` matches only exact equality to `inkling-2-mini-128k` or
  `inkling-2-mini-128k:latest`. It rejects alternate tags (such as `:dev`),
  double tags (`:latest:latest`), whitespace, case variants, and remote-prefixed
  references.
- `normalizeDigest(value)` validates a full-length 64-hex SHA-256 digest with an
  optional lowercase `sha256:` prefix and lowercases the hex capture.
- `selectTarget(rows)` validates untrusted rows with Zod, inspects both `name`
  and optional `model` before filtering, and distinguishes an absent target
  (`status: "absent"`) from malformed or rejected input (`status: "malformed"`):
  - Rejects non-object rows, missing/empty/whitespace names, invalid `model`
    aliases, and contradictory `name`/`model` pairs.
  - Rejects duplicate target candidates even when their digests are equal.
  - Rejects remote indicators (`remote_host`, `remote_model`, `remoteHost`,
    `remoteModel`, `remote`, or nested `details` remote fields) on a target
    candidate.
  - Requires an exact normalized SHA-256 digest matching `MAGPIE_MODEL.digest`.
  - Ignores well-formed unrelated installed entries while rejecting malformed
    unrelated rows.

## Lock Ownership and Boundaries

- `birds/magpie/src/main.ts` imports `MAGPIE_MODEL` directly from
  `birds/magpie/src/model/prescription/prescription.ts` to configure
  `lockedModel` (`provider` and `id`).
- `MagpieModelHelpers.ts` re-exports `MAGPIE_MODEL` for Magpie model-helper
  consumers and tests (such as `birds/magpie/src/__tests__/main.cli.test.ts`),
  while `birds/magpie/extensions/magpieModelLock.ts` delegates to
  `birds/magpie/src/runtime/bindSession/bindSession.ts`, which imports
  `MAGPIE_MODEL` directly from `prescription.ts`.
- `birds/magpie/package.json` declares `zod` (from the workspace catalog) for
  validating external data and `undici` (`8.12.4`, already resolved in the
  workspace lockfile) for explicit direct HTTP dispatch without proxy
  discovery. `@avandar/aiviary-core`, `birds/magpie-legacy`, and sealed
  evaluation baselines remain untouched.
- Parent startup readiness runs through `checkMagpieModel()` in
  `MagpieModelHelpers.ts`, wired from `birds/magpie/src/main.ts` to the full
  bounded Ollama inspection, cold-load admission, and warm-lease proof
  described below. Per-request input integrity accounting lives under
  `birds/magpie/src/runtime/inputIntegrity/`, serialized child lease
  coordination and status formatting live under
  `birds/magpie/src/runtime/session/` (`session.ts` and `buildStatus.ts`),
  extension hook binding lives under `birds/magpie/src/runtime/bindSession/`
  (`bindSession.ts`, bound by `birds/magpie/extensions/magpieModelLock.ts`),
  and physical provider chat send enforcement lives under
  `birds/magpie/src/runtime/chatTransport/`. Each runtime directory decomposes
  its types, helpers, and focused operations into child sub-modules beneath its
  entry module.
  Assistant usage-verdict reconciliation inside the bound `message_end`
  handler is wired and verified against both the real pinned CLI and live
  local Ollama `0.40.21` (see
  [Supervised M3 Verification Evidence](#supervised-m3-verification-evidence)).

## Bounded Direct Ollama Observation Adapter

`birds/magpie/src/runtime/ollama/ollama.ts` and
`birds/magpie/src/runtime/ollama/metadata.ts` own bounded loopback HTTP
semantics and untrusted JSON shape validation for Ollama, keeping admission and
lease policy separate for subsequent readiness modules.

### Fixed Loopback Operations and Transport Rules

A single internal request helper restricts control traffic to four literal
operations against `http://127.0.0.1:11434`:

| Operation            | Body                                                                | Deadline | Validated observation                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/tags`      | none                                                                | 3000 ms  | Single local target (`name`, pinned `digest`, positive safe `installedBytes`); allows blank tag family and quantization                                                                                           |
| `POST /api/show`     | `{"model":"inkling-2-mini-128k"}`                                   | 3000 ms  | Prescribed `inkling2_loop` / `nvfp4` / `mlx` build, `completion` + `tools` + `thinking`, `thinking.default === "high"`, single `num_ctx 131072` line                                                              |
| `GET /api/ps`        | none                                                                | 3000 ms  | Optional single local target (`name`, `digest`, positive `size`, non-negative `sizeVram`, `contextLength`, `expiresAtMs`, `isIndefiniteLease`, optional MLX `runner`), `foreignCount`, sorted `foreignIdentities` |
| `POST /api/generate` | `{"model":"inkling-2-mini-128k","stream":false,"keep_alive":"10m"}` | 60000 ms | Prescribed identity, `done === true`, `done_reason === "load"`, and no generated content, tool calls, or server errors                                                                                            |

- **Direct dispatch without global mutation:** `createDirectDispatcher()` wraps
  Undici's `new Agent()` in `Dispatcher1Wrapper` so the same direct dispatcher
  works with both Node 24's bundled Undici v7 `fetch` and Undici v8's `fetch`
  without proxy discovery or `setGlobalDispatcher()`. When `createOllama()`
  constructs a private dispatcher, `ollama.close()` memoizes and shares the
  in-flight `dispatcher.close()` promise across concurrent callers; injected
  dispatchers remain owned and disposed by their caller.
- **Redirects, status codes, body caps, deadlines, and aborts:** Every request
  passes `redirect: "error"` and rejects `response.redirected`,
  `opaqueredirect`, 3xx, and non-2xx statuses before reading JSON, cancelling
  unread body streams. Accepted responses are capped at 16 MiB
  (`MAX_RESPONSE_BYTES`), fast-failing on oversized `content-length` headers
  and enforcing the streamed byte total via `ReadableStream.prototype.pipeTo()`
  so oversized or aborted bodies cancel immediately and release stream locks.
  Each operation combines the caller's optional `AbortSignal` with a per-call
  deadline through `AbortSignal.any()` and holds the deadline through body
  reading and JSON parsing. Owner aborts take precedence across fetch, status
  inspection, body teardown, and JSON decoding and propagate as `Error`
  rejections separately from `{ available: false, message, fix }` readiness
  failures; internal causes are preserved separately on the result without
  echoing raw server bodies or arbitrary server strings in diagnostics.
- **No lease-time comparisons in decoding:** `decodeResidentsPayload()` parses
  timezone-qualified ISO-8601 `expires_at` strings to finite `expiresAtMs`,
  determines `isIndefiniteLease` from the original RFC3339Nano string before
  `Date` millisecond truncation (so sub-millisecond non-zero fractions such as
  `0001-01-01T00:00:00.0005Z` are classified as finite rather than indefinite),
  and decodes positive safe integer `size`/`context_length` plus non-negative
  safe integer `size_vram` (allowing CPU-only `size_vram: 0` through decoding
  so readiness policy reports observed vs required GPU bytes) without comparing
  against a wall clock or enforcing residency policy.

### Observed Ollama 0.40.21 Metadata and Fixture Comparison

- **Observed on Ollama 0.40.21:** `GET /api/tags` reported `20188097699`
  installed bytes for the pinned SHA-256 digest with empty `details.family` and
  `details.quantization_level` and `details.runner = "mlx"`. `POST /api/show`
  reported `model_info["general.architecture"] = "inkling2_loop"`,
  `model_info["inkling2_loop.context_length"] = 1048576` (an architecture
  ceiling that never substitutes for `parameters` `num_ctx 131072` or `/api/ps`
  `context_length`), `details.family = "inkling2_loop"`,
  `details.quantization_level = "nvfp4"`, `details.runner = "mlx"`,
  `capabilities = ["completion", "vision", "tools", "thinking"]` (extras such
  as `"vision"` are allowed), `thinking.default = "high"`, and a single
  `num_ctx 131072` parameter line.
- **Live warm `/api/ps` and `/api/generate` confirmation against fixtures:**
  Supervised live verification on Ollama `0.40.21` confirmed the cold
  `POST /api/generate` load payload matches `createSyntheticAcquirePayload()`
  in `birds/magpie/src/runtime/__tests__/observations.ts` exactly
  (`["created_at", "done", "done_reason", "model", "response"]`, with
  `model: "inkling-2-mini-128k"`, `done: true`, `done_reason: "load"`, and
  empty `response: ""`). Warm `GET /api/ps` rows report equal positive `size`
  and `size_vram` (`22117539568` bytes at cold load, growing with KV cache),
  exact `context_length: 131072`, top-level `runner: "mlx"` (rather than nested
  under `details.runner`), blank `details.family` and
  `details.quantization_level`, and Go RFC3339Nano local-offset `expires_at`
  strings (for example `2026-12-20T19:29:13.457685-05:00`, with trailing
  fractional zeros trimmed). `birds/magpie/src/runtime/ollama/metadata.ts`
  validates both top-level `runner` and `details.runner` against `"mlx"`,
  relies on `POST /api/show` for build metadata, and parses timezone-offset
  RFC3339Nano timestamps directly.

## Cold-Load Admission and Warm-Lease Readiness Policy

`birds/magpie/src/runtime/readiness/readiness.ts` owns Magpie's pure admission
and lease-verification policy without timers or process globals. `ensureReady()`
consumes an injected Ollama adapter, a millisecond wall-clock reader `now()`,
an optional `availableMemory()` reader, and optional `onProgress` / `onWarning`
callbacks across five lifecycle phases (`launch`, `start`, `idle`, `request`,
and `complete`).

### Mandatory Inspection Order and Memory Rule

Every `ensureReady()` call validates `installed` (`GET /api/tags`),
`configuration` (`POST /api/show`), and initial `residents` (`GET /api/ps`) in
order before admitting a load or verifying a lease:

- **Cold-load memory rule:** `requiredMemory(installedBytes)` computes
  `max(24 GiB, installedBytes) + 8 GiB`, throwing `RangeError` on non-positive,
  non-integer, or unsafe arithmetic (handled fail-closed inside `ensureReady()`
  as a policy failure).
- **Launch-only double-checked admission:** An absent target may trigger a cold
  load only when `phase === "launch"` and the resident list is empty. Magpie
  requires two empty-list `GET /api/ps` observations and two passing memory
  readings in exact order (`installed -> configuration -> residents -> memory
-> residents -> memory -> acquire -> residents`), emitting `onProgress`
  immediately before `acquire`.
- **Fail-closed thresholds and races:** Equality (`available === required`) is
  admitted; one byte below, unknown (`undefined`), non-finite, unsafe, or a
  falling second reading stops before `POST /api/generate`. If the second
  `GET /api/ps` shows any resident change (even if the target appeared), Magpie
  fails closed so a racing client cannot cause an unintended load.
- **No child cold reload or warm memory reads:** Absent targets during child
  phases (`start`, `idle`, `request`, `complete`) always fail with zero
  acquisitions and zero memory reads. Warm targets never invoke
  `availableMemory()`.

### Warm-Lease Proof, Mixed-Resident Policy, and Racing Clients

When the prescribed target is already present in `GET /api/ps`, Magpie
validates identity, pinned digest, active `context_length === 131072`, optional
`mlx` runner, full GPU residency (`size_vram === size > 0`), and expiry against
a fresh `now()` read after I/O:

- **Fail in place on unhealthy or expired residents:** Wrong digest/name, wrong
  active window, non-MLX runner, partial or zero GPU residency, invalid expiry,
  or an expired timestamp (`expiresAtMs <= now`) fail in place with observed
  and required values and zero `acquire` calls.
- **Skip renewal for long-lived or indefinite leases:** Healthy targets with at
  least `600000 ms` (10 minutes) remaining or Ollama's evidenced Go zero-time
  indefinite lease (`0001-01-01T00:00:00Z`, `-62135596800000 ms`, verified from
  the original RFC3339Nano string before millisecond truncation so neighboring
  finite values such as `0001-01-01T00:00:00.0005Z` fail as expired; never
  missing or invalid dates) skip `POST /api/generate` so Magpie never shortens
  another client's lease. Magpie verifies a fresh `GET /api/ps` snapshot and
  requires unchanged foreign inventory, full GPU residency, and matching
  identity. When the absolute expiry is unchanged (ordinary elapsed wall time),
  at least `120000 ms` (2 minutes) remaining (or indefinite) passes without
  acquiring (`needsRenewal: false` when renewal was permitted). When the second
  reading observes a changed absolute expiry that is now finite and below
  `600000 ms`, Magpie applies the full renewal decision to that changed
  observation: mixed residents fail closed (`unsafe-mixed-renewal`) with zero
  acquisitions, solo checks with `allowRenew: false` require the `120000 ms`
  floor and set `needsRenewal: true`, and solo checks with `allowRenew: true`
  run `acquire` and require the `540000 ms` (9-minute) post-acquire proof
  before succeeding (`needsRenewal: false`).
- **Mixed-resident policy:** Foreign residents are compared exclusively through
  Task 2's sorted `foreignIdentities` `(name, digest)` list, ignoring normal
  foreign expiry countdowns and list order. Healthy mixed inspection without
  renewal (`>= 600000 ms` or indefinite) is permitted without forced reload.
  Cold loads alongside foreign models and renewals when `< 600000 ms` remain
  alongside foreign models fail closed without calling `acquire`, because
  Ollama has no atomic renew-without-eviction operation.
- **Solo renewal, overlapping-stream suppression, and post-acquire proof:** When
  the target is solo and healthy with `0 < remaining < 600000 ms`, Magpie
  checks `allowRenew` (default `true`). When `allowRenew` is `false` (another
  physical stream is actively generating), Magpie never sends `acquire`: mixed
  residents still fail `unsafe-mixed-renewal`, while solo healthy residents
  must pass a fresh `GET /api/ps` warm proof (`>= 120000 ms` remaining and
  unchanged empty foreign inventory) and report the authoritative
  `needsRenewal: true` indicator on `VerifiedResidentSnapshot` whenever renewal
  remains due (`< 600000 ms`, finite, and not renewed; `needsRenewal: false`
  after a valid `>= 540000 ms` post-acquire proof or an unchanged-expiry
  skip-renewal proof) so the session coordinator keeps completion pending until
  physical generation drains and a serialized renewal succeeds. When
  `allowRenew` is `true`, Magpie
  rechecks `GET /api/ps` first. If the target disappeared, drifted, expired, or
  a foreign model appeared, Magpie fails without mutating Ollama; if another
  client already extended the lease to `>= 600000 ms` or indefinite, Magpie
  skips `acquire`. Otherwise Magpie sends `acquire` (`keep_alive: "10m"`) and
  requires a fresh `GET /api/ps` snapshot proving single target identity, full
  GPU residency, active `context_length === 131072`, unchanged empty foreign
  inventory, and a finite lease with at least `540000 ms` (9 minutes) remaining
  (rejecting ignored `keep_alive`, slow loads, or indefinite zero-time after a
  finite request).
- **Shortened pre-chat lease warnings:** If the `previous` snapshot held a
  strictly longer (`> 600000 ms`, preserved across unchanged pre-chat checks)
  or indefinite lease and observations show a reduced or finite lease,
  `phase === "complete"` records and emits `onWarning` once on first
  observation (and attaches it to `snapshot.warnings` on success) even when a
  later check fails. During `phase === "request"` with `allowRenew === false`
  (overlapping admission during an active chat), Magpie retains the observed
  shortening warning and emits `onWarning` once if that request-phase check
  fails (such as `unsafe-mixed-renewal`), while deferring emission on
  successful overlapping admissions so the completion path still warns only
  once.

### Natural Expiry

Readiness never sends unload, stop, delete, or zero-duration requests and never
requests an indefinite lease. Any finite `10m` lease acquired or renewed by
Magpie expires naturally in Ollama if the process exits or crashes. Live warm
`/api/ps` finite `10m` leases and post-exit non-renewal are confirmed on Ollama
`0.40.21` below; indefinite-lease (`0001-01-01T00:00:00Z`) and longer-lease
preservation remain verified by controlled suites because Magpie never requests
an indefinite lease.

## Parent Preflight Wiring and Controlled CLI Verification

`birds/magpie/src/main.ts` wires `BirdDefinition.isolation.checkModel` to
`checkMagpieModel(fetch, dependencies)`, injecting `Date.now`,
`() => process.availableMemory()`, `Output.progress`, and `Output.warning` at
the entry boundary while keeping `isolation.writeModels` unchanged and running
no background work in the parent process.

- **Direct dispatcher lifecycle:** `checkMagpieModel()` preserves its
  injectable `fetcher` first parameter for helper tests and accepts optional
  dependencies (`now`, `availableMemory`, `onProgress`, `onWarning`,
  `createDispatcher`, `deadlines`, `createDeadlineSignal`, `signal`). It
  constructs a fresh direct Undici dispatcher per check via
  `createDirectDispatcher()`, executes `ensureReady({ phase: "launch", ... })`,
  returns `{ available: true }` only after final proof (or the typed
  `BirdModelReadiness` failure reported once through core `Output.error`), and
  always awaits `dispatcher.close()` in `finally`, including on failed reads
  and caller aborts.
- **Network-free paths and recovery copy:** Because `@avandar/aiviary-core`
  runs `checkModel()` only before a real launch, `--help`, `--version`,
  `--pi-help`, forbidden redirects (`--agent-dir`, `--session-dir`,
  `--api-key`), and locked model flags (`--model`, `--models`, `--provider` in
  split, equals, and missing-value forms) make zero HTTP calls. Preflight
  failures never echo arbitrary server strings and name concrete remedies:
  `ollama serve` and retry for unreachable/timed-out endpoints,
  `ollama --version` and `ollama show inkling-2-mini-128k` for bad statuses,
  redirects, schema/build mismatches, or digest mismatches, separate Modelfile
  lines (`FROM inkling-2-mini`, `PARAMETER num_ctx 131072`) plus
  `ollama create inkling-2-mini-128k -f Modelfile` and digest verification for
  missing tags, and observed vs required values with `ollama ps` and relaunch
  guidance for memory, resident, context, or lease failures.
- **Controlled real-CLI fixture:** `birds/magpie/src/runtime/__tests__/cliFixture/`
  and `cliPreflight*.integration.test.ts` execute the real
  `birds/magpie/src/main.ts` entry against an ephemeral loopback fake Ollama server and an independent redirect
  sink server. A temporary preload forwarded into spawned Node children via
  `syncBuiltinESMExports()` remaps only `127.0.0.1:11434` sockets, allows the
  sink address (proved reachable by an independent redirect-following positive
  control before asserting zero sink hits), blocks all other outbound sockets,
  and injects controlled `process.availableMemory()` readings in the wrapper
  without mocking runtime code, hooks, CLI, fetch redirect behavior, or the
  provider.
- **Shared evaluation fake compatibility (D20):**
  `scripts/magpie-eval/launchProbe/fakeOllama.ts` extends only its loopback
  fake for current Magpie while leaving `birds/magpie-legacy`, bare pi, sealed
  manifests, wire goldens, and existing assertions untouched. It preserves
  `modelAvailable: false`, request capture, reply text, and legacy fixed usage
  for frozen arms, enriches `/api/tags` with observed size and pinned digest,
  serves observed `POST /api/show`, healthy long-lived synthetic `GET /api/ps`,
  and exact finite `POST /api/generate` with per-server refreshed expiry, and
  derives body-based chat `prompt_tokens` / `total_tokens` for current Magpie
  traffic after a successful `POST /api/show`.

## Per-Request Input Integrity Accounting

`birds/magpie/src/runtime/inputIntegrity/inputIntegrity.ts` accounts for one
prepared provider request at a time without depending on the CLI or network.
It retains only numeric counts and stream validity flags, never storing or
logging prompt payloads, tool arguments, generated text, or raw stream chunks.

### Local Estimate and Attempt Lifecycle

- **Compact Unicode code-point estimate:** `estimateInput(payload)` validates
  that `payload` is an object with a `messages` array and an optional `tools`
  array, serializes only `{ messages, tools }` with `JSON.stringify` (leaving
  an `undefined` `tools` property omitted), and counts Unicode code points
  directly via `codePointAt()` without materializing a temporary character
  array, returning `Math.ceil(codePointCount / 4)`. Counting Unicode code
  points rather than UTF-8 bytes or UTF-16 code units avoids inflating astral
  characters, includes system text, tool schemas, tool calls, and tool results,
  and stays invariant to sampling parameters or `max_tokens`.
- **Per-request and per-attempt state:** `createAccounting()` exposes
  `begin(payload)`, `resetAttempt()`, `observe(data)`, `finish(usage)`, and
  `clear()`:
  - `begin(payload)` clears all prior counts first (even if validation throws),
    computes the local estimate for the prepared request, and discards the
    payload reference immediately. Multi-turn requests and post-compaction
    requests always recompute fresh estimates from their own payloads rather
    than reusing prior or cumulative counts.
  - `resetAttempt()` clears only raw stream tracking state when a physical
    attempt retries while retaining the current prepared request's estimate.
  - `observe(data)` inspects parsed `provider_stream_event` chunks, ignores
    chunks without `usage` and streaming `usage: null` placeholders, and tracks
    the last actual top-level `usage.prompt_tokens`. It fails closed on
    malformed usage frames (including non-object frames or missing
    `prompt_tokens`) and on non-top-level or conflicting `choices[*].usage`
    sources, and never repairs missing counts from `total_tokens`, output
    tokens, session history, or earlier attempts.
  - `finish(usage)` reconciles the pending request against pi's final usage and
    always clears all pending state in `finally`, including when reading
    `usage` throws an exception.
  - `clear()` discards pending counts without emitting a verification verdict
    for caller aborts, transport failures, or teardown, keeping missing usage
    on a completed response (`"input unverified"`) distinct from transport
    errors and cancellations.

### Reconciliation, Thresholds, and Last Verified Input

`verifyCounts({ estimate, raw, usage })` independently validates `estimate`
(positive safe integer), `raw` (`usage.prompt_tokens`, nonnegative safe
integer), and pi's three counters (`usage.input`, `usage.cacheRead`,
`usage.cacheWrite`, each a nonnegative safe integer) before summing
`reported = usage.input + usage.cacheRead + usage.cacheWrite`. Because pi
subtracts cached reads and cache writes from `usage.input`, adding each back
once reconstructs total server input while excluding output tokens and catching
double counts or unsafe integer sums.

- **Unavailable counts (`"input unverified"`):** Any missing, non-integer,
  negative, zero-total, overflowing, malformed, or conflicting count (including
  `raw !== reported`) returns `kind: "input unverified"` while preserving any
  independently validated counts (`estimate`, `raw`, `reported`, `threshold`)
  for diagnostics.
- **Shortfall threshold (`"possible input truncation"`):** For a positive
  reconciled `reported === raw`, let `shortfall = estimate - reported` and
  `threshold = max(2048, ceil(estimate * 0.3))`. When `shortfall >= threshold`,
  Magpie flags `kind: "possible input truncation"` (for example, `estimate =
10000` stops at `7000` and passes at `7001`; `estimate = 5000` stops at
  `2952` and passes at `2953`).
- **Last verified input:** Only a `kind: "verified"` result provides a trusted
  `reported` input token count to display as the session's last verified input
  (prior to the first verified response, or when counts are unavailable, the
  verified input remains unknown/`?` and stale counts are never reused).

### Heuristic Limitations

- **Approximation margin:** Dividing compact JSON Unicode code points by four
  is a tokenizer-independent heuristic rather than an exact token count. The
  `2048`-token absolute floor absorbs small-prompt framing overhead, and the
  `30%` relative margin absorbs normal tokenization variance across prose,
  code, JSON schemas, and Unicode.
- **One-sided truncation signal:** A server report larger than the local
  estimate (`shortfall < 0`) is never treated as truncation. Conversely,
  silent server-side truncation smaller than `max(2048, ceil(estimate * 0.3))`
  cannot be caught by this heuristic alone.
- **Live calibration confirmed:** Real-server usage calibration on Ollama
  `0.40.21` across prose, 800-line code reads, repeated prefixes, live
  `2,048`-token and `16,384`-token cache reads, and tool continuations is
  recorded in
  [Supervised M3 Verification Evidence](#supervised-m3-verification-evidence).

## Child Session Lease Coordination and Status

`birds/magpie/src/runtime/session/session.ts` and
`birds/magpie/src/runtime/session/buildStatus.ts` serialize all child-side lease
checks and own each session's lifetime without durable state files, intervals,
or unload requests.

### Process Owner and Per-Session Isolation

- **Process-scoped owner (`createSessionOwner()`):** Holds only the active
  session's fresh object identity and the first latched `SessionFailure` across
  session replacements in the same child process. Once a failure latches, it is
  never cleared or overwritten by later failures, reloads, or replacement
  sessions.
- **Per-session runtime (`createSession()`):** Owns a fresh object identity,
  one `AbortController`, a single serialized promise tail, a timer-only
  `SessionClock` (`setTimeout` / `clearTimeout`) managing at most one
  unreferenced `setTimeout` handle (`SESSION_IDLE_HEARTBEAT_MS = 120000` ms),
  the last verified `VerifiedResidentSnapshot`, the last accepted verified
  input token count, and per-stream generation reservations (`activeReservations`
  plus the default turn slot).
- **Child-only readiness bridge (`createReadinessCheck()`):** Reuses Task 3's
  `ensureReady()` strictly for child phases (`"start"`, `"idle"`, `"request"`,
  and `"complete"`), forbidding `"launch"` at both the type and runtime
  boundaries, omitting `availableMemory`, and leaving Ollama adapter closure to
  the session owner (`onDispose`).

### Idle and Generating Transitions

- **Start blocked:** Every new session starts blocked (`isReady() === false`)
  and denies `reserveAttempt()`, `beforeAttempt()`, and `complete()` with zero
  HTTP calls until `start()` completes `"start"` verification. Calling
  `start()` repeatedly serializes through the single promise tail and never
  arms a second timer.
- **Idle heartbeat:** After a successful `start()`, idle check, `complete()`,
  or `cancelAttempt()`, the coordinator arms a single unreferenced `setTimeout`
  for `120000` ms only when the session is current, ready, unlatched, outside
  generation, and has no pending queued work.
- **Idle to generating transition:** `reserveAttempt()` records a logical
  preparation hold (`logicalHoldToken`) synchronously and cancels the idle
  timer immediately without placing a logical hold into the physical stream
  set (`activeReservations`), so a prepared turn with no physical chat in
  flight never forces `allowRenew: false` on an admitted solo auxiliary
  request. `beforeAttempt()` reserves a pending attempt, cancels the idle timer,
  awaits prior work on the serialized tail, and commits the stream into
  `activeReservations` (consuming the logical hold for default turns) only on
  physical admission. Any idle heartbeat already queued behind earlier work
  rechecks generation/hold reservations before issuing I/O and exits without
  arming a timer; any idle renewal already in flight finishes first before
  `beforeAttempt()`'s `"request"` check runs.
- **Active generation, retries, and completion:** Each independent physical
  stream receives its own `reservationToken` (alongside the default turn slot
  used by normal turns and retries) and settles that exact reservation at most
  once. No idle heartbeat or `POST /api/generate` renewal runs while any other
  live physical generation remains active in `activeReservations`, even when a
  turn exceeds two minutes: both `beforeAttempt()` and `complete()` pass
  `allowRenew: false` whenever another physical stream holds a reservation in
  `activeReservations`. During overlapping `request` checks, `session.ts`
  preserves any prior longer or indefinite lease snapshot in
  `pendingLongerLeaseBaseline` until a `complete` check evaluates and reports
  shortening (while failing active-chat `request` checks flush the observed
  shortening warning once before latching). Every `complete()` call runs a
  fresh post-chat residency proof before exposing completion, verified status,
  `lastVerifiedInput`, auxiliary `[DONE]`, or tool calls (never returning early
  success from an old resident snapshot): if residency was lost while another
  stream was active or pending, the first completing stream fails and latches
  immediately. When an overlapping `complete()` runs with `allowRenew: false`
  and proof reports `needsRenewal: true`, Magpie releases only that stream's
  physical token and keeps acceptance pending in `pendingRenewalWaiters` (with
  an internal rejection observer on the parked waiter promise so cancellation,
  disposal, or replacement during the handover between parking and the outer
  abort race never produces an unhandled rejection) without publishing
  `lastVerifiedInput` until physical generation drains and a serialized
  `allowRenew: true` renewal succeeds (`needsRenewal: false`, running
  immediately if siblings already drained during proof, or settling waiters in
  order when the final stream completes or when `cancelAttempt()` triggers
  deferred renewal; any renewing `complete` result still reporting
  `needsRenewal: true` fails closed). A failed
  final renewal latches and rejects all waiting completions without publishing
  `lastVerifiedInput`; aborting a waiting completion via its `AbortSignal`
  removes the waiter, releases its reservation cleanly, and leaves sibling
  streams and session health intact. `lastVerifiedInput` updates only after
  required verification and renewal succeed. On caller aborts or transport
  errors, `cancelAttempt(reservationToken?)` releases only the target
  reservation (plus the logical hold on default-turn cancel) and rearms the
  idle timer or runs deferred renewing `complete` when no physical generation
  remains active and the session stays healthy.

### Serialization, Failure Latching, and Teardown

- **Queue serialization and rejection retention:** All checks chain through one
  promise tail so no two HTTP checks overlap. Ownership, abort state, and the
  owner latch are checked before and after every `await`, including immediately
  before publishing status or updating state. Unexpected non-abort check
  rejections retain the original `Error` for their caller while converting
  current-session failures into the first latched failure before releasing the
  queue. Reentrant calls to `fail()` from `publish` or `onFailure` keep only
  the first failure and invoke `onFailure` once.
- **Clean replacement and interrupted shutdown:** `dispose()` releases owner
  identity before aborting `AbortController`, cancels the idle timer, clears
  local counts and reservations, removes only the outgoing session's footer
  (`publish(undefined)`), and runs `onDispose` idempotently once. When a
  replacement session claims ownership while a prior session's shutdown was
  interrupted, the owner switches identity first and silently cancels the old
  session's timer, counts, abort controller, and `onDispose` without invoking
  the old session's stale `publish` callback. Late resolutions or rejections
  from a disposed or replaced session never latch failures, read stale UI
  contexts, or block the replacement.
- **Natural expiration after shutdown or process death:** Neither `dispose()`
  nor any failure path ever sends a release, stop, delete, or zero-duration
  `keep_alive` request to Ollama, and no durable lease file is written. Any
  finite `10m` lease acquired or renewed by Magpie simply expires naturally in
  Ollama after normal exit or unexpected process death.

### Footer Status Formatting

`buildStatus()` in `birds/magpie/src/runtime/session/buildStatus.ts` formats the
`magpie-runtime` (`MAGPIE_RUNTIME_STATUS_KEY`) footer entry from health
(`"blocked" | "waiting" | "ready"`), the prescribed model
(`ollama/inkling-2-mini-128k`), last verified input (or `?`), verified active
context window (or `?`), and loaded resident size (`size / 2 ** 30` with one
decimal place, or `? GiB`):

- Example ready entry before the first accepted turn:
  `ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB`.
- Transitions cover new (`blocked` with `?/? · ? GiB`), waiting (`waiting`
  during `start()` and `beforeAttempt()`), ready (`ready` with verified window
  and GiB), renewed (refreshed `ready` with updated resident size and accepted
  input token count after `complete()`), failed (synchronous replacement of
  stale success with `blocked` and cleared stale counts), and removed
  (`undefined` published only for the outgoing session on `dispose()`).

## Guarded Provider Chat Transport

`birds/magpie/src/runtime/chatTransport/chatTransport.ts` enforces Magpie's
physical provider send rules at the child `globalThis.fetch` boundary via
`installChatTransport({ session, accounting, dispatcher, checkModel })`, using
`session.isCurrent()` as the single ownership check alongside local disposal.

### Pinned Engine Dependency and Wrapper Ownership

- **Why enforcement happens at `fetch`:** In pinned pi `1.8.0`
  (`@earendil-works/pi-ai`'s `dist/api/openai-completions.js`), the provider
  constructs its OpenAI client before running `onPayload`
  (`before_provider_request`), captures `globalThis.fetch` at client creation,
  and retries transient failures inside `retryProviderRequest()` without
  re-running `onPayload`. Meanwhile `ExtensionRunner` catches hook exceptions,
  so throwing from `before_provider_request` cannot guarantee no-send.
- **Narrow, non-stacking installation:** `installChatTransport()` runs after pi
  configures its HTTP dispatcher (`configureHttpDispatcher()`) and before
  provider client creation. It never mutates the process-global Undici
  dispatcher or patches the installed CLI. Each wrapper records the unwrapped
  underlying fetch on `Symbol.for("avandar.magpie.chatTransport.record.v1")` so
  overlapping installs (such as reloads or interrupted shutdowns) unwrap and
  supersede the prior Magpie wrapper without stacking.
- **Safe restoration, detached admission gate, and stale denial:** The returned
  cleanup function is idempotent and accepts `{ keepGate?: boolean }`. On final
  quit (`keepGate: false` / default), it restores `globalThis.fetch` only when
  the installed wrapper is still current, never overwriting a newer owner or
  external override. On replacement teardown (`reload`, `new`, `resume`,
  `fork`, interrupted superseding, or failed `bindSession()` rollback via
  `retainProcessAdmissionGate()`), Magpie keeps a detached fail-closed
  admission gate on `globalThis.fetch` (preserving `baseFetch` for non-provider
  fetches and unwrapping cleanly on replacement without stacking) so a failed
  extension reload after either a healthy session or a latched failure never
  leaves the running child without Magpie enforcement (zero provider work plus
  a sanitized diagnostic). Any older client holding a stale or superseded
  wrapper is denied before any provider send. Unrelated trusted extension
  fetches (and Ollama control paths under `/api/tags`, `/api/show`, `/api/ps`,
  and `/api/generate`) are delegated unchanged to the captured base fetch.

### Physical Send Rules, Retries, and Redirect Denial

- **Exact loopback contract and immutable request snapshot:** At admission,
  every intercepted provider request (including `string`, `URL`, `Request`,
  `Uint8Array`, and `Blob` inputs) is captured into a private immutable
  snapshot (URL, HTTP method, cloned headers, private body byte copy, `stream`
  mode, and static request options) before any async readiness wait, so caller
  mutations to `URL`, `RequestInit`, `Headers`, `Request.headers`, or typed
  array buffers cannot change what is sent on the wire. Following effective
  Fetch `Request` semantics, `init.body === null` with a `Request` carrying a
  valid POST body inherits that `Request` body, while genuinely missing bodies
  (URL/string or bodyless `Request` with `body: null`) fail closed as
  `chat-invalid-payload`. Reading `Blob` or
  cloned `Request` bodies (`input.clone()`) observes combined caller, session,
  and transport-disposal cancellation so disposal never hangs on a stalled
  body producer. The validated snapshot must target exact
  `http://127.0.0.1:11434/v1/chat/completions` with `POST`, zero URL
  credentials, zero query or fragment data, no alternate host, port, protocol,
  or non-chat `/v1/*` path, a valid model lock (`checkModel()`, including
  rejecting drifted `ctx.model.baseUrl` endpoints), and exact payload model
  `inkling-2-mini-128k`. Exact wire bytes, headers, and caller `Request`
  unread state (`bodyUsed === false`) are preserved without rewriting.
- **Single-path per-attempt correlation, retries, and estimate alignment:**
  `createTurnCorrelator()` in `chatTransport.ts` is the single production
  correlation path consumed by `bindSession()` (no dual `isPreparedTurn` or
  unused per-stream token tracking). On every provider stream opened through
  pinned pi's shared `agent.streamFunction`, `before_provider_headers` injects
  a fresh private `x-magpie-turn-correlation` nonce that `chatTransport` strips
  at admission before forwarding on the wire (preserving exact wire headers).
  Standalone idle header hooks (`ctx.isIdle() === true`) record their nonces
  directly into the bounded FIFO `auxiliaryHeaderTokens` set, and
  `session_compact`, `session_compact_failed`, `session_tree`, idle `input`,
  `before_agent_start`, `agent_start`, and `turn_start` retire any unused
  pending nonces into `auxiliaryHeaderTokens` so filtered or abandoned
  standalone operations (such as branch or bug-report summaries) never
  contaminate or demote a subsequent primary turn. Pending nonces remain
  bounded to `128` entries: if capacity evicts an unresolved pending nonce,
  Magpie drops it without reclassifying it as auxiliary and records
  unresolved ownership loss (`hasPendingHeaderOverflow`) until an
  authoritative lifecycle boundary (`clearPendingHeader()` or `clear()`)
  resets it. Outside a prepared turn, an
  unbound fetch retires a pending nonce into `auxiliaryHeaderTokens` only when
  it carries that exact nonce; an unrelated headerless fetch never marks or
  retires live pending nonces. At `beginPreparedTurn()`, Magpie binds a
  primary nonce only when no pending-header overflow occurred and exactly one
  pending nonce exists: if multiple unsettled pending nonces or a
  pending-header overflow preceded preparation, Magpie never uses payload
  digests to promote a candidate and instead moves remaining pending nonces
  into `ambiguousHeaderTokens`, recording `ambiguityMessage` and failing
  closed as `reject-ambiguous` (without mutating primary accounting or
  confirming a primary response, and retiring them into
  `auxiliaryHeaderTokens` once the turn clears) so neither arrival order,
  downstream payload edits, capacity overflow, nor identical payloads can
  credit a summary to the primary turn. In `bindSession()`, known
  pre-preparation ambiguity on a non-aborted run latches
  `chat-correlation-ambiguous` immediately at `before_provider_request`. In
  `chatTransport.ts`, `bindSession()` supplies `getPreparedRunSignal` scoped
  via `TurnCorrelator.matchesPreparedTurn(correlationToken)` so admission,
  post-validation/pre-correlation, `beforeAttempt()`, pre-send, and in-flight
  forwarding observe cancellation of the prepared run even when the provider
  omits its own `AbortSignal`, while leaving independent tagged and headerless
  auxiliary calls untouched. When a prepared run aborts without a linked
  caller signal, `chatTransport.ts` returns a synthetic non-retryable HTTP
  `499` JSON `Response` (`x-should-retry: false`, `x-magpie-run-aborted: true`)
  without latching so neither `openai@7.59.0` nor `retryProviderRequest()`
  retries, and `bindSession()` normalizes the unlatched aborted turn in
  `message_end` to `stopReason: "aborted"`. Immediately after the outer
  snapshot validation `await` and before `correlateAttempt` can inspect or
  mutate state, Magpie rechecks any existing latch, transport ownership, and
  caller/prepared-run/session cancellation so a cancellation winning before
  classification aborts cleanly without latching `chat-correlation-ambiguous`
  (while an abort arriving after ambiguity has already latched retains the
  integrity failure). Whenever a permanent runtime latch or transport policy
  denial blocks a provider send (including when a previously captured
  pre-reload guard or superseded detached gate sees a latched process failure
  via `session.getFailure()` without mutating any new owner, as well as
  `reject-ambiguous`, redirect denial, endpoint or model-lock drift, invalid
  payload/method, failed `beforeAttempt()`, or an active detached admission
  gate), the guarded fetch returns a synthetic non-retryable HTTP `403` JSON
  `Response` (`x-should-retry: false`, `x-magpie-runtime-blocked`,
  `error.type: "magpie_runtime_blocked"`) rather than rejecting as a
  connection error, so neither `openai@7.59.0` nor pinned pi's
  `retryProviderRequest()` retries or backs off even when the provider omits a
  caller `AbortSignal` or enters a captured guard across `reload` (while
  genuine linked caller cancellations and ordinary transient network errors
  still throw to preserve abort and retry recovery).
  `correlateAttempt`
  correlates the primary turn and its internal SDK retries (after HTTP `503`,
  including payloads transformed by later `before_provider_request` extensions)
  to that unambiguously bound nonce, re-running `accounting.begin()` only when
  the physical `{ messages, tools }` digest differs from the currently
  estimated payload, and confirming `hasConfirmedPrimaryResponse()` only when
  that correlated physical primary attempt completes with HTTP `2xx`. Fresh
  Magpie nonces issued for separate physical operations (such as overlapping
  compaction or branch summaries running through the shared header hook, plus
  their retries) classify as `auxiliary` rather than `reject-ambiguous`.
  Headerless requests during a prepared turn never receive primary attribution
  (classifying as `auxiliary` when a single primary nonce was bound, or
  `reject-ambiguous` when no unambiguous primary nonce was bound), so
  independent headerless calls with identical `{ messages, tools }` never
  mutate primary counts or confirm primary responses, and header-filtered
  turns whose correlation nonce was stripped fail closed at assistant
  `message_end` as `"input unverified"`. Unissued or forged nonces and
  duplicate or payload-mutated primary nonces fail as `reject-ambiguous`
  before mutating counts. Each physical attempt awaits
  `session.beforeAttempt()` and rechecks ownership, lock, latch, and combined
  caller/session cancellation immediately before forwarding the immutable
  snapshot through the captured base fetch.
- **Direct dispatch and manual redirect denial:** Every guarded send attaches
  Magpie's private direct Undici dispatcher (bypassing `HTTP_PROXY` /
  `HTTPS_PROXY` / `ALL_PROXY` and pi's `EnvHttpProxyAgent`) and
  `redirect: "manual"`. Any `301`, `302`, `303`, `307`, `308`, `redirected`, or
  `opaqueredirect` response (as well as any response-time model-lock drift)
  synchronously latches the permanent failure (`chat-redirect-denied` without
  echoing `Location`, or `chat-model-lock-drift`) BEFORE initiating
  non-blocking guarded cancellation of the unread response body and returns
  the synthetic non-retryable HTTP `403` JSON block immediately so a pending
  body cancellation can never admit another provider send or delay the
  terminal response. Ordinary network errors and caller cancellations remain
  unlatched and throw so ordinary retry and abort semantics stay intact; once
  latched, every retry is blocked terminally with zero checks, zero wire
  traffic, and zero retry backoff.

### Auxiliary Compaction and Summary Streams

- **Separate per-stream reservation and single-pass cleanup:** Pi's compaction
  and branch summarization flows call the provider stream without
  `before_provider_request` or assistant `message_end` hooks. Auxiliary
  provider calls are denied immediately during a latch and never mutate normal
  assistant accounting (`accounting.begin()`). When healthy,
  `installChatTransport()` allocates an independent `reservationToken` for each
  auxiliary stream, admits it via
  `session.beforeAttempt({ signal, reservationToken })`, settles that exact
  token at most once (releasing non-`2xx` responses immediately unwrapped via
  `session.cancelAttempt(reservationToken)` so unread error bodies never leak
  reservations and never disturb other live streams), and wraps `2xx` responses
  in a demand-driven (`highWaterMark: 0`) single-pass `ReadableStream`
  pass-through (never consuming `response.body` twice, eagerly completing before
  consumer reads, or reusing normal assistant counts): when the physical
  request snapshot requested `stream: true`, it detects the `data: [DONE]`
  sentinel incrementally regardless of the response `Content-Type` header and
  runs post-chat `session.complete({ signal, reservationToken })` before
  delivering `[DONE]` (so pinned `openai@7.59.0`, which selects SSE reading
  from the request's `stream` option, breaks on `[DONE]`, and calls
  `reader.cancel()` before EOF while suppressing post-`[DONE]` cleanup errors,
  both renews the lease when idle and aborts acceptance on drift), while
  non-streamed `2xx` and null-body responses complete at EOF with full
  error/abort cleanup and pre-sentinel cancellations, caller aborts, and stream
  errors release that stream's exact reservation via
  `session.cancelAttempt(reservationToken)`. `lastVerifiedInput` stays
  untouched, and the next prepared normal turn starts with its own fresh
  estimate.
- **Real-CLI redirect proof requirement:** Controlled unit tests in
  `birds/magpie/src/runtime/chatTransport/__tests__/` prove redirect
  denial across `301`/`302`/`303`/`307`/`308` and proxy bypass against
  independent ephemeral loopback servers (after positive sink and proxy
  controls), and real-CLI tests in
  `birds/magpie/src/runtime/__tests__/cliLock.integration.test.ts` verify
  `307`/`308` chat redirect denial with zero sink hits against the pinned
  `dist/bundle/cli.js` bundle.

## Child Extension Binding, Process Lifetime, and Modes

`birds/magpie/extensions/magpieModelLock.ts` remains Magpie's first bird
extension (loaded immediately after core branding) and delegates child runtime
wiring to `bindSession()` in `birds/magpie/src/runtime/bindSession/bindSession.ts`
together with `isLockedModel()` and `restoreMagpieModel()` in
`birds/magpie/src/model/restoreMagpieModel/restoreMagpieModel.ts`.

### Contract Verification and Reentrant Restoration

- **Full prescribed model check (`isLockedModel`):** Requires exact `provider`
  (`ollama`), `id` (`inkling-2-mini-128k`), `api` (`openai-completions`),
  `baseUrl` (`http://127.0.0.1:11434/v1`), `contextWindow` (`131072`),
  `maxTokens` (`32768`), text-only `input` (`["text"]`), and pinned compat
  (`{ maxTokensField: "max_tokens" }` with no extra defined overrides).
- **Verified restoration (`restoreMagpieModel`):** Selects only a valid scoped
  candidate matching `isLockedModel()`, translates setter rejections into
  `"unavailable"`, and re-reads `ctx.model` after `pi.setModel()` returns so a
  lying setter or nested drift cannot pass as restored.
- **Reentrancy and mid-generation drift:** `bindSession()` holds a reentrancy
  guard through awaited restoration so a recursively emitted `model_select`
  returns immediately without re-entering or waiting on the same restore; the
  outer call verifies `ctx.model` on return. Any failed restore latches. Model
  drift observed while generation is active (`isPreparedTurn` or
  `session.getSnapshot().isGenerating`) latches and aborts immediately.

### Process Lifetime, Replacement, and Mode Differences

- **Single process-wide owner:** `extensions/magpieModelLock.ts` obtains one
  child-process `SessionOwner` from `getProcessSessionOwner()`, stored under
  `Symbol.for("avandar.magpie.runtime.v1")` on `globalThis` with no durable
  files or cross-process state. Because pi's `jiti` loader reloads extensions
  with `moduleCache: false`, the global symbol ensures `/reload`, `/new`,
  `/resume`, and `/fork` replacements cannot clear a latched runtime failure.
  Unit tests inject private `createSessionOwner()` instances.
- **Gate-first startup and per-turn hooks:** Every new session starts blocked.
  On `session_start`, Magpie binds the active context, publishes `"blocked"`,
  restores the locked model, and independently verifies the local resident via
  `session.start()` before opening `input`. `before_provider_headers` attaches
  a private correlation nonce (stripped before wire send) to distinguish the
  primary turn and its retries from overlapping auxiliary calls.
  `before_provider_request` validates lock and session state, begins
  per-request accounting (`accounting.begin(event.payload)`), captures the
  active run's `ctx.signal`, reserves the turn (`session.reserveAttempt()`),
  returns `undefined` to preserve the payload, and latches/aborts locally on
  any failure without throwing. `installChatTransport()` enforces physical send
  rules, per-turn correlation, and retries. `after_provider_response` resets
  per-attempt raw stream state (`accounting.resetAttempt()`) before raw chunks
  arrive so retries never carry stale counts, and `provider_stream_event`
  verifies `event.provider`, `event.api`, `event.model`, and every reported
  wire `chunk.model` (via `isTargetName()`, accepting exact bare or `:latest`
  and latching `wire-model-mismatch` on contradictions without echoing
  untrusted strings) before passing `event.data` to `accounting.observe()`
  (ignoring intermediate `usage: null` frames without confusing them with a
  missing final usage frame).
- **Pre-tool assistant verification, run cancellation, streaming caveat, and restart remedy:**
  At assistant `message_end` (ignoring non-assistant roles), an already-latched
  runtime failure is never erased and always aborts and replaces the response.
  For a completed assistant turn (including `stop`, `toolUse`, and `length`
  stops), Magpie verifies `ctx.model`, the message `provider`/`api`/`model`,
  any server `message.responseModel` override (via `isTargetName()`), and a
  confirmed physical `2xx` primary response
  (`correlator.hasConfirmedPrimaryResponse()`) whose actual outgoing payload
  was estimated, reconciles `accounting.finish(message.usage)` against `raw`
  and `input + cacheRead + cacheWrite`, rejects any wire-model contradiction,
  unconfirmed physical primary turn, or `"input unverified"` /
  `"possible input truncation"` verdict where
  `shortfall >= max(2048, ceil(0.30 * estimate))` before `session.complete()`,
  and runs `session.complete({ verifiedInput, signal: ctx.signal })`
  (rechecking ownership and model lock after fresh post-chat verification)
  before accepting the message and updating the footer with the reconciled
  input count. If the active run aborts (`ctx.signal` or the prepared turn's
  `activeRunSignal`) with no latched failure (checked after verifying
  ownership, model lock, and wire model identity, and before input-integrity
  reconciliation, as well as during delayed post-chat renewal), Magpie
  releases the exact attempt via `session.cancelAttempt()`, preserves the
  unlatched healthy session without publishing canceled input counts, and
  returns an empty same-role `stopReason: "aborted"` replacement so tools do
  not execute and follow-up prompts succeed (preventing false
  `input-unverified` latches when cancellation interrupts an SSE body between
  a finish frame and its trailing usage frame). On any integrity, wire-model,
  post-check, or unexpected `message_end` verification failure, Magpie
  synchronously latches the process owner, aborts the active run, emits
  sanitized `Output.error` diagnostics naming the verdict, known counts
  (`estimate`, `raw`, `reconstructed`, `active window`, `shortfall`,
  `threshold`), and never printing prompt contents, and returns a same-role
  replacement (`role: "assistant"`, `content: []`, `stopReason: "error"`, and
  non-retryable `errorMessage`:
  `"Magpie blocked this unreliable response. Relaunch after correction."`).
  Pinned pi applies that replacement in place before session persistence and
  tool execution (never relying on `turn_end`, hook throws, or UI warnings
  alone), while `tool_call` keeps an independent last-resort
  `{ block: true, reason }` gate and queued steering/follow-up continuations,
  fresh prompts, model reselection, forks, switches, and reloads all remain
  blocked for the lifetime of the child process. Because streaming tokens may
  already have rendered before `message_end` in JSON, RPC, or TUI output, both
  the replaced message and stderr diagnostic mark any streamed text unreliable
  and direct the person to check server usage reporting and active context
  (`ollama ps` and `ollama show inkling-2-mini-128k`), discard already-streamed
  text, and relaunch Magpie with a shorter fresh session.
- **Ordinary errors, cancellations, output truncation, compaction, and settlement:**
  Ordinary unlatched `stopReason: "error"` (transport failure) and `"aborted"`
  (cancellation) assistant messages release the attempt reservation via
  `session.cancelAttempt()`, preserve the original message without latching,
  and record the terminal outcome separately from the process latch so retries
  and interactive sessions can recover. Terminal `stopReason: "length"` with
  verified input is tracked independently of input reliability: the session
  stays unlatched and clears the flag if a later turn completes cleanly, while
  a final truncated one-shot answer (`json` or `print` mode) emits a sanitized
  incomplete-output diagnostic on stderr and sets nonzero exit at
  `agent_settled`. A subsequent verified accepted turn clears the recorded
  ordinary outcome; `agent_settled` releases any dangling reservation, clears
  accounting, and marks unrecovered failed one-shot runs nonzero (`json` and
  `print` modes only) while preserving exit `0` for successful recoveries.
  Pending counts are cleared on every `message_end` path (`finally`),
  `session_compact`, `session_compact_failed`, `agent_settled`, retry
  replacement, and teardown, so post-compaction turns always compute fresh
  estimates. Real-CLI end-to-end tests in
  `birds/magpie/src/runtime/__tests__/cliLock*.integration.test.ts` and
  `cliIntegrity*.integration.test.ts` share the unified POSIX process-group RPC
  driver and JSONL/status/session readers in `cliFixture/`, proving positive
  control writes, blocked `write` tool calls leaving `marker.txt` absent across
  truncation, missing/malformed/conflicting usage, contradictory wire models,
  and failed post-chat PS, `:latest` wire aliases, fully cached and
  `5001/1500/500 = 7001` cache splits, 503 and mid-stream drop recoveries,
  nonzero unrecovered JSON transport failures, text and JSON terminal `length`
  exit and recovery, multi-turn `read` and `write` runs, failed extension
  reloads leaving zero provider traffic and blocking foreign session opens
  after both healthy and latched sessions, and independent RPC scenarios for
  mid-stream abort, delayed post-chat renewal abort, compaction, queued
  steer/follow-up, and post-latch persistence.
- **Session switches, replacement teardown, and process admission gates:**
  `session_before_switch` preserves `assertBirdSession()` confinement
  (including `PI_PACKAGE_DIR` `configDir` collision checks and the
  `reason === "new"` exception); a cancelled foreign switch never disposes the
  active session or clears its footer. In addition, `bindSession()` attaches a
  non-stacking confinement gate
  (`Symbol.for("avandar.magpie.sessionManagerGate.v1")`) to
  `ctx.sessionManager.constructor` (static `open`, `create`, `continueRecent`,
  `forkFrom`, `inMemory`, `list`, `listAll` plus prototype `setSessionFile`,
  `getSessionDir`, `getCustomSessionDir`, `newSession`, and
  `createBranchedSession`, with a single-use carve-out only for a healthy
  in-memory `fork` immediately after `session_shutdown("fork")` on a
  non-persisted session) that passes through while an active session owns
  `owner` and fails closed whenever the process is detached
  (`owner.getCurrent() === undefined`). Blocking `getSessionDir()` while
  detached rejects interactive `AgentSessionRuntime.importFromJsonl()` before
  `mkdirSync` or `copyFileSync`, preventing a failed reload from leaving a
  copied foreign session file in Magpie's persisted session history. On
  `session_shutdown`, Magpie distinguishes replacement (`reload`, `new`,
  `resume`, `fork`) from final `quit`: every shutdown cancels only its own
  checks and timer, unsubscribes its handlers, clears `magpie-runtime` with
  `undefined`, and closes its private direct dispatcher without resetting any
  latched process failure, while replacement shutdowns, interrupted
  superseding, and failed `bindSession()` setup (handled solely by
  `bindSession()` rollback and `retainProcessAdmissionGate()` with per-owner
  diagnostic deduplication so the extension entry never double-reports) keep
  both the detached fail-closed `globalThis.fetch` admission gate and the
  detached `SessionManager` confinement gate installed so neither provider chat
  nor foreign session opens or imports can proceed unless a replacement session
  binds and passes startup verification. Only final `quit` (or explicit full
  `dispose()`) uninstalls the transport and session-manager gates when still
  current.
- **Mode behavior and exit status:** Footer state is published via
  `ctx.ui.setStatus("magpie-runtime", text)` (forwarded as `setStatus`
  `extension_ui_request` events in RPC mode). On the first runtime fault,
  Magpie synchronously latches, replaces stale success with `"blocked"`,
  cancels pending requests, aborts the active run, emits one sanitized
  `Output.error({ command: "magpie", message, fix })` on stderr (keeping stdout
  valid JSON/text/RPC and never echoing prompt text or redirect targets), and
  preserves UI notifications for lock failures. In `ctx.mode === "json"` and
  `ctx.mode === "print"`, the entry callback sets `process.exitCode = 1`
  (because pinned print mode checks the assistant stop reason only for text and
  never for blocked prompts or JSON mode). Magpie never calls `process.exit()`
  and never shuts down a blocked `rpc` or `tui` session.

## Supervised M3 Verification Evidence

Final post-fix supervised live checks ran serially against the prescribed local
Ollama server (`http://127.0.0.1:11434`) on `2026-12-21` between `00:17:31Z`
and `00:31:34Z` using disposable scratch project and `MAGPIE_HOME` directories
outside this repository (deleted after all children exited). No foreign models
were loaded, modified, or unloaded, and no concurrent generations ran.

### Environment and Initial Inspection

- **Tested revision:** `e63bc041c3e19180a0e9a31ca52b2b57607503c7` (`feat/magpie-m3`)
- **Versions:** Node `v24.19.0`, pnpm `10.30.3`, `@avandar/magpie` `0.1.0`,
  pinned `@earendil-works/pi-coding-agent` `1.8.0`, Ollama `0.40.21`
- **Pinned tag and digest:** `inkling-2-mini-128k:latest`,
  `fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0`,
  `20,188,097,699` installed bytes (~18.80 GiB)
- **Show metadata:** `inkling2_loop`, `nvfp4`, `mlx`, `thinking.default = "high"`,
  `capabilities = ["completion", "vision", "tools", "thinking"]`, single
  `num_ctx 131072` parameter line, architecture ceiling `1048576` ignored for
  active capacity
- **Initial inventory and memory:** `GET /api/ps` empty (`[]`),
  `process.availableMemory()` = `41,676,931,072` bytes (~38.81 GiB) versus
  required `max(24 GiB, 20,188,097,699) + 8 GiB` = `34,359,738,368` bytes
  (32.00 GiB)

### CLI Precedence, Cold Load, Idle Lease, and Warm Reuse

- **Network-free CLI precedence (`00:17:32Z` to `00:17:33Z`):** `--help`
  (exit `0`), `--version` (`magpie 0.1.0 (pi 1.8.0)`, exit `0`), `--pi-help`
  (exit `0`, `197` stdout lines), `--model other --print ...` (exit `1`,
  fixed-model refusal), and `pnpm magpie --version` (exit `0`) left `/api/ps`
  empty (`[]`) with `availableMemory = 41,601,892,352` bytes (~38.74 GiB).
- **Cold-load preflight (`00:19:07Z` to `00:19:13Z`):** From empty `/api/ps`
  and `41,587,769,344` bytes (~38.73 GiB) available memory, a temporary
  parent-only fetch metadata observer confirmed the exact sequence
  `GET /api/tags` (`37` ms) -> `POST /api/show` (`9` ms) -> `GET /api/ps`
  (`1` ms, empty) -> `GET /api/ps` (`0` ms, empty double-check) ->
  `POST /api/generate` (`5,710` ms, `done: true`, `done_reason: "load"`,
  `response: ""`) -> `GET /api/ps` (`1` ms, `context_length: 131072`,
  `size = size_vram = 22,117,539,568` bytes [20.6 GiB, 100% GPU], top-level
  `runner: "mlx"`, `expires_at: 2026-12-20T19:29:13.457685-05:00`), followed by
  child startup transitioning `waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB`
  to `ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB`.

| Stage            | UTC             | Avail Memory (bytes) |       Loaded / VRAM (bytes) | `expires_at`            | Remaining (s) | Foreign | Footer / Exit                                                 |
| ---------------- | --------------- | -------------------: | --------------------------: | ----------------------- | ------------: | ------: | ------------------------------------------------------------- |
| `pre_launch`     | `00:19:07.514Z` |     `41,587,769,344` |                      absent | n/a                     |           n/a |     `0` | not started                                                   |
| `startup`        | `00:21:35.526Z` |     `19,473,383,424` | `22,117,539,568` (100% GPU) | `19:31:33.463325-05:00` |      `597.94` |     `0` | `ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB`    |
| `idle_125s`      | `00:23:40.536Z` |     `19,568,902,144` | `22,117,539,568` (100% GPU) | `19:33:33.50516-05:00`  |      `592.97` |     `0` | `ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB`    |
| `idle_250s`      | `00:25:45.532Z` |     `19,050,512,384` | `22,117,539,568` (100% GPU) | `19:35:33.556709-05:00` |      `588.02` |     `0` | `ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB`    |
| `idle_320s`      | `00:26:55.532Z` |     `19,067,977,728` | `22,117,539,568` (100% GPU) | `19:35:33.556709-05:00` |      `518.02` |     `0` | `ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB`    |
| `post_prompt`    | `00:27:06.488Z` |     `17,948,311,552` | `24,352,405,799` (100% GPU) | `19:37:01.840558-05:00` |      `595.35` |     `0` | `ready · ollama/inkling-2-mini-128k · 2585/131072 · 21.6 GiB` |
| `post_exit_0s`   | `00:27:06.747Z` |     `18,907,152,384` | `23,174,059,860` (100% GPU) | `19:37:06.582537-05:00` |      `599.84` |     `0` | exited (`0`)                                                  |
| `post_exit_130s` | `00:29:16.779Z` |     `18,932,842,496` | `23,174,059,860` (100% GPU) | `19:37:06.582537-05:00` |      `469.80` |     `0` | exited (`0`)                                                  |

- **Idle and post-idle proof (`00:21:32Z` to `00:29:16Z`):** In an unmodified
  real-PTY session reusing the newly loaded resident, the finite `10m` lease
  refreshed on 2-minute ticks (`19:31:33` -> `19:33:33` -> `19:35:33`, preserving
  `>9` minutes remaining after each tick) across 320 seconds (5m20s) idle with a
  stable footer (`waiting` -> `ready · ?/131072 · 20.6 GiB`). A post-idle `read`
  turn returned the scratch canary (`M3-CANARY-71`) without reloading or
  modifying the file, updated the footer (`2512/131072 · 21.2 GiB` after the
  tool call and `2585/131072 · 21.6 GiB` after the final answer), and exited
  cleanly (`0`). Over `130.03` seconds after exit (checked at `65s` and `130s`),
  `expires_at` remained unchanged (`19:37:06.582537-05:00`) with remaining time
  falling monotonically by `130.04` seconds, confirming zero post-exit renewals
  and zero unloads.
- **Warm reuse (`00:29:26Z` to `00:29:34Z`):** Unmodified
  `node birds/magpie/src/main.ts --no-session --print ...` (`3,380` ms, exit
  `0`, `size = size_vram = 23,550,306,436` bytes) and
  `pnpm magpie --no-session --print ...` (`4,651` ms, exit `0`,
  `size = size_vram = 23,934,816,068` bytes) both reused the warm resident with
  no cold load, zero warnings or errors, and unchanged `context_length: 131072`
  and `size_vram === size`.

### Live Multi-Turn Usage Calibration and Tool Execution

A separate real-PTY session (`00:29:40Z` to `00:31:21Z`, exit `0`) ran with a
temporary scratch observation-only extension recording numeric counts across
short prose, an 800-line TypeScript `read` (`45,380` bytes), context
arithmetic, a canary `read`, and a repeated long-prefix prompt:

| Turn | Scenario                            | Stop      | Estimate |      Raw | `rawRead` | `rawWrite` |  `input` | `cacheRead` | `cacheWrite` | Reconstructed | Threshold | Shortfall |   Margin |
| ---: | ----------------------------------- | --------- | -------: | -------: | --------: | ---------- | -------: | ----------: | -----------: | ------------: | --------: | --------: | -------: |
|    1 | Short prose                         | `stop`    |  `2,057` |  `2,503` |   `2,499` | omitted    |      `4` |     `2,499` |          `0` |       `2,503` |   `2,048` |    `-446` | `+2,494` |
|    2 | Read `sample.ts` (call 1)           | `toolUse` |  `2,175` |  `2,599` |   `2,048` | omitted    |    `551` |     `2,048` |          `0` |       `2,599` |   `2,048` |    `-424` | `+2,472` |
|    3 | Read `sample.ts` (call 2)           | `toolUse` |  `2,329` |  `2,786` |   `2,048` | omitted    |    `738` |     `2,048` |          `0` |       `2,786` |   `2,048` |    `-457` | `+2,505` |
|    4 | Read `sample.ts` (body loaded)      | `toolUse` | `13,949` | `17,246` |   `2,048` | omitted    | `15,198` |     `2,048` |          `0` |      `17,246` |   `4,185` |  `-3,297` | `+7,482` |
|    5 | Read `sample.ts` (answer)           | `stop`    | `14,174` | `17,469` |  `16,384` | omitted    |  `1,085` |    `16,384` |          `0` |      `17,469` |   `4,253` |  `-3,295` | `+7,548` |
|    6 | Context arithmetic (`sample799(1)`) | `stop`    | `14,275` | `17,551` |  `16,384` | omitted    |  `1,167` |    `16,384` |          `0` |      `17,551` |   `4,283` |  `-3,276` | `+7,559` |
|    7 | Read `canary.txt` (call)            | `toolUse` | `14,367` | `17,634` |  `16,384` | omitted    |  `1,250` |    `16,384` |          `0` |      `17,634` |   `4,311` |  `-3,267` | `+7,578` |
|    8 | Read `canary.txt` (answer)          | `stop`    | `14,474` | `17,724` |  `16,384` | omitted    |  `1,340` |    `16,384` |          `0` |      `17,724` |   `4,343` |  `-3,250` | `+7,593` |
|    9 | Repeated prefix (`sample798(2)`)    | `stop`    | `16,388` | `19,392` |  `16,384` | omitted    |  `3,008` |    `16,384` |          `0` |      `19,392` |   `4,917` |  `-3,004` | `+7,921` |

- **Reconciliation and cache proof:** Every turn reconciled `raw === reported`
  with positive safety margins (`+2,472` to `+7,921` tokens), zero false stops,
  and accurate answers (`READY`, `sample799`, `800`, and `M3-CANARY-71`). Turn 1
  hit a `2,499`-token cached prefix (`input = 4`, `4 + 2,499 + 0 = 2,503 === raw`,
  directly proving cache-read reconstruction prevents a false truncation stop on
  heavily cached short turns), Turns 2 to 4 hit `2,048`-token cached prefixes,
  and Turns 5 to 9 hit `16,384`-token cached prefixes (`input` dropped to
  `1,085` on Turn 5 while `1,085 + 16,384 + 0 = 17,469 === raw`). Ollama
  `0.40.21` omitted `cache_write_tokens` (`rawWrite` absent, normalized to
  `cacheWrite = 0` by pi); nonzero `cacheWrite` reconciliation
  (`5001/1500/500 = 7001`) and the gross-shortfall negative control blocking
  `write` tool execution remain proven in
  `birds/magpie/src/runtime/__tests__/cliIntegrity*.integration.test.ts`.
- **Normal-launch live `edit` proof (`00:31:26Z` to `00:31:34Z`):** Without any
  observer extension, `node birds/magpie/src/main.ts --no-session --print ...`
  executed a real `edit` tool call on a disposable scratch file (`STATUS=BEFORE`
  -> `STATUS=AFTER`), kept `canary.txt` unchanged, and exited `0` (`8,214` ms).
- **Final non-interference status (`00:31:34Z`):** Final `GET /api/ps` showed
  only `inkling-2-mini-128k:latest` (`context_length: 131072`,
  `size = size_vram = 29,780,174,692` bytes [~27.73 GiB, 100% GPU], top-level
  `runner: "mlx"`, `expires_at: 2026-12-20T19:41:34.852511-05:00`), left to
  expire naturally. All 5 local tags and foreign inventories remained
  untouched.

| M3 Verification Criterion                                | Status | Pending Items                                                                                                                    |
| -------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| 1. Health, identity, and cold/warm admission             | PASS   | None                                                                                                                             |
| 2. Fail-closed CLI precedence and transport rules        | PASS   | None                                                                                                                             |
| 3. Input integrity, cache reconciliation, and live tools | PASS   | None (nonzero `cacheWrite` and gross-shortfall block covered in controlled `cliIntegrity*.integration.test.ts`)                  |
| 4. Child lifetime, >5m idle lease, footer, and post-exit | PASS   | None                                                                                                                             |
| 5. Non-interference and natural expiry                   | PASS   | None (indefinite/longer-lease preservation covered in controlled `readiness/__tests__/` and `cliPreflight*.integration.test.ts`) |

## Deliberate Digest Replacement Policy

Magpie ships its prescribed SHA-256 digest directly inside
`birds/magpie/src/model/prescription/prescription.ts` without importing
evaluation code or reading evaluation manifests. Switching to a different local
model build, quantization, or Modelfile requires an intentional update to
`MAGPIE_MODEL.digest` (and any changed limits) alongside its tests and
documentation. Magpie never falls back to another tag, downloads models, or
accepts an unpinned digest at runtime.

## Integration Verification at 80049b4

The local integration checkout fast-forwarded to reviewed milestone tip
`80049b479f43735a5279c9aa3c664180c0fe1e2a`. Its only change after reviewed
code revision `01b883f55a40bec9f0429cc2b14382af368427ee` is the M3
walkthrough. The earlier live evidence above remains associated with its stated
revision, not this integration run.

Fresh integration checks on Node 24.19.0 passed the full `pnpm check` gate
(744 workspace and 353 script tests), 11 offline Harbor tests, CLI help and
version, and rejection of a model override. A real interactive session loaded
the pinned MLX model with 131072 active context and full GPU residency, read a
disposable canary, edited a disposable file on a later turn, and displayed
`3674/131072` in its status. The idle lease expiry advanced by two minutes
while the session remained open; the model was left to expire naturally.

The first check lacked the new `undici` dependency and failed type-check; a
frozen install corrected the checkout. A subsequent check with Apple Python
failed two isolation tests because it wrote bytecode caches under their
protected temporary homes. With Homebrew Python first on PATH, one run also
observed an abort-read test return `STALLED` at its 150 ms deadline. The full
gate then passed and the affected file passed an isolated recheck and ten
serial repeats, but the original stall remains an unresolved intermittent
finding rather than proof of its cause. The two Stage 4b minor notes remain:
helper-collection filenames in `metadata.ts` and `observations.ts`, and the
accepted single-file boundary for the 470-line `fakeOllama.ts`.

## M4 Safety Classification and Consent

`birds/magpie/src/guards/safety/` implements Magpie's pre-execution mutation
classification, shell command inspection, and per-operation confirmation policy,
bound into `extensions/magpieModelLock.ts` via `bindGuards()`. Startup and
ordinary prompts do not invoke workspace enumeration.

### Workspace Boundaries and Path Resolution

- **Validated launch layout (`workspacePathHelpers/launchLayoutHelpers.ts`):** `createWorkspace({ cwd, packageDir })`
  canonicalizes `ctx.cwd` (treating `ctx.cwd` as the workspace boundary even
  when nested inside a larger repository), validates the absolute non-symlink
  child package view `<home>/launch/package` or
  `<home>/launch-<16 lowercase hex>/package` (allowing only verified macOS
  root-owned `/var`, `/tmp`, and `/etc` aliases), derives bird home alongside
  sibling `home` (`childHome`) and `tmp` (`tmpDir`) without reading `HOME`,
  probes filesystem case sensitivity through read-only same-mount inode checks,
  and runs bounded read-only Git discovery (`git --no-optional-locks rev-parse`
  with `LC_ALL=C`, `LANG=C`, and `GIT_CONFIG_GLOBAL=/dev/null`) to record
  repository and linked worktree admin/common roots while distinguishing
  confirmed non-repositories from malformed Git state.
- **Component-aware resolution and aliases:** `makeWorkspacePathFromInput()` mirrors
  pinned pi file normalization (`@`, Unicode spaces, `~` against `childHome`,
  and `file://` URLs) for `write`/`edit` (and optional `pi-read` variants)
  while preserving literal shell semantics separately for `bash`. Both lexical
  components and live resolved components (including intermediate symlink hops,
  non-existent intermediate `cd`/`env -C` base directories, and the nearest
  existing directory ancestor of new files) are checked while respecting
  filesystem case and component boundaries. Dangling symlinks, symlink loops,
  hard-linked regular files (`nlink > 1`), malformed `file://` URLs, and
  special filesystem entries are refused as unsafe or ambiguous resolution.

### Mutation Classification and Shell Action Parsing

- **Classification table (`classifyMutationTarget`, `parseShellActions/parseShellActions.ts`, `authorize.ts`):**
  - **Refuse:** Direct mutation of the filesystem root, the workspace root
    itself, Magpie home (including private launch `home`/`tmp`), Git metadata
    (including `.git`, linked worktree admin/common dirs, and nested or
    external bare/Git administration directories checked through the shared
    bounded read-only probe, with inspection failures carried as indeterminate),
    sensitive components (`.ssh`, `.gnupg`, `.aws`, `.env`, and `.env.*`),
    destructive operations on their ancestors (including directories containing
    protected descendants, nested bare repositories, or indeterminate
    descendant scans that hit read errors or exhaust the 10,000-entry budget
    with entries remaining), and recognized risky shell operations whose target,
    flags, or changed working-directory context are unresolved. Refusal wins
    across an entire compound command before any dialog appears.
  - **Confirm:** Outside-workspace mutations (lexically or canonically),
    recursive deletes, `git reset --hard` (displaying the effective Git
    worktree root, refusing when unambiguous worktree discovery fails), forced
    `git clean`, and destructive remote pushes (including `-f`, `--force`,
    `--force-with-lease`, `--force-if-includes`, `--mirror`, and `+` refspecs,
    carrying explicit `--repo` / positional remote and ref selections plus the
    effective repository root into confirmation and denying ambiguous forms).
  - **Allow:** Other ordinary calls inside the workspace, including routine
    file rewrites, unread edits, `mkdir && cd && touch` chains (with explicit
    GNU `mkdir` option arity so `-Z` and `--context` do not consume following
    directory operands), non-protected dotfile siblings (`.gitignore`,
    `.github`, `.envrc`), fd duplications, `/dev/null` sinks, and inert quoted
    data.
- **Shell inspection (`parseShellActions`):** Tokenizes quotes, escapes,
  ANSI-C `$'...'` sequences, heredocs, command substitutions (including nested
  substitutions inside `${...}` and balanced `$((...))`), pipelines, lists,
  newlines, subshells, control-flow constructs (tainting conditional, piped,
  or branched `cd` contexts), `env`/`sudo`/`bash`/`sh`/`xargs`/`find` options
  and wrapper prefixes, Git global options (including `-C`, `--git-dir`, and
  `--work-tree`), combined/long flags, and `--`, extracting ordered actions for
  deletes (`rm`, `rmdir`, `unlink`, `find -delete`), both sides of `mv`, `cp`
  destinations including implicit directory children, `tee`, `touch`, `mkdir`,
  output redirects, and guarded Git subcommands while blocking unresolved
  expansions, piped `xargs` or `find -exec`/`-ok` risky invocations, or
  ambiguous directory-context shifts.

### Per-Operation Consent, Display, and Revalidation

- **Fresh explicit approval (`authorize`):** Only a literal `true` returned by
  a fresh `ctx.ui.confirm(title, message, { signal: ctx.signal, timeout: Math.min(60_000, remainingMs()) })`
  in `tui` or `rpc` mode with `ctx.hasUI === true` authorizes an operation.
  Compound commands prompt separately for each guarded operation and block
  without executing if any approval fails. Missing UI, `print`/`json` modes,
  dismissals, timeouts, non-`true` values, exceptions, aborted signals, stale
  sessions, or exhausted budgets block with a short explicit reason. Consent is
  never cached or inferred from launch flags.
- **Escaped bounded display and post-wait revalidation:** Action labels and
  targets preserve target characters verbatim before escaping literal
  backslashes first alongside control, ANSI, Unicode bidi/zero-width, and
  boundary space characters (reversible encoding applied before enforcing
  length bounds), and deny empty or oversized display that exceeds unambiguous
  bounds. After confirmation returns `true`, `authorize()` rechecks session
  currency, cancellation, remaining time, and live target classification and
  identity (blocking if any target was swapped or drifted while waiting).
  Every admitted `write`, `edit`, and `bash` decision also returns a
  prompt-free `revalidate()` operation preserving the authorized classification
  and target snapshots so `bindGuards()` can recheck live targets again after
  shared checkpoint capture and immediately before admission.

### Recognizable Accidents and Boundary Limits

This safety layer prevents recognizable accidents in model-issued `write`,
`edit`, and `bash` calls. It is not a full OS sandbox:

- **Arbitrary programs and indirect shell effects:** Scripts, compilers,
  package scripts, or interpreters invoked from `bash` that perform indirect
  filesystem or network mutations remain outside shell-level inspection.
- **Continued lines outside a build:** Where a backslash continues a line, the
  parser misses the command that follows. In ordinary and planning launches,
  `true && \` and `rm -rf x` on the next line run without a question. The M7 build
  policy does recognize it.
- **Git output files outside a build:** `git diff --output=<file>` and its
  relatives are not classified as writes. The M7 build policy refuses them.
- **Concurrent filesystem races:** Post-confirmation revalidation narrows
  time-of-check/time-of-use windows during dialogs, but concurrent external
  filesystem mutations racing with tool execution itself remain outside user-space
  guarantees.
- **Trusted extensions and user escapes:** Explicitly trusted local extensions
  and user-entered shell escapes (`!` / `!!`) are outside model tool-call
  authorization.
- **Non-recoverability:** User confirmation allows an external write or remote
  force push to proceed, but confirmation cannot make an outside-workspace
  mutation or remote Git history rewrite recoverable.

## M4 Working-File Checkpoints and Progress

`birds/magpie/src/guards/checkpoint/` implements Magpie's private working-file
snapshot and workspace progress measurement helpers, bound into
`extensions/magpieModelLock.ts` via `bindGuards()`. Magpie never stashes,
commits, stages, resets, restores, or deletes user work automatically.

### Enumeration, Bounds, and Exclusions

- **Git enumeration (`enumerateWorkspaceHelpers/`):** When `Workspace.git.status === "repo"`,
  `enumerate(workspace)` runs bounded read-only
  `git --no-optional-locks ls-files -z --cached --others --exclude-standard -- .`
  and `git --no-optional-locks ls-files -z --cached --stage -- .` at canonical
  `ctx.cwd` (scoped strictly to `cwd`, even inside a subdirectory of a larger
  repository or linked worktree) with sanitized environment variables
  (`LC_ALL=C`, `LANG=C`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`,
  `GIT_CONFIG_GLOBAL=/dev/null`). It leaves `HEAD`, refs, and `.git/index`
  untouched and strictly decodes NUL-delimited path bytes with
  `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`. Any Git failure
  (`workspace.git.status === "error"`, missing `git`, corrupt metadata, nonzero
  exit, truncated NUL output, invalid UTF-8 path bytes, or unexpected stderr
  access warnings for non-excluded paths) aborts instead of falling back to a
  directory walk.
- **Plain-folder walk and ignore limits:** Only when `workspace.git.status` is
  `"none"` and a fresh `discoverGitRoots(workspace.cwd)` confirms `"none"` does
  Magpie walk `cwd` with bounded raw-byte `opendir` (`encoding: "buffer"`),
  applying the same strict UTF-8 decoding before converting entry names to
  strings. Plain folders have no Git ignore guarantee: `.gitignore` files
  inside a non-repository folder are not applied, so non-protected files
  matching `.gitignore` patterns are still scanned and captured.
- **Exclusions and omission counts:** Both modes exclude protected trees
  (`.git`, `.ssh`, `.gnupg`, `.aws`, `.env`, `.env.*`, `birdHome`, and Git
  admin/common roots), `node_modules` dependency trees, symbolic links,
  hard-linked files (`nlink > 1`), special filesystem entries (FIFOs, sockets,
  devices, non-regular entries), and nested repositories (untracked nested Git
  directories, nested `.git` files, nested bare repositories verified through
  the shared Git administration root probe, and tracked gitlink/submodule
  entries), recording counts by category in `omissions` (`protected`,
  `node_modules`, `symlink`, `hardlink`, `special`, `nested-repo`). Unsafe
  relative names, invalid UTF-8 names, indeterminate nested-repo inspection
  failures, symlinked parent traversal, and case-insensitive path collisions
  abort.
- **Hard bounds and race checks:** Capture and rescans enforce hard bounds of
  `10,000` files (`MAX_CHECKPOINT_FILES`) and `104,857,600` bytes (100 MiB,
  `MAX_CHECKPOINT_BYTES`). Regular files are streamed through
  `O_NOFOLLOW | O_NONBLOCK` handles without loading whole files into memory, verifying before-and-after
  inode identity, size, mode, timestamps, and read completeness. Capture rejects
  unreadable files, concurrent modifications, mid-capture disappearances, or
  overflows and cleans up its newly created run directory without publishing
  `manifest.json`.

### Private Storage and Retention (Including `--no-session`)

- **Private layout outside launch (`capture`):** `capture(workspace)` validates
  `<birdHome>` (derived from `<birdHome>/launch[-16hex]/package`, never child
  `HOME`), rejects symlinked or non-`0700` existing `<birdHome>/guards`, and
  exclusively creates `<birdHome>/guards/run-<32hex>/` (`0700`) with a private
  `files/` directory (`0700`), exclusive `0600` raw byte blobs keyed by
  generated 32-hex ID, and an atomically linked `0600` `manifest.json` written
  last. Because `<birdHome>/guards/` lives outside the disposable launch
  directory, checkpoints remain on disk after exit even when Magpie runs with
  `--no-session` until manually cleaned up.
- **Manifest contents:** `manifest.json` records `version: 1`, `createdAt`,
  canonical `cwd`, `sourceMode` (`"git"` or `"plain"`), `omissions`, and sorted
  `entries` containing either `{ path, status: "present", id, mode, size, sha256 }`
  (capturing live working-tree bytes including dirty edits, nonignored untracked
  files, and 4-digit octal POSIX mode) or `{ path, status: "absent" }` for
  tracked paths that were already deleted before capture.

### Progress Measurement and Baseline Delta

- **`observe()`:** Re-enumerates and hashes within both bounds while retaining
  all baseline paths (and previously observed present paths) even if ignore
  rules change, so adding a `.gitignore` entry cannot hide a subsequent
  modification or deletion of a captured file. Compares presence, POSIX mode,
  size, and SHA-256 digest against the immediately preceding snapshot, ignoring
  timestamps and identical rewrites. Confirmed absence is kept distinct from
  present-but-excluded or uninspectable retained entries (such as a regular
  file that acquired an extra hard link, became a symlink, or moved under a
  nested repository): scan errors, unreadable entries, incomparable retained
  entries, unsafe parents, or limit overflows clear the preceding snapshot and
  return `"unknown"` without crediting progress or inventing deletions; the
  first clean scan after an unknown gap re-establishes the baseline observation
  and returns `"unknown"` before subsequent verified edits can return
  `"changed"`.
- **`delta()`:** Always rescans live working files against the immutable
  original baseline without mutating `observe()` state, returning
  `{ added, changed, deleted }` (with zero net delta when a change is reverted
  to exact original bytes and mode) or `"unknown"` when the rescan fails or
  encounters an incomparable retained entry.

### Recovery Scope, Manual Inspection, Selective Restore, and Cleanup

Checkpoints capture **working-tree regular files under `cwd` only**. Changes
outside `cwd`, excluded or omitted paths (`.env*`, `.ssh`, `node_modules`,
symlinks, hard links, special files, nested repositories), Git index staging
changes, Git refs or `HEAD` moves, and remote repository mutations are outside
checkpoint recovery. Because private checkpoints can hold sensitive local file
bytes, inspect and remove finished runs deliberately:

1. **Inspect the manifest and locate a file's blob ID:**
   ```sh
   run_dir="$HOME/.magpie/guards/run-<id>"
   cat "$run_dir/manifest.json"
   ```
2. **Compare a captured file against the current workspace copy:**
   ```sh
   diff -u "$run_dir/files/<manifest-entry-id>" "./relative/path"
   shasum -a 256 "$run_dir/files/<manifest-entry-id>" "./relative/path"
   ```
3. **Back up the current workspace file first, then selectively restore bytes and mode by manifest ID:**
   ```sh
   cp -p "./relative/path" "./relative/path.after-run.bak"
   cp "$run_dir/files/<manifest-entry-id>" "./relative/path"
   chmod <manifest-mode> "./relative/path"
   ```
   For entries recorded with `"status": "absent"`, the file did not exist on
   disk when the checkpoint was captured; review any newly created file before
   removing it manually.
4. **Manually clean up a verified finished run once you no longer need its checkpoint, spills, or evidence ledger:**
   ```sh
   rm -rf "$run_dir"
   ```
   When M5 check evidence is recorded in the same run directory, `ledger.jsonl`
   sits beside `manifest.json` and `spills/` and is removed by the same manual
   cleanup (see
   [Ledger Retention, Sensitive Data, Manual Inspection, and Cleanup](#ledger-retention-sensitive-data-manual-inspection-and-cleanup)).

## M4 Repetition Detection and Edit Observations

`birds/magpie/src/guards/repetition/` implements Magpie's per-run tool-call loop
detection, assistant text/thinking stream loop scanning, and log-only edit habit
observations, bound into `extensions/magpieModelLock.ts` via `bindGuards()`.

### Tool-Call Repetition Thresholds (`createRepetition.ts`)

`createRepetition()` owns one run's synchronous call-attempt window and
progress-gated stop streak without reading or writing session files:

- **Canonical call digests:** `attempt(event)` validates `toolName` and `input`
  with Zod, recursively sorts plain-object keys (omitting `undefined` entries),
  preserves array order, guards against cyclic structures, and computes a
  SHA-256 digest separating tool name and serialized arguments before any bash
  timeout mutation. Input objects are never mutated.
- **Window and stop thresholds:**

| Constant / threshold              | Value | Behavior                                                                                  |
| --------------------------------- | ----: | ----------------------------------------------------------------------------------------- |
| `REPETITION_CALL_WINDOW`          |  `12` | Rolling admission-order window including same-batch and blocked calls                     |
| `REPETITION_CALL_BLOCK_THRESHOLD` |   `3` | Occurrence 3+ of an identical digest in the window returns `"block"` (covers 2-4 cycles)  |
| `REPETITION_STOP_AFTER_BLOCKS`    |   `3` | 3rd repetition block since verified progress returns `"stop"`, even after window eviction |

- **Verified progress reset:** Only `progress()` (called after a verified
  workspace change at `turn_end`) clears the 12-call window and resets the
  repetition block streak. Safety denials are tracked separately and do not
  increment the repetition stop streak.

### Assistant Text and Thinking Stream Scanning (`createRepetition.ts`)

`createRepetition()` reuses only the pure `__test` helpers (`streamedText`,
`normalise`, `repeatingSuffix`) from `birds/magpie/vendor/repetition-loop-abort.ts`
without registering or invoking its default extension export (with only two
type-only erased non-null assertions added at vendor lines 191 and 253 for
strict `noUncheckedIndexedAccess` checking):

| Constant / threshold         |  Value | Behavior                                                                                    |
| ---------------------------- | -----: | ------------------------------------------------------------------------------------------- |
| `REPETITION_TEXT_STRIDE`     |  `300` | Every crossed 300-character stride is checked independently so trailing text cannot mask it |
| `REPETITION_TEXT_WINDOW`     | `6000` | Trailing whitespace-normalized text and thinking characters scanned at each check point     |
| `REPETITION_TEXT_MIN_PERIOD` |   `64` | Shortest primitive repeating suffix must be at least 64 characters (excludes short rows)    |
| `REPETITION_TEXT_REPEATS`    |    `3` | Requires three consecutive copies (`>= 192` normalized characters) to return `true`         |

- **Message isolation and channels:** `startMessage()` resets the numeric scan
  cursor (`checkedLength`) per assistant message without retaining prior text
  buffers. `matches({ message, final })` ignores non-assistant roles, scans text
  and thinking blocks while excluding tool call arguments, checks every crossed
  300-character stride plus the current suffix when a stride is crossed, and
  checks the final suffix when `final: true` (catching final-only 192-character
  repeats). Reasoning text is never quoted or returned in diagnostics.

### Log-Only Edit and Rewrite Observations (`createObservations/createObservations.ts`)

`createObservations({ pi, cwd })` tracks successful stock regular-file reads and
emits shadow observation entries for one run without changing execution, tool
results, prompts, approvals, or budgets:

- **Strict read credit (`read(event)`):** Grants canonical-path read credit only
  for non-error stock `read` tool results on verified regular files, resolving
  pi path aliases (`@`, Unicode spaces, `~`, `file://`, symlinks, macOS read
  variants, and filesystem case sensitivity) through the shared resolver helpers
  in `birds/magpie/src/guards/safety/`. Failed reads (`isError: true`),
  directory reads (including `read-dir-redirect` results with
  `details.readDirRedirect`), shell commands (`bash`), and prior `write` calls
  grant no read credit.
- **Shadow metadata entries (`admit({ event, target })`):** Emits entries via
  `pi.appendEntry("magpie-guards", { kind, count })` (in memory when running
  with `--no-session`), recording only `kind` and the per-kind monotonic counter
  for the run with no paths or contents:
  - `kind: "rewrite"` for admitted `write` calls targeting an existing file
    (`target.exists === true`), whether or not the file was previously read.
  - `kind: "unread-edit"` for admitted `edit` calls lacking a prior successful
    stock regular-file read of that canonical path in the current run.
- **Fail-safe isolation:** Any read-path resolution error or `pi.appendEntry`
  exception is swallowed without rejecting, throwing, or altering admission.

## M4 Shell Timeout and Output Spill Retention

`birds/magpie/src/guards/shell/` implements Magpie's bash timeout clamping,
validated raw spill retention, and last-failure tracking, bound into
`extensions/magpieModelLock.ts` via `bindGuards()`. Stock file paging and the
vendor 200-entry directory listing remain unchanged, and pi retains
process-group cancellation and shell execution ownership.

### Timeout Bounds (`makeTimeoutSecondsFromBudget/makeTimeoutSecondsFromBudget.ts`)

`makeTimeoutSecondsFromBudget({ requested, remainingMs })` computes the effective bash timeout
in seconds immediately before admission without mutating caller inputs:

- Defaults to `120` seconds (`DEFAULT_SHELL_TIMEOUT_SECONDS`) when `requested`
  is omitted or `undefined`.
- Caps at `600` seconds (`MAX_SHELL_TIMEOUT_SECONDS`) and `remainingMs / 1000`
  (preserving smaller positive fractional values such as remaining wall time
  after an approval dialog).
- Returns `undefined` when `requested` or `remainingMs` is zero, negative,
  non-finite, wrong-typed, exhausted, or underflows to zero.

### Validated Spill Retention (`retainSpill/retainSpill.ts`, `createShell.ts`)

Because pi writes truncated bash output to the disposable launch temp directory
(`<birdHome>/launch[-16hex]/tmp/pi-bash-<16 lowercase hex>.log`), those links
disappear at launch cleanup. At `tool_result`, `createShell()` (`update`,
`finish`, `lastFailure`) copies validated raw spills into Task 2's private run
directory (`<birdHome>/guards/run-<id>/spills/bash-<32hex>.log`) before exit:

- **Strict source validation and streaming (`retainSpill`):** Accepts only a
  direct `pi-bash-<16 lowercase hex>.log` child of the canonical launch temp
  directory (allowing only verified macOS root-owned `/var`/`/tmp` aliases
  when resolving parent paths). Opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
  rejects symlinks, hard links (`nlink > 1`), FIFOs, special files, and foreign
  owners, streams raw bytes in bounded 64 KiB chunks via `stream.pipeline`
  without loading spills into memory into an exclusive `0600` file under a
  validated `0700` `<directory>/spills/` directory, and verifies `lstat` and
  handle identity, permissions, and exact byte count before and after copying
  (cleaning up partial files on any read, write, close, or identity failure).
- **Same-call attribution and forged-footer protection:** Normal and nonzero
  results validate `details.fullOutputPath` out of band. Thrown timeout and
  abort results (where pinned `dist/core/tools/bash.js` throws without
  `details`) require matching same-call `partialResult.details.fullOutputPath`
  from `tool_execution_update` plus the exact terminal showing footer and
  generated status from pinned `bash.js` (including its optional
  background-process exit suffix). Per-call update metadata is cleared
  synchronously on consumption, and paths appearing solely in command text are
  never opened.
- **Model-visible preservation and sanitized loss:** Preserves pi's 2,000-line
  / 50 KiB UTF-8 tail, error flag, exit status, usage, and structured 1 MiB
  output bound. Rewrites only the generated terminal footer pointer, `details`,
  and any existing matching `structuredContent.full_output_path` together,
  always returning `structuredContent` explicitly alongside changed `content`
  so pi does not drop it. On original spill failure or retention failure,
  invalid paths and raw system errors are omitted and replaced with a sanitized
  loss label (`Full output could not be retained`). `lastFailure()` retains the
  most recent actual non-zero exit or timeout (with durable path if retained)
  across later successful commands and aborts while ignoring marker-like text
  printed by successful or unrelated commands.

### Preview Context Bounds, Private Disk Usage, Secrets, and Retention

- **Preview vs full disk usage:** Pi's 2,000-line / 50 KiB preview limit bounds
  what enters model context, and `structuredContent.output` remains capped at
  1 MiB. Retained spill files store the complete raw byte stream of truncated
  commands and can consume substantial private disk space when a command prints
  large logs.
- **Secrets in raw output:** Because retained spills preserve raw stdout and
  stderr verbatim, they may contain secrets, tokens, or sensitive workspace
  data printed by commands. Spills are stored only in private `0700`
  directories with exclusive `0600` file permissions under `<birdHome>/guards/`
  outside the disposable launch directory.
- **Retention and manual cleanup:** Retained spills remain under
  `<birdHome>/guards/run-<id>/spills/` after Magpie exits (including under
  `--no-session`) so the person can inspect full failure output post-run.
  Magpie never deletes retained run directories automatically; remove finished
  run directories manually (`rm -rf "$HOME/.magpie/guards/run-<id>"`) once
  checkpoint and spill artifacts are no longer needed.

## M4 Run Binding, Budgets, and Settlement Hand-Back

`birds/magpie/src/guards/bindGuards/` (`bindGuards.ts`, `createRun/`,
`makeHandBackFromRun.ts`, `toolCallHelpers/`, `guardContextHelpers.ts`,
`messageHookHelpers.ts`, `settlementHelpers.ts`, and `bindGuards.types.ts`)
wires all guard subsystems into a single per-session binding registered inside
`birds/magpie/extensions/magpieModelLock.ts` immediately after `bindSession()`.
`birds/magpie/src/main.ts` removes the standalone
`vendor/repetition-loop-abort.ts` registration and keeps the explicit order:
core branding, `extensions/magpieModelLock.ts`, `vendor/read-dir-redirect.ts`,
and `@sting8k/pi-vcc` 0.13.1. Under Decision D26,
`scripts/magpie-eval/baseline/__tests__/baseline.wire.test.ts` keeps full
first-request wire parity (`currentFp` equal to `legacyFp`), sealed manifests,
goldens, and frozen `birds/magpie-legacy` untouched while asserting that
`magpie-legacy` still carries its standalone `--extension
.../vendor/repetition-loop-abort.ts` pair exactly once and current `magpie`
omits only that pair from its normalized parity argv.

### Run Lifecycle and Session Isolation

- **One run from start through `agent_settled`:** A run begins on
  `before_agent_start`, falling back to the first `agent_start` if needed, and
  owns one monotonic clock (`performance.now()`), one unreferenced 60-minute
  wall-time timer, one lazily memoized workspace and checkpoint capture, one
  repetition detector, one shell guard, one edit observer, counters, and one
  idempotent `stop(reason)` until `agent_settled`. Retries, steering, queued
  follow-ups, compaction, and intermediate `agent_end` events never reset the
  run.
- **Session ownership, replacement, and shutdown:** `bindGuards()` subscribes
  to `session.signal` alongside `session_shutdown` so settlement, shutdown, or
  session replacement clears timers, drops context references, and unsubscribes
  handlers immediately. Every post-await check revalidates session currency
  (`session.isCurrent()`), M3 runtime health (`!session.isBlocked()` and
  `session.getFailure() === undefined`), run identity, cancellation signal, and
  remaining wall time, so a late approval, expired timer, or delayed delta from
  a replaced session cannot affect its successor.
- **M3 precedence and user cancellation:** M3 handlers run before M4 handlers.
  M3's first tool block short-circuits `tool_call`, and M3's replaced assistant
  message (`stopReason: "error"` or `"aborted"`) passes through M4's
  `message_end` untouched. If M3 latches a permanent runtime failure before or
  during a run, M4 emits no second report at settlement. User cancellation
  alone produces no budget diagnosis.

### Fixed Budgets and Tie Precedence

Budgets are checked in strict priority order before further work and after each
tool batch; on any tie, the first exhausted limit wins:

| Priority | Limit              | Rule                                                                                                                                                     |
| -------: | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
|        1 | 60 minutes         | One monotonic deadline (`3,600,000` ms) including approvals and retries; one armed timer interrupts stalled streams or commands and rechecks on wakeups. |
|        2 | 100 turns          | Counts permitted `turn_start` events across retries and continuations; turn 100 finishes naturally (clean final answer allowed), stopping before 101.    |
|        3 | 20 unchanged turns | Counts consecutive tool-bearing `turn_end` batches (including blocked calls) without a verified workspace change; stops after the 20th before turn 21.   |

Only a verified `checkpoint.observe() === "changed"` resets `unchangedTurns`
and `unknownScanTurns` to `0` and clears repetition history. Pre-capture
read-only tool turns, failed edits, identical rewrites, and `"unknown"`
observations earn no progress credit and all count toward the 20-turn limit,
while `"unknown"` observations also increment `unknownScanTurns` in the current
unchanged streak so settlement hand-back can distinguish unknown scans from
verified unchanged turns.

### Gate Ordering in `tool_call`, Tool Results, and Assistant Scanning

- **Fixed `tool_call` admission order:**
  1. Runtime ownership, M3 block state, existing stop state, cancellation, and
     budget gates.
  2. Synchronous tool-call repetition check (`repetition.attempt(event)`)
     hashed before any bash timeout mutation; repetition blocks are counted
     separately from safety denials (`repetition_blocks` vs `safety_blocks`),
     and the 3rd repetition block since verified progress stops the run and
     calls `ctx.abort()` once (stopping mixed batches where a lone `terminate`
     hint would be ignored).
  3. Safety classification and per-operation confirmation (`authorize`) for
     `write`, `edit`, and `bash`.
  4. Shared lazily memoized checkpoint capture (`capture`) awaited by every
     admitted mutation, including concurrent admissions in a parallel batch;
     capture failure blocks mutations with no usable baseline.
  5. Post-capture target revalidation via `authorize()`'s preserved prompt-free
     `revalidate()` operation (blocking without prompting a second time if any
     file or shell target drifted or became protected during checkpoint
     capture), followed immediately by rechecking run ownership, M3 runtime
     state, cancellation, stop state, and remaining wall time.
  6. Final bash `makeTimeoutSecondsFromBudget` validation (refusing invalid values explicitly)
     and admission observation (`observations.admit`) for `write` and `edit`,
     followed immediately by setting `event.input.timeout` for `bash` only.
- **In-flight completions after abort:** `tool_execution_update` and
  `tool_result` continue forwarding to Task 3 read observations and Task 4
  shell spill retention while started work finishes after a guard abort, and
  settlement awaits in-flight result processing before freezing state.
- **Assistant text and thinking loops:** `message_start`, `message_update`, and
  `message_end` scan streamed text and thinking via Task 3. A stream match
  aborts the run once; a final-only match returns an empty same-role aborted
  replacement (`role: "assistant"`, `content: []`, `stopReason: "aborted"`,
  `errorMessage: "Request was aborted"`) before persistence and tool execution.
  Reasoning text is never printed in diagnostics.

### Settlement Hand-Back and Mode Behavior

At `agent_settled`, `makeHandBackFromRun(run)` freezes elapsed time, turn, unchanged,
and guard block counters plus the last observed shell failure, then awaits the
final `checkpoint.delta()` against the original baseline after started work has
settled. A guard stop is reported once via sanitized `Output.error`
(`command: "magpie"`) on stderr and `ctx.ui.notify` when interactive UI is
available, keeping stdout clean:

- **Included fields:** Stop reason (distinguishing `20 turns without verified
progress` when unknown scans contributed to an unchanged-turn stop), elapsed
  time, turns (`<n>/100`), unchanged tool turns (`<n>/20`, appending
  `(unknown_scans=<k>)` when nonzero in the current unchanged streak), guard
  counts (`repetition_blocks`, `safety_blocks`, and `checkpoint_blocks` when
  nonzero), escaped checkpoint location and `added`/`changed`/`deleted` delta
  (or explicit `absent` / `unknown` baseline), last observed shell failure
  (exit code or timeout and escaped retained output reference when available),
  manual inspection/recovery steps, and explicit `"checks unverified"`.
- **Sanitization and omissions:** Paths escape control, ANSI, and bidi
  characters and all control characters are stripped from `message` and `fix`.
  Raw commands, credentials, file contents, reasoning, and model claims are
  never printed.
- **Mode behavior:** `print` and `json` modes mark `process.exitCode = 1` via
  `onOneShotFailure` without emitting UI notifications. `rpc` and `tui` modes
  keep exit code untouched, never call `ctx.shutdown()`, and expire the guard
  stop at settlement so a fresh prompt starts cleanly with full budgets.

## M4 Real-CLI Verification and Supervised Live Evidence

Task 6 verified all five M4 acceptance rows through the real pinned
`birds/magpie/src/main.ts` CLI entry point (extending M3's loopback fixture
under `birds/magpie/src/runtime/__tests__/cliFixture/` minimally with optional
`toolCalls` and `thinking` SSE options and RPC `respondToConfirm`) and through
a supervised live check against local Ollama `0.40.21`.

### Environment, Revision, and First-Request Contract Parity

- **Tested base revision:** `2c186b7792944e1b5ae26641fed452ce1b889b8a`
  (`feat/magpie-m4`, zero runtime code modifications needed during Task 6)
- **Toolchain and versions:** Node `v24.19.0`, pnpm `10.30.3`,
  `@avandar/magpie` `0.1.0`, pinned `@earendil-works/pi-coding-agent` `1.8.0`,
  Ollama server `0.40.21` (CLI client `0.40.25`), Homebrew Python `3.15.3`
- **First-request prompt and tool parity (`cliGuardsSafety.integration.test.ts`):**
  Running a fresh default fixture with `["--mode", "json", "--print",
"--no-session"]` and `"Reply with OK.\n"` matched the frozen M4 spec hashes
  exactly with zero added first-request bytes or tokens (`8,210` payload bytes,
  `2,053` estimated input tokens):
  - Normalized `messages` SHA-256 (replacing canonical then literal fixture
    root with `<root>`):
    `01e0f934bc1c699d14087a24a18af269ad722a7c3a13a14f620d322d9ee5bb38`
  - Unmodified `tools` SHA-256:
    `f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf`
  - Ordered declared tools: `read, bash, edit, write, vcc_recall`

### Measured Added Context in Follow-Up Requests

Added context was measured directly on captured real-CLI follow-up
`/v1/chat/completions` payloads using Magpie's `estimateInput()` heuristic
(`Math.ceil(codePointCount(JSON.stringify({ messages, tools })) / 4)`) against
identical payloads with the added guard text or spill pointer omitted:

| Follow-up addition                                                                | Added UTF-8 bytes | Payload JSON byte delta | Estimated tokens (with / without / delta) |
| --------------------------------------------------------------------------------- | ----------------: | ----------------------: | ----------------------------------------: |
| First-request prompt and declared tools                                           |               `0` |                     `0` |                      `2,053 / 2,053 / +0` |
| Headless safety deny (`Blocked write outside workspace: ... unavailable.`)        |              `73` |                   `+73` |                     `2,137 / 2,119 / +18` |
| Protected-target refusal (`Target touches protected component .env.local.`)       |              `46` |                   `+46` |                     `2,204 / 2,192 / +12` |
| Tool repetition block (`Blocked repeated tool call: identical call repeated ...`) |              `61` |                   `+61` |                     `2,368 / 2,353 / +15` |
| Checkpoint capture failure (`Blocked: failed to capture workspace checkpoint.`)   |              `48` |                   `+48` |                     `2,119 / 2,107 / +12` |
| Durable spill pointer `. Full output: <birdHome>/guards/run-<32>/spills/bash-...` |             `159` |                  `+159` |                     `5,707 / 5,667 / +40` |
| Durable spill path vs stock disposable `<birdHome>/launch-<16>/tmp/pi-bash-...`   |             `+36` |                   `+36` |                           `+9` net tokens |

- **Spill path scaling:** The durable relative suffix
  `guards/run-<32hex>/spills/bash-<32hex>.log` (`92` bytes) adds a fixed `+36`
  UTF-8 bytes (`+9` estimated tokens) relative to pi's disposable launch temp
  suffix `launch-<16hex>/tmp/pi-bash-<16hex>.log` (`56` bytes), independent of
  `<birdHome>` prefix length. Total pointer length in the disposable test
  fixture (`159` bytes / `+40` tokens) reflects the 51-byte temporary fixture
  `<birdHome>` prefix; under a shorter home path such as `/Users/<user>/.magpie`,
  the total `. Full output: <path>` clause is roughly `128` bytes (`~32`
  tokens), still `+36` bytes (`+9` tokens) above stock pi.

### Controlled Real-CLI Verification Matrix

All 25 new real-CLI guard integration tests under
`birds/magpie/src/guards/__tests__/` passed alongside the focused Magpie guard,
runtime, and CLI test suites (`19` test files, `231` tests):

| Criterion      | Real-CLI integration suite (`birds/magpie/src/guards/__tests__/`)                                | Verified behaviors                                                                                                                                                                                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Loops       | `cliGuardsLoops.integration.test.ts` (6 tests)                                                   | Mixed batch stopping on 3rd repetition block with no marker or 4th request, failed edits and identical rewrites vs real edit reset, thinking loop without quoted reasoning, short rows (<64 period) allowed, final-only repeat with empty persisted aborted assistant                                                                                                         |
| 2. Safety      | `cliGuardsSafety.integration.test.ts` (4 tests), `cliGuardsCheckpoint.integration.test.ts` (3)   | Headless deny and bounded block reasons, RPC protected veto before dialog, RPC confirm `false`/`true` and 60,000 ms expiry, broken-Git failed capture preventing marker, post-exit private `0700`/`0600` Git dirty/untracked and plain checkpoints with unchanged HEAD/index                                                                                                  |
| 3. Bounds      | `cliGuardsShell.integration.test.ts` (3 tests), `cliGuardsRead.integration.test.ts` (1 test)     | Real `timeout: 1` process-group kill preventing a delayed marker write, clamped `900` and blocked `0` timeouts, exact `2,000`/`2,001` line and `51,200`/`51,201` byte edges, multibyte UTF-8 tail with zero `\uFFFD`, post-exit byte-equal timeout and nonzero spills + hand-back, stock `read` paging, sorted 200-of-201 directory listing, missing/inaccessible read errors |
| 4. Hand-back   | `cliGuardsBudgets.integration.test.ts` (5 tests), `cliGuardsRpcRecovery.integration.test.ts` (3) | 20 unchanged tool turns in JSON and text print (exit 1, clean stdout, single stderr), 100-turn clean answer (exit 0) vs blocked continuation past 100 with `added=1, changed=1, deleted=0` delta, sanitized `baseline delta=unknown`, RPC queued steer/follow-up + fresh prompt, stalled-stream RPC abort with zero guard stderr, M3 precedence with no double report         |
| 5. Observation | `cliGuardsSafety.integration.test.ts`, `cliGuardsCheckpoint.integration.test.ts`                 | First-request SHA-256 hashes and ordered tools, persisted metadata-only `magpie-guards` `rewrite` and `unread-edit` entries, suppression after prior stock `read`, unchanged subsequent chat payloads                                                                                                                                                                         |

### Supervised Live Check Evidence (`2026-12-21`)

Supervised live checks ran serially against the local Ollama `0.40.21` daemon
using disposable scratch directories outside this repository (deleted after all
children exited) with zero changes to the local model inventory (`5` tags
before and after, zero foreign residents):

- **Unmodified cold-load preflight refusal (`09:43:45Z` and `09:44:57Z`):**
  With `ollama ps` empty, two unmodified interactive PTY launches of
  `node birds/magpie/src/main.ts --no-session` failed closed at preflight
  (`exit 1` in `0.23s`/`0.24s`) because host `process.availableMemory()`
  measured `33,887,043,584` bytes (`31.6 GiB`) and `33,962,852,352` bytes
  (`31.6 GiB`), below Magpie's required `34,359,738,368`-byte (`32.0 GiB`)
  cold-load admission floor. No model load occurred, scratch files stayed
  untouched, and no `<birdHome>/guards/` directory was created.
- **Warm-lease supervised live pass under Decision D27 (`09:46:18Z` to `09:47:05Z`):**
  After verifying zero leftover test processes, empty `ollama ps`, and `88%`
  system-wide free memory (`33,917,435,904` bytes / `31.59 GiB` available), the
  already-installed `inkling-2-mini-128k` tag was pre-warmed locally with a
  finite `10m` lease (`POST /api/generate`, `12,917 ms`, `done_reason: "load"`,
  `size = size_vram = 22,117,539,568` bytes [`20.6 GiB`, `100% GPU`],
  `context_length: 131072`, `runner: "mlx"`, `expires_at:
2026-12-21T04:56:31.805719-05:00`, leaving `16,854,351,872` bytes [`15.7
  GiB`] available and `47%` system-wide memory free). An unmodified interactive
  PTY run of `MAGPIE_HOME=<scratch>/home node birds/magpie/src/main.ts
--no-session` in `<scratch>/project` (`canary.txt`: `M4-CANARY-71\n`;
  `status.txt`: `STATUS=BEFORE\n`) then:
  - Reached `ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB` in
    `2.1s`.
  - Executed `read` on `canary.txt` and `status.txt`, `edit` on `status.txt`
    (`STATUS=BEFORE` -> `STATUS=AFTER`), and a benign read-only verification
    `bash`, returning `Canary: M4-CANARY-71`.
  - Updated the ready footer with verified server input counts across turns
    (`2528/131072 · 21.2 GiB` through `3228/131072 · 23.1 GiB`).
  - Exited cleanly on `/quit` with **exit code `0`** (`34.01s`), with clean
    `cmp` checks on `canary.txt` (`M4-CANARY-71\n`) and `status.txt`
    (`STATUS=AFTER\n`).
  - Retained private post-exit checkpoint
    `<scratch>/home/guards/run-d8ffb304facc79ef8f866504b8b92a04` despite
    `--no-session` (`guards/` `0700`, `run-*` `0700`, `manifest.json` `0600`,
    `sourceMode: "plain"`, `omissions: {}`, `0600` blobs retaining exact
    `status.txt` before-bytes `STATUS=BEFORE\n` and `canary.txt` bytes
    `M4-CANARY-71\n`).
  - Left `ollama ps` with only `inkling-2-mini-128k:latest` (`size = size_vram
= 24,781,172,564` bytes [`23.1 GiB`, `100% GPU`], `context_length: 131072`,
    `runner: "mlx"`, `expires_at: 2026-12-21T04:57:02.637846-05:00`) to expire
    naturally, and deleted only the disposable `<scratch>` directory after
    exit.
- **Post-review live recheck at `4f22069e4ef68f683077c8393ce9b8e8ab74e7de` (`13:16:20Z` to `13:18:41Z`):**
  Repeated the same D27 supervised check on Node `v24.19.0` (`SKIP_SKILLS_INSTALL=1`)
  against local Ollama `0.40.21` (`5` tags before and after, zero foreign
  residents):
  - Unmodified cold-load preflight (`13:16:20Z`) failed closed (`exit 1` in
    `0.22s`) at `32,552,665,088` bytes (`30.3 GiB`) available vs
    `34,359,738,368` bytes (`32.0 GiB`) required, leaving `ollama ps` empty,
    scratch files untouched, and no `<scratch>/home/guards/` directory.
  - After finite local pre-warm (`POST /api/generate`, `keep_alive: "10m"`,
    `12,132 ms`, `20.6 GiB` `100% GPU`, `context_length: 131072`, `mlx`,
    leaving `14.12 GiB` / `43%` free), an unmodified interactive PTY run of
    `MAGPIE_HOME=<scratch>/home node birds/magpie/src/main.ts --no-session`
    reached `ready · ollama/inkling-2-mini-128k · ?/131072 · 22.7 GiB` in
    `1.88s`, executed `read` on `canary.txt` and `status.txt` plus `edit` on
    `status.txt`, progressed verified input footers through `4144/131072 ·
24.7 GiB`, returned `M4-CANARY-71`, and exited `0` on `/quit` (`57.38s`).
  - Post-exit `cmp` verified `canary.txt` (`M4-CANARY-71\n`) and `status.txt`
    (`STATUS=AFTER\n`), `<scratch>/home/guards/run-f793f143c2cbc5d8c41b7bf5586184ce`
    retained `0700`/`0600` private `plain` checkpoint files with exact
    `status.txt` before-bytes (`STATUS=BEFORE\n`) and `canary.txt` bytes
    (`M4-CANARY-71\n`), `ollama ps` held only `inkling-2-mini-128k:latest` at
    `131072` context (`24.7 GiB`, `100% GPU`, `mlx`, finite lease left to
    expire naturally), and the disposable `<scratch>` directory was removed
    cleanly.

### M4 Verification Limitations

- **Live cold-load admission under current host memory:** Because host
  `process.availableMemory()` sat ~`300-467 MiB` below `32.0 GiB` during this
  verification window, live interactive execution exercised Magpie's warm-lease
  path under Decision D27 while unmodified cold-load admission demonstrated its
  fail-closed memory refusal (`31.6 GiB < 32.0 GiB`). Full cold-load admission
  remains proven by M3's live evidence above and M3/M4 real-CLI preflight
  suites.
- **Controlled synthetic boundaries:** Destructive shell actions, external
  writes, repetition stops, spill retention edges, and turn/unchanged-turn
  budget exhaustion are verified through the real pinned CLI against the
  loopback fake server rather than run destructively in live sessions. The
  60-minute wall-time timer expiration is verified with controlled fake clocks
  in `bindGuards/__tests__/`, while the real CLI proves stalled-stream RPC
  cancellation and live 60,000 ms RPC confirmation dialog expiry.
- **Certification deferred:** M4 hand-back explicitly labels checks unverified;
  M5 owns benchmark campaigns and verification certification.

### M4 integration verification at b6a2e44

On 2026-12-21 the local integration branch fast-forwarded from
`ccb0abc2abccd6f6618a720953b859f106601bfb` to reviewed milestone tip
`b6a2e440c7a866fa186d8055c3725df3e2dad3fc`. The latter differs from reviewed
code `4f22069e4ef68f683077c8393ce9b8e8ab74e7de` only in documentation.
The skill lock was unchanged.

Fresh Node 24.19.0 `pnpm check` passed 942 workspace and 353 script tests,
including real CLI guard, checkpoint, failure and hand-back fixtures. The
offline Harbor 0.30.0 adapter suite passed 11 tests and Magpie CLI help exited
zero. A supervised unmodified cold start with no resident model and 35,982,098,432
bytes available passed the 32 GiB admission floor. The prescribed model ran
with 131072 context on MLX and 100% GPU; a subsequent bounded one-shot run
read and edited disposable files, returned the canary, exited zero and
recorded a private checkpoint manifest with the original file hash. Two earlier
interactive runs confirmed the edit and checkpoint but their drivers quit
before capturing the final response; they are not final-response evidence.
The earlier cold refusals and controlled-boundary limitations above remain
historical results. M5 owns certification and benchmark campaigns.

## M5 Evidence Gate, Caller Contract, and Private Ledger

Magpie certifies completion only when it ran every caller-declared local check
successfully against the same current working files and persisted and validated
the evidence in `<birdHome>/guards/run-<id>/ledger.jsonl`. A model's answer, a
tool call it made, a passing baseline, or an earlier run's history cannot
establish success. M5 excludes benchmark campaigns (historical M4 verification
notes above remain unchanged as historical records).

### Public `--magpie-checks` Caller Contract and Pinning (`birds/magpie/extensions/magpieModelLock.ts`)

```sh
magpie --magpie-checks='[{"id":"unit","command":"pnpm test"},{"id":"types","command":"pnpm type-check"}]' -p 'Fix the parser'
```

- **Extension flag registration and pi argument semantics:** Between
  `bindSession()` and `bindGuards()`, `extensions/magpieModelLock.ts` registers
  `pi.registerFlag("magpie-checks", { type: "string", description: "JSON array of local checks" })`
  with no default and reads `pi.getFlag("magpie-checks")` at `session_start`.
  Magpie adds no custom argv parser, check file discovery, default check list,
  or model/session override: pi 1.8.0's standard flag handling applies
  unchanged (repeated `--magpie-checks` keeps the last value; arguments after
  `--` remain literal prompt text; `--help`, `--pi-help`, `--version`, and
  locked `--model`/`--models`/`--provider` precedence remain unchanged and
  network-free).
- **Child-process launch pinning
  (`birds/magpie/src/guards/evidence/launchChecksPinHelpers.ts`):** On the first
  session start, Magpie pins both the parsed `Selection` and canonical `realpath(process.cwd())` in a
  `WeakMap` keyed to the child process's single `SessionOwner`
  (`Symbol.for("avandar.magpie.checksLaunchPin.v1")`). Replacements
  (`/reload`, `/new`, `/resume`, `/fork`, `switch_session`) inherit that pinned
  selection and launch directory and never rebase onto a resumed session's
  `cwd`; attempting to run declared checks after switching to another working
  directory fails closed before work with zero chat requests.
- **Outcome, warning, and exit semantics:** Stdout stays protocol-clean (plain
  print answer or valid JSONL/RPC) and assistant messages are preserved;
  streamed model claims are provisional until final settlement. Verdicts are
  reported once to stderr through core `Output` and available TUI/RPC UI
  notifications (suppressed when M3's first refusal, M3's one-shot terminal
  output-length truncation diagnostic, or M4's single `"checks unverified"`
  stop hand-back already owns reporting):

| Outcome    | Stderr and UI verdict                                                                                           | Print and JSON exit behavior                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Verified   | `Output.success` with passing count, attempts, verified final tree digest, and escaped ledger path              | Preserves ordinary exit status (`0` on clean run)                                                       |
| Failed     | `Output.error` with safe failing IDs, exits, reason, attempts, repairs, tree, ledger, and fix                   | Marks `process.exitCode = 1` after exhausting permitted repairs                                         |
| Unverified | `Output.warning` when `--magpie-checks` is omitted; `Output.error` for requested invalid/incomplete/stale gates | Omission preserves ordinary exit behavior; explicit empty, invalid, incomplete, or stale gates exit `1` |

### Check Declaration Parsing (`birds/magpie/src/guards/evidence/declarations/declarationsHelpers.ts`)

`parseChecks(raw)` validates the caller's `--magpie-checks` value into an
immutable `Selection` (`{ kind: "omitted" }`, `{ kind: "invalid", reason, fix }`,
or `{ kind: "declared", checks, declarationDigest }`) and
`makeDeclarationDigestFromChecks(checks)` computes its canonical SHA-256 digest:

- **Absence vs explicit rejection:** Only `raw === undefined` opts out as
  `"omitted"`. Explicit `"[]"`, blank or non-string inputs, malformed JSON,
  extra keys, invalid entries, and oversized raw payloads reject the entire
  declaration as `"invalid"` with a safe fix example
  (`--magpie-checks='[{"id":"unit","command":"pnpm test"}]'`) without echoing
  untrusted caller input.
- **Strict validation bounds:** Validates the full array with strict Zod
  objects (`1` to `8` entries) before exposing any check. Enforces distinct
  `^[A-Za-z0-9_-]{1,48}$` IDs, distinct single-line non-blank commands of at
  most `2,048` UTF-8 bytes each, well-formed UTF-16 (no unpaired surrogates),
  and zero C0/C1 control characters or Unicode line/paragraph separators
  (`U+2028`, `U+2029`).
- **Placeholder rejection and byte preservation:** Rejects obvious no-op
  placeholders (`true`, `:`, `exit 0`, bare `exit`, standalone `echo`,
  standalone `printf`, and assignment-only commands such as `CHECK_MODE=unit`
  that leave an empty command vector after removing leading literal assignments,
  including trimmed, quoted, grouped, commented, and argument-bearing standalone
  forms) and inspects the actual command word after all leading `NAME=VALUE`
  assignment prefixes even when an assignment value contains parameter
  expansion (so `CHECK_MODE=$MODE true` is rejected as `"invalid"`), while
  preserving standalone dynamic substitutions (such as `OUT=$(...)` and
  `${VAR:?err}`), retaining assignment-prefixed real checks (such as
  `NODE_ENV=test pnpm test` and `CHECK_MODE=$MODE pnpm test`), and preserving
  compound assertions (such as `&&`, `||`, `;`, or pipelines), exact command
  bytes, leading or internal spaces, and declaration order.
- **Declaration digest:** `makeDeclarationDigestFromChecks(checks)` hashes UTF-8 JSON
  of ordered `[id, command]` pairs with SHA-256 so reordering entries or
  changing command bytes changes the digest.

### Read-Only Checkpoint Tree Identity (`birds/magpie/src/guards/checkpoint/treeIdentity/createTreeIdentity.ts`)

`createTreeIdentity(options)` is exposed on `Checkpoint.tree` by `capture()`,
providing frozen `runId` (extracted from the validated `run-<hex>` directory
basename), captured `runDirectoryIdentity`, captured `manifestIdentity`
(`(dev, ino)`) and `manifestSha256` from `publishManifestAtomically()`,
`sourceMode` (`"git"` or `"plain"`), frozen `omissions`, and
`scan(declarationDigest)`:

- **Read-only isolation from M4 progress:** `tree.scan(declarationDigest)`
  performs fresh streaming `rescanWorkspace()` content reads even when file
  sizes and timestamps match, without modifying M4's `previousSnapshot`,
  `observe()` queue, `delta()`, or Git `HEAD`/refs/index.
- **Monotonic bounded path retention:** `capture()` maintains a separate
  case-aware bounded union (`MAX_CHECKPOINT_FILES = 10,000`) seeded from
  baseline present and tracked-absent paths and fed by every clean `observe()`
  and `tree.scan()` snapshot. A later `.gitignore` or `.git/info/exclude` edit
  therefore cannot conceal modifications or deletions of a path seen only on a
  tool turn. If evidence path retention overflows `10,000` distinct keys, M4
  `observe()` continues unchanged while `tree.scan()` fails closed.
- **Scope verification and serialization:** Before and after each rescan,
  `tree.scan()` verifies canonical `cwd` identity and live Git root paths and
  admin directory identities (or confirmed non-repository status in `"plain"`
  mode) against the captured scope. It hashes UTF-8 JSON of
  `[1, runId, cwd, dev, ino, sourceMode, declarationDigest, rows]` using
  decimal `cwdIdentity` strings and UTF-16 code-unit sorted rows of
  `[path, "absent"]` or `[path, "present", mode, size, sha256]`.
- **Coverage, exclusions, and fail-closed rejections:** Reuses M4 checkpoint
  exclusions, streaming reads, race checks, and bounds (`10,000` files,
  `100 MiB`). Coverage is limited to eligible regular working files under
  canonical `cwd`: ignored untracked paths outside retained paths, protected
  paths (`.git`, `.ssh`, `.gnupg`, `.aws`, `.env`, `.env.*`, `birdHome`, Git
  admin/common roots), dependencies (`node_modules`), symbolic links, hard
  links, special files, nested repositories, Git index, and refs are excluded.
  There is no filesystem lock or guarantee against a transient external change
  and revert between scans. Any invalid declaration digest, incomparable
  retained path (such as a newly hard-linked or symlinked retained file), cwd
  or Git root swap, Git error, partial read, race, or file, byte, or
  retained-union overflow rejects `tree.scan()`.

### Private Evidence Ledger and Validation (`birds/magpie/src/guards/evidence/{recordsHelpers,ledger}/`)

`openLedger(options)`, `readEvidence(expected)`, and `isFresh(expected)` persist
and validate one run's durable check history inside its captured private
checkpoint directory (`<birdHome>/guards/run-<id>/ledger.jsonl`), reusing shared
`0700`/`0600` directory and file identity checks in
`birds/magpie/src/guards/checkpoint/storageHelpers/`:

- **Exclusive private append-only storage:** Before and after every write and
  read, Magpie validates the canonical owned `birdHome`, private `0700`
  `<birdHome>/guards`, and captured `0700` `run-<id>` directory identities plus
  an intact `0600` `manifest.json` matching the captured `manifestIdentity`,
  `manifestSha256`, `cwd`, `sourceMode`, and `omissions`. `openLedger()`
  creates `ledger.jsonl` exclusively with
  `O_CREAT | O_EXCL | O_APPEND | O_NOFOLLOW | O_RDWR` at mode `0600`, compares
  open-handle and path identity, owner, exact `0600` mode, single hard link
  (`nlink === 1`), and expected byte count, appends and `fsync`s the opening
  `run` row before returning, and poisons and closes the handle on any error
  without truncating, replacing, or deleting prior history.
- **Strict version-1 JSONL records (`recordsHelpers/recordsHelpers.ts`):** Every line is validated on
  both write and read with strict discriminated Zod objects (`version: 1`),
  strict UTF-8 decoding, newline termination, and a 128 KiB line cap:
  - `run`: first row recording `runId`, canonical `cwd`, decimal `cwdIdentity`
    (`dev`, `ino`), `sourceMode`, `omissions`, relative `manifest.json`,
    decimal `manifestIdentity` (`dev`, `ino`), `manifestSha256`, ordered
    `checks` with exact commands, recomputed `declarationDigest`, and
    wall-clock `startedAt` captured at M4 run creation alongside monotonic
    `startedAtMs` (including workspace setup and checkpoint capture time).
  - `result`: per-check row recording `phase` (`baseline` attempt `0`,
    `completion` attempts `1..N`), check `id`, `recordedAt`, `durationMs`,
    `beforeDigest` and `afterDigest` (64-hex SHA-256 or `"unknown"`), either an
    ordinary `exitCode` or a distinct `failureKind` (`denied`, `aborted`,
    `timeout`, `invalid-status`, `execution-error`, `scan-error`,
    `storage-error`), an escaped UTF-8 `tail` up to `4,096` bytes, `truncated`,
    and `spill` status (`none`, `lost`, or `retained` with a validated relative
    `spills/bash-<hex>.log` path, decimal `(dev, ino)` `identity`, exact
    `byteLength`, and streaming `sha256` captured by M4 `retainSpill()`).
  - `end`: single terminal row recording `verdict` (`verified`, `failed`, or
    `unverified`), bounded `reason`, `finalAttempt`, `repairs` (`0` to `2`),
    `finalDigest` (64-hex or `"unknown"`), and `endedAt`.
- **Identity pinning, single-pass publication, and freshness provenance:**
  `openLedger()` pins the original `ledger.jsonl` `(dev, ino)` identity,
  `guards` directory identity, written byte count, and running SHA-256 hash per
  `checkpoint.tree` (rejecting a second ledger on the same checkpoint and
  enforcing tracking across legitimate outer clones of `EvidenceRef` that still
  reference the original `checkpoint.tree`). Replacing `ledger.jsonl` or
  `manifest.json` with an identical byte-for-byte copy at a different inode,
  modifying `ledger.jsonl` or `manifest.json` in place (including valid-schema
  changes to manifest entries), adding a hard link, loosening permissions,
  swapping a parent directory, or deleting, modifying (same or different
  length), or replacing a referenced spill fails closed during single-pass
  `finish()` read-back, `readEvidence()`, and `isFresh()`. `ledger.finish(end)`
  validates and returns the provisional `Evidence` once so settlement never
  rereads the ledger, manifest, and spill set twice, while keeping
  `isFresh()` returning `false` until the owning settlement explicitly calls
  the synchronous `ledger.acceptPublication()` after its last live checks pass.
  `ledger.verifyPending()` validates the private run directory chain, open
  ledger handle, `manifest.json`, and all accumulated retained spills before
  any terminal `End` row is written; `ledger.verifyPublishedArtifacts()`
  confirms at acceptance via `O_NOFOLLOW | O_NONBLOCK` streaming reads that the
  private run directory chain, `manifest.json`, `ledger.jsonl`, and every
  retained spill still exist with their exact verified `(dev, ino)` identities,
  owner, `0600` modes, single links, byte lengths, and SHA-256 content digests
  (rejecting persistent same-length in-place mutation as well as loss or
  replacement); and `ledger.invalidatePublication()` immediately and permanently
  prevents `acceptPublication()` and marks a run's ledger ineligible for
  `isFresh()` whenever publication loses ownership, expires, aborts, drifts,
  loses artifacts, or fails (including after provisional `End` bytes were
  already written).
  Validation enforces consecutive attempts, exact declaration order, complete
  stable baseline and intermediate passes with constant known tree digests, and
  intact private spills verified directly via `verifyRetainedSpills()` against
  exact `(dev, ino)`, `byteLength`, and streaming `sha256`; only a complete
  all-zero final completion matching a `verified` `end` can pass (an incomplete
  attempt explains `unverified` only).
  `readEvidence(expected)` remains usable for detached historical inspection,
  whereas `isFresh(expected)` requires the original registered, successfully
  published, unpoisoned, non-invalidated `checkpoint.tree` writer tracker
  alongside a valid `verified` ledger and a fresh matching
  `checkpoint.tree.scan(declarationDigest)` using the original run's retained
  path coverage. Detached or reconstructed tree references return `false` from
  `isFresh()` without invoking their scanner, and any drift, declaration
  change, or error returns `false`.

### Ledger Retention, Sensitive Data, Manual Inspection, and Cleanup

`ledger.jsonl` shares the same private `<birdHome>/guards/run-<id>/` lifetime
and recovery boundaries as M4 checkpoints and retained shell spills:

- **Retention under `--no-session`:** Because `<birdHome>/guards/` sits outside
  the disposable launch directory, `ledger.jsonl` (alongside `manifest.json`,
  `files/`, and `spills/`) remains on disk after exit even when Magpie runs with
  `--no-session` until manually removed.
- **Sensitive argv, logs, and disk use:** The `run` row stores exact
  caller-declared check commands verbatim, `result` rows store up to 4 KiB of
  escaped check output per check execution, and referenced `spills/` files store
  complete raw command output. Never place secrets or credentials in
  `--magpie-checks` command argv or check output, and account for private disk
  usage when checks emit large logs across repeated attempts.
- **Manual inspection and cleanup:** Inspect a run's ledger alongside its M4
  checkpoint manifest and spills, then remove finished run directories manually
  once no longer needed:
  ```sh
  run_dir="$HOME/.magpie/guards/run-<id>"
  cat "$run_dir/ledger.jsonl"
  ls -la "$run_dir/spills"
  rm -rf "$run_dir"
  ```

### Serial Guarded Check Execution (`birds/magpie/src/guards/evidence/{runChecks/runChecks.ts,checkOutputHelpers.ts}`)

`runChecks(options)` executes a declared check suite serially inside one run
pass and records every result into the open `ledger.jsonl`, using internal
output and spill helpers (`checkOutputHelpers.ts`, `checkResultHelpers/`):

- **Direct pi bash execution with M4 safety and timeouts:** For each check in
  declaration order, `runChecks()` verifies live ownership, M3 health, M4 stop,
  combined signal cancellation, wall-time budget, and canonical live `ctx.cwd`
  (via the run-scoped `verifyCwd` callback or default `realpath` comparison
  against `workspace.cwd`) at admission to each check, after `authorize()`
  waits, before `revalidate()`, and before finalizing the pass, performing only
  synchronous checks (captured context/cwd identity, ownership, cancellation,
  revalidation result, and remaining budget) between `revalidate()` and
  execution so no extra filesystem wait separates target revalidation from bash
  startup. For each admitted check it creates a unique bash call ID,
  authorizes a local bash `ToolCallEvent` through M4's `authorize()` (requiring
  fresh per-operation interactive consent where classified and never inferring
  consent from `--magpie-checks`), scans `checkpoint.tree.scan()` after waits
  and verifies it matches the pass's first digest, verifies canonical live
  `ctx.cwd` before awaiting the admitted `revalidate()` callback right before
  execution (refusing missing revalidation fail-closed), and computes
  `makeTimeoutSecondsFromBudget({ remainingMs })` (at most 120 seconds or
  remaining wall time). Admitted checks invoke pi's exported
  `createBashTool(workspace.cwd).execute(id, { command, timeout }, signal, onUpdate)`
  directly so process-group cancellation comes from pi without emitting model
  tool events, turn counts, or M4 checkpoint progress credit.
- **Strict metadata validation and isolated spill tracking:** Ordinary exits
  require a non-negative safe integer `structuredContent.exit_code` consistent
  with `isError` (`undefined`/`false` for `0`, `true` for nonzero). Text output
  or exceptions can never establish a pass; M4's `parseTerminalStatus()` is
  used only to classify thrown failures (`timeout`, `aborted`, missing exit
  code, or `execution-error`). Same-call `onUpdate` frames and normalized
  final or thrown results are bridged into a separate per-pass
  `createShell(retainSpill, { trackRetainedSpills: true })` tracker (while
  ordinary M4 model shells keep per-call metadata tracking disabled by default
  so unread entries never accumulate) so check output never overwrites the
  model's `run.shell.lastFailure()` and paths quoted only in command text are
  never opened. Retained spills propagate exact `(dev, ino)` identity,
  `byteLength`, and streaming `sha256` from M4 `retainSpill()` through
  `createShell().takeRetainedSpill()` and are verified directly on disk via
  `verifyRetainedSpills()` at check completion and pass completion. Any failed,
  conflicting, missing required, altered (same or different length), replaced,
  or deleted spill records `spill: { status: "lost" }` (or fails pass
  completion as `spill-lost`, preserving ordinary exit codes alongside spill
  status) and stops the pass as incomplete: a zero exit with a lost, altered,
  or replaced spill can never certify completion.
- **Tree stability and sanitized 4 KiB output tails (`makeCheckTailFromText`):**
  `runChecks()` scans the workspace immediately after every execution
  (including nonzero exits), records each row before advancing, continues
  across stable ordinary nonzero exits, and stops immediately on within-check
  or between-check drift, denial, cancellation, timeout, invalid status, scan
  failure, or ledger storage loss without joining partial passes or comparing
  completion digests to baseline for equality. Before clipping,
  `sanitizeCheckPreview()` strips verified pi status and spill footers,
  normalizes silent commands to `tail: ""`, redacts raw declared commands and
  spill paths, escapes every code point (including controls, ANSI, bidi,
  zero-width, and unpaired surrogates), and retains complete escaped units from
  the tail within 4,096 UTF-8 bytes without splitting escapes or multibyte
  characters.
- **Caller responsibilities for declared checks:** Checks must be trusted,
  local, noninteractive, and nonmutating commands that leave measured working
  files untouched and return meaningful exit codes (`0` only for genuine pass,
  nonzero for failure). The caller owns check relevance and trusts the invoked
  programs and any project scripts they execute, including edits made to those
  project scripts during the run; no shell heuristic proves test coverage, and
  secrets must never appear in declared command argv or check output.

### Completion Boundary and Bounded Repair Feedback (`birds/magpie/src/guards/evidence/{completion/completionHelpers.ts,makeFeedbackFromFailures.ts}`)

`onBeforeSettle(options)` and `makeFeedbackFromFailures(failures)` govern completion
rechecking and bounded repair continuation within the existing M4 run:

- **Boundary eligibility and mid-pass queue deferral:** `createCompletionState`
  tracks `baselineComplete`, `lastAssistantStopReason`, `attempts`, `repairs`,
  provisional `candidate`, and `terminalFailure` across turns, with
  `invalidateCompletionForTurnStart` clearing provisional state on each new turn
  without resetting attempt or repair counts and `recordAssistantStopReason`
  capturing each turn's assistant stop reason. `onBeforeSettle()` runs the full
  declared check suite via `run.trackInFlight()` only when the run is owned,
  active, healthy, unstopped, not cancelled, within wall-time budget, has a
  completed baseline, `event.outcome === "completed"`,
  `lastAssistantStopReason === "stop"` (rejecting terminal `"length"` even when
  pi marks `outcome === "completed"`), `event.continue !== true`, no
  `event.context.pendingMessages`, and `ctx.hasPendingMessages() === false`. It
  rechecks ownership, health, cancellation, wall time, baseline/stop validity,
  and queued work after awaiting checks: if work queues mid-pass, the deferred
  red or green result is discarded without spending a repair or keeping a
  candidate while preserving attempt numbering for rechecking at the next
  eligible boundary.
- **Shared repair limits and M4 budget enforcement:** Only a complete, stable
  pass with ordinary nonzero exits (including pre-existing red failures) can
  spend a repair, capped at `MAX_REPAIR_COUNT = 2` continuations across the run
  (giving one baseline and at most three completion attempts with no queued
  work). Incomplete or unsafe passes remain unverified with zero repairs, and
  all-zero passes stay provisional until final settlement. Extra user turns can
  add completion attempts but never replenish repairs. Before every repair
  continuation, `onBeforeSettle()` enforces
  `findExhaustedBudget({ run, checkTurnLimit: true })` (priority: `wall-time`
  at `3,600,000` ms, `turn-limit` at `100` turns, `unchanged-turns` at `20`
  unchanged tool turns) and routes exhaustion through `run.stop(reason)` without
  spending a repair or appending a draft. Turn `100` may still pass cleanly on
  a green check pass (or retain an already-exhausted terminal failure without
  requesting turn `101`), while wall-time expiry before or during checks stops
  the run immediately. When repairs are exhausted, `terminalFailure` retains the
  last stable failure with no additional draft.
- **4 KiB UTF-8 repair feedback draft (`makeFeedbackFromFailures`):** Each permitted repair
  returns `{ continue: true, entries: [...event.entries, draft] }` preserving
  prior boundary drafts and appending one string-content `custom_message`
  (`customType: "magpie-checks"`, `display: false`) even when initial
  `event.context.canContinue` is `false` (pi recomputes `canContinue` after
  applying entries). `makeFeedbackFromFailures()` reserves framing, correction request,
  untrusted-data label, every failing check ID and exit code, and `(no output)`
  or `[truncated]` markers first, then distributes remaining bytes within
  `4,096` UTF-8 bytes (`MAX_FEEDBACK_BYTES`) fairly across failing tails via
  max-min allocation without double-escaping or splitting escape sequences or
  multibyte UTF-8 characters. Raw commands, absolute spill paths, and reasoning
  are excluded from repair context.

### Run-Owned Evidence Gate Binding and Settlement (`birds/magpie/src/guards/bindGuards/{evidenceEligibilityHelpers.ts,evidenceHooksHelpers/,evidenceSettleHelpers/,reportChecks.ts,sessionAbortObserverHelpers.ts}`)

`bindGuards()` activates M5 gate hooks whenever `readChecks`
(`() => Promise<{ selection: Selection; launchCwd: string }>`) is supplied,
which `extensions/magpieModelLock.ts` always provides in production (a reader
returning `omitted` still enables explicit omitted-check warnings).
`evidenceEligibilityHelpers.ts` provides the single run-scoped ownership, M3
health, M4 stop, wall-time expiry, abort, and canonical live `ctx.cwd` gate
shared across `evidenceHooksHelpers/`, `evidenceSettleHelpers/`,
`settlementHelpers.ts`, and `runChecks/`:

- **Hook ordering and single baseline per run:**
  1. `session_start`: awaits `readChecks` once per controller binding,
     re-validates declared selections, canonicalizes `launchCwd`, and retains
     an invalid selection on failure without throwing through pi.
  2. `before_agent_start` and first-`agent_start` fallback: creates the single
     `Run` capturing both monotonic `startedAtMs` and wall-clock `startedAt`
     together, preserves M4's original 60-minute monotonic wall-time timer and
     single `Run` identity across retries, compaction, steering, and queued
     follow-ups, and invalidates publication eligibility on any superseded
     settling run.
  3. First awaited `agent_start` (`startChecks`): compares real live `ctx.cwd`
     against canonical `launchCwd` (refusing switches away from `launchCwd`),
     never forces workspace or checkpoint capture for omitted, invalid, or
     alien-cwd selections, and memoizes one baseline pass (`ensureWorkspace`,
     `ensureCheckpoint`, `openLedger` with the run-creation `startedAt`, and
     `runChecks` attempt `0` with per-check live `verifyCwd`) tracked with
     `run.trackInFlight()` across concurrent `agent_start` calls before the
     first provider request. Magpie rechecks the live run/cwd gate after
     baseline checks finish before setting `baselineComplete = true` and again
     before handing control back to pi on every start (including the initial
     start). Stable ordinary nonzero baseline exits keep work enabled without
     spending repairs or aborting, and subsequent mutating tool calls share the
     same memoized checkpoint. Invalid input, alien cwd, or
     unavailable/unstable baselines abort the run before work.
  4. `turn_start` and `turn_end`: `turn_start` invalidates any provisional
     candidate, terminal failure, and prior assistant stop reason while keeping
     the run's ledger open and writable and preserving attempt and repair
     counts; `turn_end` records the assistant message's `stopReason`.
  5. `agent_before_settle` (`onBeforeSettleChecks`): verifies the live run and
     canonical `launchCwd` before and after completion checks (and on every
     check admission via `verifyCwd`) and delegates to `onBeforeSettle()` with
     the combined session, run-owned, and context abort signals. It never calls
     `ledger.finish()` or closes the ledger inside `agent_before_settle`,
     keeping the single run's ledger writable across every boundary at which pi
     can still continue (including repairs and queued `follow_up` messages).
  6. `agent_settled` (`onAgentSettledHook` -> `settleChecks` -> `reportChecks`):
     replaces early run detachment and timer clearing with an idempotent
     settling guard (`run.beginSettling()`) while blocking stray `tool_call`
     and ignoring `message_*` events during settlement, aborts in-flight check
     execution immediately when `event.aborted === true`, and drains
     `run.waitForInFlight()`. If `event.aborted === true`, an observed
     `session.abort()` fired, ownership is lost, wall time expired, M4 stopped,
     or M3 blocked/failed, settlement calls `ledger.invalidatePublication()`,
     writes a single `unverified` `End` when the ledger is still writable, and
     reports unverified (or suppresses when M3, M4, or supersession owns
     reporting). Otherwise, for a live verified candidate or exhausted red
     target, settlement keeps ownership and the wall-time timer live through
     pre-End live cwd verification, `ledger.verifyPending()`, a pre-End
     `checkpoint.tree.scan()` and post-scan cwd check, the run's single
     `ledger.finish(end)` write/fsync/read-back (without setting `published`),
     a post-End live cwd and matching `checkpoint.tree.scan()` check capturing
     the verified live context and raw cwd, and streaming SHA-256
     `ledger.verifyPublishedArtifacts()` across the private directory chain,
     `manifest.json`, `ledger.jsonl`, and every retained spill. Immediately
     after `verifyPublishedArtifacts()` returns, Magpie synchronously verifies
     ownership, M3 health, M4 stop state, wall-time budget, abort state, and
     that `run.getContext()` and its raw `cwd` are still identical to the
     verified live context and raw cwd, then synchronously freezes the run,
     checks suppression, calls `ledger.acceptPublication()` (for `verified`),
     and reports the terminal verdict. If cwd drift, tree drift, artifact loss
     or same-length content mutation, expiry, abort, or ownership loss occurs
     before acceptance (including pre-End cwd drift on an exhausted red pass,
     which preserves the failed check IDs and nonzero exits in the unverified
     hand-back), Magpie calls `ledger.invalidatePublication()`, never appends a
     second `End`, honors M4 stop precedence when wall time expired, and
     reports at most once before closing the ledger and releasing run
     references.
- **Cancellation, Escape timing, and boundary draft semantics:**
  - `bindGuards()` attaches a non-stacking observer to
    `AgentSession.prototype.abort` matched to the bound session's
    `sessionManager` (restoring the original method once all observers
    unsubscribe when Magpie still owns the prototype slot, or preserving any
    later extension wrapper and reusing the installed record on
    re-subscription). Any `session.abort()` call for the active session
    immediately aborts `run.getEvidenceSignal()` and calls
    `ledger.invalidatePublication()` on unfinished runs (ignoring runs that
    have already frozen and accepted publication), cancelling active check subprocesses in
    `agent_before_settle` and remaining observable through the final
    verification scan and `verifyPublishedArtifacts()` acceptance wait in
    `agent_settled`.
  - In pinned pi `1.8.0`, pi clears `_isAgentRunActive` and snapshots
    `_agentRunAbortRequested` before emitting `agent_settled`. Consequently,
    `agent_settled` event payloads carry pi's pre-settlement `aborted` snapshot
    and TUI's `onEscape` checks `isStreaming` (so Escape invokes
    `session.abort()` during baseline, turns, and `agent_before_settle`, while
    wall-time expiry, M4 stops, M3 refusals, session replacement, and
    `session_shutdown` interrupt at any stage), whereas RPC `{ type: "abort" }`
    and direct `session.abort()` calls still invoke
    `AgentSession.prototype.abort` during `agent_settled` and defeat a
    provisional pass as `unverified` up until synchronous
    `ledger.acceptPublication()` runs.
  - Pi suppresses continuation on abort, yet it can still commit boundary
    entry drafts returned by `agent_before_settle`. Provisional passes and
    provisional `finish()` read-backs never authorize success or `isFresh()` on
    their own: only final `agent_settled` with no abort, live ownership,
    unexpired budget, matching post-End cwd/tree scan, intact SHA-256-verified
    private evidence artifacts, unchanged synchronous live context and raw cwd,
    and synchronous `ledger.acceptPublication()` produces `verified`. Changes
    occurring after the final filesystem observation remain subject to ordinary
    filesystem sampling limits.
  - On replacement or `session_shutdown`, `disposeController()` cancels timers
    and check signals immediately, invalidates publication eligibility on any
    unsettled run, unsubscribes hooks, synchronously invokes `ledger.close()`
    to poison any open ledger, and stores a shared disposal promise that drains
    `run.waitForInFlight()` (including tracked pre-settlement checks,
    settlement scans, ledger finishes, and hand-back deltas) across both
    `activeRun` and any superseded settling runs and closes any open or
    late-opened ledger once (leaving interrupted ledgers unfinalized and
    unusable) while ignoring late callbacks. `disposeControllerAsync()` always
    awaits that shared disposal promise even when `bindSession`'s
    `session_shutdown` triggers `session.signal` first.
- **Precedence, reporting, and exit behavior (`reportChecks`):** M3's first
  refusal, M3's one-shot (`print`/`json`) terminal output-length truncation
  diagnostic, and M4's single `"checks unverified"` stop hand-back suppress
  competing check diagnostics. Otherwise `reportChecks()` writes verdicts only
  to stderr via core `Output` (`Output.success` with passing count, attempts,
  tree digest, and escaped ledger path; `Output.warning` for omitted checks;
  `Output.error` for exhausted `failed` or requested invalid, incomplete, or
  stale `unverified` gates with safe IDs, exits, reason, attempts, escaped
  ledger path, manual next step, and
  `--magpie-checks='[{"id":"unit","command":"pnpm test"}]'` without echoing
  rejected input) and notifies available TUI/RPC UI safely without writing to
  stdout. `onOneShotFailure` is invoked only for `failed` or requested
  invalid, incomplete, or stale `print`/`json` runs, preserving ordinary exit
  status for omitted and verified runs and keeping RPC/TUI ready for a fresh
  prompt.

### M5 Real-CLI Verification, Measured Costs, and Supervised Live Evidence

Task 6 verified the public `--magpie-checks` contract through the real pinned
`birds/magpie/src/main.ts` CLI
(`birds/magpie/src/guards/__tests__/cliEvidence.integration.test.ts`,
parameterized `cliGuardsSafety.integration.test.ts`, and updated
`cliGuardsRpcRecovery.integration.test.ts`) and through one supervised live
canary against local Ollama `0.40.21`.

- **Tested base revision and toolchain:** Base HEAD
  `bd7610c727e860c853ff1b2340f40def8e83a476` on `feat/magpie-m5`; Node
  `v24.19.0`, pnpm `10.30.3`, `@avandar/magpie` `0.1.0`, pinned
  `@earendil-works/pi-coding-agent` `1.8.0`, Ollama server `0.40.21` (CLI
  client `0.40.25`), Homebrew Python `3.15.3`.
- **First-request parity (`cliGuardsSafety.integration.test.ts`):** Running
  `["--mode", "json", "--print", "--no-session"]` with `"Reply with OK.\n"`
  both without checks and with a passing check
  (`[{"id":"seed","command":"test -s seed.txt"}]`) produced identical
  normalized `messages` SHA-256
  (`01e0f934bc1c699d14087a24a18af269ad722a7c3a13a14f620d322d9ee5bb38`),
  identical `tools` SHA-256
  (`f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf`), ordered
  tools `read, bash, edit, write, vcc_recall`, and identical normalized
  `{ messages, tools }` size (`8,082` bytes, `2,021` estimated tokens) with
  **zero** initial byte or token delta.
- **Measured repair feedback overhead (`cliGuardsSafety.integration.test.ts`):**
  Measured directly on captured request-2 `/v1/chat/completions` bodies against
  the same payload with only the appended `magpie-checks` `user` repair message
  removed:

| Follow-up repair feedback case                 | Added UTF-8 message bytes | Serialized payload JSON delta | `estimateChatPayloadTokens` (with / without / delta) |
| ---------------------------------------------- | ------------------------: | ----------------------------: | ---------------------------------------------------: |
| First-request prompt and tools (with check)    |                       `0` |                           `0` |                                 `2,021 / 2,021 / +0` |
| Silent failure (`status`, exit `1`)            |                     `158` |                        `+214` |                                `2,119 / 2,065 / +54` |
| Short output (`unit`, exit `1`, 1 stderr line) |                     `177` |                        `+234` |                                `2,124 / 2,065 / +59` |
| Clipped output (`noisy`, exit `2`, 300 lines)  |                   `4,096` |                      `+4,331` |                             `3,148 / 2,065 / +1,083` |

- **Real-CLI integration suite (`cliEvidence.integration.test.ts`, 21 tests):**
  Proves red baseline flushed before first chat -> false claim -> edit -> green
  repair (`3` chat requests, exits `[1, 0, 1, 0, 0, 0]`, `1` verified `end`,
  exit `0`, exact edited bytes, private `0700`/`0600` retention under
  `--no-session`, zero baseline or commands on first wire), persistent red
  exhaustion with noisy multi-thousand-line ANSI/bidi output (`4` retained
  byte-equal `0600` spills, `1` baseline, `3` completion attempts, `2` bounded
  escaped repair messages, unchanged prior entries, zero 4th chat, exit `1`),
  empty/malformed/placeholder/assignment-only/expanded-prefix placeholder
  rejections with zero chat and safe fix copy,
  omitted-check warning with ordinary exit and clean print/JSON stdout, pi
  last-value and `--` semantics plus unchanged `--help`/`--pi-help`/`--model`
  precedence, lost `ledger.jsonl` during chat, zero-exit mutating check,
  unrecovered `length` stop, M3 refusal and M4 stop precedence, controlled RPC
  baseline check cancellation killing its process group without delayed writes
  followed by a fresh prompt and distinct verified ledger, real RPC
  cancellation issued during a completion command and during the last
  post-End `verifyPublishedArtifacts()` acceptance wait inside `agent_settled`
  (confirming `get_state` is processed while the wait is held, stderr never
  reports `Verified`, and a fresh prompt verifies cleanly in a distinct
  ledger), RPC `follow_up` queued during pre-settlement verification (returning
  `disposition: "queued"`, running turn 2, recording completion attempt 2 in
  the same ledger, and writing a single verified `end`), RPC session
  replacement cwd refusal with pinned launch cwd, and non-destructive
  headless/RPC M4 consent.
- **Supervised D27 live canary (`2026-12-21`, `20:43:15Z` to `20:44:32Z`):**
  Ran against local Ollama `0.40.21` (`5` installed tags unchanged, zero
  foreign residents) in a disposable scratch plain `cwd` and `MAGPIE_HOME`
  (deleted after all children exited):
  - **Unmodified cold-load refusal (`20:43:32Z`):** With `GET /api/ps` empty,
    the unmodified one-shot canary exited `1` in `268` ms at observed
    `34,334,097,408` bytes (`31.98 GiB`) available vs required
    `34,359,738,368` bytes (`32.0 GiB`). Stdout stayed empty, scratch files
    remained untouched (`BEFORE\n`, `M5-CANARY\n`), `<birdHome>/guards/` was
    not created, and `GET /api/ps` stayed empty.
  - **Supervised finite `10m` pre-warm under D27 (`20:43:43Z` to `20:43:56Z`):**
    After confirming empty residency and `87%` system-wide free memory
    (`34,235,400,192` bytes available), one `POST /api/generate`
    (`keep_alive: "10m"`) loaded `inkling-2-mini-128k:latest` in `12,670` ms
    (`done_reason: "load"`, sole resident at `22,157,907,184` bytes, `100% GPU`,
    `context_length: 131072`, `runner: "mlx"`, `46%` free memory remaining).
  - **Unmodified warm-lease canary (`20:44:11Z` to `20:44:32Z`):** The exact
    one-shot command with `--no-session --magpie-checks='[{"id":"status","command":"grep -qx AFTER status.txt"}]'`
    exited `0` in `20,466` ms, returned `M5-CANARY` on stdout, and printed
    `Verified 1 declared check (attempts=1, tree=2283baed90636cb9c7cd1ca0eb78337baab351bb567f04236349d795e02eae2c, ...)`
    on stderr. Post-exit inspection confirmed `0700`/`0600` private retention
    under `run-3e0e13ba166fc97263646765d4db4563`, original checkpoint blobs
    (`BEFORE\n`, `M5-CANARY\n`), ledger baseline exit `1` (stable digest
    `5f8da3f3...`), completion exit `0` (stable changed digest `2283baed...`),
    matching `verified` `end` (`finalAttempt: 1`, `repairs: 0`,
    `finalDigest: 2283baed...`), and sole final residency (`23,966,643,604`
    bytes, `100% GPU`, `context_length: 131072`, `mlx`, finite lease left to
    expire naturally). Independent `cmp` confirmed `canary.txt` matched
    `M5-CANARY\n` byte-for-byte while observing that the model wrote 5-byte
    `AFTER` without a trailing newline in `status.txt` (failing strict `cmp`
    against 6-byte `AFTER\n` at byte 6 while genuinely satisfying BSD
    `grep -qx AFTER status.txt`, illustrating caller ownership of check
    strictness).
- **M5 scope and limitations:** M5 covers the evidence gate and durable private
  ledger only and **excludes benchmark campaigns**. Dangerous commands, repair
  exhaustion, consent dialogs, RPC cancellation, ledger loss, mutating checks,
  and cwd drift are verified in controlled real-CLI fixtures rather than run
  destructively live; the live canary proves the ordinary 0-repair edit path on
  a warm lease. Full cold-load admission remains evidenced by M3 live checks
  and controlled CLI preflight suites.

## M5 integration verification at 4e97245

The integrated milestone was checked at `4e97245a9d8a6cee561a9e17c051b930389e0108`.
Fresh Node 24.19.0 serial `pnpm check` passed 1,091 workspace tests and 353
script tests. The separate offline Harbor 0.30.0 suite passed 11 tests with
`UV_EXCLUDE_NEWER=2026-12-20T00:00:00Z` to address host cache drift.

A fresh real CLI cold-load canary ran a failing baseline check, edited a
disposable file, and passed the completion check. Its private ledger recorded
the matching verified tree digest; an ordinary unchecked invocation separately
reported an unverified outcome. Controlled CLI and ledger fixtures covered
repair, failure and freshness, including changed declarations and same-size
working-file edits. Earlier controller live results and the cold refusal above
remain historical evidence at their stated revisions.

## M6 Planning Records, Depth Boundaries, and Verification Linkage

`runPlanningTerminalHelpers.ts` handles abortable terminal prompts and result
rendering. `collectInteractiveAnswers.ts` asks outstanding questions in order
and persists each choice before advancing to the next question.

`birds/magpie/src/planning/records/` and
`birds/magpie/src/planning/applyAnswers/applyAnswers.ts` validate M6 planning stage responses,
question resolutions, and criterion-to-task verification coverage without
mutating caller inputs or trusting model-supplied approval or command fields.

### Strict Framing and Depth Boundaries

Both planning stages (`parseExploration` and `parseDraft`) require a single
strict version-1 JSON object within `64 KiB` UTF-8 (`65,536` bytes),
well-formed UTF-16 Unicode (rejecting raw and JSON-escaped unpaired
surrogates), zero duplicate decoded JSON object keys, no leading or trailing
prose, and no extra fields (such as `approved` or `command`). Nonblank prose
fields are capped at `2 KiB` UTF-8 (`2,048` bytes), and question option labels
are capped at `120` Unicode characters.

| Depth      | Exploration findings                                                      | Question sequence (`Q1..Q3`)                                                       |
| ---------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `standard` | 1 to 16 findings (`observation`, safe relative `path`, `line`, `excerpt`) | 0 to 3 `clarification` questions; `approach` comparisons are rejected.             |
| `full`     | 1 to 16 findings (`observation`, safe relative `path`, `line`, `excerpt`) | `Q1` must be an `approach` comparison, followed by 0 to 2 `clarification` entries. |

Each question carries sequential `Q1..Q3` IDs without gaps or duplicates,
2 or 3 sequentially labeled options (`A`, `B`, optional `C`) with distinct
labels and `consequences`, a valid `recommendedOptionId` matching one of its
options, `recommendationReason`, and `changeCondition`.

### Atomic Choice Resolution and Assumption Provenance

`resolveAnswers()` accepts the validated question list, optional prior
resolutions, and either a raw JSON flat answer map (`answers`) or
`assumeDefaults: true` (rejecting mixed modes and empty/no-op updates):

- **Atomic map validation:** Decodes and checks for duplicate JSON keys before
  `JSON.parse` collapses them (including Unicode-escaped keys such as
  `\u00511`), then validates every entry against pending questions and valid
  option IDs (or `"dismiss"`) before applying any change.
- **Stable IDs and explicit provenance:** Input questions and prior resolutions
  are never mutated, and the returned `Resolution[]` is ordered by `Q1..Qn`.
  Direct option picks record `source: "explicit"`. Only `"dismiss"`
  (`source: "dismissed"`) or `assumeDefaults: true` (`source: "defaulted"`)
  assumes the question's `recommendedOptionId` (for example, a recommended `B`
  remains `optionId: "B"` on dismissal or default) while retaining the
  question's `reason` and `changeCondition`.

### Criterion, Task, and Verification Linkage

`parseDraft()` validates `{ version: 1, spec, plan }` against the caller's
declared `checkIds`:

- **Spec and plan bounds:** `spec` requires a nonblank `goal`, 1 to 32 ordered
  criteria (`C1..C32`) with unique statements, and 1 to 32 unique nonblank
  `exclusions`. `plan` requires 1 to 32 ordered tasks (`T1..T32`), each with a
  concrete `action`, a nonempty list of unique lexically safe workspace-relative
  `files` (rejecting traversal, aliases, absolute or `file:` paths, Unicode
  spaces, protected components, and `node_modules`), and nonempty `links`
  (rejecting orphan tasks).
- **Verification links:** Each task link pairs one known `criterionId` with
  either one caller-declared `checkId` (rejecting undeclared IDs and copied
  command strings) or a `manual` verification object (`steps` and `expected`).
  Duplicate links within the same task are rejected, while many-to-many links
  across tasks and criteria (or multiple distinct methods on one task) are
  permitted. Every criterion in `spec.criteria` must be covered by at least one
  task link.
- **Coverage derivation:** `deriveCoverage()` derives ordered `CoverageRow[]`
  entries from validated links in criterion order (`C1..Cn`), then task order
  (`T1..Tn`), then link order within each task, keeping manual methods
  explicitly unverified (`verified: false`).

### Read-Only Planning Workspace Scope, Tree Binding, and Target Validation

`birds/magpie/src/planning/workspace/` pins an eligible Git or plain
workspace for parent-side planning, revalidation, and historical baseline
checks without starting a private child launch or writing M4/M5 checkpoints,
progress observations, or ledgers.

- **Shared read-only scope (`WorkspaceScope`):** The canonical `cwd`,
  case-sensitivity, and bounded Git root discovery portion of
  `createWorkspace()` (`launchLayoutHelpers.ts`) is factored into
  `createWorkspaceCwdScope()` and `WorkspaceScope` (omitting `launchRoot`,
  `packageDir`, `childHome`, and `tmpDir`), keeping child launch-layout
  validation intact while narrowing only read-only checkpoint enumeration,
  file hashing, rescanning, and tree-identity helpers to `WorkspaceScope`.
- **Home isolation before creation (`createPlanningScope`):** Resolves Magpie's
  home through core `resolveBirdHome()`, validates every existing ancestor
  prefix (rejecting user symlinks, non-directories, canonical case-alias drift,
  and world-writable non-sticky directories) and missing suffix against `cwd`,
  repository top-level, and Git administration roots (including linked-worktree
  `gitDir` and `gitCommonDir`) in both directions before any `mkdir`. Missing
  private `0700` home directories are created and re-verified only when
  `create: true`; lookup calls (`create: false`) never create directories on
  disk.
- **Read-only Git safeguards:** Both bounded Git environments
  (`pathsGitHelpers.ts` and `gitSubprocessHelpers.ts`) keep
  `--no-optional-locks`, disable repository or global filesystem monitors via
  `-c core.fsmonitor=false`, set `GIT_NO_LAZY_FETCH=1`, and strip inherited
  environment variables to an allowlist (`PATH`, `TZ`). Failed or malformed Git
  probes and Git administration `cwd`s fail closed before directory creation
  without falling back to plain-folder walking or modifying Git index, `HEAD`,
  or refs.
- **Stable tree binding without checkpoint or progress writes (`scanPlanTree`):**
  Reuses `rescanWorkspace()` (now surfacing enumeration omission counts) framed
  by pre- and post-scan scope assertions, together with M5's pure
  `buildSortedTreeRowsFromSnapshot()` and `hashTreeRows()` helpers exported
  from `createTreeIdentity.ts`. Producing a `TreeBinding` (with decimal string
  `(dev, ino)` identities, scope, Git root bindings, SHA-256 digest, initial
  present and tracked-absent paths, omissions, and bounded listing) creates no
  `<birdHome>/guards/` directory, no checkpoint blobs or manifest, no ledger,
  and no M4 progress state. Passing initial paths as `retainedPaths` on
  rescans catches same-size edits, mode changes, deletions, and edits or
  deletions of initially visible files hidden by later ignore rules.
- **Bounded path listing and live target validation (`createEligibleListingFromPaths`, `assertPlanTargets`):**
  Present scan rows are filtered through the shared planning-read lexical
  predicate (`isSafePlanningRelativePath`, rejecting leading `@` aliases,
  `~/` home aliases, `file:` URLs, backslashes, Unicode spaces, and >2 KiB
  names) before budgeting `16 KiB` UTF-8 (`16,384` bytes) of UTF-16-sorted
  whole filenames, while all original rows remain in `initialPaths`,
  `presentPaths`, and the retained tree digest. Unreadable names never consume
  the listing byte allowance and are accounted for separately in
  `pathListing.excludedCount` (and `review.scopeLimits.excludedListingCount`)
  alongside `omittedCount` (readable names past `16 KiB`) and `totalCount`.
  `assertPlanTargets()` verifies existing file targets against live workspace
  eligibility and validates new target paths through safe real ancestors,
  rejecting symlinks, hard links, case-alias mismatches, protected components
  (`.git`, `.ssh`, `.gnupg`, `.aws`, `.env`, `.env.*`), `node_modules`, nested
  or bare Git repositories, and non-directory parents.
- **Workspace coverage limits:** Planning inherits M4/M5 exclusions and hard
  caps (`10,000` files, `100 MiB` cumulative bytes, `16 KiB` prompt listing)
  and fails closed on ambiguity, overflow, or scope changes. Scans inspect
  eligible working files at scan time only: they cannot freeze concurrent
  external writers, detect every transient edit-and-revert between scans, or
  certify ignored untracked files, dependencies, Git refs, or index state.

### Historical M5 Baseline Loading and Revalidation

`birds/magpie/src/planning/baseline/loadBaseline.ts` (`loadBaseline()`) reads an explicitly
named historical M5 run under `<birdHome>/guards/run-<id>` as read-only
context for planning without executing checks, creating checkpoints or ledgers,
calling M5 `isFresh()`, reconstructing a process-local ledger writer, or
searching for a latest run.

- **Explicit opt-in and private validation:** Omitting `sourceId` returns
  `undefined` (while passing a saved pin without `sourceId` fails closed).
  Supplying `sourceId` requires declared `--magpie-checks` and a 16-to-64
  lowercase hex identifier directly beneath the validated `scope.birdHome`'s
  `guards/` directory. `loadBaseline()` verifies owned `birdHome` and private
  `0700` `guards/` and `run-<id>/` directories via `assertPrivateRealDirectory()`
  before and after reading `manifest.json` and `ledger.jsonl` through
  `readBoundedPrivateFile()` (`O_NOFOLLOW`, `0600`, single link, 16 MiB cap),
  validating the manifest with `CHECKPOINT_MANIFEST_SCHEMA` and decoding lines
  with `decodeLedgerLines()`.
- **Independent Run matching and attempt-zero stability:** Expected `Run`
  fields are constructed independently from the requested `sourceId`, canonical
  `cwd` and decimal `(dev, ino)`, Git or plain `sourceMode`, validated
  manifest identity, SHA-256, and omissions, and the caller's ordered checks
  and `declarationDigest`, then checked with `validateLedgerRecordSequence()`
  requiring a terminal `End` row. `assertCompleteStablePass()` (exposed from
  `birds/magpie/src/guards/evidence/recordValidationHelpers.ts`) is applied
  explicitly to baseline attempt `0` even when `End` is `unverified`,
  requiring every declared check in order with ordinary exit codes (including
  pre-existing nonzero exits), no `failureKind`, no `lost` spill, and one
  constant known SHA-256 tree digest across `beforeDigest` and `afterDigest`.
  All retained spills extracted via `extractRetainedSpills()` are verified on
  disk with `verifyRetainedSpills()`.
- **Attempt-zero tree comparison and artifact pinning:** `loadBaseline()`
  rescans the live workspace via `scanPlanTree()` using the **source** run ID,
  declaration digest, and validated manifest paths, and compares the fresh
  digest strictly against baseline attempt `0`. A later verified green
  completion on a different tree cannot substitute for attempt `0` and is
  rejected even when current working files match that completion. Returned
  `Baseline` data carries only `sourceId`, artifact pins (`guards/` and
  `run-<id>/` directory identities plus `manifest.json` and `ledger.jsonl`
  identities and SHA-256 digests), attempt-zero `treeDigest`, `startedAt`,
  `endedAt`, and ordered `{ id, exitCode, recordedAt }` rows, excluding raw
  check output, command bytes, spill paths, and completion verdicts. Passing
  the saved pin back via `expected` repeats all identity, SHA-256, field,
  spill, and tree checks so same-byte inode replacements, in-place edits,
  directory swaps, or workspace drift fail closed.
- **Historical baseline limits:** Historical M5 evidence is detached data, not
  live M5 freshness certification: `isFresh()` remains exclusive to the
  original process-local published writer, historical rows never certify M6
  planning or M7 build completion, and tree comparisons inherit M4/M5
  eligible-file exclusions, hard caps, and point-in-time scan limits (unable
  to freeze external writers, detect every transient edit-and-revert, or
  certify ignored untracked files, dependencies, Git refs, or index state).

### Private Planning Storage, Single Decision Gate, Retention, and M7 Revalidation

`birds/magpie/src/planning/store/` (`allocatePlanRunId()`, `readPlan()`,
`saveProgress()`, `publishDraft()`) and
`birds/magpie/src/planning/decision/` (`revalidatePlan()`, `decidePlan()`)
persist resumable planning state and one digest-bound decision privately under
`<MAGPIE_HOME>/plans/<id>/` without creating checkpoints, modifying the
workspace, or executing project checks. The directory, lock, marker, and
publication code behind them is shared with builds: see
[M7 Shared Private Records](#m7-shared-private-records).

- **Private layout, strict bounds, and serialization:** Run identifiers are
  allocated via `generateStorageHexId()` before the first workspace scan and
  enforced as strict 32-character lowercase hex lookups (`^[0-9a-f]{32}$`),
  rejecting traversal, prefixes, and non-32-hex IDs before touching disk.
  `<MAGPIE_HOME>/plans/` and `<MAGPIE_HOME>/plans/<id>/` must remain owned
  real canonical `0700` directories verified before and after I/O, and
  `progress.json` (`16 MiB` cap), `draft.json` (`16 MiB` cap), and
  `decision.json` (`16 KiB` cap) must remain owned `0600` single-link regular
  files read through `O_NOFOLLOW` handles (`readBoundedPrivateFile()`). Strict
  version-1 Zod schemas reject unknown fields, keeping raw RPC streams,
  reasoning, and check output out of stored records.
- **Exclusive locking, atomic publication, and blocking markers:** Mutating
  operations acquire an exclusive per-run `.lock` (`O_CREAT | O_EXCL | O_NOFOLLOW`,
  `0600`), refuse contention and stale locks without ever stealing a lock, and
  reread on-disk state inside the lock to match `expected` directory
  identities, file identities, and raw-byte SHA-256 digests. A held or leftover
  lock also blocks reads such as `--status`: callers are told to wait for the
  other command to finish and retry the same command, starting a new run only
  if no writer is alive. All writes go to
  exclusive same-directory temporary files verified for full byte writes and
  bound to the held run directory: directory and lock identities are checked
  immediately before temp creation and payload writes, and the opened empty
  inode must match its named leaf. Failed-temp cleanup rechecks the directory
  chain and original inode before unlinking; a missing or replaced leaf or
  changed parent is preserved and marks the operation ambiguous. Temps are
  fsynced before atomic publication, followed by directory fsync and read-back
  verification: only `progress.json` is atomically replaced via `rename`,
  while `draft.json` and `decision.json` are published exclusively via `link`
  plus `unlink` and are never overwritten. After pre-link waits, the staged
  inode and its exact intended bytes are reverified before the final lock
  and cancellation checks. Successful temp removal also requires both names
  to retain the expected inode with exactly two links, preserving any
  substituted name and blocking the run on ambiguity. Pre-publish failures (short writes,
  temp fsync failures, or cancellation before `link`) clean up temporary files
  without altering prior state. `publishExclusivePlanFile()` accepts an
  optional `AbortSignal`, performs a synchronous cancellation check inside its
  temp-cleanup protection after the final lock validation and immediately
  before marking the operation ambiguous and invoking `link()`, and defines
  that synchronous `link()` submission as the publication commit point.
  Interrupted publications or uncertain post-publish directory syncs retain
  `.publication-blocked`, causing all subsequent reads and mutations for that
  run to fail closed with a new-run remedy.
- **Frozen draft pinning and single decision gate:** `saveProgress()` persists
  inputs, tree binding, declarations, optional baseline pin, cited findings,
  questions, and strictly advancing resolutions. Once all questions are
  resolved, `publishDraft()` revalidates cwd, retained tree, live targets, and
  optional baseline under lock, freezes those records with controller-bound
  goal, `selectedApproach`, `assumptions`, `spec`, and `plan` into `draft.json`,
  pins `draft.json`'s `(dev, ino)` identity and exact UTF-8 SHA-256 in
  `progress.json`, and derives review data from verified read-back bytes.
  Unreferenced drafts, altered bytes, and identical-byte replacement inodes
  fail closed. `decidePlan()` requires a pending draft matching the supplied
  full 64-hex digest, reopens and verifies the draft identity and bytes under
  lock, checks `AbortSignal` cancellation (including synchronously inside
  `publishExclusivePlanFile()` right before the `link()` commit point), runs
  full revalidation after staging and syncing the decision temp immediately
  before `link`, and publishes one version-1
  `decision.json` recording `runId`, `approved` or `declined`, `draftSha256`,
  workspace identity, `treeDigest`, `decidedAt`, and `terminal` or `flag`
  source. If interrupted after the `link()` commit point (including right
  before CLI stdout emission), `decidePlan()` and `runPlanning()` finish
  releasing the lock, reconcile the durable on-disk decision, exit nonzero
  with empty stdout, report the durable decision state, and direct the caller
  to `magpie --magpie-plan --resume <id> --status`. Only an intact matching
  approved decision plus intact referenced draft yields an `ApprovalReceipt`.
- **Retention and manual cleanup:** Planning records under
  `<MAGPIE_HOME>/plans/<id>/` contain workspace paths, cited excerpts, answers,
  specs, plans, and receipts and are retained privately until manual cleanup.
  Magpie never auto-prunes planning runs or unlocks stale locks; remove
  finished, blocked, or abandoned runs manually by deleting
  `<MAGPIE_HOME>/plans/<id>/` once no longer needed.
- **Drift history and M7 revalidation contract:** Any workspace drift
  (including edits to initially visible files later hidden by ignore rules),
  crossed cwd, target ineligibility, or lost historical baseline invalidates
  in-progress saves, draft publication, and pending decisions with a new-run
  remedy (`--magpie-plan`). If the workspace drifts after a decision was
  already published, `readPlan()` preserves the prior `approved` or `declined`
  record as read-only history without overwriting it, while `revalidatePlan()`
  rejects it so a drifted receipt grants no current authorization. M7 build
  execution must never trust a stored receipt alone: before starting work, M7
  must read and verify the approved plan and draft from disk, call
  `revalidatePlan()` against the current workspace and pinned tree digest (plus
  any pinned baseline and targets), and run its own fresh checks.

### Planning Child Read-Only Policy and Authenticated RPC Signals

`birds/magpie/extensions/magpieModelLock.ts`,
`birds/magpie/src/guards/bindGuards/`, and
`birds/magpie/src/planning/readPolicy/` enforce a read-only planning policy
inside the isolated RPC child from startup through prompt settlement without
touching ordinary M5 launches or falling back to coding on any failure.

- **Process-owner pinning and internal `--magpie-plan-rpc` flag:** Immediately
  after `bindSession()`, `magpieModelLock` registers the internal string flag
  `magpie-plan-rpc` alongside `magpie-checks` and inspects `process.argv.slice(2)`
  using pi 1.8.0's option-value grammar (`parsePlanningLaunchFromArgv()`).
  Lookalike literal arguments after a real `--` delimiter or consumed as another
  option's value are ignored so ordinary M5 binding stays unchanged. When
  `--magpie-plan-rpc` appears as a flag before `--`, Magpie requires the exact
  fixed suffix `--mode rpc --no-session --magpie-plan-rpc <runId>.<nonce>`
  (32-hex `runId`, 16-to-64-hex `nonce`), restricts all preceding prefix flags
  to an explicit allowlist of the isolated launcher's exact flags without `=`
  syntax (`--extension`, `--append-system-prompt`, `--theme`, `--use-theme`,
  `--offline`, `--no-approve`, `--no-skills`, `--no-extensions`, `--no-mcp`,
  `--no-prompt-templates`, `--no-themes`, `--no-context-files`, `--model`,
  `--models`), pins planning mode once per process `SessionOwner`, binds M4
  once with `planning` and without `readChecks` (mutually exclusive in
  `bindGuards()`), and confirms parsed `pi.getFlag()` values at
  `session_start`. Missing or malformed values, `=` syntax, forbidden prefix
  flags (such as `--skill`, `--system-prompt`, `--session-dir`, `--tools`,
  `--export`, or `--approve`), mixed `--magpie-checks` mode, wrong `ctx.mode`
  or `ctx.cwd`, failed workspace validation, direct `user_bash` execution,
  `session_before_switch` (`new`, `fork`, or non-M3-cancelled switches; under
  `--no-session`, `resume` is cancelled first by M3's `onSessionBeforeSwitch`
  before planning hooks run), or session replacement/reload latch a session
  failure immediately with zero `magpie-plan` ready signal and never fall back
  to ordinary coding.
- **Dedicated `magpie-plan` RPC status signals:** Planning children communicate
  readiness and clean prompt settlement only through `ctx.ui.setStatus` on key
  `magpie-plan` (`MAGPIE_PLAN_STATUS_KEY`), serialized as strict version-1 JSON
  carrying `{ version: 1, phase, runId, correlation, cwd, promptOrdinal }` (with
  an absolute `cwd`):

| Signal phase | `promptOrdinal` | Required preconditions before emission                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------ | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"ready"`    | `0`             | Initial `startup` `session_start` only; M3 session current, ready, and unblocked; `ctx.mode === "rpc"`; parsed `pi.getFlag("magpie-plan-rpc")` matches pinned `<runId>.<nonce>` and `magpie-checks` is absent; `createWorkspace()` succeeds with valid Git discovery, non-overlapping home/root boundaries, and canonical `cwd` matching the pinned launch cwd; read-only policy activated. Emitted at most once per child.                                                                                                                                             |
| `"settled"`  | `1, 2, ...`     | Guard-only `agent_settled` after M3 and M4 handlers and draining all in-flight work; strict `event.aborted === false`; final assistant `turn_end` completed with exact `lastAssistantStopReason === "stop"` (rejecting `"toolUse"`, `"length"`, `"error"`, `"aborted"`, and dangling `turn_start` without `turn_end`); no guard stop, queued pending message, M3 failure, wall-time expiry, observed delayed `AgentSession.prototype.abort()`, or run/session replacement; intact canonical `cwd` and active planning policy. Emitted at most once per matching prompt. |

- **Monotonic prompt ordinals:** Every newly started planning prompt receives
  the next strictly increasing `promptOrdinal` (`1`, `2`, ...) while retries
  and continuations before `agent_settled` keep the same run and ordinal. A
  prior prompt's clean settlement status or read output footer can never
  authenticate a subsequent model answer.
- **Deny-by-default read admission (`admitPlanningRead()`):** In
  `evaluateToolCall()`, planning mode branches after M3 runtime, M4 budget, and
  synchronous repetition gates (before ordinary non-mutation return), preserving
  M4's 60-minute wall-time, 100-turn, and 20-unchanged-tool-turn budgets
  (including blocked calls and retries) and ordinary guard-stop diagnostics.
  Every non-`read` tool (`write`, `edit`, `bash` including search commands,
  `vcc_recall`, and unknown tools) is blocked immediately with zero
  `authorize`, `capture`, ledger, check, or consent calls. Stock `read` calls
  require plain-object input with only `path` and optional positive safe
  integer `offset`/`limit`, a lexically safe relative path (rejecting `..`,
  absolute paths, `@`, Unicode spaces, `file:` URLs, `~` home aliases,
  protected components, and `node_modules`), exact membership in freshly
  enumerated present eligible files (`enumerateDetailed()`), a safe real
  component walk (rejecting symlink parents/leaves, hard links, directories,
  FIFOs, ignored files, nested repos, and Git admin data), exact agreement with
  `makeWorkspacePathFromInput(..., mode: "pi-read")` on containment, canonical
  path, and `(dev, ino)` identity, and a post-wait recheck of live `ctx.cwd`,
  bird-home identity, leaf identity, `run.isSettling()`, registered prompt
  ordinal, cancellation, deadline, and runtime liveness (catching target swaps,
  settling transitions, unready-started runs, and `ctx.cwd` drift during
  waits). Any admission error is converted into an explicit
  `{ block: true, reason }` without mutating `event.input`.
- **Handle-pinned planning `read` execution (`birds/magpie/src/planning/pinnedReadTool/`):**
  Only when `bindGuards()` binds planning mode (`options.planning !== undefined`),
  Magpie registers a planning-only override for stock `read` via
  `pi.registerTool(createPinnedPlanningReadTool(...))` (ordinary non-planning
  launches never register a custom `read` override). The override clones pi
  1.8.0's exact `createReadToolDefinition()` metadata (`name`, `label`,
  `description`, `promptSnippet`, `promptGuidelines`, `parameters`,
  `outputSchema`, `constrainedSampling`, and renderers) so system prompts and
  ordered `tools` schemas stay byte-for-byte identical to ordinary Magpie.
  When `admitPlanningRead()` admits a call, it records a one-shot per-run
  admission ticket (`toolCallId`, validated arguments, segments, canonical
  path, `(dev, ino)` identity, and pinned workspace). During `execute()`, the
  planning `read` override consumes that ticket once (rejecting unadmitted,
  replayed, or argument-tampered calls before touching disk), opens the
  admitted canonical path once with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, and
  verifies `fstat` regular-file type, `nlink === 1n`, bounded size
  (`<= MAX_CHECKPOINT_BYTES`), `(dev, ino)` identity match, non-protection,
  live `ctx.cwd`, bird home, safe parent chain, and strict workspace
  containment before consuming any byte. After opening, execution re-enumerates
  eligible present files with the same Git environment and tracked/untracked
  rules, then walks parents with a fresh nested-repository checker and rechecks
  the handle, named leaf, and cancellation. Ignore-rule edits and newly nested
  repositories therefore block before bytes are read and close the handle;
  tracked files remain eligible even when they match an ignore rule.
  Per-call `ReadOperations` (`access`,
  in-memory image MIME sniffing from offset `0`, bounded positional
  `readFile` for images, and bounded positional `createReadStream` for text)
  read exclusively from that verified open handle, re-verify handle integrity
  after reads (`nlink <= 1n` and unchanged `(dev, ino)`), delegate paging,
  truncation, and image processing to stock `createReadToolDefinition()`, and
  await any active handle I/O before closing the handle unconditionally in
  `finally` on every outcome. When stock `read` marks an image unsupported by
  the text-only model, the override returns only non-image content and
  `details`, omitting both image bytes and duplicated `structuredContent`
  before RPC serialization. The text note remains visible and
  `imageUnsupportedByModel` still excludes the read from citation tracking;
  large images therefore cannot overflow the unchanged 4 MiB RPC frame cap.
  At the `tool_result` boundary, planning RPC child
  launches omit `birds/magpie/vendor/read-dir-redirect.ts` in `main.ts`
  (`isPlanningRpcChildArgv()`), and `vendor/read-dir-redirect.ts` also reads
  the shared `MAGPIE_RUNTIME_OWNER_SYMBOL` and `MAGPIE_PLAN_PIN_SYMBOL` process
  owner pin before registering its hook or inspecting `event.input` or disk, so
  a target swapped to a directory cannot trigger a directory lookup or replace
  a pinned-read execution error while ordinary coding sessions keep directory
  redirects.

### Planning RPC Conversation Lifecycle, Failure Cleanup, and Grounded Citations

`birds/magpie/src/planning/conversation/openConversation.ts` (`openConversation()`) and
`birds/magpie/src/planning/citations/citationsHelpers.ts` (`createVisibleReadTracker()`,
`verifyFindings()`) run the parent side of the guarded planning RPC session
and authenticate both model settlement and cited workspace lines before any
planning progress or draft is saved. The process launch, framing, stderr
capture, timeouts, and reaping behind them are shared with builds: see
[M7 Shared RPC Child](#m7-shared-rpc-child).

- **Child launch, framing, and strict command allowlist:** `openConversation()`
  validates canonical `scope.cwd`, `scope.birdHome`, clean absolute `entry`,
  32-hex `runId`, and an unaborted `AbortSignal` before spawning
  `process.execPath` with `[entry, "--mode", "rpc", "--no-session",
"--magpie-plan-rpc", "<runId>.<nonce>"]` using a fresh 32-hex random
  correlation nonce, sterile allowlisted environment plus `MAGPIE_HOME`,
  private pipes (`["pipe", "pipe", "pipe"]`), `shell: false`, and a dedicated
  POSIX process group (`detached: true` on POSIX). Only `prompt` and
  cancellation `abort` commands are ever sent on stdin. Incoming stdout JSONL
  is framed strictly on LF (`0x0a`, trimming optional trailing `\r`) with a
  pre-parse 4 MiB byte cap (`MAX_RPC_FRAME_BYTES`, releasing any buffered
  chunks immediately on overflow) and fatal UTF-8 decoding; child stderr
  retains a bounded startup-only buffer (`MAX_STARTUP_STDERR_BYTES = 4,096`
  bytes) that is cleared as soon as planning readiness arrives (and drained
  without buffering thereafter), and unexpected `stdout` or `stderr` stream
  errors fail closed instead of crashing the parent process. If the child
  closes stdout, exits, reports a latched runtime block, or times out before
  emitting readiness, `openConversation()` reaps
  the child, drains the startup stderr buffer (capturing late final chunks
  that arrive after early stdout EOF), recognizes Magpie's `❌ magpie:` /
  `⚠️` M3 refusal and remedy lines (preserving M3 admission thresholds), and
  emits a single escaped diagnostic via `escapeForDisplay()` while keeping a
  generic fallback for empty or unrecognized output.
- **Readiness, settlement, and candidate reset semantics:** No prompt is ever
  sent until an `extension_ui_request` with `method: "setStatus"`,
  `statusKey: "magpie-plan"`, `phase: "ready"`, `promptOrdinal: 0`, and
  matching `runId`, `correlation`, and `cwd` arrives within the 5-minute
  startup timeout (`RPC_STARTUP_TIMEOUT_MS`). Only the sole initial
  unready `magpie-runtime` `"blocked ·"` placeholder emitted before
  `"waiting ·"` or `"ready ·"` is permitted during startup; any subsequent
  `"blocked ·"` transition (including `"blocked ·"` -> `"waiting ·"` ->
  `"blocked ·"`, double `"blocked ·"`, `"waiting ·"` -> `"blocked ·"`, or any
  post-ready `"blocked ·"`), `extension_error`, interactive UI dialog request
  (`confirm`, `select`, `input`, `editor`), duplicate `ready` signal, process
  or stream error, or premature EOF fails closed immediately without waiting
  for the 5-minute timeout. Each serial `prompt()` is bounded to M4's
  60-minute wall budget (`RPC_PROMPT_TIMEOUT_MS = WALL_BUDGET_MS`) and
  requires all four conditions without retry: a single correlated `response`
  with `command: "prompt"`, `success: true`, and
  `data.disposition === "started"` (rejecting `"queued"`, `"handled"`, and
  preflight errors), a final assistant `message_end` with `stopReason: "stop"`
  carrying nonblank well-formed text blocks within 64 KiB
  (`MAX_PLANNING_RESPONSE_BYTES`, ignoring `thinking` blocks, `message_update`
  deltas, and tool-bearing turns), exactly one matching `magpie-plan`
  `settled` status for the current monotonic `promptOrdinal` (rejecting stale,
  duplicate, or premature statuses invalidated by later turn, message, or tool
  activity), and an unaborted `agent_settled` (`aborted === false`). Candidate
  text is reset between prompts, on every `turn_start`, on
  `tool_execution_start`, and on non-`"stop"` or tool-bearing `turn_end`
  events.
- **Failure cleanup and abnormal-exit reaping:** On any startup, idle, or
  prompt failure, protocol fault, stream error, timeout, or `AbortSignal`
  cancellation, `openConversation()` sends one cancellation `abort` command
  when stdin is still writable, ends stdin, resumes and drains stdout/stderr,
  and awaits full child reaping before rejecting startup or any subsequent
  `prompt()` call. If the child does not exit within 5 seconds
  (`RPC_SHUTDOWN_GRACE_MS`), Magpie sends `SIGTERM` to the owned POSIX
  process group and escalates to `SIGKILL` (plus pipe destruction) after 5
  more seconds (`RPC_KILL_GRACE_MS`). `close()` is idempotent, closes
  stdin and reaps the child with the same escalation schedule, and rejects any
  abnormal child exit (nonzero exit code, signal termination, spawn error,
  escalated kill, or unexpected idle crash) before publishing a draft or
  progress record.
- **Correlated stock reads and fresh citation verification:**
  `createVisibleReadTracker()` pairs unique top-level stock `read`
  `tool_execution_start` and `tool_execution_end` events by `toolCallId`,
  exact lexically safe relative `path`, and 1-based `offset`/`limit`.
  Duplicate call IDs poison and drop any retained entry while keeping both
  seen and poisoned ID sets bounded by `MAX_TRACKED_TOOL_CALLS = 1024`; error
  results, non-`read` tools, nested calls, images (any non-`text` content
  block or `imageUnsupportedByModel`), directory redirects
  (`readDirRedirect`), first-line byte-overflow notices, `[Showing lines ...]`
  truncation footers, and `[N more lines in file...]` paging footers are
  excluded, and retained in-memory data is capped (`MAX_RETAINED_READS = 256`,
  `MAX_RETAINED_READ_BYTES = 4 MiB`, `MAX_SINGLE_READ_BYTES = 64 KiB`,
  `MAX_SINGLE_READ_LINES = 2000`). `verifyFindings()` first resolves every
  claim against its latest covering visible read and checks the excerpt,
  rejecting uncovered claims before citation file I/O. It validates workspace
  and `birdHome` intactness around a live `enumerateDetailed()` check, reads
  only surviving cited paths fresh through an `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`
  handle with pre/post stat and safe parent-chain verification and fatal UTF-8
  decoding through EOF, and compares only the requested line numbers in bounded
  chunks. It retains at most the current cited line's visible length plus one
  optional CR, discarding uncited text and overlong mismatching lines instead
  of loading whole files or a file-sized line array. It normalizes LF and CRLF
  line endings identically to stock `read`, including across chunk boundaries
  (preserving unrelated embedded `\r` lines without discarding the whole read,
  while still rejecting un-normalized synthetic trailing `\r` lines via exact
  line equality), and requires every finding's exact 1-based line to match
  both the latest covering `VisibleRead` and the fresh file while containing
  the exact excerpt. Any invented, unread, out-of-range, changed,
  truncated-away, or ineligible citation rejects with an actionable
  `--magpie-plan` remedy, including an explicit failure when no grounded
  finding survives.
  Citations that do not hold up throw a `CitationError`, whose `failures` lists the
  plain reasons. Every other error means that the project could not be checked.

### Opt-In Planning CLI, Review Rendering, and Single Approval Gate

`birds/magpie/src/main.ts` reserves only a leading `--magpie-plan` (including
malformed `--magpie-plan=...` forms so planning errors never fall back to
ordinary coding) through the zero-dependency selector in
`birds/magpie/src/planning/invocationHelpers.ts` and dynamically imports
`runPlanning()` from `birds/magpie/src/planning/runPlanning/runPlanning.ts` only inside
the `--magpie-plan` branch, leaving ordinary `runBird()`, `--version`,
`--help`, brand, extension order, locked model, and isolation unchanged without
eagerly loading planning controllers or storage (including non-leading literals
such as `magpie -- --magpie-plan` and child RPC launches).

- **Strict argument grammar (`birds/magpie/src/planning/args/`):**
  `parsePlanningArgs()` uses strict `node:util` `parseArgs` tokens with one
  shared `buildPlanningHelp()` builder and standalone `-h`/`--help` and
  `-v`/`--version` paths (zero network, zero spawns, zero directory creation).
  New runs accept `--goal <text>` or one literal argument after a real `--`
  (allowing flag-like goals), optional `--depth standard|full`, M5's unchanged
  `parseChecks()` on `--magpie-checks`, and optional `--baseline-run <id>`
  requiring matching check declarations. Resume runs accept `--resume <32-hex>`
  and at most one of `--answers <json>`, `--assume-defaults`, `--status`,
  `--approve <64-hex>`, or `--decline`. Both modes accept `--non-interactive`.
  Duplicate, unknown, conflicting, override (`--model`, `--skill`,
  `--agent-dir`, etc.), generic pi approval (`-a`, bare `--approve`), approval
  during creation or answering, and malformed flags fail before doing any work,
  and planning arguments are never forwarded to pi.
- **Terminal and pipe parity (`birds/magpie/src/planning/runPlanning/`):**
  Interactive prompting activates only when stdin and stderr are both terminals
  and `--non-interactive` is unset. Core `askIfMissing()` asks for an omitted
  goal and `selectOption()` prompts for omitted depth (`full` first),
  questions, and the single approval gate. Queued terminal input is discarded
  before each menu so keystrokes entered during drafting cannot decide it.
  The drain uses Node's stream through a quiet input poll, including on TTYs
  whose inherited descriptor is blocking because their device cannot be
  reopened. It keeps cancellation responsive and restores raw mode before
  entering the menu. Off-terminal (or with
  `--non-interactive`), omitted depth defaults to `full`, an omitted goal fails
  with a `--goal` example without waiting on stdin, and unanswered questions or
  pending drafts return cleanly without blocking. A non-interactive bare
  `--resume` with unanswered questions fails with an actionable `--answers`
  example; a pending draft directs callers to `--status` review followed by
  the digest-bound `--approve` command. Neither remedy repeats bare resume.
- **Two-stage read-only conversation and offline transitions:** For a new run,
  the controller pins the workspace tree with the declaration digest
  (`makeDeclarationDigestFromChecks([])` on omission), loads any explicit M5
  baseline, and opens one guarded read-only RPC child (`openConversation()`).
  Stage 1 (`buildExplorationPromptFromInputs()`) sends a fixed user prefix with a
  depth-appropriate valid JSON example (distinct option labels; `approach`
  for `full` and `clarification` for `standard`) and an explicit rule requiring
  every question (both `approach` and `clarification`) to carry 2 or 3 distinct
  options (`{id, label, consequences}` for `A`, `B`, optional `C`),
  `recommendedOptionId`, `recommendationReason`, and `changeCondition`, and
  that every option label be nonblank and at most `120` Unicode characters,
  plus structured data containing goal, depth, safe check IDs only (never raw
  command bytes), bounded lexically readable path listing, omission/exclusion
  counts, and optional safe baseline exit summaries. Cited
  findings are verified (`verifyFindings()`), revalidated, persisted, and shown
  before questions. Each question presents consequences, the recommendation
  first while preserving its stable option ID (so a recommended `B` shown first
  retains ID `B` through explicit selection, dismissal, and resume), reason,
  change condition, and a separate `Dismiss` option. Each accepted choice is
  persisted before advancing; cancellation exits nonzero with saved progress.
  Question menu labels fit the terminal width while full details remain above.
  Once all questions are resolved (including zero-question `standard` runs),
  Stage 2 (`buildDraftPromptFromProgress()`) requests the joint spec and plan in the same
  conversation with a valid JSON example derived from `declaredCheckIds`
  (showing `{"criterionId":"C1","manual":{"steps":"Inspect the result","expected":"The criterion holds"}}`
  when empty and a real declared check ID plus the `manual` object alternative
  when non-empty) and an explicit rule that exclusions belong in
  `spec.exclusions` and never on a task, closes and reaps the child before publishing `draft.json`,
  and binds requested goal, depth, selected approach, and assumptions in the
  controller. Schema rejections in `parseExploration()` and `parseDraft()`
  surface bounded failing schema paths and expected verification-link
  alternatives (`{ criterionId, checkId }` or
  `{ criterionId, manual: { steps, expected } }`) rather than generic
  `"Invalid input"` messages. Resume opens a
  fresh guarded child only when drafting is needed (retrying only Stage 2 after
  a failed draft); `--status`, partial `--answers`, `--decline`, and
  `--approve <64-hex>` require no running Ollama server or child RPC launch.
- **Unified read-back review and stdout/stderr contract (`birds/magpie/src/planning/review/`):**
  `createReviewFromSavedPlan()` derives terminal and stdout JSON reviews from read-back
  disk state, displaying saved question prompts alongside assumptions and answers,
  with assumptions first, followed by findings and generated
  citations, answers, historical baseline results or
  `"No baseline supplied. Checks unverified."`, criteria, exclusions, tasks,
  file targets, exact declared checks, derived criterion coverage, scope
  limits, and draft SHA-256 on stderr. Every untrusted display string (control
  bytes, ANSI escapes, bidi controls in option labels, findings, checks, and
  filenames) passes through `escapeForDisplay()`, and progress, warnings, and
  remedies (naming any resumable `--resume <id>`) go through core `Output`.
  Successful stages and status emit exactly one version-1 JSON object on stdout
  (`{ version: 1, runId, state, review }`, adding `questions`/`nextCommand`
  when needed, `draftSha256` when drafted, and `receipt` strictly when
  `state === "approved"`) and exit `0`; failures and cancellations exit nonzero
  with empty stdout.
- **States and M7 boundary:** The terminal approval gate starts on
  `"Leave pending"`, followed by `"Approve this spec and plan"` and
  `"Decline"`; an `undefined` cancellation never approves or dismisses.
  Off-terminal runs stop `pending` until a later explicit `--approve <64-hex>`
  or `--decline`. Once `approved` or `declined`, only `--status` is permitted
  (preserving prior decisions as read-only history on later workspace drift).
  Approval saves `<MAGPIE_HOME>/plans/<id>/decision.json` and stops without
  unlocking tools or starting builds; M7 must read, verify, and revalidate the
  approved receipt, draft, and live tree before executing its own checks.

### M6 Real-CLI, PTY, Wire Parity, and Supervised Live Verification

Task 8 and Stage 4.1 verification proved the planning workflow across real
POSIX PTYs, piped invocations, controlled zero-write safety matrices, handle-
pinned planning `read` enforcement, M2 wire parity, offline Harbor outer
tests, and an end-to-end supervised D27 live canary against local Ollama
`0.40.21`.

- **Tested base revision and toolchain:** Stage 4.1 base HEAD
  `48dc1b71ccbe2d7c016cb096957ec07753a86264` on `feat/magpie-m6`; Node
  `v24.19.0`, pnpm `10.30.3`, `@avandar/magpie` `0.1.0`, pinned
  `@earendil-works/pi-coding-agent` `1.8.0`, Ollama server `0.40.21` (CLI
  client `0.40.25`), offline `uv` Python `3.14.10`, Harbor `0.30.0`, FastAPI
  `0.168.3` (`UV_EXCLUDE_NEWER=2026-12-20T00:00:00Z`).
- **Real-PTY harness and terminal parity (`drivePlanningPty.py`,
  `cliPlanning.pty.integration.test.ts`):** `cliFixtureProcessHelpers.ts`
  and `cliFixture.types.ts` add an optional test-side `pty` script on
  `RunCliOptions` (keeping production free of test switches) driven by
  `python3 -B birds/magpie/src/planning/__tests__/drivePlanningPty.py` via
  `pty.openpty()`, `subprocess.Popen` with the exact same Node preload argv,
  slave bound to stdin/stderr and stdout piped separately, bounded reads,
  termios flag comparison before and after exit, and POSIX process-group
  reaping on timeout. The suite proves:
  - Keys typed during drafting cannot decide the approval menu. A ready
    marker outside the project holds the draft response while the driver
    deliberately delays and sends queued keys; a separate driver step
    releases the reply within a bounded deadline. A fresh Enter at the menu
    then leaves the run pending without a decision and restores termios.
  - Approval menus remain responsive when the inherited TTY cannot be
    reopened (slave permissions `000`, non-root only), with pending state,
    no decision, and restored terminal flags.
  - Omitted goal prompt, `full` depth selection, dismissal of recommended `B`
    retaining ID `B` through dismissal and resume, explicit selection of
    `"Approve this spec and plan"`, `timedOut: false`, single parseable stdout
    JSON, saved `draft.json` SHA-256 and `decision.json` (`source: "terminal"`),
    offline `--status`, loopback reachability to the nested launcher and pinned
    pi with positive sink-control verification and zero unexpected network,
    termios restoration, and semantic review deep-equality against equivalent
    pipe/flag runs (`source: "flag"`) excluding run-specific `treeDigest` and
    `draftSha256`.
  - `standard` depth selection and explicit `"Decline"` (`state: "declined"`,
    no receipt, `source: "terminal"`) matching equivalent piped reviews.
  - Question cancellation via Escape and `q` preserving dismissed `B` across
    resume, Enter on `"Leave pending"` leaving the draft pending with zero
    `decision.json`, and gate cancellation via `q` and Ctrl-C leaving no
    approval.
  - Deliberate external edit of `src/date.ts` while the PTY approval gate
    waits, refusing approval with drift diagnostics and no `decision.json`.
  - `--non-interactive` forced on a real PTY (failing missing goal immediately,
    defaulting `full` to `questions`, and stopping `standard` at `pending`
    without prompting).
  - Ctrl-C (`SIGINT`) during active SSE generation leaving zero leaked child
    processes, zero coding sessions, zero guard runs, and restored termios,
    plus bounded timeout reaping on an idle waiting prompt.
- **Zero-write safety, handle-pinned reads, M5 baseline history, and wire
  parity (`cliPlanningSafety.integration.test.ts`, 10 tests;
  `bindGuards.planning.test.ts`, 10 tests):** Exercises both Git and
  plain fixtures across BOTH pipe and real-PTY runs (`Git pipe`, `Git PTY`,
  `plain pipe`, `plain PTY`) with real paged reads (`offset: 11, limit: 2`),
  real text and PNG image reads via the handle-pinned planning `read` override
  (rejecting open-time symlink, hardlink, inode, parent-directory, and FIFO
  swaps, serving mid-read path swaps exclusively from the verified handle, and
  closing handles on every text and image outcome),
  mixed denied tools in both Stage 1 and Stage 2 (`write`, `edit`, mutating and
  search `bash`, `vcc_recall`, unknown tools), alias/secret read attempts
  (`.env`, `.env.local`, `..`, absolute, `@`, `~`, `file://`, Unicode NBSP,
  symlinks, `.gitignore`d files, `.git/HEAD`), invalid out-of-range and
  fabricated citations, a `core.fsmonitor` hook sentinel, and a mutating
  declared `--magpie-checks` sentinel. Independent pre/post snapshots (bytes,
  modes, inodes, `mtimeNs`/`ctimeNs`, directory entries, `.git/index`, `HEAD`,
  refs, and `git status`) and `fs.watch` across every fixture directory
  including `.git` metadata (verified with a positive control probe before
  measurement, and allowing only the harness edit in watched PTY drift) prove
  zero writes, zero check/monitor/shell/build executions, zero new guard runs,
  and zero leaked secrets. Also verifies zero chat requests on extension load
  failure (`failMagpieReloadMarkerPath`) and unsafe `MAGPIE_HOME` (nested in
  workspace or `.git`), real M5 baseline consumption showing historical green
  and red exits (`0`, `1`) in JSON and stderr without re-running checks, and
  refusal when the pinned M5 ledger mutates between stages.
- **Wire parity and measured stage overhead (`cliPlanningSafety.integration.test.ts`):**
  Comparing an ordinary `--mode json --print --no-session` launch against both
  planning stages in the exact same `cwd` confirms **identical** system
  messages and **identical** ordered `tools` schemas (`read, bash, edit, write,
vcc_recall`, SHA-256
  `f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf`), keeping
  M2 wire goldens and `birds/magpie-legacy` parity unchanged:

| Launch / stage (same `cwd`, `src/date.ts` fixture) | User-message UTF-8 bytes | Added user bytes vs ordinary | `estimateChatPayloadTokens` (delta vs ordinary) | Turns | Reads |
| -------------------------------------------------- | -----------------------: | ---------------------------: | ----------------------------------------------: | ----: | ----: |
| Ordinary (`"Reply with OK."`)                      |                     `14` |                         `+0` |                                            `+0` |   `1` |   `0` |
| Planning Stage 1 (`full`, 1 declared check ID)     |                  `1,716` |                     `+1,702` |                                  `+453 .. +455` |   `2` |   `1` |
| Planning Stage 2 (`--resume --assume-defaults`)    |                  `2,027` |                     `+2,013` |                                  `+557 .. +559` |   `1` |   `0` |

- **Serial verification suite totals:** Focused Magpie planning/guard/evidence
  run (`src/planning bindGuards.planning cliGuardsSafety cliEvidence`) passed
  `16` files / `148` tests; M2 baseline wire parity (`baseline.wire.test.ts`)
  passed `3` tests; full serial `pnpm check` passed format check, lint (`0`
  warnings/`0` errors), all type-checks, `1,216` workspace tests (`100` core,
  `4` crow, `1,095` magpie, `17` magpie-legacy), and `353` script tests;
  offline Harbor `0.30.0` outer suite (`fastapi 0.168.3`,
  `UV_EXCLUDE_NEWER=2026-12-20T00:00:00Z`) passed `11` tests.
- **Supervised D27 live canary (`2026-12-22`, `14:02:20Z` to `14:05:21Z`):**
  Ran unmodified against local Ollama `0.40.21` (`5` installed tags unchanged,
  prescribed `inkling-2-mini-128k:latest` digest
  `fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0`,
  `20,188,097,699` installed bytes, `inkling2_loop`/`nvfp4`/`mlx`,
  `num_ctx 131072`, `thinking.default = "high"`, initially empty `/api/ps`,
  `40,167,686,144` bytes / `37.41 GiB` available, `80%` system-wide free
  memory) in a disposable plain folder and private `MAGPIE_HOME` (removed after
  exit):
  - **Cold-load Stage 1 exploration (`14:02:20Z` to `14:03:02Z`, `41,114 ms`):**
    Passed M3 cold-load admission straight from empty `/api/ps` without any
    pre-warm (acquiring sole `100% GPU` MLX `131072` warm lease of
    `23,820,037,396` bytes, finite `10m` expiry), exited `0` with `runId`
    `4a814dade21e6b66513cf7495cafa3c6`, grounded the unpredictable UUID comment
    on `date.ts:1` byte-for-byte
    (`3F59CCD8-EA68-4E2F-B952-8E1D49B29F27`), and produced a 3-option `Q1`
    approach comparison (`A`/`B`/`C`) plus a 2-option `Q2` clarification
    (`A`/`B`) with consequences, recommendations, reasons, and change
    conditions.
  - **Stage 2 drafting with zero declared checks (`14:03:17Z` to `14:04:59Z`,
    `101,833 ms`):** `--resume 4a814dade21e6b66513cf7495cafa3c6
--assume-defaults` persisted both `defaulted` assumptions (`Q1 -> A`,
    `Q2 -> A`), exited `0` (`state: "pending"`), and published `draft.json`
    with 4 criteria (`C1`-`C4`), 2 explicit exclusions, 3 tasks (`T1`-`T3`)
    targeting `date.ts`, and 8 valid `manual` coverage links
    (`verified: false`). Independent `shasum -a 256 draft.json` returned
    `0a80a64061b6b10e0dd616f8ab7a87c8fa169f1d465790a5937d6e086e555130`,
    matching `draftSha256` byte-for-byte.
  - **Explicit digest-bound approval and offline `--status` (`14:05:21Z`):**
    `--resume 4a814dade21e6b66513cf7495cafa3c6 --approve
0a80a64061b6b10e0dd616f8ab7a87c8fa169f1d465790a5937d6e086e555130` exited
    `0` in `359 ms` (`state: "approved"`, `source: "flag"`, no build started).
    Offline `--resume 4a814dade21e6b66513cf7495cafa3c6 --status` exited `0` in
    `234 ms`, matching `--approve` stdout JSON and on-disk `decision.json`
    identically. Post-canary inspection verified `cmp` byte-equality of
    `date.ts`, sole directory entry, unchanged mode `644`, private
    `0700`/`0600` retention (`progress.json`, `draft.json`, `decision.json`)
    with zero `guards/` or `sessions/`, zero leaked processes, and sole finite
    warm residency (`24,410,100,268` bytes, `100% GPU`, `131072`, `mlx`, `45%`
    free memory, left to expire naturally), after which the disposable scratch
    directory was removed.
- **Resolved gaps, privacy, exclusions, scan limits, and M7 requirements:**
  - **Resolved Stage 4.1 gaps:** Pre-readiness M3 startup refusals now surface
    sanitized child refusal and remedy lines from bounded startup stderr (I4);
    Stage 1 and Stage 2 prompts now supply valid depth- and check-appropriate
    examples plus explicit required fields on both `approach` and
    `clarification` questions while parsers surface bounded failing schema
    paths (I3); exclusive decision publication enforces a synchronous
    cancellation check at the `link()` commit point (I1); and planning-only
    stock `read` execution reads exclusively from verified `O_NOFOLLOW`
    regular-file handles (I2). Remaining operational note: when host available
    memory hovers within `~200 MiB` above the `32.00 GiB` cold-load floor,
    spawning parent and child Node processes together can still trip M3's
    fail-closed cold-load admission (now explained clearly on stderr without
    lowering the admission threshold).
  - **Privacy and manual retention:** Planning records under
    `<MAGPIE_HOME>/plans/<id>/` (`0700` dirs, `0600` single-link files) store
    workspace paths, excerpts, answers, specs, plans, and receipts without raw
    RPC streams, reasoning, or check output, and stay on disk until deleted
    manually.
  - **Excluded paths and scan limits:** Planning excludes ignored paths,
    protected paths (`.git`, `.env`, `.env.*`, `.ssh`, `.gnupg`, `.aws`),
    symlinks, hard links, special files, `node_modules`, and nested or bare Git
    repositories, enforces 10,000-file / 100 MiB / 16 KiB listing bounds, and
    operates on point-in-time scans that cannot freeze concurrent external
    writers, detect every transient edit-and-revert between scans, or certify
    ignored files, dependencies, Git refs, or index state.
  - **M7 required fresh checks:** M6 never runs project checks or starts a
    build. Before modifying code or claiming completion, M7 must independently
    read and verify `draft.json` and `decision.json`, call `revalidatePlan()`
    against the live workspace, pinned tree digest, targets, and optional
    baseline, and execute its own fresh project checks rather than relying on
    a stored M6 receipt or historical M5 baseline.

## M6 integration verification at 7a0d216

The integrated milestone was checked at `7a0d216377990c23788cb6be763574fb6b78bc9a`
with Node 24.19.0 and pnpm 10.30.3 on a MacBook under heavy unrelated load
(load average up to 79). `pnpm check` passed its format, lint and type-check
steps, then exited 1 in the Magpie tests: 1,127 of 1,132 passed. Four failures
were time limits and one was an assertion in the stalled-stream RPC abort test.
All five affected files passed when rerun alone. The core, crow and
magpie-legacy suites passed 100, 4 and 17 tests.

`pnpm check` stops at its first failing step, so `pnpm test:scripts` was run
separately and passed 351 of 353 tests. The two failures are the isolation
matrix tests in `barePi.runtime.test.ts` and `launchProbe.test.ts`, recorded
earlier as failing identically before M6 on this machine. The separate offline
Harbor 0.30.0 suite passed 11 tests with
`UV_EXCLUDE_NEWER=2026-12-20T00:00:00Z`.

No live canary was repeated at integration. The last one ran at
`f020f50e4c59b3cfe8a8e94833f76bf1545a313d`, the final code revision. Its
mechanical and product checks passed, but its worker returned a failing verdict
because the model's wording of one generated task was ambiguous. Earlier live
results above remain historical evidence at their stated revisions.

## M7 Shared Private Records

`birds/magpie/src/privateRecords/` holds the private-file code that M6 wrote for
plans, so that builds use the same directories, locks, and publication steps
instead of a second copy. This is only the file layer. `delivery/store/` saves
build records with it, as described under "M7 Saved Builds and Pins".

```text
<MAGPIE_HOME>/
  plans/<id>/    progress.json, draft.json, decision.json
  builds/<id>/   build.json, step.json, handoff.json, publication.json, undone/,
                 review-diff/
  builds/        .workspace-<hash>.lock while a build runs
```

- **Record reference:** Creating, locking, writing, or reading a record takes a
  `RecordRef`: the validated workspace `scope`, the `collection` (`plans` or
  `builds`), the 32-character lowercase hex `id`, and the `remedy` sentence that
  ends its recovery errors. The caller supplies the remedy because the right
  next step differs between a plan and a build.
- **Same rules for both collections:** The collection directory and the record
  directory must be real, owned `0700` directories, and every file an owned
  `0600` single-link file. A symlinked directory, a wrong mode, or an invalid ID
  is refused.
- **Closed list of names:** `RECORD_FILE_NAMES` lists the files each collection
  may read and write. Any other name, including a directory's, is refused before
  anything is touched. `RECORD_SUBDIRECTORY_NAMES` lists the directories a
  record may also hold: only `undone/` and `review-diff/`, for builds. Any other entry found on
  disk counts as an interrupted artifact and closes the record, so a store that
  adds a file must list it first.
- **Two ways to write:** `replaceRecordFile()` swaps a file with `rename`.
  `publishExclusiveRecordFile()` uses `link` and never overwrites. Both need the
  lock from `withRecordLock()` and sync the file and its directory. If the
  outcome is uncertain once publication starts, the record keeps
  `.publication-blocked` and stays closed. Publishing exclusively onto an
  existing file also blocks the record, so check for the file first.
- **Reading:** `readRecordFile()` verifies the directories and the absent marker
  before and after the read. It works while the caller holds the lock, so it
  does not refuse a held one. A reader outside the lock that must refuse one
  calls `assertCleanRecordEntries()` with `allowLock: false`.
- **Errors:** `RECORD_WORDING` gives each collection its own words, so plan
  errors read exactly as they did in M6 ("Planning run ...") and build errors
  read "Delivery record ...". A held lock throws `RecordLockedError`, which
  planning converts to its own `PlanRunLockedError`.

The functions that planning calls in `birds/magpie/src/planning/store/` keep
their names, signatures, and messages. They build a `plans` reference in
`planRecordHelpers.ts` and call the shared code. Records already on disk stay
valid: file names, modes, and the marker format did not change, and the marker
stores the record ID under `runId` for both collections.

## M7 Shared RPC Child

`birds/magpie/src/rpcChild/` holds the parent-side process code that M6 wrote for
planning, so that a build child is launched, read, and stopped the same way
instead of by a second copy. Planning uses it, and so does the parent of a
[build child](#m7-running-a-build-step). One file, `childLaunchArgvHelpers.ts`, runs
in the child: it checks the fixed launch arguments of both modes.

| Shared code owns                                              | Each workflow keeps                                         |
| ------------------------------------------------------------- | ----------------------------------------------------------- |
| Launch: Node, no shell, private pipes, environment allowlist  | Its fixed RPC arguments, run ID, and nonce                  |
| 4 MiB JSONL framing and strict UTF-8 decoding                 | What each event means: status, responses, settlement        |
| Startup stderr capture and Magpie's own refusal line          | When the child counts as ready                              |
| The one pending deadline, cancellation, and the abort command | What the deadline is for, and its error message             |
| Shutdown, `SIGTERM` at 5 seconds, `SIGKILL` at 10 seconds     | Which pending promise to reject, and what `close()` reports |

- **Two callbacks:** `createRpcChildState()` takes `RpcChildHooks`: a `label` of
  `planning` or `build`, `onEvent`, and `onFailure`. `onEvent` receives each parsed
  stdout object. `onFailure` runs once, only after the child has exited, so a
  rejected prompt never leaves a live process behind.
- **Opening a child:** Call `spawnMagpieRpcChild()`, create the state, arm the
  startup deadline with `armRpcChildDeadline()`, then call
  `attachRpcChildListeners()`. A caller signal that has already aborted cancels the
  child at that point. The workflow moves `state.phase` between `starting`, `idle`,
  and `prompting`.
- **Closing a child:** `teardownAndReap()` is the ordinary shutdown and the only code
  that moves `state.phase` to `closed`. From then on events and cancellation are
  ignored, and `onFailure` is not called. It returns the exit outcome for the
  workflow to judge. If a startup or prompt is still pending, call `failRpcChild()`
  instead, so that its promise is rejected.
- **Failing a child:** `failRpcChild()` ignores repeated calls. It closes the child
  at once, sends one `abort` unless told not to, and reports the first error.
  `failStartupWithStderr()` does the same before readiness, but prefers the
  refusal the child printed over the given fallback. A failure while idle has no
  promise to reject, so it stays in `state.idleFailure` for the next prompt or
  close.
- **Environment:** The child receives only the terminal, locale, path, user, and
  temporary-directory names listed in `spawnMagpieRpcChild.ts`, plus
  `MAGPIE_HOME` from the parent's validated home. Tokens, `NODE_OPTIONS`, and
  other birds' variables never reach it.
- **Wording:** `RPC_CHILD_WORDING` gives each label its own title and command ID
  prefix, so planning errors and its `plan-abort-<n>` commands are exactly those of
  M6, and build errors read "Build RPC child ...".

- **Conversations:** `rpcConversationHelpers.ts` holds what every serial conversation
  does the same way: wait for readiness, watch the runtime status, send one prompt at
  a time, match its response, and close. `RpcConversationState` is `RpcChildState` plus
  the fields for that.

In `birds/magpie/src/planning/conversation/`, `openConversation()`,
`dispatchRpcEvent()`, and `spawnPlanningChildProcess()` keep their signatures and
messages. `ConversationState` is `RpcConversationState` plus planning's own fields.

## M7 Build Records and Check Schedule

`birds/magpie/src/delivery/` starts with the parts of a build that need no
process: the shape of `build.json` and the rules that read it. The next section
covers how it is saved, and "M7 Build Command" how it runs.

| File                                                           | Holds                                               |
| -------------------------------------------------------------- | --------------------------------------------------- |
| `records/deliverySchemas.ts`, `delivery.types.ts`              | Strict version-1 schemas and the types they infer   |
| `records/roundRecordSchemas.ts`                                | The schemas of review rounds and findings           |
| `schedule/scheduleHelpers/scheduleHelpers.ts`                  | Which checks a step runs, and which criteria passed |
| `schedule/reviewLoopHelpers/reviewLoopHelpers.ts`              | Repeated findings, and when the review loop ends    |
| `schedule/findNextStage/findNextStage.ts`, `schedule.types.ts` | The first unfinished piece of work                  |
| `schedule/buildStageLabel.ts`                                  | The name of a stage, which is also its step's label |

The rules are pure functions. They read no file and no clock, so a resumed build
decides exactly what an uninterrupted one would.

### When a check is due

A plan can be test-first, so a check must pass only by the last task that uses
it. `planChecksForTask()` sorts the declared checks for task `Tk`, keeping their
declared order:

| Check                                   | After task `Tk`                                |
| --------------------------------------- | ---------------------------------------------- |
| Last linked by `Tk` or an earlier task  | Gates the task                                 |
| Linked by `Tk` and also by a later task | Measured and recorded, does not gate           |
| Linked only by later tasks              | Not run                                        |
| Linked by no task, exited 0 at start    | Gates the task                                 |
| Linked by no task, did not exit 0 then  | Not run for tasks, only in the full check runs |

- **Fix:** `planChecksForFix()` lists the finding's command first, then every
  declared check that passes in the latest full run, then the commands of kept
  fixes, without repeating a command. `requiresFailing` names the first one, which
  must fail before the model starts. The most a fix can need is 16 checks.
- **Latest full run:** This is the post-task run, or a later step with a row for
  every declared check, such as the rerun after accepted changes. M5 stops a run
  at the first check without an ordinary exit, so the post-task run can lack
  rows. It still counts then, because an older run would hide checks that pass
  now. A later run that was cut short is skipped.
- **Check ID of a finding:** `createCheckFromFinding()` reuses a declared check
  with the same command. Otherwise it uses `fix-R1F2`, adding `-x` while the
  caller already declared that ID. Save the result as the finding's `checkId`.
- **Final run:** `planFinalChecks()` returns the declared checks plus the commands
  of kept fixes. Only an unlinked check that failed at the start may still fail,
  and that exception ends when a kept fix repairs it. The pull request stays
  blocked while any declared check fails.
- **Criteria:** `deriveCriterionStatuses()` verifies a criterion only when it has
  links and each one is a declared check that exited 0 in the final run. A manual
  link, a missing row, or a row without an exit code leaves it unverified.

### Review loop and next stage

`decideAfterRound()` starts a second round only when the first kept a fix. Every
other end has its own text in `LOOP_END_REASONS`. `isRepeatedFinding()` compares
the command, or the path, excerpt, and criterion together.

`findNextStage()` returns the first of these that is unfinished: a pending undo,
the starting run, each task and its measurement, the post-task run, the review,
each reproduction, each fix, the final run, and the hand-off. A published or
closed build is `done`, whatever else its record holds. A post-task or final run
counts as finished only when its required checks passed, so resuming a stopped
build repeats a failed run instead of skipping it.

After a person accepted changed files, `rerun` comes before any stage that needs the
model. The acceptance saves `isRerunDue: true`, and only a run that gave every check a
result clears it. A starting, post-task, or final run with a result for every check clears
it too, so nothing runs twice. No clock is compared, and a crash between the acceptance and the rerun
loses nothing.

### What a build record must contain

The rules above depend on how the controller fills in the record:

- **Task steps:** A task's model step has the task ID, such as `T2`, as its
  `label`. The record does not hold the plan's links, so `planFinalChecks()`
  excuses the checks that gated no task. If a task has no such step, no check is
  excused.
- **Full runs:** `startRows`, `postTaskRows`, and `finalRows` stay absent until
  that run ends. A plan without checks saves empty lists.
- **Post-task step:** The step whose rows are saved as `postTaskRows` has
  `POST_TASK_RUN_LABEL` as its `label`, and no other kind of step does.
  `planChecksForFix()` reads only the steps after the latest one. Without such a
  step it uses `postTaskRows` and misses later reruns.
- **Final rows and changed files:** `findNextStage()` trusts any passing
  `finalRows` and goes on to the hand-off, even for a `ready` build. Accepting
  changed files must therefore remove `finalRows` in the same save. Otherwise a
  pull request could be offered with results from older files.
- **Review rounds:** Save a round once the reviewer has answered. Its status stays
  `open` while findings are `proposed` or `reproduced`, so the save that ends a
  round also settles them: one still `reproduced` becomes `open`. The schema
  refuses any other round with unsettled findings. The controller ends round 1 in
  the save that adds round 2, or earlier: only the last round may be `open` or
  `incomplete`, because `findNextStage` reads only that one. `endReason` means
  that the whole loop ended there, so the schema also refuses it on a round that
  another one follows. The controller saves `LOOP_END_REASONS.guardBudget` itself,
  because the record cannot show why a guard stopped.
- **Saved files:** `isTreeSaved` is `false` from the start of a step until the files
  after it are saved. A crash therefore leaves `false`, and so does a stop because of
  files that changed between steps or during a measurement. It marks the differences that
  a resume finds as coming from an unknown source.

The schemas reject unknown keys, step numbers that do not increase, tasks or
rounds out of order, a round added before the one before it ended, a finding ID
that is duplicated or names another round, two rows for one check, a row with
both or neither of `exitCode` and `failureKind`, paths that are not canonical
and relative, checks that M5 would refuse, and a published build without its
pull request URL. Only `startGit.dirtyPaths` may leave the workspace or hold a
backslash. A reviewer's text is limited to 2 KiB per field. Text that the
controller writes is not, so a long list of manual steps can always be saved.

## M7 Saved Builds and Pins

A build can stop at any point and continue later in another process. Three
folders under `birds/magpie/src/delivery/` save it and notice what changed
meanwhile. They start no child and run no check.

| File                                                 | Holds                                                     |
| ---------------------------------------------------- | --------------------------------------------------------- |
| `store/storeHelpers/storeHelpers.ts`                 | Create, read, and update `build.json`                     |
| `store/workspaceLockHelpers/workspaceLockHelpers.ts` | The one build that may work in a folder                   |
| `store/planPinHelpers/planPinHelpers.ts`             | The approved plan at the start, and its pins on a resume  |
| `gitState/gitStateHelpers/gitStateHelpers.ts`        | Branch, commit, index, and uncommitted files              |
| `gitState/gitMoveHelpers/gitMoveHelpers.ts`          | What moved in Git since the start, and how to undo it     |
| `gitState/gitCommandHelpers.ts`                      | Runs the Git commands and refuses an incomplete list      |
| `gitState/hiddenChangeHelpers.ts`                    | Changed files that `git status` is told to hide           |
| `treeState/treeStateHelpers.ts`                      | Mode, size, and hash of the working files, and their diff |

### Build records

- **Every read and write is validated:** `createBuild()`, `readBuild()`, and
  `updateBuild()` check the schema, the 16 MiB limit, the build ID, and the
  workspace path and inode. A write goes through the rules of a read first, so
  nothing is saved that could not be read again.
- **Updates name the version they replace:** `updateBuild()` takes the
  `SavedBuild` that the caller read. It refuses if `build.json` is no longer that
  exact file, even when the bytes are equal. Of two updates from the same version
  only one can succeed.
- **Start values are fixed:** An update cannot change the plan ID, plan pins,
  checks, creation time, workspace, or `startGit`.
- **What closes a build:** A leftover `.lock` in the build directory, or
  `.publication-blocked` after an uncertain save, refuses every read and update.
  As with plans, the way out is a new build.

### Workspace lock

`withWorkspaceBuildLock()` allows one build per folder and Magpie home. The lock
is `builds/.workspace-<hash>.lock`, where the hash covers the folder's device and
inode, so another path to the same folder finds the same lock. It holds the build
ID and process ID.

| What it finds                                | What happens                                            |
| -------------------------------------------- | ------------------------------------------------------- |
| No lock                                      | Creates one, and removes it when the work ends          |
| A lock whose process no longer exists        | Takes it over                                           |
| A lock whose process ID is in use            | Refuses, and names the build, the process, and the path |
| A damaged lock, or one with unsafe modes     | Retries for about 100 ms, then refuses with the path    |
| Its own lock gone or replaced after the work | Fails, because another build may have changed the files |

- **Asking changes nothing:** `isBuildRunning()` says whether a live process holds the
  lock for one build. It never creates or takes over a lock. If the lock cannot be read,
  the build counts as running.
- **Checking a process sends nothing:** Signal 0 only asks whether the ID exists.
  A process of another user, or an unrelated program that reuses the ID, counts
  as alive. The person decides, by deleting the lock file.
- **Taking over never touches a new lock:** The process first gives the file at
  the lock path a second name, ending in `.claim`. Only one process can create
  that name. It removes the lock only if the claimed file is the dead one it read.
  A plain rename could move another process's new lock away for a moment, and a
  third process could then start.

### Plan, Git, and file pins

- **Plan:** `openApprovedPlan()` starts a build. It needs an approved plan with its
  receipt and runs M6's `revalidatePlan()`, so the files must be those that were
  approved. `assertPlanPins()` is for a resume. It compares only the identity and
  hash of the draft and the decision, because the build itself changes the files.
- **Git:** `readGitPins()` returns nothing for a folder without Git. `branch` is
  missing while detached, and `head` before the first commit. The index hash
  covers what is staged in the whole repository, not the timestamps that
  `git status` refreshes. `findGitDrift()` names the first change: `branch`,
  `HEAD`, or `index`. Edited files and moved remote-tracking refs are not drift.
- **Uncommitted files:** `dirtyPaths` lists staged, edited, deleted, conflicted,
  and untracked files, and both names of a renamed one. Paths are relative to the
  workspace, like those of the working files. If the workspace is a subfolder of
  its repository, files outside it are listed too and start with `../`. Only
  their names may hold a backslash, because M4's scan refuses one inside the
  workspace. `.` means that the workspace folder replaced a tracked file, and
  `..` the same for a folder above it. Git can spell the workspace folder
  differently from the disk, for example after a rename that only changes case.
  `readGitPins()` compares the folder itself, not its name.
- **Whose settings:** Git normally runs without the person's settings here. The branch,
  commit, and index do not depend on them, but `dirtyPaths` does. Without their global
  ignore rules, line endings, and filters, a `.DS_Store` or a file in Git LFS looks
  uncommitted. With `personEnv`, `readGitPins()` therefore lists what the person's own Git
  would. The start of a build and its hand-off use it. `createPersonGitEnvironment()` drops
  only variables such as `GIT_DIR`, which would point Git at another repository.
- **Hidden files:** `git status` says nothing about a tracked file marked
  `--assume-unchanged` or `--skip-worktree`, but a commit can still include it.
  `dirtyPaths` therefore lists such a file too if its type, mode, or content
  differs from the index. The content is the same if the bytes are, or if
  `git add` would convert them to the same bytes with its line-ending rules and
  clean filters. A file that a sparse checkout left out is not a change. A
  submodule with uncommitted work is listed even if `submodule.<name>.ignore`
  hides it. A submodule with one of the two marks is listed whenever it is
  checked out, because its content is not compared.
- **Unreadable paths:** If Git cannot read part of the repository, uncommitted
  work there would go unreported. `readGitPins()` therefore refuses, even when the
  path lies outside the workspace, where M4's scan never looks. The error quotes
  Git's message with the path. The way out is to make it readable, or to ignore
  it if Git does not track it. Unreadable paths that M4 leaves out of a
  workspace, such as `node_modules`, do not count.
- **Git's messages:** `git status` also succeeds when it leaves out a tracked file
  that it cannot look up. It only prints `<path>: <system message>`. Such a line
  counts as unreadable if Magpie knows the system message, or if it cannot look
  up the path either. Other messages are ignored, because the list is still
  complete. Examples are a warning about a pattern in `.gitattributes` and the
  output of a clean filter.
- **Working files:** `captureTreeState()` uses M4's scan and leaves out the same
  protected paths. Its `files` are exactly those that Git lists, so the parent and a
  new child always start from the same ones. Given an earlier state, it looks up
  every path of it again. A deleted file is listed as absent. It fails if a known
  file became something it cannot compare, such as a symlink. `diffTreeStates()`
  lists added, changed (bytes or mode), and deleted files.
- **Files that Git comes to ignore:** A file that an earlier scan listed can be ignored
  later, for example a test report. The scan then moves it from `files` to `ignored`.
  The first comparison with the older state still covers it, so nobody can hide a
  change by ignoring the file in the same step. After that no scan reads it, and a
  check may rewrite or delete it. A tracked file is never in `ignored`, because Git
  lists it whatever the rules say. If the file becomes visible again, it counts as
  added, but an undo never removes it.

### Retention

Magpie never deletes a build record. `builds/<id>/` stays until the person removes
it, and it can hold paths, check commands, and quoted source lines. After an undo it also
holds whole project files in `undone/`. Delete it only when no build is running. A crash
during a review can leave two versions of one project file in `review-diff/`, which the next
review of that build deletes. A crash can also leave two kinds of files in `builds/` itself. A
`.workspace-<hash>.lock` is taken over by the next build in that folder. A file
ending in `.claim` is rare and can be deleted. If the crash also left the lock
itself unreadable, the next build says so and names the file to delete.

## M7 Build Command Policy

During a build, only Magpie itself commits and publishes. The model's `bash`
calls, the declared checks, and a reviewer's commands may read Git, but not write
it. `birds/magpie/src/guards/safety/buildCommandPolicy/` holds that rule.
[Build mode](#m7-build-mode) always uses it. Ordinary and planning launches do not.

| File                              | Holds                                                                   |
| --------------------------------- | ----------------------------------------------------------------------- |
| `buildCommandPolicy.ts`           | `findBuildRefusal()` and `authorizeBuildCommand()`                      |
| `buildCommandPolicy.constants.ts` | The lists of Git, publishing, and runner commands, and of their options |
| `buildRefusalRuleHelpers.ts`      | Decides whether one unwrapped command is refused                        |
| `operandPathHelpers.ts`           | Finds a tool's subcommand between its options                           |
| `startedCommandHelpers.ts`        | Finds the commands that a runner may start                              |
| `scriptInputHelpers.ts`           | Finds the arguments and the input text that a script may get            |

`authorizeBuildCommand()` has the type of M4's `authorize()`, so it fits every
place that takes an `authorize` function, including `runChecks()`. It looks for a
refusal first and then hands the call to `authorize()`. A refused command never
opens a dialog, so nobody can approve one by accident. All of M4's own refusals
and confirmations still apply to the rest. `authorize()` gets `policy: "build"`, so
it also sees a command after a continued line.

### What a build refuses

| Command                                  | Rule                                                                                                                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `git`                                    | Allowed: `status`, `diff`, `log`, `show`, `blame`, `grep`, `ls-files`, `ls-tree`, `rev-parse`, `rev-list`, `merge-base`, `cat-file`, `describe`, `shortlog`. Any other, missing, or computed subcommand is refused |
| `gh`, `glab`, `hub`                      | Always refused, even to read                                                                                                                                                                                       |
| Package tools                            | `publish` with npm, pnpm, yarn, bun, cargo, uv, or poetry, npm's staged publishing, `twine upload`, and `gem push`                                                                                                 |
| `docker`, `docker-compose`, and `podman` | The push and publish commands of Docker 29, Compose, and their plugins, such as `push`, `compose publish`, `scout push`, and `buildx imagetools create`, and an image build that pushes its result                 |

- **The Git list is short on purpose:** Commands that can both read and write,
  such as `git branch` and `git stash list`, are refused in every form. So is
  `git --version`, which has no subcommand. The refusal names the allowed ones.
- **Allowed Git commands may only read:** `--output`, with which `git diff`,
  `git log`, and others write any file, is refused anywhere in the command, even
  after `--`. So is `git grep -O`, which starts a program, unless it is the text
  after `-e` or comes after the `--` that ends the options. Redirecting the result
  to a file stays possible, and M4 checks that file.
- **A dry run is refused too:** `--dry-run` makes no difference.
- **Doubt means refusal:** `npm "$TASK"` could publish, so it is refused, and the
  message asks for a literal subcommand. If the check itself fails, the command
  is refused.
- **Pushing an image:** `--push`, an `--output` with `type=registry` or
  `push=true` among its fields in any order, and the same through
  `docker buildx bake --set`.

### Where the rule reaches

`parseShellActions({ command, policy: "build" })` carries the policy in its
`CommandContext` and reports what it finds as `build-refused` actions. Every place
that already passes the context on inherits it: `env`, `sudo`, and similar
wrappers, `sh -c`, `eval`, `xargs`, `find -exec`, substitutions, and heredocs.
The policy also follows `python -m`, `time`, and function bodies. An unknown
wrapper option in front of a guarded command is refused, because the parser cannot
tell where the command starts. The case of a program's name makes no difference,
because macOS runs `ENV` as `env`.

A script can get a command from outside its own text, so the policy follows that
too:

- **Arguments:** Those after a `-c` script, of a function call, and of `set`, where
  `$@`, `$*`, or `$1` stands for them. `run() { "$@"; }; run git push` is refused and
  `run npm test` is not. After a `shift` it tries up to five dropped arguments.
- **Input text:** A heredoc or here-string that a shell reads, also through a group,
  a loop, a function call, a pipe, or `/dev/stdin`.

Both also apply to substitutions, including those in redirects and heredocs, as in
`cat < <(run git push)`.

Git and Docker subcommands that are programs of their own count as the subcommand:
`git-push` is `git push`, and `docker-compose` is `docker compose`. A name with a
dot, such as `git-info.sh`, is a script and runs.

Words in front of a command do not hide it either:

- **Assignments:** Besides `A=1` also `A+=1` and `a[0]=1`, and any name after `env`
  or `sudo`, as in `env a.b=1 git push`.
- **An expansion on its own:** It may be empty or a wrapper, so `$SUDO git push` is
  refused and `$SUDO npm test` is not.

Package runners are followed too: `npx`, `npm exec`, `pnpx`, `pnpm dlx`,
`pnpm exec`, `yarn dlx`, `yarn exec`, `bunx`, `bun x`, `corepack`, `uvx`,
`uv run`, `uv tool run`, `pipx run`, and `poetry run`. So are `pnpm <program>` and
`bun run <program>`, which run any program on the `PATH`. A version after the tool's
name, as in `npx npm@latest publish`, makes no difference. Neither do the other names
of a subcommand, such as `pnpm m` for `pnpm recursive` or `docker builder` for
`docker buildx`.

The word after an option that the policy does not know may be the option's value or
the command, so both are checked. That can refuse a harmless command. Any of these
avoids it: `--option=value` if the option takes a value, `--` in front of the
command that a runner starts, or the option after the subcommand, as in
`npm run publish --if-present`.

The check has limits, and a command that goes past one is refused, even if it is
harmless:

- **Wrappers:** The parser follows up to 16 in a row, such as `env` and `sudo`.
- **Started commands:** A command may start at most 50 others, directly or through
  each other. Checking an endless chain of runners could use up the memory.
- **Repeated text:** The policy checks up to 2,000,000 characters of script
  arguments and shell input, and counts them again each time a script uses them.
  Otherwise a short command with nested `"$@"` could keep Magpie busy for minutes.
  Only very large scripts, such as libtool's, reach this when passed as a command.
- **Text it cannot read:** Scripts that are nested too deeply or have an unclosed
  quote or bracket, and an `env -S` text with escapes. M4 already blocks these when
  they stand alone. The policy also blocks them behind a runner, as in
  `pnpm exec sh -c '...'`, and in text that a shell reads from its input.

Without the `build` policy the parser returns the same actions as before.

### What it does not stop

This rule catches recognizable commands, as the M7 design says. It is not a sandbox
for arbitrary scripts, which can still move Git or publish. A contrived shell
spelling that hides a command from the parser is an accepted limit, not a defect.
These are the known gaps:

- **Scripts:** `bash release.sh`, `make release`, `npm run release`, and code run
  by an interpreter.
- **Other tools:** `npm version` commits and tags, and a publishing tool that is
  not in the list is not recognized. Neither are some commands of listed tools that
  change what is published: `podman artifact push`, `podman farm build`,
  `npm unpublish`, `npm dist-tag`, `cargo yank`, and `gem yank`.
- **Hidden command names:** `$TOOL push`, `$(which git) push`, `echo ... | sh`,
  `trap '...' EXIT`, starters that are not listed, such as `ssh`, `npx -c '...'`,
  or `bun exec '...'`, a script from a variable behind a runner, as in
  `npx sh -c "$SCRIPT"`, and a tool that a runner loads from a URL or under another
  package name.
- **Indirect functions and arguments:** A function that a string calls, as in
  `eval 'run git push'`, or that another function calls through its arguments, as in
  `log run git push`. Also a script that comes from an argument, as in
  `sh -c "$1" _ 'git push'` or `bash <<< "$1"`, and a `shift` by more than five.
- **Unusual spellings:** `{git,push}`, which Bash expands to a command, a command
  substitution that starts like arithmetic, as in `(echo $((git push) ))`, and an
  array with a shell keyword, as in `A=(case in a) git push`.
- **Redirects after some subshells:** A substitution in a redirect is missed when
  the subshell's `)` follows a newline, a `;`, or another `)`, as in
  `(cat;) < <(git push)` and `( (cat) ) < <(git push)`. This includes the usual
  layout with the `)` on its own line:

  ```sh
  (
    cat
  ) < <(git push)
  ```

- **Hidden options:** Options that come from a variable or that `xargs` reads from
  its input, such as `--output` for an allowed Git command.
- **Pushes outside the command line:** A bake or Compose file that pushes on its
  own, an `--output` value from a variable, and a build cache that `--cache-to`
  sends to a registry.
- **Configured programs:** An allowed Git command can start a program that the Git
  configuration, a `-c` option, or a variable such as `GIT_EXTERNAL_DIFF` names.

## M7 Build Mode

A build runs all its tasks in one child process, but each task has its own checks.
Build mode binds M4's guards and M5's evidence gate to such a child and takes the
checks from a file that the parent writes before each prompt. The parent's side is in
[Running a Build Step](#m7-running-a-build-step).

| File under `birds/magpie/src/`                                       | Holds                                                     |
| -------------------------------------------------------------------- | --------------------------------------------------------- |
| `delivery/buildChild/buildChildArgvHelpers/buildChildArgvHelpers.ts` | The fixed launch arguments                                |
| `delivery/buildChild/stepFileHelpers/stepFileHelpers.ts`             | Writes, reads, and validates `step.json`                  |
| `delivery/buildChild/buildStatusHelpers/buildStatusHelpers.ts`       | The `magpie-build` status that the child sends            |
| `delivery/buildChild/createBuildGuardRuntime.ts`                     | Which step a run has, and whether it settled              |
| `guards/bindGuards/buildHooksHelpers.ts`                             | Turns a verdict into a step outcome                       |
| `guards/bindGuards/measurementHelpers.ts`                            | Runs a step's checks without the model                    |
| `delivery/evidence/readStepEvidence.ts`                              | Reads a step's ledger in the parent                       |
| `guards/bindGuards/pinnedMode/`                                      | Startup checks and refusals that planning and build share |
| `rpcChild/childLaunchArgvHelpers.ts`                                 | The argument parser that planning and build share         |

### Launch

The child accepts exactly
`--mode rpc --no-session --magpie-build-rpc <buildId>.<nonce>`, after the flags that
Magpie's own launcher adds. The nonce is new for each child. The lock extension pins
the mode when it first loads and confirms the flag that pi parsed at
`session_start`.

- **No way back to coding:** Malformed arguments, `--magpie-checks`, a planning
  flag, and a second session all block model chat for the rest of the process. A
  reload that lost its arguments is refused too.
- **Refused in a ready child:** Session switches and direct shell commands. Both
  also fail the child, so it takes no more prompts.
- **What stays ordinary:** The model, tools, and extension list. Only the command
  policy differs, for the model's commands and the declared checks alike.

### Steps

`builds/<id>/step.json` holds the build ID, nonce, step number, kind, checks, and
their digest, in at most 64 KiB. The child reads it once at the start of every run,
before any command or model request, and keeps the checks for all repairs of that
run. The parent must write a new step before each prompt.

- **What is refused:** Another build or nonce, a digest that does not match, more
  than 16 checks, and any number but the next one. The first step sets the number,
  because a child can start in the middle of a build.
- **No checks:** An empty list is valid. A model step then ends as `omitted`, since
  the first tasks may have nothing due yet.
- **`requiresFailing`:** A fix names the check that shows its finding. If that check
  does not exit with 1 to 125 before the model starts, the run ends as
  `not-reproduced` without a model request. Higher codes mean that the command could
  not run or was killed. A check that was refused, or that timed out without changing
  a file, counts too. Everything else that ends the first pass early makes the step
  `unverified`: an earlier check, changed files, a failed scan, or a moved working
  directory.
- **A late read changes nothing:** If a newer run began meanwhile, the older run's
  step is dropped and its number is not used up.

A step is of one of two kinds, and each is started in its own way:

| Kind          | Started by              | What runs                                                                              |
| ------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| `model`       | A prompt                | The checks, the model, and the checks again, with up to two repairs                    |
| `measurement` | `/magpie-build-measure` | The checks once, with no model request. Without checks, only the snapshot of the files |

- **The command answers when the step is over:** pi replies `handled` after the
  handler returns, so `settled` and the ledger are there by then.
- **A mismatch is refused:** The wrong kind runs no check, sends no model request,
  and does not use up the step number. So does a command with arguments, or one that
  arrives while the child is busy or not ready.
- **How a refusal looks:** pi still replies `handled` and sends an `extension_error`
  with the reason. There is no `settled`.
- **An abort works as in a model step:** RPC `abort` ends the running check and its
  processes. A prompt that arrives during a measurement is aborted before it reaches
  the model.

### Statuses

The child sends `ready` once, after it validated the workspace. For each step it
accepted, it sends up to one `snapshot` and then one `settled`.

- **`snapshot`** names the run's folder as soon as its snapshot exists. The parent
  can therefore still find it when the child is lost before it settles. A model step
  without checks takes its snapshot only before the first change.
- **`settled`** comes after the ledger is closed, so the parent can read it at once.
  `guardRunId` names the folder with the ledger, and `ledgerSha256` is the hash of
  what the child wrote to it. `guardStop` names the guard that ended a `stopped` step,
  such as `turn-limit`. Without it the run was lost or aborted.

| Outcome              | Meaning                                                                      |
| -------------------- | ---------------------------------------------------------------------------- |
| `verified`, `failed` | M5's verdict                                                                 |
| `unverified`         | M5's verdict, and the ledger ends with the same one                          |
| `measured`           | A measurement whose ledger, or snapshot without checks, can be read          |
| `omitted`            | No checks, and the model's answer ended normally                             |
| `not-reproduced`     | The check in `requiresFailing` did not fail                                  |
| `stopped`            | A guard stop, an abort, a broken-off answer without checks, or a lost ledger |

A refused step and a runtime failure, such as a lost model, send no `settled`. The
parent must treat a missing status as a failure.

`measured` does not mean that every check finished. A refusal, a timeout, or a check
that changed files also ends as `measured`, with the reason, and the evidence says
which rows are missing. The ledger of a measurement always ends as `unverified`,
because M5 verifies only work that came after a first pass.

### Reading a step's evidence

The parent never takes a result from the status. `readStepEvidence()` reads the
ledger that `guardRunId` names and builds the expected Run row from the parent's own
folder and checks. A missing ledger, one of another run, or one whose hash is not
`ledgerSha256` throws.

| Field                | Meaning                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `startRows`          | The pass before any model work                                                                             |
| `rows`, `results`    | The last pass, as exit codes or failure kinds, and with the output tails                                   |
| `verdict`, `repairs` | From the ledger's End                                                                                      |
| `isComplete`         | Every check has an exit code, and no output was lost                                                       |
| `isTreeStable`       | No known scan of the last pass differs from another                                                        |
| `isCurrent`          | The working files are still the ones that the child scanned last, or `undefined` without a scan to compare |

- **An incomplete pass is returned:** The parent has to tell a refused check from a
  red one, so only `loadBaseline()` insists on a complete pass.
- **A first check that never ran:** Its row has no scan, so `isCurrent` compares the
  files with the snapshot of the run.
- **A step without checks has no ledger:** Only its snapshot exists, so the reader
  refuses an empty list.
- **A refused completion check:** If the first check of a later pass never ran, no scan
  followed the model's work. `isCurrent` is then `undefined`, not `false`, because
  nothing shows that files changed.
- **All three together:** Only `isComplete`, `isTreeStable`, and `isCurrent` together
  mean that a pass is usable. A pass can be complete although its last check changed a
  file, and a check that changed a file before its timeout leaves `isTreeStable` as
  `true`.
- **Files that only the child saw:** The child's digests also cover a file that a step
  made and deleted again, or that Git ignores by now. The child saves the paths that it
  scanned in `seen-paths.json` in the run's folder. The parent looks each one up itself,
  so a wrong or missing list can only make it refuse more.
- **An older step:** `readStepResults()` returns the first pass of a step whose ledger hash
  nobody saved. It only shows output, and never decides what a step proved.
- **An edited ledger:** A process that a check left behind could still write to Magpie's
  home. The hash comes from the child's memory, not from the file, so an edit after the
  step is noticed. A program that also forges the child's messages is not.

### Check limits

A ledger may hold 16 checks, because a fix also runs the finding's command and those
of earlier fixes. `--magpie-checks`, saved plans, and M6's baselines keep their limit
of 8. `loadBaseline()` and `decodeLedgerLines()` use 8 unless the caller passes
`maxChecks`, so a reader of build ledgers must pass `MAX_LEDGER_CHECKS`.

## M7 Running a Build Step

The parent's side of a step is in `birds/magpie/src/delivery/conversation/` and
`birds/magpie/src/delivery/runStep/`. `openBuildConversation()` starts one build child,
and `runStep()` runs one step in it. The next section covers the command that calls them.

### Talking to the child

| Step        | What is sent            | What must arrive                                               |
| ----------- | ----------------------- | -------------------------------------------------------------- |
| Model       | The task's message      | Response `started`, one `settled` status, then `agent_settled` |
| Measurement | `/magpie-build-measure` | One `settled` status, then response `handled`                  |

- **Every status must fit:** Its build ID, nonce, folder, and step number must be those
  of the running step. A second `settled` or `snapshot`, a `settled` of another run than
  the snapshot, or model work after it, fails the step.
- **Anything unexpected closes the child:** This covers `select`, `input`, and `editor`
  requests, an extension error, a protocol fault, and an early exit. The step is
  rejected only after the child has exited.
- **Aborted runs:** A guard stop also aborts the run. An aborted run may therefore end
  as `stopped`, `not-reproduced`, or `unverified`, but not with another outcome.
- **Consent:** `askConsent` shows the question. Only `true` approves. A refusal, an
  error, the end of the step, or 60 seconds without an answer refuse the command, and
  the `signal` of the question then aborts.
- **Progress:** `onProgress` receives tool names with their path or command, escaped and
  cut to one line, and compactions. It never receives message text or reasoning.
- **Time limit:** The parent waits 65 minutes for a step. The child stops itself after
  60, so its own report arrives first.

### What `runStep` does

1. Mark the saved files as out of date (`isTreeSaved: false`).
2. Write `step.json`, scan the files, compare them with the last saved ones, and
   send the step.
3. Scan the files again, read the ledger, and compare the Git state with `startGit`.
4. Save the step's record together with the new files.

`completeRecord` adds the caller's own changes to that last save, so that no crash can
come between a result and what follows from it. A fix uses it to save its undo. The child
is then closed before step 3 scans the files, and no other step can follow in it.

A step that did not pass is returned with its outcome, evidence, and a reason. The
caller decides what follows. `runStep` throws a `BuildStopError` when it cannot trust
the step:

| Problem                                 | Example                                               |
| --------------------------------------- | ----------------------------------------------------- |
| The child was lost or cancelled         | It exited early or sent something unexpected          |
| Its status does not fit                 | `omitted` although the step had checks                |
| Its ledger disagrees or was changed     | The End says `failed`, the status `verified`          |
| Files changed while or after checks ran | A check wrote a file, or a process it left behind did |
| Files changed before the step           | A person edited a file while the build was running    |
| A fix does not match its first check    | The model worked although the finding's check passed  |
| Git moved                               | `Git HEAD changed during T2.`                         |

- **After a stop:** The child is closed first. Then the files are saved and the step is
  recorded as `stopped`, so the build's own partial work is not taken for a hand edit.
  The step keeps the ID of its snapshot even if the child never settled.
  If the files before the step could not be read, the last saved ones stay and
  `isTreeSaved` stays `false`.
- **Changes between steps:** `Files changed before T2 started: late.txt.` names files that
  changed since the last step, or since `startTree` before the first one. A person can
  have written them, or a command that the model left running, such as a watcher. Nobody
  can tell, and Magpie stops no process. The saved files therefore stay as they were with
  `isTreeSaved: false`, so a resume shows the changes as coming from an unknown source.
  The same goes for any change during a measurement that stops, because a measurement may
  not change files. It can be a person's edit or the work of a check. After a crash the
  saved files are out of date, so nothing is compared until a resume has saved new ones.
  An edit during a model step looks like the model's work.
- **A fix that did not pass:** Its checks may have changed files, because the undo puts all
  of them back. If the files after a finished fix cannot be read, the older ones stay saved
  with `isTreeSaved: false`, so a resume asks about the difference.
- **A repair that was cut off:** If the model's turn ends early, no check follows its last
  edits. The step is `unverified` with the reason, not a stop because of changed files.
- **Checks that did not finish:** The reason names the check, for example
  `Check dates did not finish (denied).` A refusal is never reported as changed files.
  "How a build stops" explains the advice if it was one of the first checks.
- **Steps without checks:** They have no ledger. The child's snapshot must list the files
  that the parent saw before the step. Without a snapshot no file may have changed, and
  a measurement may never change one.
- **What the caller still does:** Check `evidence.isComplete` of a measurement, save the
  build's `stopped` state and its `stop`, and close the child after its last step.

## M7 Reviewing a Build

After the post-task run a second model reads the changes and reports problems.
`birds/magpie/src/delivery/review/` holds this. `runReview()` asks for findings, and
`reproduceFindings()` runs their commands. "M7 Review Rounds and Fixes" explains when they
run.

| File                                                              | Holds                                                    |
| ----------------------------------------------------------------- | -------------------------------------------------------- |
| `createReviewDiff/createReviewDiff.ts`, `reviewDiffGitHelpers.ts` | The diff between the start of the build and now          |
| `reviewMessageHelpers/reviewMessageHelpers.ts`                    | What the reviewer is told                                |
| `reviewSchemas/reviewSchemas.ts`                                  | The strict form of its answer                            |
| `runReview/runReview.ts`                                          | One round: diff, message, answer, citations, saved round |
| `reproduceFindings/reproduceFindings.ts`                          | One measurement per finding, and what it proves          |
| `saveRound.ts`                                                    | Saves a round, and ends the one before it                |
| `settleFinding.ts`                                                | Saves and prints what became of one finding              |
| `../evidence/snapshotHelpers.ts`                                  | Opens the snapshot that a run took, also for the undo    |
| `../evidence/readSnapshotBlob.ts`                                 | A verified stored file, also used by the undo            |
| `../runDelivery/openStageConversation.ts`                         | A build child that prints its progress                   |

### The diff

- **Source:** The older files come from the snapshot of the last starting run, checked against
  their hashes. The current ones are copied without following links. Both go to the
  private folder `builds/<id>/review-diff/`, one file at a time, and the folder is deleted
  afterwards. A folder that a crash left behind does not block the build.
- **Git compares only those copies.** No attribute, filter, pager, or setting of the project
  or the person applies. The header that names the private files is replaced with
  `a/<path>` and `b/<path>`, where control characters are escaped.
- **Limit:** 64 KiB, in whole files and in path order. The first file that does not fit ends
  the diff, even if a later one would fit. `leftOut` names every other file with a reason:
  no room, binary or not UTF-8, or Git could not compare it. `runReview()` adds changed files
  that Git came to ignore during the build. They are not read, because they may be gone.
- **What it never holds:** Files that M4 snapshots skip, such as an ignored `.env`.
- **What stops the build:** A damaged snapshot, or a changed file that cannot be read.

### The reviewer

Each round opens one new planning child from M6. It can read eligible files, but has no
tool to write or to run a command. It gets one message, and is gone before any command
runs. The message lists, in this order: criteria without passing evidence, the other
criteria, the newest check results, changed paths, the diff, and the files left out. A
second round adds the earlier findings and what became of them. A list of paths stops at
200 and counts the rest.

The whole answer must be one JSON object with at most four findings. Prose around it, an
unknown key, or a criterion that the plan does not have makes it invalid. So does a title,
expected result, or observed result that is blank or above 2 KiB. A bad citation or
command costs only its own finding, and the record keeps it as the reviewer wrote it.

| Result                                                      | What is saved                          |
| ----------------------------------------------------------- | -------------------------------------- |
| A valid answer                                              | An `open` round with its findings      |
| An invalid answer, a lost child, or a timeout               | An `incomplete` round, without a retry |
| An interruption                                             | Nothing, so a resume asks again        |
| A finding whose line was not read, or has changed           | That finding as `unverified`           |
| A path outside the project, line 0, or a two-line excerpt   | That finding as `unverified`           |
| A command that M5 refuses, or that repeats one of the round | That finding as `unverified`           |
| A command of two lines or above 2 KiB                       | That finding as `unverified`           |

An incomplete round never counts as "no findings", and no findings are never called proof.

### Reproducing findings

All commands of a round run in one build child, each as a measurement labelled
`reproduce R1F2`. They run in the real project under the normal guards. A command that
equals a declared check keeps the ID of that check.

- **Reproduced:** The command ended with exit 1 to 125, its output was kept, and no file
  changed.
- **Unverified, with a reason:** It succeeded, could not run (126 or 127), was killed,
  refused, or timed out, or its output was lost. A finding that repeats one an earlier
  round reproduced is `unverified` too, without running.
- **A command that changes files stops the build.** The stop names the files. Magpie cannot
  tell whether a person made the change at that moment. A command also stops the build if
  it moves the Git index or ends the build child.
- **Every such stop settles its finding** as `unverified`, so that a resume does not run the
  command again and stop forever. The finding stays `proposed` if the person interrupted
  it, or if the build stopped before the snapshot, because then the command never ran.
- **Resuming:** Each result is saved at once. Only findings that are still `proposed` run.

Each finding is printed once it is settled, and the report of the build lists them all.
The round stays `open` until every `reproduced` finding has had its fix. Magpie
cannot prove that a command shows the problem that its finding describes. It only proves
that the command fails.

## M7 Undoing a Fix

A fix from the review can fail its command or break another check. `undoFix()` in
`birds/magpie/src/delivery/undo/` then puts back the files from before that fix.
`runDelivery/undoRejectedFix.ts` calls it.

| File                    | Holds                                                       |
| ----------------------- | ----------------------------------------------------------- |
| `undoFix.ts`            | The order of the undo, and the manual steps if it stops     |
| `undoCheckHelpers.ts`   | What must be true before the first write and after the last |
| `undoCopyHelpers.ts`    | Private copies of the versions that the fix left            |
| `undoRestoreHelpers.ts` | Writes and removes files in the project                     |
| `undoPathHelpers.ts`    | Notices replaced folders and touched files                  |

1. **Check the project.** Every file must be as the fix left it, or already as before the
   fix. Any other difference is someone's edit, and the undo stops.
2. **Check the snapshot.** The fix's own M4 snapshot must hold an intact version of every
   file that has to go back, with the same mode, size, and SHA-256. The project must also
   hold as many links, hard links, special files, and nested repositories as the snapshot
   counted. A link that the fix turned into a plain file looks like an added file, and
   removing it would lose the link.
3. **Copy the fix's versions** to `builds/<id>/undone/<finding>/files/`. Each copy is synced
   and read back. All copies are private, so `files.json` beside them lists the real modes
   of the copies that exist. A file that is already as before the fix is not copied.
4. **Restore.** Ignore rules go first, then added files are removed, then older versions
   return. Each is written to a temporary file in the same folder and renamed. Directly
   before a rename or a removal, the folders above the file and the file itself are
   checked again. Folders that only the fix needed are removed if they are empty. A file in
   `before.ignored` is never removed, even if the fix made it visible.
5. **Check the result.** A new scan must match the state from before the fix exactly, and
   no path that Git tracks may be missing that was not missing before.

If a check fails, nothing more changes. `undoFix()` never throws: it returns the reason and
manual steps. They name the snapshot, the copies, and what to do with each remaining path.
Stored files and copies are checked again first, so the steps never point to a damaged one.
Copies that an earlier, interrupted undo made are named too, because they can be the only
ones left.

- **It can be repeated:** After a crash or a full disk the same call goes on, and leaves
  alone what is already restored. It also succeeds after a person followed the manual
  steps.
- **What the caller does:** Close the child, and only then scan the files for
  `pendingUndo.after`. Save `pendingUndo` before the call. Afterwards clear it and save
  `pendingUndo.before` as `savedTree` in one update. Otherwise the next step stops, because
  files changed between steps. A resume finishes a `pendingUndo` before anything else.
- **No record lock:** The copies are made without the build record's `.lock`. A crash would
  leave that lock behind and block the build for good. The workspace lock already keeps
  other builds out of the folder.

An undo does not cover:

- **What M4 snapshots leave out:** ignored files, installed dependencies, protected paths,
  links, and special files. A file that Git came to ignore before the fix is one of them, so
  the undo leaves it alone. One that the fix itself ignored is put back.
- **An ignore rule that no scan lists:** A `.gitignore` can ignore itself. If the fix deletes
  it, the files that it hid become visible and the undo cannot bring the rule back. It keeps
  those that an earlier scan listed, stops, and asks the person to put the rule back.
- **Links that only moved:** If the fix turns one link into a file and adds another link, the
  counts agree. Git still shows that a tracked link is missing. A folder without Git does
  not.
- **More than bytes and permission bits:** owners, timestamps, extended attributes, folder
  modes, and empty folders. One that the fix removed does not come back, and one that was
  there before is removed if the fix's files were the only ones in it.
- **A file that only the fix's ignore rules showed:** It stays, because Magpie cannot tell
  whether the fix or a person made it.
- **A file that the fix replaced with a folder:** `captureTreeState()` cannot compare the
  two, so the scan after the fix fails and there is no state to undo from.
- **An edit made while the fix ran:** It looks like part of the fix. The private copy keeps
  it.
- **An edit in the instant between the last check and the rename:** No file system call can
  notice it.

## M7 Review Rounds and Fixes

Between the post-task run and the final run, `runReviewRounds()` reviews the build and fixes
what the review proves. It asks `findNextStage()` for one stage after another. Each stage
opens and closes its own child and is saved, so a resume goes on with the first unfinished
one.

| File                                              | Holds                                         |
| ------------------------------------------------- | --------------------------------------------- |
| `runDelivery/runReviewRounds.ts`                  | The loop, and the final run after it          |
| `runDelivery/runFixStage/runFixStage.ts`          | One fix, and whether it is kept               |
| `runDelivery/undoRejectedFix.ts`                  | The saved undo of a rejected fix              |
| `messages/fixMessageHelpers/fixMessageHelpers.ts` | What the model is told about one finding      |
| `evidence/readReproductionOutput.ts`              | The end of what the finding's command printed |

1. **Review** the changes and save the findings.
2. **Reproduce** each finding with its own command.
3. **Fix** each reproduced finding, in order.
4. **Decide** whether a second round follows.

### One fix

The message of a fix holds the finding, its criterion, its command, and up to 4 KiB of the
output from the reproduction. The output comes from the ledger, so a resumed build has it
too. If the ledger is damaged, the message says that the output is gone. The model is also
told to keep the changes that a person accepted.

The finding's command must fail again before the model starts. Afterwards it must pass, and
so must every declared check that passed before and the command of every kept fix.

| How the step ends                                                     | Files     | Finding                       |
| --------------------------------------------------------------------- | --------- | ----------------------------- |
| `verified`                                                            | Kept      | `fixed`                       |
| `not-reproduced`: the command passes before the fix                   | Unchanged | `unverified`                  |
| `failed`, `unverified`, or stopped by a guard                         | Undone    | `open`, with the reason       |
| A lost child, an interruption, a moved Git state, or a damaged ledger | Kept      | `reproduced`, the build stops |

- **Lost output:** A check that passed but whose output was lost does not count, so the fix
  is undone. The reason says that the output was lost, not that the check failed.
- **Checks that change files:** A fix whose checks wrote a file is undone together with that
  file. The reason says that files changed, so the results do not count.
- **The undo is saved with the step:** One save holds the result of the step, marks the
  finding `open`, stores `pendingUndo`, and, after a budget stop, ends the round. A crash
  after the result therefore loses none of them. An interruption does not cut an undo
  short. The build stops after it.
- **No snapshot:** If a rejected fix changed files but has no snapshot, nothing can be
  undone. The build stops, and a resume asks about the changed files.
- **A failed undo** stops the build at `undo R1F1` with the manual steps, which `--status`
  shows too. A resume tries the undo again before it asks about changed files, and accepts
  files that a person has put back.
- **An interrupted fix is not undone.** Its files stay as partial work, and a resume tries
  the fix again. If they already make the command pass, the finding is `unverified` and the
  files stay, because no check ever judged that repair. If the second try is undone, the
  partial work of the first one comes back, and the reason of the finding says so.

### When the review ends

A second round starts only after a round with a kept fix. In every other case the reason is
saved as the round's `endReason`, printed, and shown in the report. The final run follows.
None of these reasons stops the build.

| End                | When                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No findings        | The reviewer reported none. That is no proof.                                                                                                          |
| No usable answer   | The round is `incomplete`                                                                                                                              |
| Nothing reproduced | Every finding is `unverified`                                                                                                                          |
| A repeated finding | It has the command, or the path, excerpt, and criterion, of one that an earlier round reproduced. The other findings of the round still get their fix. |
| No kept fix        | Every fix of the round was undone                                                                                                                      |
| Two rounds         | The highest number                                                                                                                                     |
| No guard budget    | A fix ran into the time, turn, or unchanged-turn limit. Findings that were not tried are `open`.                                                       |

A guard that stopped a repeated tool call or answer rejects only that fix, and the next
finding still gets its own.

**The final run** measures every declared check and the command of every kept fix. If one
that must pass does not, the build is `stopped`. Otherwise its results become the final
results and the build is `ready`. It runs even if the review changed nothing. Only a build
without any check skips it.

## M7 Build Command

`magpie --magpie-build <plan-id>` builds an approved plan. `runDelivery()` in
`birds/magpie/src/delivery/runDelivery/` parses the request, runs it, and prints how it
ended.

| File                                                | Holds                                                       |
| --------------------------------------------------- | ----------------------------------------------------------- |
| `args/argsHelpers.ts`                               | The grammar and the help text                               |
| `runDelivery/startBuild.ts`                         | A new build, from the approved plan to the first record     |
| `runDelivery/resumeBuild.ts`                        | A saved build, from its checks to the next unfinished stage |
| `runDelivery/acceptChanges/acceptChanges.ts`        | Lists changed files and has a person accept them            |
| `runDelivery/createDeliveryTerminal.ts`             | The menu on a real terminal                                 |
| `runDelivery/runBuildStages.ts`                     | Runs the tasks, the review, the final run, and the hand-off |
| `runDelivery/runTaskStage/runTaskStage.ts`          | One stage: a full run, a task, or its measurement           |
| `runDelivery/buildStopHelpers.ts`                   | Saves the last files and why the build stopped              |
| `runDelivery/savedBuildHelpers.ts`                  | `--status` and `--close`                                    |
| `runDelivery/createAskConsent/createAskConsent.ts`  | The question about a risky command                          |
| `messages/taskMessageHelpers/taskMessageHelpers.ts` | What the model is told                                      |
| `messages/earlierWorkHelpers/earlierWorkHelpers.ts` | What a resumed build tells it about earlier work            |
| `report/reportHelpers.ts`, `reportFormatHelpers.ts` | One report for the terminal, JSON, and `--status`           |

### States and limits

| State       | Meaning                                           | What can follow                                |
| ----------- | ------------------------------------------------- | ---------------------------------------------- |
| `running`   | A process works on it. If that is gone, stopped.  | Waiting, or a resume once the process is gone  |
| `stopped`   | A problem or an interruption ended the work       | `--resume`, `--status`, `--close`              |
| `ready`     | Tasks, review, and the final run are done         | `--open-pr`, another base or remote, `--close` |
| `published` | The pull request is open and its address is saved | `--status`                                     |
| `closed`    | A person ended it without a pull request          | `--status`                                     |

| What                             | Limit                                             |
| -------------------------------- | ------------------------------------------------- |
| One step                         | 60 minutes, 100 turns, or 20 turns without change |
| Repairs of a failed check        | 2 per step                                        |
| Question about a risky command   | 60 seconds, then it is refused                    |
| Declared checks, checks in a fix | 8 and 16                                          |
| First message of a build         | 96 KiB                                            |
| Diff for the reviewer            | 64 KiB, in whole files                            |
| Review                           | 2 rounds with at most 4 findings each             |
| Snapshot before a step           | 100 MiB                                           |
| Builds that work in one folder   | 1                                                 |

### From an approved plan to a running build

1. Open the folder and the approved plan. Files that changed since the approval refuse it.
2. Refuse a plan that is too long for one message, now or on a later resume.
3. Take the workspace lock.
4. Save the first record with the Git state and the current files.
5. Warn about uncommitted files, a folder without Git, and a plan without checks.
6. Measure every declared check before the first model request.

A refusal in steps 1 to 3 saves no build. The starting run needs a result for every check,
because later steps depend on which ones passed. A refused check, a timeout, or a check
that changes files stops the build there, without a model request.

### Tasks

All tasks share one child and one conversation.

- **First message:** Fixed rules and one JSON block with the goal, the chosen approach,
  assumptions, criteria, exclusions, findings, every task, and the current one. It holds
  at most 96 KiB. Findings are dropped from the end to fit, and `omittedFindings` counts
  them. Later messages carry one task with its files and criteria.
- **First message of a resumed build:** It adds `finishedTasks` and `acceptedChanges`, and
  tells the model to repeat no finished task and to keep the accepted changes. Accepted
  paths are dropped only after every finding, and `omittedAcceptedChanges` counts them.
- **A task is done** when its due checks pass after at most two repairs. A task without due
  checks is done too, but not verified. Its other linked checks are then measured. A
  measured check may fail or be refused, but it must not change files.
- **Files:** The record lists what each task changed and which of those files its plan does
  not name. A task that changed nothing is reported.
- **After the last task** every declared check runs once more. Only a check that no task
  links and that already failed at the start may still fail.

The review and the final run follow, as "M7 Review Rounds and Fixes" explains. The build is
then `ready`.

### Resuming a build

`magpie --magpie-build --resume <id>` goes on at the first unfinished stage, in a new child
with a new conversation. These steps come first, and a refusal changes nothing except by finishing that undo:

1. Take the workspace lock. The lock of a process that is gone is taken over.
2. Refuse a `published` or `closed` build, and a plan that is no longer the approved one.
3. Refuse a branch, commit, or index that moved since the build started. The error names
   what moved and the command that puts it back. A build that started in a folder without
   Git has nothing to compare.
4. Finish the undo of a rejected fix, if one was cut off.
5. Compare the files with the last saved ones. Without a difference nothing is asked.

If files differ, every added, changed, and deleted path is listed. A terminal offers "Stop
here" first, so Enter, Escape, and Ctrl-C accept nothing. Without a terminal, or with
`--non-interactive`, only `--accept-changes` goes on.

- **Who changed them:** An accepted change is saved in `handEdits` as `hand` if the build
  stopped normally, because it saved the files after its child ended. It is `unknown` after
  a crash, or if files changed between two steps. The build's own work can be among those.
- **One save accepts them:** It adds the hand edit, saves the new files, and removes the
  final results, the offer, and the hand-off digest. A crash cannot leave a `ready` build with results
  that no longer hold.
- **Then every declared check runs again,** before any model request. A check may fail
  there, because the unfinished stage can still repair it. A check that changes files, is
  refused, or times out stops the build, and the next resume runs them all again.
- **A `ready` build** without changed files saves a new `--base` or `--remote`, prepares its
  pull request again, and repeats its report. With accepted changes it repeats only the final run. If that fails, the
  build is `stopped`, and a resume tries the final run again.
- **A crash during a step** loses that step's record. Its partial work is listed as coming
  from an unknown source, and its stage starts again. The guard folder of that step stays
  on disk, but `--status` cannot list it.

### How a build stops

Any problem ends the build with exit code 1 and empty stdout. The child is closed first.
Then the files are saved once more, because a command that the model left running could
still write. Stderr names the stage, the failing checks, the changed files, the snapshot
from before the stopped step, and the commands for resuming and for `--status`.

- **The snapshot is the stopped step's own:** Restoring the one of an earlier step would
  throw away verified work. If the step took none, or stopped before it began, stderr
  says that none is known. `--status` lists the folders of all recorded steps.
- **Changes between steps or during a measurement stay visible:** The saved files are then
  left alone, as "M7 Running a Build Step" explains.
- **First checks that cannot finish need a person:** The checks at the start of a step run
  before any model request. If one times out or files change while it runs, the model gets no
  turn, and a resume would run the same check on the same files. This happens when an
  unfinished task left a command that never ends. `buildStepFix()` then names the check, says
  that resuming alone will repeat the problem, and asks for a repair by hand followed by
  `--resume <id> --accept-changes`. The same goes for a run of every check. After a refusal,
  an interruption, or any other stop, the advice is still only to resume.
- **An interruption** by Ctrl-C, or by closing the terminal, is saved like any other stop.
  A failed write to a lost terminal does not end the process.
- **A process that was killed** leaves its record `running`. `--status` shows it as stopped
  and changes nothing, and `--close` can end it.
- **A stop that cannot be saved** is still printed, and its reason says so.

### Consent

The question about a risky command shows "Refuse" first, so Enter allows nothing. Escape
and Ctrl-C refuse the command, not the build. Without a terminal, or with
`--non-interactive`, every such command is refused and named on stderr.

### Output

A command that succeeds prints one JSON object on stdout, after the lock is released and
any question about the finished build is answered.
Progress and the report go to stderr. Saved text can hold control characters, so the
terminal shows them escaped. JSON writes them as `\uXXXX`, which leaves the data unchanged.

## M7 Pull Request Hand-off

After the final run, a build prepares the one pull request that it could become. Nothing in
this step changes Git, uses the network, asks a model, or runs `gh`. Only a confirmed
`--open-pr` does, as "M7 Publishing a Build" describes.
`birds/magpie/src/delivery/handoff/` holds it.

| File                                                                               | Holds                                                  |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `prepareHandoff.ts`                                                                | Checks files and Git, and puts everything together     |
| `readGitHubContext/readGitHubContext.ts`, `findCommandPath.ts`                     | Remote, base, commits ahead, and whether `gh` is there |
| `listHandoffFiles/listHandoffFiles.ts`                                             | Which files a commit would hold, and which stay out    |
| `offerHelpers/offerHelpers.ts`                                                     | Whether to offer a pull request, a draft, or nothing   |
| `handoffTextHelpers/handoffTextHelpers.ts`, `quoteTextHelpers/quoteTextHelpers.ts` | Title, branch name, and description, with quoted text  |
| `createHandoff.ts`, `handoffStoreHelpers.ts`                                       | Saves `handoff.json` and its digest                    |
| `confirmHandoff/confirmHandoff.ts`                                                 | The question on a terminal                             |
| `openPullRequest.ts`                                                               | Checks a confirmation, then publishes under the lock   |

### What is offered

`deriveOffer()` decides, and the record keeps the result as `offer`, so `--status` shows it
too.

| Situation                                                                               | Offer        |
| --------------------------------------------------------------------------------------- | ------------ |
| A declared check fails or has no result, also if it failed before the build             | None         |
| No repository at the start, a detached `HEAD`, or no commit                             | None         |
| No GitHub remote, no known base, no `gh`, or nothing to commit                          | None         |
| Every push address leads to another GitHub repository, such as a fork                   | None         |
| An unverified criterion, an open or unverified finding, or an incomplete review         | Draft        |
| A file with uncommitted edits from before the build, or uncommitted files that stay out | Draft        |
| A plan without checks                                                                   | Draft        |
| None of these                                                                           | Pull request |

Each reason for "None" comes with a fix. The reasons of a draft go into the public
description, so they name IDs and counts, but no file that stays behind.

- **Remote:** `--remote`, else the one that the branch follows, else the only one, else
  `origin`. Its address must be on `github.com`. A push address that leads anywhere else is
  shown, without a user name or password. `--remote` takes a name, never an address, and a
  branch that follows an address is reported without its password.
- **Base:** `--base`, else the default branch that Git recorded for the remote. The
  repository must have a copy of it, because the commits that come along are counted from
  there. Only the exact name of a branch counts, so `main~1` is not a base.

### Which files go in

- **Only files that the build changed,** found by comparing `startTree` with the files now.
  Changes that a person accepted during the build are among them.
- **Only real differences:** Each is compared with the last commit by content, because
  `git status` also reports a file in which only converted line endings differ. The kind of
  change is relative to that commit, not to the start of the build.
- **Left out:** Every other uncommitted file, also outside the workspace, and a link that the
  build made. So is a file from the build that the person's Git ignores, because the checks
  may have needed it. A file that the project's rules came to ignore during the build is
  always named while it exists, also a person's own one that looks unchanged. No scan reads
  it after that, so a later step can have changed it unnoticed.
- **Ignored before the build:** `build.json` lists in `startIgnoredPaths` what the project's
  rules hid at the start. If the build changes those rules, such a file becomes visible. It
  can be a person's private file, so it stays out. The list names an ignored folder once. Above
  10,000 entries it names the folders of single files too, which keeps more out.
- **Mixed:** Every file with uncommitted edits from before that the build changed, even if it
  undid or deleted them and the commit shows nothing of the file. The terminal says so.

### The text

Code writes the title and description from the records. It quotes everything that a model or
a person wrote as inline code, where GitHub reads no mention, link, HTML, or closing keyword.
A backslash would not stop a mention. Invisible characters are spelled out. Folders of the
workspace and the home become relative, and paths in Magpie's own home and IDs of builds,
plans, and guard runs are replaced. The command of a declared check is never shown, only its
ID. A description ends at 60,000 characters and says so.

"Files outside the plan" lists what a task changed outside of its own plan, and what a fix
changed outside of every plan. This list and the one of files edited by hand name only files
of the commit, so nothing that stays behind becomes public.

### Confirming

`handoff.json` holds all of it: text, remote, base, branch name, commits ahead, files with
their hashes, files left out, and the pinned Git state. It holds no time, so preparing the
same thing again gives the same bytes. The digest is the SHA-256 of the file as it was read
back, and it is saved in `build.json`. The report and JSON show the same data in full.

- **On a terminal** the question comes after the report, without the workspace lock. "Leave
  as is" is first. Enter, Escape, and Ctrl-C change nothing, and the build stays `ready`.
- **In a script** `nextCommand` holds the exact `--open-pr <digest>`. Nothing else counts as
  confirmation.
- **Before publishing,** `--open-pr` and the answer on the terminal run the same checks under
  the lock: the build is `ready`, the digest is the saved one, the file has it, and neither
  the files nor Git moved. Then everything is prepared again and must have the same digest.
  That also notices another remote, base, push address, or uncommitted file.
- **If anything differs,** nothing happens. A resume prepares a new pull request with a new
  digest. If files changed, they have to be accepted first, and every check runs again.

## M7 Publishing a Build

A confirmed `--open-pr` makes one branch, one commit, one push, and one pull request, in that
order. Code runs every command, never a model. `birds/magpie/src/delivery/publish/` holds it.

| File                                                                     | Holds                                                    |
| ------------------------------------------------------------------------ | -------------------------------------------------------- |
| `publishBuild.ts`                                                        | The four actions, their order, and how they continue     |
| `publishGitHelpers.ts`, `publishGitReadHelpers.ts`                       | Branch, commit, and push, with the checks around them    |
| `publishGhHelpers.ts`                                                    | Finds or opens the pull request with `gh`                |
| `runPublishCommand/runPublishCommand.ts`                                 | Runs `git` and `gh` without a shell                      |
| `publicationSchemas/publicationSchemas.ts`, `publicationStoreHelpers.ts` | `publication.json` and the files for Git and `gh`        |
| `publishStopHelpers.ts`                                                  | What a stop says: the problem, what exists, how to go on |
| `assertNotPartlyPublished.ts`                                            | Refuses a plain resume once the commit exists            |

### The four actions

| Action       | Command                                                                                | Condition                                                                     |
| ------------ | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Branch       | `git switch --no-track -c <branch>`                                                    | Everything is still as confirmed, and the name is free                        |
| Commit       | `git commit --only` with a list of files, after `git add --intent-to-add` for new ones | The files are those of the final run, and nothing else was staged or unstaged |
| Push         | `git push --set-upstream` of this one branch                                           | The commit is exactly the confirmed one, and the remote did not move          |
| Pull request | `gh pr list`, then `gh pr create`                                                      | No open pull request from this branch exists                                  |

- **Never:** force, amend, merge, reset, `--no-verify`, or a switch back. The new branch stays
  checked out.
- **Only the confirmed files are committed.** What a person staged besides them stays staged.
  Their paths go through a file and are marked as literal one by one. `GIT_LITERAL_PATHSPECS`
  would be simpler, but hooks inherit it, and their patterns such as `*.ts` would match
  nothing.
- **The commit message is the title.** The description goes only into the pull request.
- **The commands get the person's environment,** so hooks, signing, and credentials work.
  Dropped are only variables that point Git or `gh` at another repository or host. Their
  output goes to stderr.
- **Without a terminal, or with `--non-interactive`,** Git and `gh` may not ask: stdin is
  closed, and `GIT_TERMINAL_PROMPT=0` and `GH_PROMPT_DISABLED=1` are set.
- **Nothing else is pushed:** no tags and no submodules, whatever the person's settings say.

### What a hook may do

A hook can reject the commit or the push. It can also change files, so the push waits for
these checks:

- The commit has the pinned commit as its only parent, and holds the confirmed files only.
- It holds the confirmed content. Clean filters and converted line endings are no difference.
  A hook that takes a file out of the commit would delete it, so every file must also be
  there, except those whose deletion was confirmed.
- The working files are those of the final run, and the other staged versions did not change.

Otherwise the publication stops with nothing pushed. Magpie never repairs a commit. If a
person likes what the hook made, they push it themselves and end the build with `--close`.

### Stopping and going on

`publication.json` saves each action as `started` before it runs and as `done` after it. It
belongs to one digest, and holds a hash of everything else that was staged before. A `started`
action may have happened, so the same `--open-pr` command first looks at Git or GitHub:

| Stopped at   | The next run                                                                  |
| ------------ | ----------------------------------------------------------------------------- |
| Branch       | Uses the branch if this build made it and it has no commit yet                |
| Commit       | Takes over a commit with the right parent and files, or commits again         |
| Push         | Checks the commit again and pushes again, which changes nothing if it arrived |
| Pull request | Takes over an open pull request with this commit and base, or opens one       |

- **Every stop says** what exists by now, and which command goes on. The build stays `ready`,
  and `--status` shows `publication` and that command.
- **Ctrl-C** lets a running action end if it did not receive the signal itself, and stops
  before the next one. If the pull request opened meanwhile, it is saved.
- **A rejected commit** can need other files, for example those that its hook reformatted.
  Then the person switches back to the branch from before, unstages the new files that the
  stop names, and resumes with `--accept-changes`. The checks run again, a new digest has to
  be confirmed, and the same new branch is used.
- **`git restore` is advised only after the commit.** Before it, the working files are the only
  copy of what the build made.
- **Once the commit exists,** a plain resume is refused. Going back would take the committed
  files out of the folder.
- **After the push** only GitHub counts. The local branch may move on.
- **At the end** `build.json` gets the state `published` and `pullRequestUrl`.

### Limits

- Forks are not supported. An address that is not on GitHub, such as an SSH alias, is shown and
  used, because nobody can tell where it leads.
- A branch of that name on the remote stops the push, unless the new commit follows from it.
  Git then moves it forward. The name holds part of the build ID, so this is unlikely.
- A file that Git ignores and that the build deletes is not noticed.
- `ssh` and `gpg` can open the terminal themselves. `--non-interactive` cannot stop them from
  asking for a passphrase there.

### Tests

`cliPublish.integration.test.ts` and `cliPublish.recovery.integration.test.ts` publish to a
bare repository in a temporary folder. `createPublishSandbox()` has three barriers: a private
`PATH` whose only `gh` is a stub, redirected pushes, and `GIT_ALLOW_PROTOCOL=file`. Before
every command it checks all three, and a test fails before anything runs if one is missing.

## M7 Verification

Three test files drive whole builds through the real command, with a scripted model. The
sections above name the tests of single parts.

| File in `delivery/__tests__/`        | Proves                                                                |
| ------------------------------------ | --------------------------------------------------------------------- |
| `deliveryPty.integration.test.ts`    | Every question on a real terminal leads to the same JSON as the flags |
| `deliverySafety.integration.test.ts` | Refused commands, untouched files, and no process that is left behind |
| `deliveryWire.integration.test.ts`   | Every request has the prompt and the tools of an ordinary launch      |

- **Terminal:** Enter, Escape, Ctrl-C, and 60 seconds of silence each refuse a risky command,
  and only "Allow" runs it. Leaving, closing, accepting hand edits, and opening a draft are
  compared with the same build driven by flags. IDs, times, and folders are ignored.
- **Safety:** The model tries every form in `refusedBuildCommands.ts` and two wrapped ones on a
  terminal. Nobody is asked, and refs, index, and the log of `gh` stay the same. Protected and
  ignored files, `.git` included, keep their bytes, modes, and times through tasks, a review, a
  kept fix, and an undone one. No process of the build is left after success, a stop, SIGINT,
  or SIGTERM.
- **Nothing reaches GitHub:** Every test that could publish runs in `createPublishSandbox()`.

### What each stage adds

Measured with a small plan of two tasks and one check, and the same in every run. Tokens are
estimates for the first request of the stage, compared with an ordinary first request. The
time holds only Magpie's own work and the checks, because the scripted model answers at once.

| Stage    | Message bytes | Added tokens | Turns | Tool calls | Time with a scripted model |
| -------- | ------------: | -----------: | ----: | ---------: | -------------------------: |
| Task T1  |         1,969 |          533 |     2 |          1 |                      0.5 s |
| Task T2  |           435 |          791 |     2 |          1 |                      2.3 s |
| Review 1 |         2,636 |          700 |     2 |          1 |                      4.1 s |
| Fix      |         1,248 |          327 |     2 |          1 |                      2.1 s |
| Review 2 |         3,252 |          871 |     1 |          0 |               2.3 to 3.3 s |

T2 continues the conversation of T1, so its tokens include that one.

### Test results

Run on 2026-12-25 with Node 24.19.0 and pnpm 10.30.3. The first two rows and the wire test were
run again on 2026-12-26, after the last change of the planning prompt:

| Check                   | Result                                              |
| ----------------------- | --------------------------------------------------- |
| Format, lint, and types | Pass                                                |
| Package tests           | 2,843 Magpie, 100 core, 4 crow, 17 legacy, all pass |
| `pnpm test:scripts`     | 351 of 353 pass                                     |
| M2 wire test, unchanged | 3 pass                                              |
| Offline Harbor 0.30.0   | 11 pass                                             |

The two failures are the isolation tests in `barePi.runtime.test.ts` and
`launchProbe.test.ts`, which already failed on this computer before M7. `pnpm check` runs
the script tests last, so it ends with exit code 1 because of them.

### Supervised live runs

Three runs, each in its own disposable Git project and home. The first two ended while planning.
**The third one went from the plan to the published pull request, but its review made the code
worse.** The goal was the same: exactly two tasks that write a failing test for `parseDate`,
then make it pass.

**First run,** on 2026-12-25 at `febfbf3`:

| What                      | Result                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------ |
| Model                     | `inkling-2-mini-128k`, digest `fdc42efcde0f...`, Ollama server 0.40.21               |
| Admission                 | Cold and without a pre-warm: 70,499,401,728 bytes available, no other resident model |
| Planning, standard depth  | Exit 1 after 61 seconds and 2 chat requests, empty stdout                            |
| Reason                    | `questions[2].options[0].label` was not "nonblank Unicode within 120 characters"     |
| Build, review, publishing | Not reached                                                                          |
| Left behind               | Unchanged project, no plan or build record, no process, no `gh` call, and no push    |

- **Not repeated:** The answer of the model caused the stop, not the setup. A second run to get
  a nicer answer would hide that.
- **The prompt did not name the limit (fixed in M7):** `buildExplorationPromptFromInputs()` shows
  short labels in its example, but never said that 120 characters are the most. This is code from
  M6.
- **One bad label costs the whole exploration:** Nothing is saved, no second answer is asked for,
  and a person has to start again. The message does not say whether the label was blank or too
  long, and the rejected answer is not kept, so this run cannot tell either.
- **Not measured:** Turns and times of the build stages, the quality of findings, how many of
  them reproduce, and the wording of a description.
- **Isolation:** The private `PATH`, redirected pushes, and `GIT_ALLOW_PROTOCOL=file` of
  `createPublishSandbox()`, checked before each command. A macOS sandbox also limited outgoing
  connections to this computer.

**Second run,** on 2026-12-26 at `2df3523`, after the prompt named the label limit. Model,
server, and isolation were those of the first run:

| What                      | Result                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------- |
| Admission                 | Cold and without a pre-warm: 77,124,763,648 bytes available, no other resident model  |
| Exploration               | Exit 0 after 59 seconds and 2 chat requests: 10 findings and 3 clarifying questions   |
| Draft                     | All 3 recommended options chosen, then exit 1 after 41 seconds and 1 chat request     |
| Reason                    | `plan.tasks[0]` had the unrecognized key `exclusions`                                 |
| Build, review, publishing | Not reached                                                                           |
| Left behind               | `progress.json` with the 3 answers. Unchanged project, no process, `gh` call, or push |

- **The label limit held:** Every label was accepted, the longest with 110 characters.
- **The draft prompt could be misread (fixed in M7):** `buildDraftPromptFromProgress()` asked for "at least
  one explicit exclusion and safe workspace-relative file targets on every task". That could mean
  exclusions on every task, but `PLAN_TASK_SCHEMA` allows them only in `spec`, as the example in
  the prompt shows. This is code from M6. The rejected answer is not kept, so this is the likely
  cause, not a proven one.
- **Not repeated:** The answer of the model caused the stop again. Here the answers are saved, so
  `--magpie-plan --resume <id>` can ask for a new draft. That was not done, for the reason above.
- **Not measured:** The same as in the first run.

**Third run,** on 2026-12-26 at `51c3dc7`, after the prompt named `spec.exclusions`. Model,
server, and isolation were those of the first run, and no command was repeated:

| Stage                   | Result                                                                               | Requests |    Time |
| ----------------------- | ------------------------------------------------------------------------------------ | -------: | ------: |
| Admission               | Cold and without a pre-warm: 78,803,140,608 bytes available, no other resident model |          |         |
| Exploration             | 14 findings and 3 clarifying questions, all 3 recommended options chosen             |        2 |   131 s |
| Draft                   | 3 criteria, 2 tasks, 3 exclusions in `spec`, then approved                           |        1 |   117 s |
| Task T1                 | `test/date.test.ts` written, and `dates` still failed as planned                     |        4 |    25 s |
| Task T2                 | `src/date.ts` written, both checks passed without a repair                           |        3 |    18 s |
| Review 1                | 1 finding, reproduced                                                                |        4 |   222 s |
| Fix                     | Kept after 1 repair                                                                  |       26 | 1,209 s |
| Review 2                | No findings                                                                          |        6 |   360 s |
| `ready` and `--open-pr` | One commit, one push to the bare repository, one pull request of the stub `gh`       |        0 |     2 s |

- **Inspected separately:** Up to `ready`, Git was unchanged, with no push and no `gh` call. The
  commit holds exactly the two confirmed files. Title and description equal `handoff.json`, and
  name no private path or ID. Every ledger agrees with `build.json`. No process was left behind.
- **The kept fix is wrong:** `Date.UTC()` reads the years 0 to 99 as 1900 to 1999. After T2,
  `parseDate("0099-01-01")` therefore returned `null`, and the review was right to report it.
  But its command expected `Date.UTC(99, 0, 1)`, which is a day in 1999. To pass, the fix had to
  return 1999-01-01, a wrong date instead of no date. Criterion C1 of the plan holds the same
  mistake. Other dates, also invalid ones, gave the right result in a separate check.
- **Nothing noticed it:** The second review reported no findings, no test covers these years, and
  the pull request is no draft and calls C1 verified. The description does not mention a finding
  that was fixed, so its reader does not learn that a review changed the code.
- **One finding took most of the time:** The fix needed 26 of the 46 requests and 20 of the 31
  minutes of the build.
- **Not shown by one run:** How many findings reproduce, or how often a fix is wrong.

### Known gaps

Everything still open is on the [follow-up checklist](magpie-follow-ups.md). The main gaps:

- **Checks and findings are only as good as they are written.** Magpie proves that a command
  failed and then passed, not that it tests the right thing. A person still reads the result.
- **The command refusals are no sandbox.** A script can still move Git. Magpie notices that
  after the step and stops the build. It cannot notice what a script sends over the network.
- **Scans see single points in time.** They do not cover ignored files, dependencies, or
  protected paths. Neither do snapshots, so an undo cannot bring those back.
- **A killed process** loses the record of its running step, as "Resuming a build" explains.
- **A missing plan ID** is an error, even on a terminal, where the project's rules ask for it.
- **Only one build has run on the prescribed model.** It was small and kept a wrong fix. Other
  results of build stages come from a scripted model.
- **A wrong command makes a wrong fix.** A fix has to pass the command of its finding, even if
  that command expects the wrong thing. The description lists only findings that stay open or
  unverified, not those that were fixed.

## M7 integration verification at ba9446b

The integrated milestone was checked at `ba9446b13f8dbf992cdbe1b74aed0fb2f277f884`
with Node 24.19.0 and pnpm 10.30.3 on a MacBook under heavy unrelated load.
Format, lint, and both type-check steps passed. The core, crow, Magpie, and
magpie-legacy tests passed 98 of 100, 4 of 4, 2,841 of 2,843, and 17 of 17. The
four failures were time limits and their cleanup, in `pinnedPi.test.ts` and
`cliRounds.integration.test.ts`. Both files passed when rerun alone.

`pnpm test:scripts` passed 351 of 353 tests. The two failures are the isolation
matrix tests in `barePi.runtime.test.ts` and `launchProbe.test.ts`, recorded
earlier as failing before M6 on this machine. So `pnpm check` does not pass
there yet, and M11 owns that.

The M2 wire test (3 passed) and the offline Harbor 0.30.0 suite (11 passed) were
last run at `bb57eee`. Only documentation changed after it. No live run was
repeated at integration; the last one is under "M7 Verification".
