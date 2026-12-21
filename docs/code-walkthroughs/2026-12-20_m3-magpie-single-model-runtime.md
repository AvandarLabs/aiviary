# Magpie M3: Single-Model Local Runtime, Lease Pinning, and Pre-Tool Input Integrity

<small>

> <table border="0">
> <tr><th colspan="2">Files</th><th colspan="2">Lines</th></tr>
> <tr><td>Changed (total)</td><td>162</td><td>Insertions (+)</td><td>39,336</td></tr>
> <tr><td>Added</td><td>152</td><td>Deletions (-)</td><td>572</td></tr>
> <tr><td>Deleted</td><td>0</td><td>Net change</td><td>+38,764</td></tr>
> </table>

</small>

## 1. Purpose

Magpie previously verified only that Ollama's tag list contained the model name `inkling-2-mini-128k` before launching the coding agent, and its child extension checked only the active model's provider and identifier. A user could therefore launch Magpie against a rebuilt or misconfigured tag with a smaller active context window, trigger a cold load that starved local memory or evicted another tool's loaded model, lose GPU residency<sup>G11</sup> mid-session without warning, or let the agent execute file edits from a response whose prompt Ollama had silently truncated or failed to account for.

This change:

- Verifies the pinned local model build, safe cold-load memory headroom, full GPU residency<sup>G11</sup>, and active context length before spawning the agent (§4).
- Keeps the local model resident<sup>G11</sup> inside the child session through serialized lease<sup>G6</sup> checks, a 2-minute idle heartbeat, and a live footer status line (§5).
- Guards every provider chat request against endpoint drift, HTTP redirects, overlapping auxiliary calls<sup>G1</sup>, and post-reload enforcement loss (§6).
- Reconciles estimated prompt tokens against raw stream and reconstructed provider usage before tool execution, replacing suspect responses in place and blocking unconfined session imports (§7).
- Adds end-to-end CLI tests, keeps the shared evaluation fake compatible without changing sealed baselines, and records live Ollama verification evidence (§8).

## 2. Background technical context

```text
packages/core/src/
├── runBird/
├── isolatedPi/
└── birdSessions/
birds/magpie/
├── extensions/
│   └── magpieModelLock.ts         (changed)
└── src/
    ├── main.ts                    (changed)
    ├── model/                     (changed)
    └── runtime/
        ├── ollama/                (new)
        ├── readiness/             (new)
        ├── session/               (new)
        ├── chatTransport/         (new)
        ├── inputIntegrity/        (new)
        └── bindSession/           (new)
scripts/magpie-eval/launchProbe/
└── fakeOllama.ts                  (changed)
```

<small>

| Unit                 | What it is                                                                                                                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runBird`            | Shared CLI launcher for all birds that validates help and locked-model flags, then runs `isolation.checkModel` and `isolation.writeModels` before spawning `pi`.                                |
| `isolatedPi`         | Spawns pinned `@earendil-works/pi-coding-agent` 1.8.0 inside a per-launch private directory (`PI_PACKAGE_DIR`) isolated from ambient host configuration.                                        |
| `birdSessions`       | Exports `assertBirdSession()`, which confines in-session switches to Magpie's session directory and blocks collisions with `PI_PACKAGE_DIR`.                                                    |
| `magpieModelLock.ts` | Magpie's child `pi` extension entry point; delegates all model-lock, lease<sup>G6</sup>, transport, and pre-tool hooks to `bindSession`.                                                        |
| `main.ts`            | Magpie's parent CLI entry point; wires the frozen model prescription<sup>G7</sup>, private `models.json` writer, and launch preflight into `runBird`.                                           |
| `model`              | Holds `prescription.ts` (`MAGPIE_MODEL`, `selectTarget`), `MagpieModelHelpers.ts` (private registry writer and parent preflight), and `restoreMagpieModel.ts` (full eight-field lock check).    |
| `ollama`             | Bounded direct loopback HTTP adapter and strict Zod decoders for Ollama's `/api/tags`, `/api/show`, `/api/ps`, and `/api/generate` endpoints.                                                   |
| `readiness`          | Pure admission and lease<sup>G6</sup>-verification policy enforcing launch-only double-checked cold loads, mixed-resident<sup>G11</sup> safety, and warm renewals.                              |
| `session`            | Child session coordinator owning the process-wide failure latch<sup>G3</sup>, sequential check queue, 2-minute idle heartbeat, deferred renewal waiters, and `magpie-runtime` footer formatter. |
| `chatTransport`      | Non-stacking `globalThis.fetch` wrapper enforcing exact loopback chat URLs, redirect denial, header-nonce turn correlation, auxiliary SSE completion, and post-reload gating.                   |
| `inputIntegrity`     | Network-free per-request token estimator, raw stream `usage.prompt_tokens` tracker, and cache-aware shortfall<sup>G5</sup> reconciler.                                                          |
| `bindSession`        | Binds `pi` lifecycle, provider, message, and tool hooks, replaces unreliable assistant replies at `message_end`, and installs the detached `SessionManager` confinement gate.                   |
| `fakeOllama.ts`      | Ephemeral loopback server used by the M2 evaluation launch probe; updated to serve M3 control endpoints and body-derived usage for current Magpie while preserving legacy arm behavior.         |

</small>

## 3. Shape of the solution

This change is confined to `birds/magpie` (plus one scoped compatibility update in `scripts/magpie-eval/launchProbe/fakeOllama.ts` and documentation), leaving `@avandar/aiviary-core`, `birds/magpie-legacy`, and all sealed M2 evaluation manifests and wire goldens<sup>G12</sup> untouched. The runtime splits into two halves that share one frozen model prescription<sup>G7</sup> and one bounded Ollama readiness policy: a **parent preflight** that runs once inside `birds/magpie/src/main.ts` before `runBird()` spawns `pi` 1.8.0 (the only place allowed to trigger a cold model load), and a **child enforcement runtime** bound by `birds/magpie/extensions/magpieModelLock.ts` inside the spawned `pi` process (which owns continuous model-lock checks, serialized 2-minute lease<sup>G6</sup> renewal, guarded `globalThis.fetch` provider transport, per-request input integrity reconciliation, pre-tool `message_end` replacement, and detached `SessionManager` confinement).

Every strand builds on the one before it: the frozen model prescription<sup>G7</sup>, bounded direct Ollama adapter, and pure readiness policy (§4) supply the observations and admission rules; the child session coordinator (§5) serializes those checks across startup, idle timers, and overlapping generations; the guarded chat transport and turn correlator (§6) gate physical provider HTTP sends against that coordinator; per-request input accounting and extension hook binding (§7) connect `pi`'s provider, message, tool, and session events to the coordinator and transport; and the real-CLI integration suite and evaluation fake update (§8) prove all guarantees against the real pinned `pi` 1.8.0 bundle without altering frozen baselines.

```mermaid
%%{init: {'themeVariables': {'fontSize': '18px'}, 'flowchart': {'wrappingWidth': 360}}}%%
flowchart TD
  A["1. Parent launch (birds/magpie/src/main.ts)<br/>runBird invokes checkMagpieModel before spawn<br/>and writeMagpieModelsConfig in private agentDir"]
  B["2. Frozen prescription & readiness policy<br/>MAGPIE_MODEL + createOllama (direct Undici)<br/>ensureReady: launch cold-load or warm proof"]
  C["3. Spawned pi 1.8.0 child extension<br/>extensions/magpieModelLock.ts calls bindSession<br/>with process-wide SessionOwner symbol"]
  D["4. Child session lease coordinator<br/>serialized check queue, 2m idle heartbeat,<br/>deferred renewal waiters, magpie-runtime footer"]
  E["5. Guarded chat transport & correlator<br/>non-stacking globalThis.fetch guard,<br/>nonce strip, 403/499 blocks, auxiliary SSE"]
  F["6. Input integrity & pre-tool verification<br/>before_provider_request estimate, raw stream usage,<br/>message_end replacement, SessionManager gate"]
  G["Local Ollama (http://127.0.0.1:11434)<br/>/api/tags, /api/show, /api/ps, /api/generate<br/>and /v1/chat/completions"]
  A -->|"phase: launch"| B
  A -->|"spawns after proof"| C
  C -->|"creates & wires"| D
  C -->|"installs fetch guard"| E
  C -->|"registers pi hooks"| F
  D -->|"start / idle / request / complete"| B
  E -->|"beforeAttempt / complete / cancel"| D
  F -->|"reserveAttempt / complete / fail"| D
  B -->|"direct loopback control HTTP"| G
  E -->|"direct loopback chat POST"| G
```

> _Parent launch is the only path that invokes `ensureReady()` with `phase: "launch"` and may trigger a cold load; once `pi` 1.8.0 starts, the child extension coordinates all subsequent lease<sup>G6</sup> checks, guarded chat sends, and pre-tool input verification against the same direct Ollama adapter._
>
> **Diagram key**
>
> |                         |                                                                                                                                                               |
> | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
> | **Direct Undici**       | Private `Dispatcher1Wrapper(new Agent())` bypassing environment HTTP proxies without mutating Node's global dispatcher.                                       |
> | **Nonce strip**         | Removal of internal header `x-magpie-turn-correlation` inside `captureAdmissionHeader` before forwarding to Ollama.                                           |
> | **403/499 blocks**      | Synthetic non-retryable HTTP responses (`x-should-retry: false`) returned to the OpenAI SDK on latched<sup>G3</sup> blocks or canceled runs.                  |
> | **SessionOwner symbol** | Process-wide `SessionOwner` stored on `globalThis[Symbol.for("avandar.magpie.runtime.v1")]` so extension reloads cannot clear a latched<sup>G3</sup> failure. |

## 4. Launch preflight and warm-lease checks prove the prescribed local model build before generation

This strand establishes the model prescription<sup>G7</sup> and control-plane verification layer shared by parent preflight and child runtime checks. It answers how Magpie separates three facts that previously collapsed into a tag-name lookup: whether the prescribed local build is installed, whether its Modelfile configures the active `131072`-token window, and whether Ollama currently holds that exact build resident<sup>G11</sup> in GPU memory with an unexpired lease<sup>G6</sup>.

### 4.1 One frozen model prescription pins the local model digest and isolates runtime-only fields

`MAGPIE_MODEL` and `MAGPIE_PRESCRIBED_BUILD` in `birds/magpie/src/model/prescription/prescription.ts` replace scattered string constants across `main.ts`, `MagpieModelHelpers.ts`, and `magpieModelLock.ts`. Runtime-only fields (`origin`, `digest`, `thinking`, and top-level `maxTokensField`) stay private to Magpie's TypeScript modules, while `writeMagpieModelsConfig()` projects only the provider and model fields `pi` expects into `<launch>/agent/models.json` using `flag: "wx"` and mode `0600`. That separation preserves the M2 wire golden<sup>G12</sup> verbatim: outgoing chat requests omit reasoning overrides and carry the exact provider configuration already pinned in M2.

`selectTarget(rows)` filters Ollama `/api/tags` and `/api/ps` lists without letting malformed unrelated entries or contradictory aliases slip through. Every row is validated before target matching:

**File: `birds/magpie/src/model/prescription/prescription.ts`**

```typescript {10-16}
function _classifyRow<TRow>(row: TRow): RowClassification<TRow> {
  const parsed = ROW_SCHEMA.safeParse(row);
  if (!parsed.success) {
    return _buildFailureResult({
      code: "invalid-row",
      reason: "Model entry must be an object.",
    });
  }
  const record = parsed.data;
  const identity = _validateRowIdentity(record);
  if (identity.kind === "failure") {
    return identity;
  }
  if (isTargetName(identity.name)) {
    return { kind: "candidate", entry: { row, name: identity.name, record } };
  }
  if (!_isValidUnrelatedDigest(record)) {
    return _buildFailureResult({
      code: "invalid-digest",
      reason: "Unrelated model entry has a malformed digest.",
    });
  }
  return { kind: "other", row };
}
```

Inspecting both `name` and optional `model` on every row before checking `isTargetName()` catches a row whose `name` is an unrelated tag while its `model` alias claims `inkling-2-mini-128k` (`conflicting-alias`). Target matching accepts only exact `inkling-2-mini-128k` or `inkling-2-mini-128k:latest`, rejects duplicate candidates even when their digests match, rejects any remote indicator (`remote_host`, `remote_model`, `remoteHost`, `remoteModel`, or truthy `remote` on the row or nested `details`), and requires an exact lowercase 64-hex SHA-256 match against `MAGPIE_MODEL.digest` (`fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0`, accepting an optional `sha256:` prefix).

`restoreMagpieModel.ts` tightens `isLockedModel()` beyond `(provider, id)` to verify all eight contract fields: `provider`, `id`, `api`, `baseUrl`, `contextWindow`, `maxTokens`, single-element `input: ["text"]`, and `compat` containing only `maxTokensField: "max_tokens"`. After `setModel()` resolves, `restoreMagpieModel()` re-reads `getCurrentModel()` inside a fail-closed try/catch so a silent setter no-op returns `"unavailable"` instead of `"restored"`.

### 4.2 A direct loopback HTTP adapter enforces deadlines, body limits, and redirect denial on Ollama control endpoints

To give readiness policy validated observations without ambient proxy interference, `createOllama()` in `birds/magpie/src/runtime/ollama/ollama.ts` restricts control traffic to four fixed operations on `http://127.0.0.1:11434`: `GET /api/tags` (3 s), `POST /api/show` with `{"model":"inkling-2-mini-128k"}` (3 s), `GET /api/ps` (3 s), and `POST /api/generate` with `{"model":"inkling-2-mini-128k","stream":false,"keep_alive":"10m"}` (60 s). Every call attaches a private `Dispatcher1Wrapper(new Agent())` from `createDirectDispatcher()`, which bypasses `HTTP_PROXY` / `HTTPS_PROXY` discovery without mutating Node's process-global dispatcher and stays compatible with both Node 24's bundled Undici v7 `fetch` and workspace Undici v8.

Every response passes `redirect: "error"` and is checked before body consumption for `response.redirected`, `opaqueredirect`, 3xx, non-2xx status, and an oversized `content-length` header above `MAX_RESPONSE_BYTES` (16 MiB). Accepted bodies stream through a `WritableStream` via `response.body.pipeTo(sink, { signal })` under `AbortSignal.any([signal, deadline.signal])`, aborting immediately if either the caller cancels, the deadline expires during body transfer, or streamed bytes exceed 16 MiB. Caller aborts always take precedence over deadlines and reject as `Error`, keeping cancellation distinct from `{ ok: false, failure }` readiness faults.

Decoding is deliberately pure and clock-free (`metadata.ts`, `decodeConfigurationPayload.ts`, `decodeResidentsPayload.ts`):

- **Observed Ollama `0.40.21` metadata gaps:** `GET /api/tags` on Ollama `0.40.21` leaves `details.family` and `details.quantization_level` blank, so build verification reads `POST /api/show` instead (`model_info["general.architecture"] === "inkling2_loop"`, `details.family === "inkling2_loop"`, `details.quantization_level === "nvfp4"`, `details.runner === "mlx"`, capabilities including `completion`, `tools`, and `thinking`, `thinking.default === "high"`, and exactly one `num_ctx 131072` line in `parameters`). The `1,048,576`-token architecture ceiling in `model_info["inkling2_loop.context_length"]` is validated only as a positive safe integer when present and never treated as active capacity.
- **Top-level and nested runner fields:** live warm `/api/ps` rows on Ollama `0.40.21` report top-level `runner: "mlx"` rather than `details.runner`, so `validateReportedRunner()` validates both locations against `"mlx"`.
- **Sub-millisecond Go zero-time check:** Ollama encodes an indefinite lease<sup>G6</sup> as Go's zero instant `0001-01-01T00:00:00Z`. Because JavaScript `Date.parse()` truncates sub-millisecond fractional digits, `isIndefiniteLeaseTimestamp()` checks both `Date.parse(raw) === INDEFINITE_EXPIRES_AT_MS` (`-62135596800000`) and `/\.\d*[1-9]\d*(?:[Zz]|[+-])/` on the raw RFC3339Nano string so a neighboring finite timestamp such as `0001-01-01T00:00:00.0005Z` is never misclassified as indefinite.
- **CPU-only rows forwarded to policy:** `decodeResidentsPayload()` accepts `size_vram: 0` (non-negative safe integer) so the readiness policy can emit an actionable observed-vs-required GPU diagnostic rather than a generic schema error. Foreign residents<sup>G4</sup> are normalized into a deterministically sorted `(name, digest)` array (`sortForeignIdentities()`), ignoring foreign expiry countdowns and list order.

### 4.3 How `ensureReady()` admits cold loads and proves warm leases without displacing foreign models

This subsection traces the multi-step readiness pipeline in `birds/magpie/src/runtime/readiness/readiness.ts`. A reader meeting local model preflight often assumes a single `POST /api/generate` call proves the model is ready. In Ollama, a successful `POST /api/generate` (`done: true, done_reason: "load"`) proves neither the active `context_length`, nor full GPU placement (`size_vram === size`), nor that `keep_alive: "10m"` was honored, nor that a racing client did not load or evict a model concurrently. `ensureReady()` therefore always terminates in a fresh `GET /api/ps` proof read against a post-I/O `now()` timestamp, and permits cold loads exclusively during `phase === "launch"` with an empty resident<sup>G11</sup> list and double-checked available memory.

```mermaid
%%{init: {'themeVariables': {'fontSize': '18px'}, 'flowchart': {'wrappingWidth': 360}}}%%
flowchart TD
  S1["Step 1. inspectBaseline<br/>GET /api/tags -> POST /api/show -> GET /api/ps"]
  B1{"Is prescribed target<br/>present in /api/ps?"}
  S2A["Step 2a. verifyAbsentTarget<br/>fail unless phase === launch and 0 foreign"]
  S2B["Step 3a. Double-checked cold admission<br/>memory >= max(24 GiB, installed) + 8 GiB<br/>recheck /api/ps empty and recheck memory"]
  S2C["Step 4. acquireAndProve<br/>POST /api/generate (keep_alive: 10m)<br/>fresh /api/ps: >= 9m, 131072 ctx, 100% GPU, 0 foreign"]
  W1["Step 2b. verifyPresentTarget<br/>check identity, 131072 ctx, mlx,<br/>size_vram === size, remaining > 0 ms"]
  W2{"Indefinite or<br/>>= 10m remaining?"}
  W3["Step 3b. _verifyWarmWithoutAcquire<br/>skip POST /api/generate, fresh /api/ps >= 2m<br/>re-decide if absolute expiry shortened"]
  W4{"Solo target and<br/>allowRenew === true?"}
  W5["Mixed foreign -> fail unsafe-mixed-renewal<br/>Solo + allowRenew false -> fresh /api/ps >= 2m<br/>return needsRenewal: true"]
  W6["Step 3c. _renewWarmTarget<br/>recheck /api/ps solo and healthy<br/>skip acquire if >= 10m, else Step 4"]
  S1 --> B1
  B1 -->|"absent"| S2A --> S2B --> S2C
  B1 -->|"present"| W1 --> W2
  W2 -->|"yes"| W3
  W2 -->|"no (< 10m)"| W4
  W4 -->|"no"| W5
  W4 -->|"yes"| W6 --> S2C
```

> _Every branch ends on a fresh `GET /api/ps` read checked against a post-I/O clock; no path sends an unload request, requests an indefinite lease<sup>G6</sup>, or calls `POST /api/generate` when a foreign model<sup>G4</sup> is loaded._

#### Step 1. `inspectBaseline`

Calls `ollama.installed()`, `ollama.configuration()`, and `ollama.residents()` in strict order and re-validates defensive invariants on every observation. Because `ensureReady()` accepts an injected adapter, defensive checks prevent a mismatched adapter or test double from bypassing prescription<sup>G7</sup> rules. Every later step consumes the `installedBytes` and initial `ResidentsObservation` returned here.

#### Step 2a. `verifyAbsentTarget` and double-checked cold admission (`readinessColdLoadHelpers.ts`)

If the target is absent during any child phase (`start`, `idle`, `request`, `complete`), `verifyAbsentTarget()` fails immediately (`absent-during-session`) with zero `availableMemory()` reads and zero acquisitions, ensuring only a fresh launch can cold-load. During `launch`, any foreign resident<sup>G4</sup> fails immediately (`foreign-resident`) so Magpie never causes Ollama to evict another tool's loaded model.

When `/api/ps` is empty, `_admitColdLoad()` computes `requiredMemory(installedBytes) = max(24 GiB, installedBytes) + 8 GiB` (`34,359,738,368` bytes = `32.0 GiB` for the observed `20,188,097,699`-byte tag). Equality passes; one byte below (`34,359,738,367`) fails (`insufficient-memory`), and an `undefined`, negative, or non-safe-integer reading fails (`unknown-memory`). Before emitting `onProgress` and calling `acquire`, `_recheckColdAdmission()` performs a second `GET /api/ps` and a second `availableMemory()` check: if any resident<sup>G11</sup> appeared (even the target itself) or memory dropped below the floor, launch fails (`inventory-changed` or `insufficient-memory`) without sending `POST /api/generate`.

#### Step 2b. `verifyPresentTarget` and warm-lease branching (`verifyPresentTarget.ts`)

When the target is already resident<sup>G11</sup>, `verifyPresentTarget()` first checks `recordShortenedLeaseIfObserved()` against `context.previous`, then validates identity, `context_length === 131072`, optional `mlx` runner, `size_vram === size > 0`, and `remainingMs > 0` (or exact indefinite zero-time) against a fresh `now()` read. Unhealthy or expired residents fail in place without acquiring.

| Initial warm condition                        | Action taken                                                                                                                     | Final proof requirement                                                                                                                                                                                            |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Indefinite or `remainingMs >= 600,000` (10 m) | Skip `POST /api/generate` (`_verifyWarmWithoutAcquire`)                                                                          | Fresh `/api/ps`, unchanged `foreignIdentities`; if absolute expiry unchanged, `>= 120,000 ms` (2 m) or indefinite passes; if expiry shortened below 10 m, re-runs full renewal/mixed-resident<sup>G11</sup> policy |
| `< 10 m` and `foreignCount > 0`               | Fail closed (`unsafe-mixed-renewal`), zero acquires                                                                              | None (fails immediately)                                                                                                                                                                                           |
| `< 10 m`, solo, and `allowRenew === false`    | Skip `POST /api/generate` (overlapping physical stream active)                                                                   | Fresh `/api/ps`, `>= 120,000 ms`, `foreignCount === 0`; returns `needsRenewal: true`                                                                                                                               |
| `< 10 m`, solo, and `allowRenew === true`     | Recheck `/api/ps` (`_renewWarmTarget`); skip acquire if another client extended to `>= 10 m` or indefinite; otherwise run Step 4 | Fresh `/api/ps`, `>= 540,000 ms` (9 m), finite lease<sup>G6</sup>, `foreignCount === 0`                                                                                                                            |

#### Step 4. `acquireAndProve` (`readinessColdLoadHelpers.ts`)

Sends `POST /api/generate` (`keep_alive: "10m"`), confirms `done === true`, `doneReason === "load"`, and target name, then reads a fresh `GET /api/ps` and post-I/O `now()` timestamp. `proveResidentsSnapshot()` rejects missing targets, changed `foreignIdentities`, wrong `context_length`, partial GPU offload, indefinite zero-time (since a finite lease<sup>G6</sup> was requested), or remaining lease under `540,000 ms` (9 minutes, catching servers that ignore `keep_alive` or fall back to Ollama's 5-minute default).

#### 4.3.1 Why foreign models are never evicted and longer leases are never shortened

Three guards compose across Steps 2a, 2b, and 4. First, cold loads require two consecutive empty `/api/ps` inventories (`foreignCount === 0`) so Magpie never asks Ollama to allocate VRAM beside a foreign resident<sup>G4</sup>. Second, healthy mixed-resident<sup>G11</sup> inspection is allowed without reload only when the target already holds `>= 10 m` or an indefinite lease<sup>G6</sup>; if a mixed resident drops below 10 m, Magpie fails `unsafe-mixed-renewal` rather than sending `POST /api/generate`. Third, warm residents with `>= 10 m` or an indefinite lease skip `POST /api/generate` completely so Magpie never overwrites a caller's 30-minute or indefinite lease with `10m`; if chat traffic itself causes Ollama to reset a previously longer or indefinite lease downward, `recordShortenedLeaseIfObserved()` emits a single warning (`onWarning` and `snapshot.warnings`) on `complete` (or on a failed active-chat `request` check).

### 4.4 Parent launch runs preflight once before spawning pi while keeping help and invalid flags network-free

To finish the parent half of this strand, `birds/magpie/src/main.ts` wires `isolation.checkModel` to `checkMagpieModel(fetch, checkModelDependencies)`, injecting `Date.now`, `() => process.availableMemory()`, `Output.progress`, and `Output.warning`. `checkMagpieModel()` constructs a fresh direct dispatcher, runs `ensureReady({ phase: "launch" })`, translates `{ ok: true }` to `{ available: true }` (or returns the actionable `OllamaFailure`), and closes the dispatcher in `finally`. Because `@avandar/aiviary-core`'s `runBird()` evaluates `--help`, `--version`, `--pi-help`, forbidden isolation flags, and locked-model flags before invoking `checkModel()`, all help and flag-rejection paths remain completely network-free.

## 5. Serialized child session coordination keeps the local model resident across idle intervals and overlapping streams

Building on the stateless readiness policy in §4, this strand explains how `birds/magpie/src/runtime/session/` coordinates ongoing child-process readiness checks, idle lease<sup>G6</sup> renewals, failure latching<sup>G3</sup>, and footer status publication once `pi` 1.8.0 spawns. The parent process makes no further HTTP requests after launch.

### 5.1 One process-scoped owner keeps the first runtime failure locked across session reloads and switches

Because `pi` 1.8.0's `jiti` loader reloads extensions with `moduleCache: false`, module-level variables reset on `/reload`, `/new`, `/resume`, or `/fork`. `getProcessSessionOwner()` stores a single `SessionOwner` instance on `globalThis[Symbol.for("avandar.magpie.runtime.v1")]`. It holds only two pieces of state: the current `ChildSession`'s object identity (with an `onSuperseded` callback that silently disposes the outgoing session when a new session calls `owner.claim()`) and the first failure latch<sup>G3</sup> (`firstFailure`). Once `owner.latchFailure()` records a fault, subsequent calls return `{ latchedNow: false, failure: firstFailure }` without overwriting the original cause, and every newly created `ChildSession` immediately aborts its own `AbortController` and publishes `"blocked"` in the footer. No failure state is written to disk, so fixing Ollama and launching a new Magpie process starts cleanly.

```mermaid
stateDiagram-v2
  [*] --> BlockedInit: createSession()
  BlockedInit --> Waiting: start() queued
  Waiting --> Ready: check<br/>ok
  Ready --> Waiting: beforeAttempt()
  BlockedInit --> Latched: first failure
  Waiting --> Latched: check or lock fault
  Ready --> Latched: runtime fault
  BlockedInit --> Disposed: dispose() / claim()
  Ready --> Disposed: dispose() / claim()
  Latched --> Disposed: dispose() / claim()
  Disposed --> [*]
```

> _Every new child session starts in `BlockedInit` until `start()` proves local residency<sup>G11</sup>; once any fault enters `Latched`, the process-wide `SessionOwner` keeps all future sessions in that child process blocked until exit. Passing 2-minute idle heartbeats and `complete()` checks keep the session in `Ready`, and calling `dispose()` or `owner.claim()` from any state transitions immediately to `Disposed`._

### 5.2 A single sequential queue serializes lease checks while letting canceled callers settle immediately

To prevent concurrent idle heartbeats, pre-request checks, and post-chat renewals from racing on Ollama's `/api/ps` and `/api/generate` endpoints, `createSession()` chains every `start`, `idle`, `request`, and `complete` check onto one FIFO promise queue (`runtime.tail`) via `scheduleOnTail()` in `sessionLifecycleHelpers.ts`. Calling `start()`, `beforeAttempt()`, or `complete()` combines `runtime.controller.signal` with the caller's optional `AbortSignal` (`combineSignals()`) and races the queued promise against that combined signal (`_raceQueuedWithSignal()` in `sessionQueueHelpers.ts`). If the caller aborts while waiting behind an earlier check, the caller settles immediately and runs `onEarlyAbort()` (releasing pending waiter counts and re-syncing the idle timer) without breaking the queue for later operations.

When the session is ready, unlatched, has zero pending operations, zero active reservations, and zero deferred completions, `syncIdleTimer()` arms exactly one unreferenced 2-minute timer (`SESSION_IDLE_HEARTBEAT_MS = 120_000`, calling `handle.unref?.()` so the timer never keeps a finished Node process alive). Any `start()`, `reserveAttempt()`, `beforeAttempt()`, or `complete()` call clears the idle timer immediately so Magpie never sends a heartbeat during generation.

### 5.3 Separate turn-preparation holds and active-stream reservations defer lease renewal until overlapping streams drain

An extension hook (`before_provider_request`) must stop the idle heartbeat as soon as a turn begins preparing, before the OpenAI SDK issues the physical `fetch` call. At the same time, an overlapping auxiliary call<sup>G1</sup> (such as a compaction summary) may run concurrently with a primary turn<sup>G10</sup>. If a preparation hold<sup>G9</sup> were counted as an active physical stream, a solo auxiliary call arriving while a primary turn was still preparing would falsely suppress renewal; conversely, if overlapping physical streams sent `POST /api/generate` concurrently with an active chat completion, renewal could collide with Ollama's active generation.

`SessionRuntime` separates these two reservations explicitly:

- **Preparation hold<sup>G9</sup> (`logicalHoldToken`):** set synchronously by `reserveAttempt()` during `before_provider_request` to suppress idle heartbeats (`isGenerationReserved()` checks it) without blocking solo `allowRenew` checks (`hasOtherActiveStream()` inspects only `activeReservations`).
- **Active-stream reservations (`activeReservations`):** a `Set<SessionReservationToken>` holding one token per physically admitted stream (`defaultGenerationToken` for the primary turn<sup>G10</sup>, or an explicit per-stream object token `{}` passed by `chatTransport` for each auxiliary stream<sup>G1</sup>).

When a stream calls `session.complete()` while another physical stream is still in `activeReservations`, `getAllowRenew()` returns `false`. If `ensureReady({ phase: "complete", allowRenew: false })` succeeds with `needsRenewal: true` (lease<sup>G6</sup> valid `>= 2 m` but `< 10 m`), `_completeAfterDeferredRenewal()` in `birds/magpie/src/runtime/session/runSessionComplete.ts` releases the finishing stream's own token and checks whether sibling streams have already drained:

**File: `birds/magpie/src/runtime/session/runSessionComplete.ts`**

```typescript {9-20}
function _completeAfterDeferredRenewal(
  options: Readonly<CompleteWithDeferredRenewalOptions>,
): Promise<PhaseCheckResolution> | PhaseCheckResolution {
  const { runtime, resident, completingToken } = options;
  runtime.pendingLongerLeaseBaseline = undefined;
  runtime.lastResident = resident;
  runtime.needsDeferredComplete = true;
  settleReservationToken({ runtime, token: completingToken });
  if (runtime.activeReservations.size > 0) {
    return {
      kind: "deferred",
      waiterPromise: _parkRenewalWaiter({
        runtime,
        callerSignal: options.callerSignal,
        verifiedInput: options.verifiedInput,
        logicalHoldToClear: options.logicalHoldToClear,
      }),
    };
  }
  return _runImmediateFinalRenewal(options);
}
```

If another stream is still open (`activeReservations.size > 0`), the finishing caller parks in `pendingRenewalWaiters` (with its own abort listener and `verifiedInput`). When the final active stream finishes or cancels and `activeReservations.size` reaches `0`, either the completing stream's own renewing check or `syncIdleTimer()` -> `_scheduleDeferredComplete()` runs one renewing `complete` check with `allowRenew: true` and settles every parked waiter together (`settleRenewalWaitersSuccess()` or `_settleRenewalWaitersFailure()`). If an earlier stream's `request` check observed a shortened longer or indefinite lease<sup>G6</sup> before warning, `recordRequestResident()` preserves `pendingLongerLeaseBaseline` so the subsequent `complete` check still emits the shortened-lease warning once.

`buildStatus()` in `birds/magpie/src/runtime/session/buildStatus.ts` formats the footer string from `selectSessionHealth()` (`blocked` if latched<sup>G3</sup> or not yet ready, `waiting` if `activeWaiters > 0`, else `ready`), `lastVerifiedInput`, `lastResident.contextLength`, and `lastResident.size` in GiB (for example, `ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB`).

## 6. A guarded fetch wrapper enforces endpoint rules and separates primary turns from auxiliary calls

With the child session coordinator from §5 in place, this strand explains how `birds/magpie/src/runtime/chatTransport/` intercepts physical OpenAI SDK chat requests on `globalThis.fetch`. Even with a verified model lock and lease<sup>G6</sup> coordinator, the SDK inside `pi` issues chat completions directly through `globalThis.fetch` and retries thrown network errors automatically, so Magpie must gate bytes at the transport boundary.

### 6.1 Non-stacking `globalThis.fetch` interception snapshots headers and bodies synchronously before any await

`installChatTransport()` in `birds/magpie/src/runtime/chatTransport/chatTransport.ts` tags its wrapper with `Symbol.for("avandar.magpie.chatTransport.record.v1")`. Re-installing after a session switch or reload unwraps `priorRecord.baseFetch` and marks the old wrapper superseded rather than nesting wrappers. Non-provider URLs pass directly through to `baseFetch`, while any URL matching `/chat/completions`, loopback `:11434` (`/v1/*` or `/api/chat`), or a drifted `ctx.model.baseUrl` enters the guard.

Immediately on entry, `captureAdmissionHeader()` snapshots the raw URL, uppercase HTTP method, `RequestInit` options, caller `AbortSignal`, headers, and body source (`Uint8Array` copy, `Blob`, or `request.clone()`) synchronously before any `await`, so caller mutation after `fetch()` starts cannot alter what Magpie validates versus what it forwards. During header capture, it reads and deletes `x-magpie-turn-correlation` so the internal nonce never reaches the wire. `validateProviderRequest()` then enforces exact equality to `http://127.0.0.1:11434/v1/chat/completions` (no credentials, query string, fragment, alternate host, or non-POST method), active `checkModel().ok`, valid UTF-8 JSON containing a `messages` array, and `body.model === "inkling-2-mini-128k"`.

Every forwarded request attaches Magpie's private direct Undici dispatcher and `redirect: "manual"`. Any HTTP 3xx response, `response.redirected`, `opaqueredirect`, or redirect throw triggers a `chat-redirect-denied` failure latch<sup>G3</sup> and cancels the response body before the SDK sees it. Whenever Magpie blocks a request due to a failure latch or policy violation, `createTerminalBlockResponse()` returns a synthetic HTTP `403` JSON error with header `x-should-retry: false`; when an active prepared run cancels cleanly without latching, `createRunAbortedResponse()` returns HTTP `499` with `x-should-retry: false`. Returning non-retryable HTTP responses prevents the OpenAI SDK from retrying blocked or canceled turns while keeping ordinary upstream 5xx or socket errors unlatched and retryable.

### 6.2 How `createTurnCorrelator()` separates primary turns, retries, auxiliary calls, and ambiguous overlaps

Because `before_provider_headers` fires for both primary turns<sup>G10</sup> and standalone auxiliary calls<sup>G1</sup> (such as compaction summarization or extension helpers), the transport cannot assume every `POST /v1/chat/completions` belongs to the active turn's input-integrity accounting. `createTurnCorrelator()` in `birds/magpie/src/runtime/chatTransport/createTurnCorrelator.ts` pairs per-request UUID nonces issued in `before_provider_headers` with SHA-256 digests of compact `{ messages, tools }` JSON (`hashChatPayload.ts`).

```mermaid
%%{init: {'themeVariables': {'fontSize': '18px'}, 'flowchart': {'wrappingWidth': 340}}}%%
flowchart TD
  H["before_provider_headers fires<br/>issues UUID in x-magpie-turn-correlation"]
  H1{"ctx.isIdle() true<br/>or preparedTurn active?"}
  H2["recordAuxiliaryHeaderToken<br/>stored in auxiliaryHeaderTokens (FIFO 128)"]
  H3["recordHeaderToken<br/>appended to pendingHeaderTokens"]
  P["before_provider_request fires<br/>beginPreparedTurn(payloadHash)"]
  P1{"Exactly 1 pending token<br/>and no overflow?"}
  P2["headerToken = pending[0]<br/>unambiguous primary owner"]
  P3["headerToken = undefined<br/>records ambiguous tokens/message"]
  H --> H1
  H1 -->|"yes"| H2
  H1 -->|"no"| H3 --> P --> P1
  P1 -->|"yes"| P2
  P1 -->|"no (0, >1, overflow)"| P3
```

> _Part 1 (preparation): a primary turn<sup>G10</sup> claims a `headerToken` only when `pendingHeaderTokens` holds exactly one non-overflowed nonce issued while the session was active; any nonce issued while idle or after a turn is already prepared routes straight to `auxiliaryHeaderTokens`._

```mermaid
%%{init: {'themeVariables': {'fontSize': '18px'}, 'flowchart': {'wrappingWidth': 340}}}%%
flowchart TD
  F["onGuardedFetch calls correlate(token, payloadHash)"]
  F1{"Is preparedTurn active?"}
  F2["kind: auxiliary<br/>retires matching pending token"]
  F3{"Token in<br/>auxiliaryHeaderTokens?"}
  F4{"Token present?"}
  F5{"Matches headerToken, 0 in-flight,<br/>no 2xx yet, retry hash matches?"}
  F6["kind: primary<br/>tracks 2xx in onAttemptSettled"]
  F7["kind: reject-ambiguous<br/>latches ambiguity (HTTP 403)"]
  F8{"preparedTurn.headerToken<br/>is defined?"}
  F --> F1
  F1 -->|"no"| F2
  F1 -->|"yes"| F3
  F3 -->|"yes"| F2
  F3 -->|"no"| F4
  F4 -->|"yes"| F5
  F5 -->|"yes"| F6
  F5 -->|"no"| F7
  F4 -->|"no (headerless)"| F8
  F8 -->|"yes"| F2
  F8 -->|"no"| F7
```

> _Part 2 (physical fetch): when a primary turn<sup>G10</sup> holds one unambiguous nonce, headerless or auxiliary-tagged overlapping calls stay isolated as `auxiliary` without corrupting primary accounting; when pending headers were ambiguous, duplicated, or stripped without a primary nonce, the correlator fails closed (`reject-ambiguous`) so an unattributed request cannot satisfy primary verification._

**Worked correlation trace:**

1. **Normal primary turn<sup>G10</sup> and SDK retry:** `before_provider_headers` issues nonce `u1` into `pendingHeaderTokens`. `before_provider_request` calls `beginPreparedTurn(hashA)`, claiming `headerToken = u1` and `estimatedPayloadHash = hashA`. Physical attempt 1 arrives with `(u1, hashA)`: `_correlateTaggedAttempt()` sees `u1 === headerToken`, `inFlightPrimaryCount === 0`, and `hasCompletedPrimaryResponse === false`, returning `kind: "primary", shouldRecomputeEstimate: false`. Ollama returns HTTP 503, so `onAttemptSettled(false)` decrements `inFlightPrimaryCount` to `0` while keeping `hasCompletedPrimaryResponse = false` and `admittedPayloadHash = hashA`. SDK attempt 2 retries with `(u1, hashA)`: `_findTaggedPrimaryConflict()` confirms `admittedPayloadHash === hashA` and admits it as `primary`. Attempt 2 returns HTTP 200, setting `hasCompletedPrimaryResponse = true`.
2. **Overlapping auxiliary call<sup>G1</sup> during a primary turn<sup>G10</sup>:** While `preparedTurn` (`u1`) is active, compaction fires `before_provider_headers`, issuing `u2`. Because `preparedTurn !== undefined`, `_recordIssuedHeaderToken()` puts `u2` straight into `auxiliaryHeaderTokens`. When the compaction `fetch` arrives with `(u2, hashCompaction)`, `auxiliaryHeaderTokens.has(u2)` returns `kind: "auxiliary"`, routing it to an independent reservation handle without touching primary `InputAccounting`.
3. **Ambiguous double-pending-header overlap:** Two requests fire `before_provider_headers` (`u3`, `u4`) before `before_provider_request` runs. `_claimPendingPrimaryTokens()` drains both into `ambiguousHeaderTokens`, leaves `headerToken = undefined`, and sets `ambiguityMessage = MULTIPLE_PENDING_HEADERS_MESSAGE`. `providerHookHelpers.ts` immediately latches `chat-correlation-ambiguous` during `before_provider_request` (and any racing physical fetch with `u3`, `u4`, or no header also gets `reject-ambiguous` and HTTP 403).

### 6.3 Auxiliary 2xx streams complete lease verification before forwarding SSE `[DONE]`

Normal primary turns<sup>G10</sup> run post-chat `session.complete()` inside `message_end`. Auxiliary calls<sup>G1</sup> (such as compaction summaries) do not produce an assistant `message_end` turn, yet they still interact with Ollama and can reset its lease<sup>G6</sup> expiry. `wrapAuxiliaryResponse()` in `birds/magpie/src/runtime/chatTransport/wrapAuxiliaryResponse.ts` releases non-2xx auxiliary reservations immediately via `cancelAttempt`, settles null-body 2xx responses synchronously via `completeAuxiliaryReservation()`, and wraps streamed 2xx responses in `createAuxiliaryPassthroughStream()` (`highWaterMark: 0`).

To prevent the downstream consumer from acting on a streamed auxiliary answer before lease<sup>G6</sup> proof succeeds, `createAuxiliaryPassthroughStream()` feeds each chunk through `createSseDoneTracker()` (`sseDoneTrackerHelpers.ts`). The tracker scans SSE lines across arbitrary chunk splits and `\r\n` / `\r` / `\n` line endings using a 16-character line cap (`MAX_SSE_DONE_LINE_LENGTH = 16`), detecting a standalone `data: [DONE]` event followed by a blank line in O(1) memory without buffering prompt or completion text. When `[DONE]` arrives, `_completeBeforeSseDone()` awaits `session.complete({ reservationToken })` before enqueuing the `[DONE]` chunk to the consumer; if post-chat verification fails, the stream errors and cancels the upstream reader instead of delivering `[DONE]`.

### 6.4 Session reloads and switches retain a fail-closed fetch gate until a new session binds

When `pi` runs `/reload`, `/new`, `/resume`, or `/fork`, the old extension receives `session_shutdown` before the new extension binds. If the replacement fails to bind or throws during reload, uninstalling the `fetch` wrapper during shutdown would leave the running child process with an unguarded `globalThis.fetch`. `_createTransportCleanup()` therefore checks `disposeOptions?.keepGate === true` (set for every shutdown reason except `"quit"`): instead of restoring `baseFetch`, it installs a detached admission gate<sup>G2</sup> via `_installDetachedGateOnFetch()`, which intercepts every provider URL and returns terminal HTTP `403` after invoking `onGateBlocked()` (triggering a `session-replacement-failed` failure latch<sup>G3</sup> if unlatched and reporting one diagnostic per `SessionOwner`). Only final `quit` (or explicit `handle.dispose()`) restores `baseFetch`.

## 7. Pre-tool input verification blocks unreliable assistant replies and keeps session confinement across reloads

This strand connects `pi`'s provider, message, tool, and session lifecycle hooks (`birds/magpie/src/runtime/bindSession/`) to per-request token reconciliation (`birds/magpie/src/runtime/inputIntegrity/`). It answers how Magpie detects truncated or unverified prompts before any tool call runs and how it keeps session confinement closed if a reload fails.

### 7.1 Per-request accounting compares estimated prompt tokens against raw stream and cache-reconstructed provider usage

`birds/magpie/src/runtime/inputIntegrity/` never touches the network or retains prompt text. `estimateInput(payload)` validates `{ messages, tools? }`, serializes compact `JSON.stringify({ messages, tools })`, counts Unicode code points with `codePointAt()` (preventing astral characters from inflating UTF-16 counts), and returns `Math.ceil(codePointCount / 4)`.

`createAccounting()` tracks one prepared request at a time with `begin(payload)`, `resetAttempt()`, `observe(data)`, `finish(usage)`, and `clear()`. During streaming, `nextRawStreamState()` ignores chunks with absent or `null` `usage`, tracks the last valid top-level `usage.prompt_tokens`, and transitions permanently to `malformed` or `contradictory` for that attempt if a chunk is non-object, has malformed `usage`, reports choice-level `choices[*].usage` without top-level `usage`, or disagrees between top-level and choice-level `prompt_tokens`.

Because `pi` subtracts cached prompt tokens from `usage.input`, `reconcileInputCounts()` reconstructs the server's total input as `reported = usage.input + usage.cacheRead + usage.cacheWrite` (checking safe-integer overflow and requiring `reported > 0` and `raw === reported`). It then computes the input shortfall<sup>G5</sup> `shortfall = estimate - reported` and `threshold = Math.max(2048, Math.ceil(estimate * 0.3))`:

**File: `birds/magpie/src/runtime/inputIntegrity/inputIntegrityHelpers.ts`**

```typescript {5-6,18-28}
function _reconcileValidatedCounts(
  options: Readonly<ReconcileCountsOptions>,
): InputIntegrityResult {
  const { estimate, threshold, raw, reported } = options;
  const shortfall = estimate - reported;
  if (!Number.isSafeInteger(reported) || reported <= 0 || raw !== reported) {
    return buildUnverifiedResult({
      estimate,
      raw,
      reported,
      threshold,
      reason:
        reported <= 0
          ? "Provider reported zero input tokens."
          : "Raw stream prompt_tokens does not match reconstructed provider usage.",
    });
  }
  if (shortfall >= threshold) {
    return {
      kind: "possible input truncation",
      estimate,
      raw,
      reported,
      shortfall,
      threshold,
      reason: `Provider input shortfall (${shortfall}) reached truncation threshold (${threshold}).`,
    };
  }
  return {
    kind: "verified",
    estimate,
    raw,
    reported,
    shortfall,
    threshold,
  };
}
```

**Worked examples:**

- **Threshold boundary (`estimate = 10,000`):** `threshold = max(2048, ceil(3000)) = 3000`. If `raw = 7000` and `reported = 7000`, `shortfall = 3000 >= 3000`, returning `kind: "possible input truncation"`. At `raw = 7001` and `reported = 7001`, `shortfall = 2999 < 3000`, returning `kind: "verified"`.
- **Small prompt floor (`estimate = 2,057`, live Ollama Turn 1):** `ceil(0.30 * 2057) = 618`, so the `2048` floor applies (`threshold = 2048`). Ollama reported `raw = 2503` with `input = 4, cacheRead = 2499, cacheWrite = 0`. Reconstructing `4 + 2499 + 0 = 2503 === raw` yields `shortfall = -446` (margin `+2494` tokens); without adding `cacheRead` back, `input = 4` alone would falsely trigger truncation (`2057 - 4 = 2053 >= 2048`).
- **Large cached code turn (`estimate = 14,174`, live Ollama Turn 5):** `threshold = 4253`. Ollama reported `raw = 17,469` (`input = 1085, cacheRead = 16,384, cacheWrite = 0`), reconciling `17,469 === raw` with `shortfall = -3295` (margin `+7548`).

### 7.2 `bindSession()` replaces unreliable assistant replies at `message_end` before persistence or tool execution

A `turn_end` check runs too late because `pi` executes tool calls before emitting `turn_end`. Instead, `registerSessionHooks()` wires Magpie into every stage of a turn: `before_provider_headers` (issues correlation nonce), `before_provider_request` (verifies lock/session, starts accounting, captures `ctx.signal`, calls `reserveAttempt()`, starts turn correlation, returns `undefined` to leave payload intact), `after_provider_response` (calls `accounting.resetAttempt()` before chunks arrive so retries never inherit stale raw usage), `provider_stream_event` (checks `provider`/`api`/`model` and optional wire `chunk.model` via `isTargetName()`, latching `wire-model-mismatch` on contradictions, then calls `accounting.observe()`), `message_end` (full verification and replacement), `tool_call` (independent last-resort `{ block: true, reason }` gate), `session_compact` / `session_compact_failed` / `session_tree` (clears pending accounting and unused pending headers), and `agent_settled` (releases dangling reservations and sets one-shot exit code).

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Prepared: before_provider_request (estimate, reserve, nonce)
  Prepared --> Streaming: 2xx primary response (resets raw)
  Streaming --> Streaming: provider_stream_event (model + usage)
  Streaming --> VerifyEnd: assistant message_end
  VerifyEnd --> AbortedClean: run<br/>aborted
  VerifyEnd --> OrdinaryError: error or<br/>aborted
  VerifyEnd --> BlockedLatch: fault or<br/>truncation
  VerifyEnd --> Accepted: verified +<br/>complete ok
  AbortedClean --> Idle: cancelAttempt,<br/>clear state
  OrdinaryError --> Idle: cancelAttempt,<br/>keep unlatched
  Accepted --> Idle: update footer,<br/>note length stop
  BlockedLatch --> [*]: latch owner,<br/>empty error reply
```

> _Run cancellation (`AbortedClean`) is checked after identity and wire-model verification and before input-integrity reconciliation, so aborting a stream between a finish frame and its trailing usage frame does not falsely trigger an `input-unverified` failure latch<sup>G3</sup>._

Inside `onMessageEnd()` (`birds/magpie/src/runtime/bindSession/onMessageEnd.ts`), a verified failure latches<sup>G3</sup> the process `SessionOwner`, aborts the active context, emits one sanitized `Output.error` diagnostic listing only numeric counts (`estimate`, `raw`, `reconstructed`, `active window`, `shortfall`, `threshold`) without prompt text, and returns `{ message: { ...message, role: "assistant", content: [], stopReason: "error", errorMessage: "Magpie blocked this unreliable response. Relaunch after correction." } }`. Pinned `pi` 1.8.0 applies that replacement in place before writing session JSONL or invoking any `tool_call`, so a suspect response requesting a file write leaves the target file untouched.

Three non-latching outcomes are deliberately preserved distinct from runtime failure latches<sup>G3</sup>:

- **Ordinary transport errors and cancellations:** unlatched `stopReason: "error"` and `"aborted"` assistant messages release the attempt via `session.cancelAttempt()`, leave the session healthy for retries or follow-up prompts, and record `lastOrdinaryOutcome` so `agent_settled` marks unrecovered one-shot mode<sup>G8</sup> runs nonzero (`process.exitCode = 1`) while exiting `0` if a retry succeeds.
- **Run-signal abort during `message_end` or delayed renewal:** checked before accounting reconciliation and during `completeSessionVerification()` (`ctx.signal` passed to `session.complete()`), returning an empty `stopReason: "aborted"` replacement without latching so interrupted streams never execute tools or wedge the session.
- **Verified output truncation (`stopReason: "length"`):** input integrity is verified normally and the session stays unlatched; `hasTerminalLengthStop` clears if a later turn finishes cleanly, or reports `OUTPUT_TRUNCATION_MESSAGE` on stderr and sets `process.exitCode = 1` at `agent_settled` if a one-shot mode<sup>G8</sup> run terminates truncated.

### 7.3 A detached `SessionManager` gate blocks foreign session opens and imports when reload fails

`onSessionBeforeSwitch()` continues enforcing `assertBirdSession()` (including `PI_PACKAGE_DIR` collision checks and the `reason === "new"` exception) without disposing the active session when a foreign switch is canceled. However, if an extension reload fails after `session_shutdown`, `session_before_switch` is no longer registered, and `AgentSessionRuntime.importFromJsonl()` could otherwise read `getSessionDir()` and copy a foreign file into Magpie's persisted sessions directory.

`attachSessionManagerGate()` in `birds/magpie/src/runtime/bindSession/sessionManagerGateHelpers.ts` installs non-stacking wrappers tagged with `Symbol.for("avandar.magpie.sessionManagerGate.v1")` on seven static `SessionManager` methods (`open`, `create`, `continueRecent`, `forkFrom`, `inMemory`, `list`, `listAll`) and five prototype methods (`setSessionFile`, `getSessionDir`, `getCustomSessionDir`, `newSession`, `createBranchedSession`). While an active session owns `owner` (`owner.getCurrent() !== undefined`), every method passes straight through; while detached (`owner.getCurrent() === undefined`), every gated method throws `record.onBlocked()`, stopping foreign opens and `importFromJsonl()` before `mkdirSync` or `copyFileSync`. A single-use grace carve-out (`updateInMemoryForkGrace()`) permits only a healthy non-persisted in-memory `fork` immediately after `session_shutdown("fork")` to complete `newSession()` / `createBranchedSession()` (and internal `getSessionDir()` during that call) before re-closing.

If `bindSession()` throws partway through setup, `_rollbackPartialBind()` disposes the partial session in `"replacement"` mode, closes any created dispatcher, and calls `retainProcessAdmissionGate()` so the child process keeps a closed `fetch` detached gate<sup>G2</sup> and emits at most one deduplicated diagnostic (`REPORTED_FAILURE_OWNERS` WeakSet).

## 8. Real-CLI tests, D20 fake compatibility, and live Ollama calibration verify enforcement without altering M2 baselines

This strand covers how M3 is verified against the real pinned `@earendil-works/pi-coding-agent` 1.8.0 bundle and local Ollama `0.40.21` while leaving M2's frozen baselines untouched.

### 8.1 Controlled real-CLI harness isolates loopback `11434` and memory readings without mocking runtime code

The real-CLI integration suites under `birds/magpie/src/runtime/__tests__/` (`cliPreflight*.integration.test.ts`, `cliLock*.integration.test.ts`, `cliIntegrity*.integration.test.ts`) spawn `birds/magpie/src/main.ts` as an actual child process using a temporary Node preload (`cliFixturePreloadHelpers.ts`) that remaps only `127.0.0.1:11434` TCP connections to an ephemeral fake Ollama server, allows an independent redirect-sink server (verified reachable by a positive control before asserting zero sink hits), blocks all other outbound connections, and injects controlled `process.availableMemory()` values. None of Magpie's runtime modules, extension hooks, `fetch` redirect logic, or `pi` 1.8.0 internals are mocked. Interactive RPC tests share a POSIX process-group driver (`startRpcDriver.ts`) that drives `prompt`, `abort`, `compact`, `steer`, `follow_up`, and `reload` scenarios cleanly.

### 8.2 Shared launch-probe fake supports M3 endpoints while keeping M2 baselines unchanged

`scripts/magpie-eval/launchProbe/fakeOllama.ts` is the only TypeScript source file touched outside `birds/magpie`. Permitted under roadmap decision D20 (which allows updating only test fakes required by evolving Magpie), it extends its ephemeral loopback fake so `launchProbe` remains compatible with M3 Magpie while keeping `birds/magpie-legacy`, `bare-pi`, sealed manifests, and wire goldens<sup>G12</sup> identical:

- Preserves `modelAvailable: false`, captured request logs, reply text, and fixed legacy chat usage (`prompt_tokens: 10, completion_tokens: 2, total_tokens: 12`) until a client calls `POST /api/show`.
- Enriches `GET /api/tags` with the observed installed byte count (`20,188,097,699`) and pinned SHA-256 digest, serves the observed Ollama `0.40.21` `POST /api/show` payload, serves a healthy synthetic 30-minute `GET /api/ps` resident<sup>G11</sup> (`22 GiB`, `131072` context, `mlx`), and handles exact finite `POST /api/generate` (`keep_alive: "10m"`) loads by refreshing per-server expiry.
- Once `state.hasSeenCurrentShow` is true, derives `prompt_tokens` from compact `{ messages, tools }` code points divided by 4 so current Magpie's input-integrity reconciliation passes naturally in `launchProbe`.

### 8.3 Supervised live verification on Ollama `0.40.21` confirmed cold load, idle pinning, cache splits, and non-interference

As recorded in `docs/magpie-runtime.md`, supervised live runs against local Ollama `0.40.21` (Node `v24.19.0`, revision `e63bc041c3e19180a0e9a31ca52b2b57607503c7`) verified:

- **Network-free flags:** `--help`, `--version`, `--pi-help`, and `--model other` left `/api/ps` empty.
- **Cold load and >5m idle lease<sup>G6</sup>:** From empty `/api/ps` and `41,587,769,344` bytes available memory (`38.73 GiB` vs `32.00 GiB` required), Magpie ran the exact `tags -> show -> ps -> ps -> generate (5,710 ms) -> ps` sequence (`22,117,539,568` bytes, 100% GPU, `131072` context), refreshed the finite `10m` lease on 2-minute ticks across 320 seconds idle, completed a post-idle `read` tool turn without reload, and stopped renewing immediately on exit (monotonically decaying by `130.04 s` over `130.03 s` post-exit with zero unloads).
- **Multi-turn cache calibration:** Across 9 turns (short prose, 800-line TypeScript `read`, arithmetic, canary `read`, repeated prefix), `raw === input + cacheRead + cacheWrite` held on every turn with safety margins from `+2,472` to `+7,921` tokens and zero false stops, proving cache-read reconstruction on both `2,499`-token and `16,384`-token cached prefixes. Because Ollama `0.40.21` omitted `cache_write_tokens` (`cacheWrite = 0`), nonzero `cacheWrite` splits (`5001 / 1500 / 500 = 7001`) and gross-shortfall<sup>G5</sup> blocking of `write` tool calls are verified in `cliIntegrity*.integration.test.ts`.

## 9. Interface changes

Magpie is a terminal CLI agent harness with no browser web UI to capture, so the user-visible changes appear in the terminal footer status entry, stderr diagnostics, and process exit codes.

```text
Footer status entry (ctx.ui.setStatus key: "magpie-runtime")
------------------------------------------------------------
Startup blocked:   blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB
Checking lease:    waiting · ollama/inkling-2-mini-128k · ?/? · ? GiB
Verified warm:     ready · ollama/inkling-2-mini-128k · ?/131072 · 20.6 GiB
After tool turn:   ready · ollama/inkling-2-mini-128k · 2585/131072 · 21.6 GiB
Latched failure:   blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB

Stderr diagnostics (stdout remains valid text, JSON, or RPC)
------------------------------------------------------------
Preload progress:  Output.progress -> "Loading inkling-2-mini-128k into Ollama..."
Lease warning:     Output.warning  -> "Chat shortened a previously longer lease for inkling-2-mini-128k."
Runtime failure:   Output.error    -> sanitized message + observed/required counts + concrete fix
                                      (ollama serve / ollama ps / ollama show / Modelfile / relaunch)
```

| Execution mode                                | On latched failure                                                                                                   | On unrecovered ordinary error/abort                                | On final verified `stopReason: "length"`                                                            |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `print` / `json` (one-shot mode<sup>G8</sup>) | Emits one `Output.error` on stderr, aborts run, sets `process.exitCode = 1` (never calls `process.exit()`)           | Sets `process.exitCode = 1` at `agent_settled`                     | Emits incomplete-output `Output.error` on stderr and sets `process.exitCode = 1` at `agent_settled` |
| `tui` / `rpc` (interactive)                   | Emits one `Output.error` on stderr, updates footer to `blocked`, aborts run, keeps session process alive and blocked | Keeps session alive and unlatched for retries or follow-up prompts | Keeps session alive and unlatched so the user can ask Magpie to continue                            |

## 10. Decisions

- **Keep all M3 single-model runtime code inside `birds/magpie` rather than adding Ollama readiness or hooks to `@avandar/aiviary-core`.** Rejected placing runtime policy in `packages/core` because M2 sealed the shared core runtime tree for `bare-pi` and `magpie-legacy` baseline verification and other birds (`crow`, `pigeon`) do not share Magpie's single-model Ollama contract. Reversal evidence: a second bird adopts identical Ollama residency<sup>G11</sup> and input-integrity rules and M2 baseline manifests are intentionally updated.
- **Attach a private `Dispatcher1Wrapper(new Agent())` per Ollama client and child runtime rather than mutating Node's global dispatcher or relying on ambient `fetch`.** Rejected `setGlobalDispatcher()` (pollutes unrelated HTTP calls and test suites) and rejected ambient `fetch` (inherits proxy environment variables and diverges between Node 24's bundled Undici v7 and workspace Undici v8). Reversal evidence: Node exposes a native per-request direct-socket option on `fetch` without Undici version shims.
- **Require two empty `/api/ps` reads and `max(24 GiB, installed) + 8 GiB` available memory before cold load, and fail closed (`unsafe-mixed-renewal`) rather than renewing beside foreign residents<sup>G4</sup>.** Rejected auto-evicting or calling `POST /api/generate` alongside foreign residents because Ollama has no atomic renew-without-eviction endpoint and loading into tight memory risks OOM or silent CPU offload. Reversal evidence: Ollama introduces a non-evicting lease<sup>G6</sup>-renewal API with guaranteed VRAM isolation.
- **Correlate primary turns<sup>G10</sup>, retries, and auxiliary calls<sup>G1</sup> using a stripped internal `x-magpie-turn-correlation` header plus compact `{ messages, tools }` SHA-256 instead of payload matching alone or a single-flight chat mutex.** Rejected payload-only correlation (cannot distinguish duplicate concurrent requests or isolate headerless callers) and rejected blocking concurrent auxiliary calls (breaks compaction/summary hooks during turns). Reversal evidence: `pi` adds a first-class correlation identifier spanning `before_provider_request`, transport `fetch`, and `message_end`.
- **Return non-retryable synthetic HTTP `403` / `499` responses (`x-should-retry: false`) from `chatTransport` and replace unreliable assistant replies in place at `message_end` rather than throwing from hooks or waiting for `turn_end`.** Rejected throwing from `fetch` (triggers OpenAI SDK retries) and rejected `turn_end` checks (execute only after tool calls have already run and written files). Reversal evidence: `pi` provides a synchronous pre-tool abort hook that suppresses SDK retries and message persistence directly.
- **Keep detached fail-closed `globalThis.fetch` and `SessionManager` confinement gates active across extension replacement (`reload`, `new`, `resume`, `fork`) and remove them only on `quit`.** Rejected removing gates on every `session_shutdown` because a failed extension reload leaves the child process running with no hooks registered, allowing unguarded sends or `importFromJsonl()` copies of foreign sessions into Magpie's directory. Reversal evidence: `pi` terminates the child process atomically whenever an extension reload fails.
- **Persist the child failure latch<sup>G3</sup> in process memory under `Symbol.for("avandar.magpie.runtime.v1")` with no durable lease<sup>G6</sup> or latch files on disk.** Rejected module-scoped state (cleared by `jiti` `moduleCache: false` reloads) and rejected on-disk lock/latch files (require manual cleanup after crashes or Ollama restarts, whereas Magpie's finite `10m` leases expire naturally). Reversal evidence: `pi` spawns a fresh OS process on every `/reload` and `/new`.

## 11. Deliberately not handled

- **Automatic model pulls, downloads, unloads, or server restarts:** Magpie never pulls tags, creates Modelfiles automatically, unloads foreign models, or sends `keep_alive: 0` / stop requests; diagnostics give copyable `ollama` commands for the operator instead.
- **Multi-model routing, provider selectors, or user-configurable runtime settings:** Model identity, digest, context window, deadlines, and memory thresholds stay fixed in `prescription.ts` and `readiness.constants.ts` with no new CLI flags or config files.
- **Changes to `@avandar/aiviary-core`, `birds/magpie-legacy`, `evals/magpie`, or VCC compaction policy:** M2 baselines, wire goldens<sup>G12</sup>, and compaction behavior remain sealed and unmodified.
- **Guaranteeing memory headroom for arbitrarily long conversations:** The `max(24 GiB, installed) + 8 GiB` floor guards cold-load admission against observed footprint plus workspace headroom; it does not predict dynamic OS memory pressure from unrelated processes hours later.
- **Preventing already-streamed tokens from appearing on screen before `message_end`:** Streaming transports render tokens as chunks arrive; when `message_end` detects truncation or unverified usage, Magpie replaces the persisted message before tools run, latches the session, and warns that already-streamed text is unreliable.

## 12. Open questions

1. **Shortfall<sup>G5</sup> heuristic parameters (`max(2048, ceil(0.30 * estimate))`):** Live Ollama `0.40.21` calibration across 9 prose/code/tool turns stayed negative (`shortfall` between `-424` and `-3,297`, safety margins `+2,472` to `+7,921`) because the 4-codepoint/token estimator slightly underestimates `inkling-2-mini-128k`'s real token count. Are you comfortable keeping the conservative `0.30` / `2048` floor through M4-M9, or should future non-ASCII/dense-symbol workloads trigger a calibration revisit?
2. **Detached `SessionManager` prototype gating coupling to `pi` 1.8.0 internals:** `sessionManagerGateHelpers.ts` gates `getSessionDir` and `newSession`/`createBranchedSession` with a single-use in-memory `fork` carve-out tailored to `pi` 1.8.0's `AgentSessionRuntime.importFromJsonl()` and fork sequence. Because `pi` is digest-pinned to `1.8.0` in core, this coupling is safe today; should a future `pi` upgrade checklist explicitly include re-auditing `SESSION_MANAGER_STATIC_METHODS` and `SESSION_MANAGER_PROTO_METHODS`?

<div style="page-break-before: always"></div>

## Appendix A. Manual testing

<small>

1. Confirm Node.js 22.19 or newer (verified on `v24.19.0`) and `pnpm` are installed. From a fresh checkout, install dependencies without rewriting generated skill directories and run the full repository check suite (format check, lint, type-check, workspace tests, and script tests):

   ```sh
   SKIP_SKILLS_INSTALL=1 pnpm install
   SKIP_SKILLS_INSTALL=1 pnpm check
   ```

   Expected: exits `0` with all Vitest suites passing and zero lint, format, or TypeScript errors.

2. Run the real-CLI integration suites exercising the pinned `@earendil-works/pi-coding-agent` 1.8.0 bundle against controlled fake Ollama and redirect-sink servers:

   ```sh
   npx vitest run birds/magpie/src/runtime/__tests__/cliPreflight.integration.test.ts birds/magpie/src/runtime/__tests__/cliPreflightFlags.integration.test.ts birds/magpie/src/runtime/__tests__/cliLock.integration.test.ts birds/magpie/src/runtime/__tests__/cliLockReload.integration.test.ts birds/magpie/src/runtime/__tests__/cliLockRpc.integration.test.ts birds/magpie/src/runtime/__tests__/cliIntegrity.integration.test.ts birds/magpie/src/runtime/__tests__/cliIntegrityTurns.integration.test.ts birds/magpie/src/runtime/__tests__/cliIntegrityWire.integration.test.ts birds/magpie/src/runtime/__tests__/cliIntegrityRpc.integration.test.ts
   ```

   - **Before this change:** Magpie checked only `/api/tags` name presence, had no redirect denial on chat or control traffic, no post-reload detached admission or `SessionManager` gates, and no pre-tool input truncation replacement.
   - **Now:** all 9 real-CLI suites pass; redirect sinks receive zero requests, failed reloads block provider sends and foreign session imports, and suspect truncated responses requesting a `write` tool leave `marker.txt` absent.

3. Verify that M2's shared evaluation `launchProbe` suite remains green with the D20-scoped `fakeOllama.ts` update and zero baseline drift:

   ```sh
   npx vitest run scripts/magpie-eval/launchProbe/__tests__/launchProbe.test.ts scripts/magpie-eval/baseline/__tests__/baseline.drift.test.ts
   ```

   Expected: exits `0` with all `launchProbe` and sealed baseline drift assertions passing.

4. Verify network-free CLI precedence and fixed-model flag refusal (confirm `ollama ps` does not change before and after):

   ```sh
   pnpm magpie --help
   pnpm magpie --version
   pnpm magpie --pi-help
   pnpm magpie --model other --print "hi"
   ```

   Expected: the first three commands exit `0`; `--model other --print "hi"` prints a fixed-model refusal to stderr and exits `1` without contacting `http://127.0.0.1:11434`.

5. Optional live verification on a host running Ollama `0.40.21` with `inkling-2-mini-128k` pinned to SHA-256 `fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0` (`num_ctx 131072`) and at least `32.0 GiB` available memory when `ollama ps` is empty:

   ```sh
   TMP_HOME="$(mktemp -d)"
   MAGPIE_HOME="$TMP_HOME" pnpm magpie --no-session --print "Reply with the single word READY."
   ollama ps
   rm -rf "$TMP_HOME"
   ```

   Expected: prints `READY` and exits `0`; `ollama ps` shows `inkling-2-mini-128k:latest` with `131072` context, 100% GPU placement, and a finite 10-minute lease<sup>G6</sup> that decays naturally after Magpie exits.

</small>

<div style="page-break-before: always"></div>

## Appendix B. Glossary

<small>

| Term                                           | Meaning                                                                                                                                                                                                                                                   |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1** Auxiliary call (auxiliary stream)       | A provider chat request issued outside the user's primary agent turn, such as a compaction summary or idle helper call, that does not pass through assistant `message_end` input reconciliation.                                                          |
| **G2** Detached gate (detached admission gate) | A fail-closed wrapper left on `globalThis.fetch` or `SessionManager` after a replacement shutdown (`reload`, `new`, `resume`, `fork`) so provider sends and foreign session opens remain blocked until a new session binds.                               |
| **G3** Failure latch (latch, latched)          | A one-way blocked state stored on the child process's `SessionOwner` symbol after the first runtime, lock, transport, or input-integrity fault, persisting across session reloads and switches until the user relaunches Magpie.                          |
| **G4** Foreign resident (foreign model)        | Any model other than Magpie's prescribed `inkling-2-mini-128k` currently loaded in Ollama's `/api/ps` inventory. Magpie refuses to cold-load or renew alongside foreign residents so Ollama never evicts another tool's model.                            |
| **G5** Input shortfall (shortfall)             | The difference between Magpie's local prompt token estimate and Ollama's reconciled reported input (`estimate - reported`). Reaching `max(2048, ceil(0.30 * estimate))` blocks the reply as possible input truncation.                                    |
| **G6** Lease (finite lease, indefinite lease)  | The time window Ollama keeps a loaded model resident<sup>G11</sup> before unloading it (`expires_at`). Magpie requests only 10-minute finite leases and treats Go's exact zero instant (`0001-01-01T00:00:00Z`) as an indefinite lease it never shortens. |
| **G7** Model prescription (prescription)       | The single frozen identity, SHA-256 digest, build metadata, loopback endpoint, and token limits defined in `MAGPIE_MODEL` and `MAGPIE_PRESCRIBED_BUILD` that govern every Magpie check.                                                                   |
| **G8** One-shot mode                           | Non-interactive CLI execution (`print` or `json` mode) where Magpie marks unrecovered failures and final output-limit stops with `process.exitCode = 1` instead of keeping an interactive session open.                                                   |
| **G9** Preparation hold                        | A synchronous reservation (`logicalHoldToken`) acquired during `before_provider_request` to pause the 2-minute idle heartbeat before the SDK sends `fetch`, without blocking a solo auxiliary call<sup>G1</sup> from renewing the lease<sup>G6</sup>.     |
| **G10** Primary turn                           | The active user-driven assistant generation tracked from `before_provider_request` through `provider_stream_event` to `message_end` input-integrity verification and tool gating.                                                                         |
| **G11** Residency (resident)                   | Confirmation from Ollama's `/api/ps` endpoint that the digest-pinned model is loaded entirely in GPU memory (`size_vram === size > 0`) with an active `131072`-token context window and valid expiry.                                                     |
| **G12** Wire golden                            | A committed content-free digest from Milestone 2 recording the exact structure of a bird's first `POST /v1/chat/completions` request, preserved unchanged by keeping runtime-only prescription<sup>G7</sup> fields out of `models.json`.                  |

</small>
