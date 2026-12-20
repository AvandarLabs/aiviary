# Magpie M3 Single-Model Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Start Magpie only with the verified local Inkling model, keep it resident safely and stop unreliable responses before they can run tools.

**Architecture:** Current Magpie owns one prescription, a small Ollama adapter, lease policy and per-request accounting. The existing isolated launcher checks readiness once in the parent. The existing first bird extension enforces the lock, guards physical chat attempts and owns the child lifetime, footer and failure latch.

**Tech Stack:** Node 24.19.0 for verification, Node 22.19+ erasable TypeScript source, pnpm 10.30.3, Vitest, Zod, pinned pi 1.8.0, VCC 0.13.1 and local Ollama.

---

## Scope and execution recommendation

Follow the [approved design](../specs/2026-12-20-magpie-m3-single-model-runtime-design.md) at `c597c2d4d816b30502470a9e3cd2dca3cb9b69d7` (D20, D21), [roadmap M3](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m3-single-model-runtime), [architecture](../../architecture.md), [baseline](../../magpie-baseline.md), `AGENTS.md` and `docs/rules/{typescript,typescript-backend,node,cli-ux,cli-typescript,monorepo}.md`. All paths below start at the repository root.

**Use subagent-driven development via fresh, verified local Orca workers, without relay (D13).** Ten serial units in three batches separate model admission, child concurrency and end-to-end proof. Independent review matters because a single missed abort can execute a write and a lease race can displace another client's model. Direct Grok 4.7 xhigh suits a small isolated edit. This change crosses the parent, the dynamically loaded extension and real HTTP streams.

- Keep the verified Stage 3 controller. Load super-wrapper and its applicable routing policy, route each assignment afresh with `scripts/route.py` under that skill, pass the exact standalone line for lookup, and verify each live model, effort and distinct session before work. No Claude at any stage, including reviews, fallback or retries. No relay commands. Escalate an unavailable permitted route. The controller coordinates only.
- Start a fresh implementer per task. Run independent spec compliance then quality review per unit, repeat both after fixes and add whole-task review for high risk. Respect wrapper budget and replacement rules. Preserve the original branch base `4f0e95bfba63e6637903b13f67ffb5d4399b7002` for final review.
- Only local commits on `feat/magpie-m3`. No push, merge, PR, deployment or other worktree. Never touch generated skills, `skills-lock.json`, core, pi, Magpie Legacy, bare pi, sealed manifests, goldens, campaign code, existing evaluation assertions or observers. Only the shared test fake named below may change under `scripts/`. No runtime import of fixtures, probe code or evaluation data.
- Preserve stock prompt plus Magpie addendum, ordered tools, guards, VCC, compaction, private configuration, isolated args and session confinement. No settings, model selectors, provider registration, workflows, roles, downloads, unloads, eviction or fallback. Do not run two tests/builds in this checkout together or concurrent Ollama generations anywhere on this host. Default tests use disposable homes and loopback fakes only.
- Use documented named exports (retain the extension entry default), readonly inputs, RO-RO, private `_` helpers, braces, no `any` or enums, `node:` imports, relative `.ts` paths, type-only imports and functions of at most 45 lines. Keep environment and process effects at entry boundaries. Validate untrusted JSON with Zod. Never log payloads, generated text, credentials or raw server errors. Test-only captures of synthetic traffic stay in disposable fixtures.

## Exact file map

`M` means `birds/magpie`, `R` means `birds/magpie/src/runtime`. Braces expand to exactly those files. The two docs are incrementally updated with their owning changes. No other source paths are authorized.

| Task       | Create or edit                                                                                                                                                                                                                                                 | Purpose                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 1          | Create `M/src/model/prescription/{prescription.ts,prescription.test.ts}`. Edit `M/src/model/MagpieModelHelpers/{MagpieModelHelpers.ts,MagpieModelHelpers.test.ts}`, `M/src/main.ts`, `M/package.json` and only the `birds/magpie` importer in `pnpm-lock.yaml` | Immutable lock, validated identity and exclusive registry                   |
| 2          | Create `R/ollama/{ollama.ts,metadata.ts,ollama.test.ts}` and `R/__tests__/observations.ts`                                                                                                                                                                     | Bounded direct I/O and typed observations                                   |
| 3          | Create `R/readiness/{readiness.ts,readiness.test.ts}`                                                                                                                                                                                                          | Inspect, admit, renew and verify                                            |
| 4          | Edit `M/src/main.ts`, `M/src/main.test.ts`, `M/src/model/MagpieModelHelpers/{MagpieModelHelpers.ts,MagpieModelHelpers.test.ts}` and `scripts/magpie-eval/launchProbe/fakeOllama.ts`. Create `R/__tests__/{cliFixture.ts,cliPreflight.test.ts}`                 | Parent wiring, controlled real CLI and compatible fakes                     |
| 5          | Create `R/inputIntegrity/{inputIntegrity.ts,inputIntegrity.test.ts}`                                                                                                                                                                                           | Per-attempt estimate and proof                                              |
| 6          | Create `R/session/{session.ts,session.test.ts,status.ts}`                                                                                                                                                                                                      | Lease coordinator, clock, status, cancellation                              |
| 7          | Create `R/chatTransport/{chatTransport.ts,chatTransport.test.ts}`                                                                                                                                                                                              | Enforce physical send rules for the pinned provider                         |
| 8          | Edit `M/extensions/magpieModelLock.ts`, `M/src/model/restoreMagpieModel/{restoreMagpieModel.ts,restoreMagpieModel.test.ts}` and `M/src/main.test.ts`. Create `R/session/{bindSession.ts,bindSession.test.ts}` and `R/__tests__/cliLock.test.ts`                | Bind lock, transport, lifecycle, status and guards                          |
| 9          | Edit `R/session/{bindSession.ts,bindSession.test.ts}` and `R/__tests__/cliFixture.ts`. Create `R/__tests__/cliIntegrity.test.ts`                                                                                                                               | Verify assistant messages, stop unsafe actions and prove real wire behavior |
| 10         | Edit `docs/architecture.md` and `docs/magpie-runtime.md`                                                                                                                                                                                                       | Record implementation and supervised evidence                               |
| Throughout | Create `docs/magpie-runtime.md` in 1, extend in 2 through 10. Edit `docs/architecture.md` in 1, 4, 8, 9 and 10                                                                                                                                                 | Keep public behavior and internal boundaries accurate at each commit        |

Read-only anchors include `packages/core/src/{index.ts,runBird/runBird.ts,isolatedPi/isolatedPi.ts,launch/launch.ts,output/output.ts}`. Core calls `checkModel()` before launch preparation, reports its negative result once, writes models in the private view, forwards signals and returns child status. Keep its existing help precedence, argv and environment stripping. Inspect the installed engine's `dist/core/{sdk,agent-session,extensions/runner}.js`, `dist/modes/print-mode.js` and pi-ai's `dist/api/openai-completions.js` for hook order. The executable proof always uses `dist/bundle/cli.js` through the real bird.

## Working agreement and commands

Run from the root in each worker shell. Use the installed Node 24.19.0 selection and confirm versions before continuing. Serialize recursive package scripts and Vitest files for this run.

```sh
export SKIP_SKILLS_INSTALL=1
export PATH="$(fnm exec --using=24.19.0 node -p 'require("node:path").dirname(process.execPath)'):$PATH"
export npm_config_workspace_concurrency=1
export VITEST_MAX_WORKERS=1
test "$(node -v)" = v24.19.0
test "$(pnpm --version)" = 10.30.3
test "$(git branch --show-current)" = feat/magpie-m3
git status --short
pnpm skills
pnpm --filter @avandar/magpie test --no-file-parallelism
```

For each behavioral slice below, write the indicated failing case first, run the task's focused command, confirm the stated failure, then implement the smallest fix, rerun and refactor green. Repeat for every fault row. A setup failure, zero tests, hang or unavailable fake does not prove red. Snippets give the contracts, assertions and branch logic for the named units. Keep tests under `src` because the bird's Vitest config includes only `src/**/*.test.ts`.

Before every commit, format only the listed changed files with `pnpm exec oxfmt --write` and their exact paths. Stage those paths explicitly with `git add --`, inspect `git diff --cached`, then run this gate in order. Commit with the task's command only on green. Record commands, failing assertion, passing counts and review result in the worker report. Never relax a probe to reach green.

```sh
git diff --cached --check &&
pnpm --filter @avandar/magpie type-check &&
pnpm test &&
pnpm test:scripts --no-file-parallelism &&
pnpm lint
```

## Batch A. Prove the parent can admit exactly one model

### Task 1: Define one prescription and prove the private registry

help-me-pick: implement L4 (hours=1 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Files** are row 1 and both docs. Leave the old readiness function connected until Task 4.

- [ ] **Red.** Keep the full exact registry comparison and exclusive-write cases. Change only the current bird's expected URL to `http://127.0.0.1:11434/v1`. Assert mode `0o600`, no digest or thinking override on the provider and identical CLI ID. Add positive bare/latest cases and reject `:dev`, `:latest:latest`, whitespace, missing or conflicting names, wrong bytes, truncated digest, duplicate matches and remote references.
- [ ] Run `pnpm --filter @avandar/magpie test src/model --no-file-parallelism`. Expect the old localhost comparison and permissive tag handling to fail.
- [ ] Declare `"zod": "catalog:"` and `"undici": "8.12.4"` in the current bird only. Both versions already resolve in this checkout. Use Zod for external data and Undici's direct `Agent` for explicit per-request dispatch independent of environment proxies. Run `SKIP_SKILLS_INSTALL=1 pnpm install --offline --ignore-scripts`. Inspect `git diff -- pnpm-lock.yaml`. Allow only these importer references, no changes to catalog, resolutions, pinned engine, core or frozen closure. Stop and investigate wider churn.
- [ ] Move the scalar prescription to `prescription.ts`. Expose `MAGPIE_MODEL` from its existing helper location for current consumers. Import it directly in `main.ts` and use its provider and ID for `lockedModel`. Build the registry by explicit projection so runtime-only fields stay private.

```ts
const ORIGIN = "http://127.0.0.1:11434" as const;
/** Fixed identity and limits for the current bird. */
export const MAGPIE_MODEL = Object.freeze({
  origin: ORIGIN,
  provider: "ollama",
  id: "inkling-2-mini-128k",
  digest: "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0",
  api: "openai-completions",
  baseUrl: `${ORIGIN}/v1`,
  apiKey: "ollama",
  contextWindow: 131072,
  maxTokens: 32768,
  input: "text",
  maxTokensField: "max_tokens",
  thinking: "high",
} as const);
```

- [ ] Define `isTargetName(name: string): boolean` by exact equality to the bare ID or `${id}:latest`. Define `normalizeDigest(value: string): string | undefined` using `/^(?:sha256:)?([a-fA-F0-9]{64})$/` with a full-length match, lowercase only the capture. In `selectTarget(rows)` inspect both `name` and optional `model` before filtering, reject contradictory aliases or multiple candidates even with equal digests, and reject remote indicators on a candidate. Require an exact normalized pin. Distinguish absent from malformed. Ignore well-formed unrelated installed entries. Keep `mkdir` mode `0700` and `writeFile` with `wx` and `0600`. Keep `input: [MAGPIE_MODEL.input]` and `compat.maxTokensField`.
- [ ] **Green.** Repeat the focused command and `pnpm test:scripts scripts/magpie-eval/baseline --no-file-parallelism`. Expect registry exclusivity, both arm checks and normal request parity. Document the model contract, lock ownership and deliberate digest replacement policy. Run the common gate and `git commit -m "Centralize Magpie’s prescribed loopback model"`.

### Task 2: Validate bounded Ollama observations

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Files** are row 2 and `docs/magpie-runtime.md`. The adapter owns HTTP semantics and shape validation. Policy owns admission.

- [ ] **Red.** Build independent test observations with a fixed clock, installed size `20188097699` and the exact pinned digest. Use the observed show shape below. For synthetic residents use equal positive size and VRAM, a future ISO expiry and the exact active length. Include a sorted `foreignIdentities` array of name and digest pairs, independent of list order. Script an injected fetch to record method, URL, parsed body, dispatcher, redirect policy and signal. Reject unexpected calls. Exercise both HTTP errors and a body that never completes until abort.

```ts
const show = {
  model_info: {
    "general.architecture": "inkling2_loop",
    "inkling2_loop.context_length": 1048576,
  },
  details: {
    family: "inkling2_loop",
    quantization_level: "nvfp4",
    runner: "mlx",
  },
  capabilities: ["completion", "vision", "tools", "thinking"],
  thinking: { default: "high" },
  parameters: "num_ctx                        131072",
};
expect(requests.map(({ path }) => path)).toEqual([
  "/api/tags",
  "/api/show",
  "/api/ps",
  "/api/generate",
]);
expect(requests.at(-1)?.body).toEqual({
  model: "inkling-2-mini-128k",
  stream: false,
  keep_alive: "10m",
});
```

- [ ] Run `pnpm --filter @avandar/magpie test src/runtime/ollama --no-file-parallelism`. Require red on invalid metadata being accepted or the missing typed adapter. Mutate each required field independently. Include HTTP 200 with `error`, missing array, invalid JSON, 3xx, redirected responses, non-2xx, invalid timestamps, non-integers, zero, negative and unsafe sizes, and expiry while reading a slow body.
- [ ] Implement `createOllama({ fetcher, dispatcher })` with `installed(signal)` returning validated installed bytes, `configuration(signal)` verifying show, `residents(signal)` returning `{target, foreignCount, foreignIdentities}` and `acquire(signal)` validating completion. A target has normalized digest, name, `size`, `sizeVram`, `contextLength` and `expiresAtMs`. Keep lease time comparisons out of decoding. Model failure as `{available:false, message, fix}` compatible with `BirdModelReadiness`. Propagate abort separately and preserve causes internally. No raw body in a diagnostic.
- [ ] Restrict one request helper to the four paths and literal operations below. Use `new Agent()` without proxy discovery or a process-global dispatcher change. Attach it to the fetch options object, preserving injected fetch for tests. Scope its disposal to its owner. Combine the owner signal with a deadline via `AbortSignal.any`. Keep the deadline through parsing and cancel unread bodies. Test real timeouts with short injected deadlines or a clock-controlled abort factory because native `AbortSignal.timeout` may bypass fake timers.

| Request              | Body                                | Deadline | Required result                                                                                                                         |
| -------------------- | ----------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/api/tags`      | none                                | 3000 ms  | One local target, digest and positive safe installed size. Allow blank tag family and quantization                                      |
| POST `/api/show`     | `{model: MAGPIE_MODEL.id}`          | 3000 ms  | Match the show fields above, require completion, tools and thinking, allow extras like vision                                           |
| GET `/api/ps`        | none                                | 3000 ms  | Valid list, optional single local target, count all other residents. Check reported runner fields against MLX                           |
| POST `/api/generate` | Exact three fields in the assertion | 60000 ms | Correct identity and `done === true` with completed load semantics. Reject conflicting reason, server error, generated content or calls |

- [ ] Use `redirect: "error"`, check `redirected`, `opaqueredirect`, 3xx and `!ok` before JSON. Require records, `z.int().positive()` for byte counts and context, validate timestamp with timezone and finite parsed date. Reject conflicting identity or runner fields, remote hosts/models and duplicate target rows. Count all parameter lines whose first token is `num_ctx` and accept exactly one matching `/^\s*num_ctx\s+131072\s*$/` on that single line. An extra malformed directive fails. The architecture ceiling cannot substitute for either context check.
- [ ] **Green.** Repeat the focused command. Document the observed 0.40.21 fields and distinguish synthetic resident/load fixtures pending Task 10. Run the common gate and `git commit -m "Validate direct Ollama metadata and finite load responses"`.

### Task 3: Admit cold loads safely and prove warm leases

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Files** are row 3 and `docs/magpie-runtime.md`. Consume the injected adapter, `now(): number`, `availableMemory(): number | undefined` and progress/warning callbacks. No timer here.

- [ ] **Red.** Script transitions with the Task 2 observations and a deterministic millisecond clock. For a cold target assert the exact call order and threshold. Cover installed size above and below 24 GiB. For a warm target set the memory reader to throw if called. Include the failure cases in the table before implementing each branch.

```ts
const gib = 2 ** 30;
expect(requiredMemory(20 * gib)).toBe(32 * gib);
expect(requiredMemory(29 * gib)).toBe(37 * gib);
expect(coldCalls).toEqual([
  "installed",
  "configuration",
  "residents",
  "memory",
  "residents",
  "memory",
  "acquire",
  "residents",
]);
expect(foreignCalls).not.toContain("acquire");
expect(lostDuringSessionCalls).not.toContain("acquire");
```

- [ ] Run `pnpm --filter @avandar/magpie test src/runtime/readiness --no-file-parallelism`. Expect missing readiness or unsafe acquisition, stale proof or threshold failure.
- [ ] Implement `requiredMemory(installedBytes)` as `Math.max(24 * 2 ** 30, installedBytes) + 8 * 2 ** 30`. Reject unsafe arithmetic, absent, nonfinite, unsafe or insufficient readings. Return a verified resident snapshot from `ensureReady({phase, signal, previous, dependencies})` where `phase` is `"launch" | "start" | "idle" | "request" | "complete"` and `previous` is the last snapshot if known. Return a typed negative readiness with observed/required values on policy failure.
- [ ] Always validate installation, configuration and residents in order. For an absent target allow acquisition only during `launch` after two empty-list observations and two passing readings. Fail closed if the list changes, even if the target appeared. Send `Output.progress` via the injected callback before loading. Apply these cases to each phase.

| Observation                                                                           | Decision and proof                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Empty and enough memory                                                               | Admit equality. One byte below, unknown, a falling second reading or changed inventory stops before POST                                                                                                                                               |
| Foreign only or missing during session                                                | Fail with zero acquisitions. Never cold reload in a child                                                                                                                                                                                              |
| Present with wrong digest, active window, runner, invalid expiry, partial or zero GPU | Fail in place. Never repair via generate                                                                                                                                                                                                               |
| Healthy with at least 600000 ms or known indefinite lease                             | Skip POST, verify fresh PS again. Do not shorten it. Preserve a longer pre-chat expiry for comparison                                                                                                                                                  |
| Healthy with less than 600000 ms                                                      | Recheck identity and presence before renewing. Renew only the still-valid target. If mixed residents make safe renewal uncertain, fail without mutation. Permit healthy mixed inspection without forced reload                                         |
| After acquire                                                                         | Fresh PS must show the same single prescribed target, full residency, `size_vram === size > 0`, `context_length === 131072` and at least 540000 ms left. Fail on ignored keep-alive, disappearance, conflicting duplicate or changed foreign inventory |
| Final proof without acquire                                                           | At least 120000 ms remaining, full residency and matching identity. Fail on drift. For complete phase warn when chat reduced a previously longer or indefinite lease, even if a later renewal succeeds                                                 |

- [ ] Compare absolute expiry to a new `now()` after I/O. A future short lease can be renewed before final proof. Reject expired timestamps. Use only an evidenced server representation for indefinite leases, never missing or invalid dates. Test ±1 ms and equality at every boundary, elapsed wall time with unchanged absolute expiry, slow load and changed PS after success. Check foreign inventory by stable names/digests, ignoring normal expiry countdown. Use Task 2’s sorted `foreignIdentities` for that comparison. Do not introduce a second inventory reader.
- [ ] **Green.** Repeat the focused command. Document the memory rule, racing clients, mixed-resident policy and natural expiry. Run the common gate and `git commit -m "Admit safe cold loads and verify finite Magpie leases"`.

### Task 4: Connect parent preflight and extend only compatible test fakes

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Files** are row 4 and both docs. Keep every existing assertion on discovery, persistent bytes, CLI status, model availability and signal cleanup.

- [ ] **Red.** Create a Magpie-only actual CLI fixture. Start a loopback server on port 0, a second independent redirect sink and disposable project, home and bird home. Run `process.execPath` with `--import` and a temporary test preload followed by the absolute `birds/magpie/src/main.ts`. Record wrapper-to-child argv before forwarding the same preload to the real Node child, using `syncBuiltinESMExports()`. Remap only test sockets for `127.0.0.1:11434` to the ephemeral server, allow the sink address so a followed redirect is observable, and fail other outbound connections. Map old localhost during the red test only to prevent real traffic. Set controlled available memory in the wrapper preload. Do not mock the runtime, hooks, CLI, fetch redirect behavior or provider.
- [ ] Drive async child I/O so the test server can respond. Return `{code, stdout, stderr, spawns, requests, sinkHits}` from `runCli` with a bounded timeout and guaranteed child and server cleanup. Prove the sink reachable with an independent positive control and reset its counter. Record chat separately from metadata. Have the server reject unexpected paths, verbs and bodies.

```ts
expect(failed.code).toBe(1);
expect(
  failed.spawns.filter(({ args }) =>
    args.some((arg) => arg.endsWith("dist/bundle/cli.js")),
  ),
).toEqual([]);
expect(failed.stderr).toContain("ollama ps");
expect(failed.stdout).toBe("");
expect(failed.sinkHits).toBe(0);
expect(help.requests).toEqual([]);
```

- [ ] Run `pnpm --filter @avandar/magpie test src/main.test.ts src/model/MagpieModelHelpers src/runtime/__tests__/cliPreflight.test.ts --no-file-parallelism`. Expect the tags-only check to spawn on bad show, insufficient memory or bad resident. Exercise cold success through final proof, warm skip, unavailable server, redirect and wrong build before spawn. Include `--help`, `--version`, `--pi-help`, forbidden redirects and split, equals and missing `--model`, `--models` and `--provider` with zero HTTP. Engine help may spawn.
- [ ] Replace the tags-only logic in `checkMagpieModel` with the Task 3 launch check. Pass `fetch`, `Date.now`, `() => process.availableMemory()` and core `Output` callbacks at the parent entry. Preserve the existing injectable fetch argument for helper tests. Put other dependencies in an options object with defaults and call through `checkModel: () => checkMagpieModel(fetch, dependencies)`. Keep `isolation.writeModels` unchanged. Close the direct dispatcher in `finally` even on a failed read. Return `{available:true}` only after final proof. No background parent work.
- [ ] Update the current helper's positive latest fixture to answer the full sequence. Retain the original negative results and redirect/signal assertions. Use the async fake for the explicit-skill RPC case in `src/main.test.ts` so the child also sees realistic warm metadata. Keep its injected extension and every sentinel check. Preserve network-free help counters. Use the following recovery copy in typed failures, rendered once through core.

| Failure                                       | Include in message and fix                                                                                                                                                                         |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No response or timeout                        | Endpoint, operation, deadline, `ollama serve` and retry                                                                                                                                            |
| Bad status, redirect, schema, build or digest | Endpoint and field, observed and expected identity, `ollama --version` and `ollama show inkling-2-mini-128k`. Never echo arbitrary server strings                                                  |
| Missing tag                                   | Approved local base, separate Modelfile lines `FROM inkling-2-mini` and `PARAMETER num_ctx 131072`, `ollama create inkling-2-mini-128k -f Modelfile` and verify the prescribed digest before retry |
| Memory, resident, context or lease            | Actual and required bytes, tokens or expiry, `ollama ps`, wait for other work or free memory, relaunch                                                                                             |

- [ ] **Red on existing integration.** Run `pnpm test:scripts scripts/magpie-eval/launchProbe scripts/magpie-eval/baseline --no-file-parallelism` before editing the shared fake. Expect current Magpie to reject the incomplete fixture. Fix only `launchProbe/fakeOllama.ts`. Preserve `modelAvailable: false`, captured requests, old response text and old arms' usage. Enrich the matching tag, serve POST show and GET ps with a healthy long-lived synthetic target and support the exact finite generate body with a refreshed expiry. Keep per-server state. Mark current-client traffic by its successful show request, which the frozen arms never send. For current JSON and SSE include consistent final input and total counts derived independently from the captured body.

```ts
const promptTokens = Math.max(
  1,
  Math.ceil(
    Array.from(
      JSON.stringify({ messages: body["messages"], tools: body["tools"] }),
    ).length / 4,
  ),
);
const usage = {
  prompt_tokens: promptTokens,
  completion_tokens: 2,
  total_tokens: promptTokens + 2,
};
```

- [ ] **Green.** Repeat both commands. Require clean launch trees, unmodified hostile fixtures, no blocked connections, original tool order and both frozen wire goldens. Document the new sequence in place of the stale localhost tags-only paragraph. Run the common gate and `git commit -m "Gate Magpie launch on verified local readiness"`.

## Batch B. Build independent child safety mechanisms

### Task 5: Account for one prepared provider request at a time

help-me-pick: implement L4 (hours=1.5 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Files** are row 5 and `docs/magpie-runtime.md`. Keep this code independent of the CLI and network.

- [ ] **Red.** Test compact JSON using only `messages` and `tools`, including system, Unicode astral characters, schema descriptions, escaped text, assistant calls and tool results. Preserve JSON's omission of an undefined tools member. Freeze the input and compare with a captured expected string. Vary sampling fields and output tokens without changing the estimate or proof. Use exact boundary arithmetic.

```ts
expect(
  verifyCounts({
    estimate: 10000,
    raw: 7000,
    usage: { input: 5000, cacheRead: 1500, cacheWrite: 500 },
  }).kind,
).toBe("possible input truncation");
expect(
  verifyCounts({
    estimate: 10000,
    raw: 7001,
    usage: { input: 5001, cacheRead: 1500, cacheWrite: 500 },
  }).kind,
).toBe("verified");
expect(
  verifyCounts({
    estimate: 5000,
    raw: 2952,
    usage: { input: 2952, cacheRead: 0, cacheWrite: 0 },
  }).kind,
).toBe("possible input truncation");
```

- [ ] Run `pnpm --filter @avandar/magpie test src/runtime/inputIntegrity --no-file-parallelism`. Require red on missing proof, a cache double count or a boundary error. Add 2953, a non-integral relative threshold, a larger report and a gross shortfall. Test zero total, unsafe sum, negative, string, fraction, missing, conflicting raw/final, absent stream usage, malformed last frame and reset between attempts.
- [ ] Define `estimateInput(payload: unknown): number` after validating message and optional tools arrays. Use `Math.ceil(Array.from(JSON.stringify({messages, tools})).length / 4)`. Count compact serialized Unicode code points, not bytes or JS string length. Keep only numbers and validity state.
- [ ] Implement `createAccounting()` with `begin(payload)`, `resetAttempt()`, `observe(data)`, `finish(usage)` and `clear()`. Begin replaces all prior counts. Reset only raw response state on each physical retry, retaining this request's estimate. Observe parsed `event.data`, ignore chunks without usage and streaming null placeholders, track the last actual top-level `usage.prompt_tokens`. Fail closed for malformed final usage or contradictory sources. Never repair it from `total_tokens`, output, session history or a previous attempt.
- [ ] Validate raw and the three pi counters independently as safe nonnegative integers in `verifyCounts`. Require a positive safe reconstructed total and exact match. On success return the reported total, estimate, difference and threshold. Always clear after finishing, including an exception. Use the following rule after numeric validation.

```ts
const reported = usage.input + usage.cacheRead + usage.cacheWrite;
const threshold = Math.max(2048, Math.ceil(estimate * 0.3));
const shortfall = estimate - reported;
const kind =
  !Number.isSafeInteger(reported) || reported <= 0 || raw !== reported
    ? "input unverified"
    : shortfall >= threshold
      ? "possible input truncation"
      : "verified";
```

- [ ] **Green.** Repeat the command with abort, retry, fresh turn and recomputed post-compaction payload cases. Document last verified input, unavailable counts, threshold and heuristic limitations. Run the common gate and `git commit -m "Reconcile per-request Magpie input with raw provider usage"`.

### Task 6: Serialize the child lease and own its lifetime

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Files** are row 6 and `docs/magpie-runtime.md`. Test with a fake clock, deferred HTTP, an injected observer for UI and aborts, and fresh object identities for two sessions in one process.

- [ ] **Red.** Start blocked. Simulate a two-minute tick, hold renewal open, begin generation and advance time beyond the idle period. Require no overlapping HTTP, lost failures or stale UI. End a long generation with chat shortening the lease to five minutes. Verify renewal precedes acceptance. Include a longer pre-existing lease and a mixed inventory.

```ts
await vi.advanceTimersByTimeAsync(120000);
expect(inFlightChecks).toBe(1);
const sending = session.beforeAttempt();
expect(sent).toBe(0);
renewal.resolve(healthy);
await sending;
await vi.advanceTimersByTimeAsync(360000);
expect(heartbeatDuringGeneration).toBe(0);
await session.complete();
expect(vi.getTimerCount()).toBe(1);
await session.dispose();
expect(vi.getTimerCount()).toBe(0);
```

- [ ] Run `pnpm --filter @avandar/magpie test src/runtime/session/session.test.ts --no-file-parallelism`. Expect the missing coordinator or renewal/generation overlap. Test cancellation during each await, a stale rejected promise, repeated startup, idle failure, reentrant failure and natural shutdown with no release.
- [ ] Create `createSession({owner, check, clock, publish, onFailure})`. The child owner holds the current identity and first failure only across replacements. The individual session holds `AbortController`, a serialized promise tail, one timer handle, last resident, last verified input and a generation reservation. Use `start()` for child-only `start` verification after selection, `beforeAttempt()` for request verification, `complete()` for mandatory post-chat verification/renewal, `cancelAttempt()` for abort or transport cleanup, `fail(failure)` and `dispose()`. No path passes `launch`. Reuse Task 3 with an adapter closed by the owner.
- [ ] Reserve generation synchronously, cancel the idle timer, then await prior work. A queued heartbeat rechecks the reservation before I/O. A running renewal must finish first. Chain operations through a single tail, retain the original rejection for its caller and convert current-session check failures to the first latched failure before releasing the queue. Check owner identity, abort and latch both before and after every await, including immediately before a send or publication.
- [ ] Schedule one unreferenced `setTimeout` for 120000 ms after an idle success. Rearm only when current, ready and outside generation. Keep the reservation across HTTP response headers, streaming and post-check. A retry may recheck within that reservation. No interval, concurrent renewals, heartbeat during generation, timer after disposal or state file. Clear ownership before aborting pending work on teardown, cancel the timer, clear counts and remove only the outgoing footer. A stale callback must never read an invalid pi context or block the replacement.
- [ ] Build `buildStatus` from health, prescribed model, last verified input or `?`, verified active window and loaded `size / 2 ** 30` with one decimal. Example `ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB`. Replace stale success with blocked status synchronously upon failure. Update verified input only after acceptance. Tests cover new, waiting, ready, renewed, failed and removed status.
- [ ] **Green.** Repeat the focused command. Document expiration after process death and the idle/generating transition. Run the common gate and `git commit -m "Serialize Magpie lease checks across child session lifetimes"`.

### Task 7: Guard actual provider sends and retries

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Files** are row 7 and `docs/magpie-runtime.md`. The provider creates its OpenAI client before `onPayload`, captures fetch at client creation and can internally retry within one payload hook. The extension runner catches hook exceptions. A thrown error there cannot enforce no-send.

- [ ] **Red.** Drive a test transport with a capturing fetch and two independent ephemeral HTTP servers. Issue URL, string and Request inputs. Force redirects with 301, 302, 303, 307 and 308, proxy variables and a decoy listener, then a good SSE response. Cover aborted or stale calls, drift after a 503, and two successive installs and disposals. Exercise an unrelated trusted extension fetch to ensure it keeps its original behavior.

```ts
expect(sinkRequests).toHaveLength(0);
expect(proxyRequests).toHaveLength(0);
expect(providerCalls.map(({ url }) => url)).toEqual([
  "http://127.0.0.1:11434/v1/chat/completions",
]);
expect(checksBeforeAttempts).toBe(2);
expect(accountingResets).toBe(2);
expect(globalThis.fetch).toBe(originalFetch);
```

- [ ] Run `pnpm --filter @avandar/magpie test src/runtime/chatTransport --no-file-parallelism`. Expect a followed redirect, unguarded second send or missing transport. Verify a positive sink request before resetting each redirect test. Do not mistake a blocked test socket for production prevention.
- [ ] Implement `installChatTransport({session, accounting, dispatcher, isCurrent, checkModel})` at the child boundary, returning an idempotent cleanup. Capture the active fetch after pi sets up its dispatcher and before client creation. Use a narrowly scoped wrapper for the fixed provider chat path. Never globally replace the dispatcher or patch the installed CLI. Preserve the caller's request, method, body bytes, headers and signal. For the provider require the exact absolute loopback URL, POST, no credentials in URL, no query/alternate host, the fixed payload model and a current valid lock. Reject provider endpoint drift before any send, including a changed ctx base URL. Delegate unrelated fetches unchanged.
- [ ] For each physical attempt clear stale response counts, await `session.beforeAttempt()`, then recheck ownership, lock, latch and combined caller/session cancellation immediately before invoking captured fetch. Pass the private direct dispatcher and `redirect: "manual"` so a 3xx can be identified, cancelled and latched before the SDK sees it. Never follow `Location`. Treat ordinary network errors and caller cancellation distinctly. Keep provider retry semantics only for ordinary transport failures. Deny all attempts while latched, even when pi retries a rejected fetch.
- [ ] Align the hook estimate with the actual outgoing `messages` and `tools` when a later explicit extension transforms them. Count from the final serialized request when needed, discard it immediately and never rewrite it. Prevent auxiliary provider calls during a latch. Preserve the engine's own compaction and summary flow, which can use a separate stream without assistant hooks. Cover it with separate reservation/stream cleanup on EOF, abort and error, without consuming the provider body twice or reusing normal assistant counts. Exercise a fresh estimate on the next prepared turn.
- [ ] Dispose only the installed wrapper if still current. A stale captured wrapper must deny its old provider send. Test restoration without stacking wrappers or overwriting a newer owner. Document this pinned dependency and the real-CLI redirect requirement. **Green.** Repeat the command, run the common gate and `git commit -m "Guard direct Magpie chat attempts and reject redirects"`.

## Batch C. Bind to the pinned CLI and prove the milestone

### Task 8: Enforce the child lock, footer and permanent failure state

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Files** are row 8 and both docs. Keep `extensions/magpieModelLock.ts` as the first bird extension. Preserve the existing `session_before_switch` call to `assertBirdSession`, including package view collision checks and new-session exception.

- [ ] **Red.** Extend the existing lock fixtures with base URL, API, context, limit, text input and compat data, `ctx.mode`, `ctx.ui.setStatus` and a mutable model getter. Retain every existing restoration, refusal and confinement assertion. Inject a wrong endpoint with correct ID, a missing candidate, setter refusal, rejection, a setter that lies about success and recursively emitted `model_select`. Simulate a replacement with a fresh extension instance and the same owner.

```ts
expect(setModel).toHaveBeenCalledTimes(1);
expect(blockedInput).toEqual({ action: "handled" });
expect(blockedTool).toMatchObject({ block: true });
expect(abort).toHaveBeenCalled();
expect(
  afterReload.requests.filter(({ url }) => url === "/v1/chat/completions"),
).toHaveLength(0);
```

- [ ] Run `pnpm --filter @avandar/magpie test src/main.test.ts src/model/restoreMagpieModel src/runtime/session src/runtime/__tests__/cliLock.test.ts --no-file-parallelism`. Expect red on same-ID drift, cleared latch, absent footer or provider traffic after child failure.
- [ ] Add `isLockedModel` in the restoration module using the prescription. Require exact provider, ID, API, base URL, `contextWindow` and `maxTokens` plus the text/compat contract exposed by the pinned registry. Match a valid scoped candidate and re-read `ctx.model` after `pi.setModel`. Hold a reentrancy guard through awaited selection and verify on return. Never wait on the same restoration from its nested selection event. A failed restore latches. Model drift during generation aborts.
- [ ] In the extension entry, bind `createSession`, `createAccounting` and `installChatTransport` via `bindSession`. Keep one child-process owner using a Magpie-specific `Symbol.for("avandar.magpie.runtime.v1")` on `globalThis` so module reload cannot erase a failure. No durable files or cross-process state. Inject a private owner in unit tests. Gate first, restore at `session_start`, then independently verify the resident, then open input. On `model_select` reassert the contract without clearing a prior failure. Do not treat a cancelled foreign switch as disposal.
- [ ] For this task bind `before_provider_request` to begin accounting and reserve the outgoing request. Bind assistant `message_end` to await `session.complete()` on success, release via `cancelAttempt()` on error or abort and clear counts in `finally`. Reject failed post-checks with empty same-role error content. Task 9 adds the usage verdict to this same handler, without doubling lifecycle calls.
- [ ] Keep `input`, `before_agent_start` and `agent_start` guards, with `{action:"handled"}` or `ctx.abort()` when blocked. Add a last-resort `tool_call` response `{block:true, reason}`. Guard queued continuations and retries again at actual send. On `session_shutdown` for quit, reload, resume, new or fork cancel only that owner's operations, unsubscribe/restore transport, clear status and close the dispatcher. Clean up at replacement even if a prior shutdown was interrupted. Do not reset the process failure.
- [ ] Publish via `ctx.ui.setStatus("magpie-runtime", text)` and clear with `undefined`. At the first runtime fault synchronously latch, replace success, cancel pending requests, abort, and emit sanitized `Output.error({command:"magpie",message,fix})` on stderr. Keep the existing UI notification for lock failure. In the child extension entry supply an exit callback setting `process.exitCode = 1` for `ctx.mode === "json" || ctx.mode === "print"`. Pinned print mode checks the assistant stop reason only for text. Never call `process.exit()` or shut down a blocked RPC/TUI session.
- [ ] Prove real pinned CLI startup after parent success followed by child drift, lost residency between tool turns, a 307/308 chat redirect with zero sink hits, and a failed retry check with no additional chat. Verify same-dir restore, denied foreign switch, fork/reload/new, a single timer and stale context suppression. Check status through RPC UI events or captured UI calls, intact JSON lines, no secrets, and nonzero failed one-shot exits. A healthy run must still work after a fresh process.
- [ ] **Green.** Repeat the focused command and `pnpm test:scripts scripts/magpie-eval/launchProbe scripts/magpie-eval/baseline --no-file-parallelism`. Document the process lifetime, mode differences and replacement behavior. Run the common gate and `git commit -m "Bind Magpie model enforcement and lease status to the pinned CLI"`.

### Task 9: Reject unreliable assistant messages before tool execution

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Files** are row 9 and both docs. This is the acceptance point for the integrated request, lease and message guards.

- [ ] **Red.** In the bird fixture serve real OpenAI SSE with a valid `write` tool call to an absent disposable `marker.txt`, finish reason `tool_calls`, a final usage-only frame, then `[DONE]`. Supply a deterministic second response if a follow-up escapes. First run a verified positive control that creates the marker and completes a second chat. Use a new directory for each fault. Pad the prompt so `estimate > 10000` and set the bad report to 1. Include a missing frame and a valid response followed by a failed post-chat PS.
- [ ] Run `pnpm --filter @avandar/magpie test src/runtime/__tests__/cliIntegrity.test.ts src/runtime/session/bindSession.test.ts --no-file-parallelism`. Expect unsafe success, executed write or extra chat before the change. Assert the filesystem and wire outcomes independently of the rendered text.

```ts
await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
expect(chats).toHaveLength(1);
expect(events.some((event) => event.type === "tool_execution_start")).toBe(
  false,
);
expect(finalAssistant).toMatchObject({
  role: "assistant",
  stopReason: "error",
  content: [],
});
expect(result.code).not.toBe(0);
expect(result.stderr).toContain("possible input truncation");
expect(result.stderr).not.toContain(privatePromptSentinel);
```

- [ ] Extend `before_provider_request` to call `accounting.begin(event.payload)` and validate lock and session before physical send. Return `undefined` to preserve payload. Handle every failure locally by latching and aborting. On `after_provider_response` reset response state for that attempt before raw events. On `provider_stream_event` check `event.provider`, `event.api` and `event.model` and pass `event.data` to `observe`. Do not confuse a null intermediate usage frame with a missing final count.
- [ ] At assistant `message_end` ignore other roles. For an ordinary `error` or `aborted` clear the attempt and release the reservation, preserve the original message and distinguish cancellation from transport failure. Do not erase an existing runtime failure. For a completed assistant including tool and length stops, finish accounting, reject any unverified or suspect answer and require successful `session.complete()` before accepting a verified result. Check ownership again after renewal. On success update the footer with the reconciled input. Clear on every path, aborted stream without completion, `agent_settled`, retry replacement, compaction and teardown.
- [ ] On failure abort and return the same-role replacement below. Pi applies that replacement in place before persistence and tools. Use a stable nonretryable message, with detailed diagnostics through `Output`. Never rely on `turn_end`, throwing alone or a UI warning. Mark already streamed text unreliable. Keep the separate `tool_call` gate and recheck the process latch on every continuation.

```ts
return {
  message: {
    ...event.message,
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage:
      "Magpie blocked this unreliable response. Relaunch after correction.",
  },
};
```

- [ ] Show `input unverified` or `possible input truncation`, estimate, raw, reconstructed, active window, shortfall and threshold where known. Recommend checking server usage/context and trying a shorter fresh session. Never print prompt contents. For ordinary transport failures remember the last terminal outcome separately, clear it on recovery and mark failed one-shot work nonzero at `agent_settled`, preserving successful recoveries. Confirm JSON mode through the actual process exit code.
- [ ] Test text and JSON print, RPC follow-up/steering queued before failure, fresh input after failure, reload, fork, switch and reselect after the latch. Assert no second send or write even if restoration succeeds. Test a fully cached turn and a split of `input=5001`, `cacheRead=1500` and `cacheWrite=500` for raw `7001`. Include malformed, conflicting and absent usage, transport loss, abort, a 503 retry, multi-turn read results, healthy writes, fresh compacted estimates, and lost residency at the pre-send and completion boundaries. Require the original assistant or same-role failure in final public JSON events and session history, never executable calls from a rejected response.
- [ ] **Green.** Repeat the focused command. Run `pnpm --filter @avandar/magpie test --no-file-parallelism` then `pnpm test:scripts scripts/magpie-eval/launchProbe scripts/magpie-eval/baseline scripts/magpie-eval/barePi --no-file-parallelism`. Verify the existing current-versus-legacy golden comparison, absent reasoning fields, stock system/addendum and tool order `read, bash, edit, write, vcc_recall`. Document threshold, streaming caveat and restart remedy. Run the common gate and `git commit -m "Stop unverified Magpie responses before tools or retries"`.

### Task 10: Supervise live verification and record release evidence

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

High-risk: yes

**Files** are row 10 only. This is a verification and documentation unit. The commands below use disposable local inputs outside the repository. No new production flags or permanent probes. Any behavioral correction goes back through its owning red test, green test and reviews, followed by affected live checks again.

- [ ] **Entry gate.** Run `SKIP_SKILLS_INSTALL=1 pnpm check` before live work. Use `set -o pipefail` and check that `curl` and `jq` are available for the inspections. Require format, lint, both type checks and package and scripts suites green. Confirm exclusive supervised access for the duration. Use the prescribed local host only. Do not send a prompt to establish readiness. Create scratch space and enter the following shell setup once. Preserve the absolute entry point across directory changes.

```sh
root=$(git rev-parse --show-toplevel)
main="$root/birds/magpie/src/main.ts"
scratch=$(mktemp -d)
mkdir -m 700 "$scratch/project" "$scratch/home"
export MAGPIE_HOME="$scratch/home/magpie"
cd "$scratch/project"
printf 'M3-CANARY-71\n' > canary.txt
origin=http://127.0.0.1:11434
inspect_magpie() {
  date -u
  node -p 'process.availableMemory()'
  curl -qfsS --noproxy '*' --max-time 3 "$origin/api/ps" |
    jq -e '[.models[] | {name,digest,context_length,size,size_vram,expires_at,runner:.details.runner}]'
}
curl -qfsS --noproxy '*' --max-time 3 "$origin/api/version"
curl -qfsS --noproxy '*' --max-time 3 "$origin/api/tags" |
  jq -e '.models[] | select(.name=="inkling-2-mini-128k" or .name=="inkling-2-mini-128k:latest") | {name,model,digest,size}'
curl -qfsS --noproxy '*' --max-time 3 "$origin/api/show" \
  -H 'Content-Type: application/json' -d '{"model":"inkling-2-mini-128k"}' |
  jq -e '{details,parameters,capabilities,default:.thinking.default,architecture:.model_info["general.architecture"]}'
inspect_magpie
```

- [ ] Stop on failed inspection. Compare to the exact pin, configured context, MLX and required memory. The planning-time read of Ollama 0.40.21 showed `20188097699` installed bytes, blank tag family/quantization, show `thinking.default=high` and empty PS. Recheck now. For cold verification wait for natural absence and required free memory. If other work prevents a safe cold observation record it as pending and continue independent checks. Never force an unload, modify a tag or start generation alongside other work.
- [ ] **CLI precedence.** Run the following commands sequentially. Require successful network-free help/version, failing flag refusal and unchanged inventory. Correlate with zero-request controlled probe evidence. No server disruption as a control.

```sh
node "$main" --help
node "$main" --version
node "$main" --pi-help >/dev/null
refusal=0
node "$main" --model other --print "Do not run" || refusal=$?
test "$refusal" -eq 1
inspect_magpie
```

- [ ] **Cold and idle.** From an empty inventory inspect memory immediately before launch. Run `node "$main" --no-session` on a real TTY. Observe startup, unknown input footer, loaded size, full GPU and exact active window before entering a prompt. From a second shell with the same inspection function perform only `inspect_magpie` at startup, then after `sleep 125`, another `sleep 125` and `sleep 70`. This is over five idle minutes. Record timestamped expiry advances, absence of foreign changes and stable footer. Require at least nine minutes immediately after each requested lease, allowing measured observer delay. Check actual warm PS fields, load completion shape and expiry encoding against controlled fixtures. Capture sanitized load metadata via a temporary parent-only fetch observer if the response shape needs confirmation. Never infer it from success alone.
- [ ] **After idle.** After the last idle reading ask “Use read on canary.txt and return its single line. Do not modify anything.” Require a real read tool turn and correct value without model reload. Check post-response expiry and verified footer. Exit normally. Read PS immediately and after `sleep 130`. Require no further refresh from this child and no unload. While still resident, repeat `node "$main" --no-session --print "Reply with OK."` and inspect again. Require a warm start, consistent model, no cold load or forced longer-lease reduction. Keep the second shell read-only.
- [ ] **Calibrate.** Use a temporary, explicit observation-only extension in the scratch directory for a separate session. The following code writes numeric evidence to stderr, never input content. It returns no event replacement. Verify results alongside a normal launch without the observer.

```sh
cat > "$scratch/counts.mjs" <<'COUNTS'
export default function observe(pi) {
  let estimate, raw, rawRead, rawWrite, turn = 0;
  pi.on("before_provider_request", ({ payload: { messages, tools } }) => {
    estimate = Math.ceil(Array.from(JSON.stringify({ messages, tools })).length / 4);
    raw = undefined;
  });
  pi.on("after_provider_response", () => {
    raw = rawRead = rawWrite = undefined;
  });
  pi.on("provider_stream_event", ({ data }) => {
    if (data?.usage != null) {
      const usage = data.usage;
      raw = usage.prompt_tokens;
      rawRead = usage.prompt_tokens_details?.cached_tokens ??
        usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
      rawWrite = usage.prompt_tokens_details?.cache_write_tokens;
    }
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") {
      return;
    }
    const { input, cacheRead, cacheWrite } = message.usage;
    const reported = input + cacheRead + cacheWrite;
    const threshold = Math.max(2048, Math.ceil(estimate * 0.30));
    const shortfall = estimate - reported;
    process.stderr.write(JSON.stringify({ turn: ++turn, estimate, raw, rawRead, rawWrite, input,
      cacheRead, cacheWrite, reported, threshold, shortfall,
      margin: threshold - shortfall, stop: message.stopReason }) + "\n");
    estimate = raw = undefined;
  });
}
COUNTS
node --input-type=module <<'CODE' > sample.ts
console.log(Array.from({ length: 800 }, (_, index) =>
  `export const sample${index} = (value: number) => value + ${index};`).join("\n"));
CODE
node "$main" --no-session -e "$scratch/counts.mjs" 2>"$scratch/metrics.log"
```

- [ ] In the same session submit these prompts one at a time, waiting for each complete answer. “Reply with one short sentence about birds.” Then “Use read to inspect sample.ts and tell me the last function name.” Then “Using the same source already in context, what does sample799(1) return?” Then “Use read on canary.txt and report the value together with the previous result.” Ensure the file fits the read limit or request the final lines explicitly. Record one row per provider turn including each tool continuation. Require `sample799`, `800` and the scratch canary value. Repeat the long prefix in the same session to seek an actual cache hit. Exit before running another session.
- [ ] Inspect `grep '^{"turn":' "$scratch/metrics.log"`. Require positive raw equal to the reconstructed input, positive margin and no false stops on intact samples. Record exact observed cache splits, including a repeated-prefix multi-turn sample. If the server omits the breakdown, document that limitation, distinguish absence from observed zero, and cite the nonzero controlled split in Task 9. An absent `rawRead` or `rawWrite` key means the raw field was omitted. Reconcile reported numeric fields with the corresponding pi values. Never claim a cache hit from latency. Retain the gross-shortfall negative control. Escalate genuine discrepancies with sanitized evidence before acceptance. Do not loosen checks or tune silently.
- [ ] **Evidence and cleanup.** Inspect final inventory, compare foreign identities and changes with the initial snapshot, and leave the finite lease to expire. Record UTC, versions, tested revision, digest, installed and available bytes, active context, loaded/VRAM bytes, expiry observations, footer transitions, exit codes, calibration table and actual pass/fail/pending status in `docs/magpie-runtime.md`. Include no personal paths, prompt text, private output, screenshots or raw transcripts. Return via `cd "$root"`. Remove only this run's owned temporary files after all children exit and evidence is summarized.
- [ ] **Final verification.** Link the runtime guide from `docs/architecture.md`. Check no stale current-bird readiness description remains. Run the commands below. Expect no protected diff or unexpected scripts changes and a green full gate. Report any failure with its command and output. An unrun live check remains pending even with green CI.

```sh
base=c597c2d4d816b30502470a9e3cd2dca3cb9b69d7
git diff --exit-code "$base" -- packages/core birds/magpie-legacy evals/magpie \
  birds/magpie/SYSTEM.md birds/magpie/vendor skills-lock.json \
  scripts ':(exclude)scripts/magpie-eval/launchProbe/fakeOllama.ts'
git diff "$base" -- pnpm-lock.yaml birds/magpie/package.json
git diff --name-status "$base"
git status --short
SKIP_SKILLS_INSTALL=1 pnpm check
```

- [ ] Run the common staging and verification gate. Commit with `git commit -m "Document Magpie runtime guarantees and supervised M3 evidence"`. Verify clean status and record the resulting local SHA. Never mark M3 accepted without all mandatory proofs.

## Test & Verification Matrix

Execute in order within each row and one row at a time. Each row maps to the exact commands or supervised sequence in its tasks. A green policy test alone never proves a bundle property.

| Criterion                | Controlled evidence                                                                                                                                                                             | Real pinned CLI and supervised evidence                                                                                      | Pass condition                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 1. Health and identity   | 1, 2. Missing/unrelated tags, conflicting aliases, wrong digest, remote and duplicate entries, blank tag details, malformed show, duplicated directives, configured versus architecture context | 4, 10. Actual launch with synthetic drift, then local version, tags, show and PS                                             | Exactly one prescribed local build, high default and correct active window, zero chat probes                           |
| 1. Admission             | 3. Greater of installed bytes or 24 GiB plus 8 GiB, equality and ±1 byte, unknown memory, second-read race, partial GPU, bad runner, PS drift                                                   | 4, 10. Wrapper no-spawn failure and supervised cold then warm run                                                            | Safe cold load only after final empty check, proof after every operation, warm target validated in place               |
| 2. Fail closed           | 2, 4, 7. 3 s/60 s through body, aborted request, redirect, proxy, invalid JSON, server errors and unexpected destinations                                                                       | 4, 8. CLI help/version/engine help, locked flags, child drift, refused restoration, retry and live second listener           | No rejected spawn or send, zero redirect/proxy sink hits, useful stderr and correct exit                               |
| 2. Isolation and wire    | 1, 4, 8, 9. Registry exclusivity, hostile root snapshots, signal and private view cleanup                                                                                                       | Unchanged `launchProbe`, `barePi` and `baseline` suites including legacy/current parity, opt-out and forbidden switch probes | Frozen hashes and goldens, explicit choices, stock prompt, ordered tools and omitted fields unchanged                  |
| 3. Input proof           | 5. Unicode JSON, floor, relative boundary, unsafe or conflicting counts, larger reports, cache reads/writes, retries, abort, new and compacted turns                                            | 9, 10. Real SSE, final usage-only frames, long code, short prose, tool results, repeated prefix, cache evidence              | Each intact turn reconciles to raw with positive margin, no false stops, no prior count reused                         |
| 3. Unsafe action         | 5, 9. Gross shortfall, absent frame, malformed usage and failed completion lease                                                                                                                | 9. Real write positive control, then rejected write, session history, RPC queues, reload/switch, text and JSON               | No marker, tool execution, successful final content, retry or follow-up on failure. Failure stays latched              |
| 4. Lifetime and display  | 6 through 9. Fake timer, generation longer than tick, in-flight renewal, error, teardown, stale callback, replacement, UI snapshots                                                             | 8 through 10. TUI, RPC and print, over five idle minutes, tool turn, wait beyond one tick after exit                         | One timer, no concurrent lease/chat, footer accurate, streams parse, nonzero failed one-shot work, no further renewals |
| 5. Non-interference      | 3, 6, 7. Foreign only, mixed, longer/indefinite leases, race, shortened lease warning, exact body and target capture                                                                            | 10. Compare inventories and expiry before, during and after, wait for safe conditions                                        | No foreign mutation, cold load beside another resident, context override, unload, stop, deletion or infinite request   |
| Documentation and branch | Each task updates its docs. Task 10 checks protected paths and current importer diff                                                                                                            | `SKIP_SKILLS_INSTALL=1 pnpm check` on Node 24.19.0 including scripts, repeat after fixes                                     | No skipped required live gate, sealed drift, generated skill edits, unreviewed fixes or remaining failures             |

## Final review

help-me-pick: bug-hunting-and-code-review L4 (hours=3 cause=known material=unfamiliar stakes=high verified=no)

- [ ] After verification request independent whole-branch review from the original M3 branch base. Require specific evidence for no send after a failed hook, no tool after unreliable input, no stale renewal, no mutation of foreign residents, intact sterile launch and both frozen arms. Check that live evidence names the tested implementation and any pending observations.
- [ ] Return findings to an implementer with a failing regression first. Repeat spec and quality reviews, affected full checks and live proofs. Repeat the originating whole review for critical findings. Follow the controller's ordered finishing procedure for available repository review skills and artifact lifecycle, without relay or Claude. Keep the branch local and return results to the coordinator.
