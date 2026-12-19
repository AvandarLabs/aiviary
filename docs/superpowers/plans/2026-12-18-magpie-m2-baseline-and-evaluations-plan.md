# Magpie M2 Baseline and Evaluations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Freeze isolated M1 as an independent command and measure its timed solves and joint-solve costs against bare pi on seven offline tasks.

**Architecture:** Core supplies opt-in isolation before pi bootstraps. The birds own independent inputs and an evaluation-only Node wrapper runs the stock CLI. A serial supervisor owns the local relay, deadlines and sanitized evidence while smevals owns runs and grades, and Harbor owns trials and verification.

**Tech Stack:** Type-stripped TypeScript, Vitest, pnpm, Python for Harbor integration, uvx, Docker Compose, local Ollama.

**Spec:** [Approved D6 through D10](../specs/2026-12-18-magpie-m2-baseline-and-evaluations-design.md) at `3e0bc7f9821a55e5dbc9fd055c7f8783b66e5387` on `feat/magpie-m2`. Read both documents, `AGENTS.md`, `docs/architecture.md` and `docs/rules/{typescript,typescript-backend,node,cli-typescript,cli-ux,monorepo}.md` before execution.

## Global Constraints

- Product Node >=22.19.0, evaluation Linux Node 26.15.0, pnpm 10.30.3, `@earendil-works/pi-coding-agent` 1.8.0, `@sting8k/pi-vcc` 0.13.1. Preserve M1 through the freeze. No pi patch, SDK reimplementation, workflow features, tuning, roles, product budgets, installations of models, provider selection, research cleanup or benchmark publication.
- One local `ollama/inkling-2-mini-128k` through M9. No hosted calls, parallel generations, eviction, personal credentials, shared bird configuration or changes to ordinary pi, Crow or Pigeon. Keep settings, sessions and provider definitions independent. M10 owns subsequent comparisons.
- `smevals@0.2.0` and `harbor@0.30.0` only. Keep all task, resource, model, verifier, budget, inclusion and privacy changes behind explicit review before scoring. Fail closed on missing pins. No substitute tasks or repeated scored losses.
- Run from the repository root. Run `pnpm skills`. Export `SKIP_SKILLS_INSTALL=1` before dependency commands. Never edit `skills-lock.json` or generated skills. Use workspace links, named exports, documented public APIs, readonly inputs, small functions (45 lines maximum), erasable ESM, `.ts` imports and Zod at trust boundaries. Validate environment in entry modules.
- Work locally on this branch, one check at a time. Use temporary homes and fake providers only in default tests. Never use personal directories or a real model there. No push, PR, merge or publication.

## Review Focus

1. A stale `.pi/commands` and broken settings must survive even engine help with their exact bytes and links intact (2, 6).
2. An option consuming `--` must not hide a subsequent redirect. An actual delimiter must preserve message data (3).
3. A selected session or replacement pointing through a symlink must fail before reading the target (4, 6).
4. A detached writer and a late final usage frame must leave the deadline snapshot intact and the next slot blocked until accounting completes (14, 15).
5. An interrupted commit of a pair must preserve evidence, avoid mixing groups and never grant a second chance for a measured loss (22).

---

## File map and execution convention

| Root                                                                            | Responsibility                                                                                                                                                                         |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src`                                                             | Existing `launch/launch.ts` resolves pi and builds ordinary argv/env. `runBird/runBird.ts` chooses the launch. New helpers isolate the opt-in path. Only `index.ts` is public.         |
| `birds/magpie`, `birds/magpie-legacy`                                           | Complete current and frozen packages. `scripts/birds/birds.ts` already discovers each bin under `birds/*`.                                                                             |
| `scripts/magpie-eval`                                                           | Root tooling, supervisor and tests. `scripts/tsconfig.json` includes this tree and `scripts/vitest.config.ts` includes `scripts/**/*.test.ts`. No extra workspace or root source file. |
| `evals/magpie`                                                                  | Versioned manifests, public fixtures, hidden checks, native entry points and deployment inputs. Keep TypeScript logic in the checked scripts tree.                                     |
| `docs/architecture.md`, `docs/magpie-baseline.md`, `docs/magpie-evaluations.md` | Launch contract, freeze record and operator runbook respectively. Update the named doc with each behavior change.                                                                      |

Paths in braces expand to the listed alternatives. All interfaces below are new unless called existing. Test fragments show assertions inside the named Vitest case with the described local fixtures. Use `Readonly<T>` for named input records. Evidence field definitions follow D10's record table.

For each numbered task run the focused command twice, first after adding the test and again after implementation. Require the described red result, then all selected tests green with nonzero test counts. Resolve setup failures separately. Before each local commit run `pnpm test && pnpm test:scripts && pnpm lint` or the stronger `pnpm check` where marked. Format only touched files. Stage only listed task changes, inspect `git diff --cached --stat` and use the supplied commit message. No unrelated lock changes. For baseline intake use `pnpm test:scripts scripts/magpie-eval/ --passWithNoTests` only before tests exist. Strict lint is `pnpm lint`. Full `pnpm check` includes format, lint, both type checks and both test suites.

### Task 1: Resolve and authenticate the pinned CLI

help-me-pick: implement L4 (hours=1.5 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `packages/core/src/pinnedPi/{pinnedPi.ts,pinnedPi.test.ts,integrity.json}`. Edit `packages/core/{package.json,src/launch/launch.ts}`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`.

**Interfaces:** Reuse existing `resolvePiPackage(): PiPackage` for the core-relative lookup. Add `resolvePinnedPi(): Promise<PinnedPi>` with `PinnedPi = { root: string, cliPath: string, version: '1.8.0' }`. Keep ordinary resolution unchanged.

- [ ] **Red.** `it('rejects substituted engines before spawn')`. Against package copies change name, version, entry, chunk bytes and a symlink target individually. Require `await expect(result).rejects.toThrow()` for each and `expect(decoyCalls).toBe(0)` with a PATH pi decoy.
- [ ] Run `pnpm --filter @avandar/aiviary-core test src/pinnedPi/pinnedPi.test.ts src/launch/launch.test.ts`. Expect failure when the current resolver accepts drift or the new verifier is absent.
- [ ] Pin Zod 4.1.12 via a pnpm catalog and core dependency for external parses. Use `SKIP_SKILLS_INSTALL=1 pnpm install --offline` with the prepared store. Check the importer and catalog diff. Keep the existing pi pin.
- [ ] Verify the package against the lock's SHA-512 tarball integrity using a trusted cached distribution at pin creation. Record the SRI and sorted relative file SHA-256 inventory of the extracted distribution, excluding installed dependency links. Compare installed bytes and real paths to this inventory before isolated spawn. Require `@earendil-works/pi-coding-agent`, `1.8.0` and `bin.pi = dist/bundle/cli.js` within root. Reject missing or extra runtime files. Never compare the SRI directly to one file.
- [ ] Keep path-taking validation internal for tests. Use absolute real `process.execPath` and verified real bin, argv arrays, no shell, global install, PATH lookup for pi, npx or executable override.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/architecture.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Verify the pinned pi distribution for isolated launches"`.

### Task 2: Prevent startup migration in a private package view

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `packages/core/src/privateLaunch/{privateLaunch.ts,privateLaunch.test.ts}`.

**Interfaces:** `createPrivateLaunch(options: { home: string, cwd: string, pi: PinnedPi }): Promise<PrivateLaunch>` returns `{ root, agentDir, packageDir, dispose }` with absolute string paths and `dispose(): Promise<void>`.

- [ ] **Red.** `it('shields commands before startup settings')`. In disposable cwd seed invalid `.pi/settings.json`, `.pi/commands/x.md` and a dangling candidate link. Run actual bundled help and RPC against the view. Assert `expect(after).toEqual(before)`, `expect(createdProjectEntries).toEqual([])` and `expect(help).toContain(configDir)`. Compare a clean stock prompt with the isolated one after substituting only the documentation root.
- [ ] Run `pnpm --filter @avandar/aiviary-core test src/privateLaunch/privateLaunch.test.ts`. Expect failure on project migration, settings access or missing view.
- [ ] In a safe home create a fresh exclusive `launch` directory (0700), using a fresh random sibling on collision for concurrent ordinary launches. Never adopt existing state. Reject escaping parents, aliases and unsafe links. A fresh evaluation home always gives `/run/m2/home/launch`.
- [ ] Copy verified package metadata changing only `piConfig.configDir` to a cryptographically random absent single component. Check with lstat in cwd and applicable ancestors, including dangling links. Recheck before spawn. Inside `package` link pinned read-only `README.md`, `CHANGELOG.md`, `docs`, `examples`, `schemas` and `dist` including assets. Set `PI_PACKAGE_DIR` to this view. Never create the component in the project or move, rename, lock or edit project or package files.
- [ ] Use the real bin with private HOME and agent paths in the probe. Verify lookup, unchanged cwd, docs paths, no generated component in model input and no launch on view failure. Require the verified package inventory and successful bundled lookup test before enabling this policy. Clean only the owned launch tree on partial creation and disposal.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/architecture.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Shield project resources before pi migrations"`.

### Task 3: Parse isolated requests and preserve explicit local choices

help-me-pick: implement L4 (hours=1.5 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `packages/core/src/isolatedArgs/{isolatedArgs.ts,isolatedArgs.test.ts}`. Keep opt-out `parseBirdRequest` behavior covered in `packages/core/src/runBird/runBird.test.ts`.

**Interfaces:** `parseIsolatedArgs(argv: readonly string[]): { request: BirdRequest, args: string[] }` and `resolveLocalInputs(options: { args: readonly string[], cwd: string, userHome: string }): Promise<string[]>`. Throw actionable errors for forbidden requests.

- [ ] **Red.** `it('distinguishes option values from the real delimiter')`. Assert `expect(parseIsolatedArgs(['--name','--','--model=x']).request).toBe('model-flag')` and `expect(parseIsolatedArgs(['-a','--','--provider','x']).args).toEqual(['--','--provider','x'])`. Cover each redirect with split, equals and missing values, prompt text resembling flags and help precedence.
- [ ] Run `pnpm --filter @avandar/aiviary-core test src/isolatedArgs/isolatedArgs.test.ts src/runBird/runBird.test.ts`. Expect failure because the old parser uses the first raw delimiter.
- [ ] Mirror 1.8.0 `dist/cli/args.js` value consumption including optional print/list-models operands. Prioritize real help, engine help, standalone version then locked flags before I/O. Reject `--model`, `--models`, `--provider`, `--agent-dir`, `--session-dir`, `--api-key`, equivalent auth/config/package/MCP management paths and remote sources. Account for pi's independent early `--agent-dir` scan even in a value position. Represent an explicit literal prompt that collides with the early scan using a private byte-identical prompt file. Reject any remaining ambiguous redirect before pi sees it. Remove approval switches before the delimiter only.
- [ ] Resolve explicit `--skill`, `-e`/`--extension`, `--prompt-template`, `--theme`, matching `--use-theme`, `--system-prompt`, `--append-system-prompt` and `@file` against original cwd/home including tilde. Keep literal text, argument order and actual post-delimiter data including pi's explicit file semantics. Reject implicit siblings and nonlocal package specifiers. Verify no selection carries into another launch.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/architecture.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Parse isolated bird requests before startup"`.

### Task 4: Confine ordinary and replacement sessions

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `packages/core/src/birdSessions/{birdSessions.ts,birdSessions.test.ts}`. Edit `packages/core/src/index.ts`.

**Interfaces:** `resolveSessionArgs(options: { home: string, cwd: string, args: readonly string[] }): Promise<string[]>` and exported `assertBirdSession(options: { sessionDir: string, target: string }): Promise<void>` for the existing lock extension.

- [ ] **Red.** `it('keeps same-bird history across replacement')`. For `/work/a:b` assert `expect(dir).toBe(join(home,'agent/sessions/--work-a-b--'))`. Reject traversal, prefix lookalikes, linked directories/files including dangling targets, foreign absolute paths, ambiguous IDs and invalid session IDs. Verify `expect(foreignReads).toBe(0)`.
- [ ] Run `pnpm --filter @avandar/aiviary-core test src/birdSessions/birdSessions.test.ts`. Expect failure without pre-open confinement.
- [ ] Match `dist/core/session-manager.js` encoding exactly. Resolve absolute cwd, strip one leading slash or backslash, replace every slash, backslash and colon with a hyphen and wrap in double hyphens. Validate the home, sessions root, selected directories and files without following symlinks, including candidates pi enumerates for continue or resume. Check resolved containment and forwarded paths again before open. Reject unsafe aliases.
- [ ] Supply one absolute `--session-dir` for ordinary history, preserve deliberate `--no-session`, new, continue, resume picker, session ID/path and fork. Do not auto-resume. Restrict path-based reads including export. Validate target session cwd before replacement and ensure the view's generated config component is absent there. Use the validated private package metadata for the live check. A session with an invalid destination cannot trigger cwd changes or startup reads. Keep later replacement checks in the existing model lock (Task 5).
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/architecture.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Bound session selection to bird history"`.

## Launch and freeze contract for Tasks 5 to 9

Each arm independently generates `models.json` containing only `providers.ollama`. Use `baseUrl=http://localhost:11434/v1`, `api=openai-completions`, placeholder `apiKey=ollama`, one model with both id and name `inkling-2-mini-128k`, `input=["text"]`, `contextWindow=131072`, `maxTokens=32768` and `compat.maxTokensField=max_tokens`. No seed, sampling or reasoning overrides. Record actual defaults and omissions. Thinking off says nothing about server reasoning.

In sterile single-use Linux containers use cwd `/app`, UTC, `C.UTF-8`, fixed PATH, `/opt/m2/bin/node`, read-only runtime `/opt/m2/workspace`, fresh `/run/m2/home` and `/run/m2/home/launch/package` for both arms. The only wrapper home override for B is `MAGPIE_LEGACY_HOME`. A uses its own fresh directory at the same logical location. Use the same explicit absolute `/run/m2/home/agent/sessions/--app--` in these disjoint filesystems. Do not use `--no-session` in evaluations.

```bash
common=(--offline --no-approve --no-skills --no-extensions --no-mcp
        --no-prompt-templates --no-themes --no-context-files)
model=ollama/inkling-2-mini-128k
fixed=(--model "$model" --models "$model")
output=(--session-dir "$sessions" --mode json --print)
"$node" "$piBin" "${common[@]}" "${fixed[@]}" "${output[@]}"
"$node" "$legacyMain" --mode json --print
```

These are argv contracts. Dispatch directly without a shell. B expands to the same final child as A prefixed after `piBin` with one `--extension` per row below, then `--append-system-prompt` with packaged `SYSTEM.md`, `--theme` with generated JSON and `--use-theme` with its name. Ordinary Magpie follows this order with its own identity and chosen user arguments in place of the evaluation mode/print pair.

| Order | Exact B resource                       | Contract                                                                                                                                                  |
| ----- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `packages/core/extensions/branding.ts` | Brand, header and generated theme dependencies pinned                                                                                                     |
| 2     | `extensions/magpieModelLock.ts`        | Fixed selection and restoration                                                                                                                           |
| 3     | `vendor/read-dir-redirect.ts`          | Directory limit 200                                                                                                                                       |
| 4     | `vendor/repetition-loop-abort.ts`      | Threshold 3, window 12, stop 3, text guard on, minimum period 64, repeats 3                                                                               |
| 5     | Resolved `@sting8k/pi-vcc/index.ts`    | `overrideDefaultCompaction`, `summarizeBranches` and `smartKeepTail` true, `debug` false, `skipForProviders`, `skipCustomTypes` and `trackCommands` empty |

Preserve both guards from `alisorcorp/pi-small-model-addons` revision `e251d0bb5b650b30b395b61cd8de901533b3944a`. A has the stock prompt, default theme, no extensions or tool flags. Both have stock `read`, `bash`, `edit`, `write` definitions and results apart from M1 failure hooks. B also has `vcc_recall`. Declare empty skills, templates, MCP, extra plugins and project/personal instructions. No write guard or measurement extension.

### Task 5: Opt current Magpie into isolated launch

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Edit `packages/core/src/{index.ts,launch/launch.ts,runBird/runBird.ts,runBird/runBird.test.ts}`, `birds/magpie/{src/main.ts,src/main.test.ts,extensions/magpieModelLock.ts,src/model/MagpieModelHelpers/MagpieModelHelpers.ts,src/model/MagpieModelHelpers/MagpieModelHelpers.test.ts}`. Create `packages/core/src/isolatedPi/{isolatedPi.ts,isolatedPi.test.ts}`.

**Interfaces:** Extend `BirdDefinition` with optional `isolation?: { writeModels: (agentDir: string) => Promise<void>, checkModel: () => Promise<{available:true} | {available:false,message:string,fix:string}> }`. Export `runIsolatedPi(options: IsolatedOptions): Promise<number>` and type from core. `IsolatedOptions` contains home, cwd, env, args, lockedModel (existing shape), writeModels and optional bird (with isolation). No caller-supplied executable.

- [ ] **Red.** `it('starts without touching persistent provider state')`. Seed corrupt registry and settings. Assert `expect(savedBytes).toEqual(original)`, `expect(Object.keys(providers)).toEqual(['ollama'])`, `expect(tagsCallsOnHelp).toBe(0)`. Remove obsolete merge expectations, keep missing server/model and actionable fix cases. Assert ordinary opt-out still passes settings, keys and resources.
- [ ] Run `pnpm --filter @avandar/aiviary-core test src/isolatedPi/isolatedPi.test.ts src/runBird/runBird.test.ts && pnpm --filter @avandar/magpie test src`. Expect failure on persistent registry reads or inherited environment.
- [ ] Branch in `runBird` before ordinary home preparation. Parse once using Task 3. Help and version do no preparation. Engine help uses the private view without readiness, installs or network. Retain existing opt-out code. Replace main's prelaunch merge with callbacks `writeMagpieModelsConfig(agentDir): Promise<void>` (exclusive fresh write) and `checkMagpieModel()` (local tags, 3000 ms, redirects denied). Use the fixed provider contract above. Preserve missing-model diagnostics.
- [ ] Compose Tasks 1 to 4. Build child env from scratch with terminal, locale, executable search and shell essentials only, private HOME/USERPROFILE, XDG config/cache/data/state, temp, `PI_CODING_AGENT_DIR`, `PI_PACKAGE_DIR`, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1` and bird-only `AIVIARY_BRAND`/`AIVIARY_BIRD_VERSION`. Strip every inherited control, credential, proxy, telemetry, shell/Node injection, package path and overlapping prefix. Write `enableAnalytics: false`. Resolve only the exact bird home override. No ordinary settings merge or resource scan. Test both policy selection and opt-out compatibility. Ordinary isolation cannot sandbox commands a person runs or explicitly trusted extensions.
- [ ] Use the ordered launch contract above, existing `buildPiTheme` and explicit bird-owned paths. Set `extensionPaths` to list the lock, guards and resolved VCC in order, prepending core branding once. Never call `findBirdResources` on this path. With no bird allow only the evaluation output form and fresh sessions. Relay exit code, forward signals, wait for child and dispose in finally on success, failure or signals. Never reuse an abandoned home.
- [ ] Within `magpieModelLock.ts` guard `session_before_switch` via Task 4 before opening `targetSessionFile`, using the validated custom session directory. Reassert the lock on session start/restoration and `model_select` with existing `restoreMagpieModel`. Prevent generation on unavailable restoration. Update isolated help for home, history, explicit inputs and denied options. Remove persistent merge and generic environment claims for this policy. Export existing `Output`, `askIfMissing` and `selectOption` from `packages/core/src/index.ts` before sealing the shared code. Cover these additive exports in the core test so Task 23 can import them without deep paths.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/architecture.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Run Magpie with explicit isolated M1 resources"`.

### Task 6: Prove isolation on the real bundled executable

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/launchProbe/launchProbe.ts`, `scripts/magpie-eval/launchProbe/launchProbe.test.ts` and `scripts/magpie-eval/launchProbe/observe.mjs`. Extend `birds/magpie/src/main.test.ts`.

**Interfaces:** Test-only `probeLaunch(options: { entry: string, args: readonly string[], cwd: string }): Promise<Probe>` returns exit, observed reads/writes/spawns/connections, argv/env, prompt sections, tools, requests and before/after inventories in memory.

- [ ] **Red.** `it('cannot read ambient state during bootstrap or replacement')`. Assert `expect(protectedOperations).toEqual([])`, `expect(wireText).not.toContain(sentinel)` and `expect(after).toEqual(before)` excluding expected new own sessions. Include a positive detection control with a deliberately read decoy so a broken observer fails.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/launchProbe/launchProbe.test.ts`. Expect failure until the probe detects a known read and the isolated run is clean.
- [ ] Use a disposable test driver to observe Node child creation and inject test-only preloads before the actual bundle. Intercept filesystem sync, async and enumeration, child process and connection attempts. Provide a loopback fake tags/chat stream or intercept transport before any real connection. No production bypass or real port takeover. Compare protected tree modes, hashes, link targets and lock events. Allow only ancestor `.agents/skills` stat.
- [ ] Seed home, plain pi, all bird homes, trusted project and ancestors with settings-selected packages, shell prefixes, extensions, MCP markers, templates, skills, themes, AGENTS/CLAUDE, SYSTEM/APPEND_SYSTEM, trust, auth, hooks, redirects, keybindings, VCC files, guard variables, proxy and injection markers. Include broken settings and old commands separately.
- [ ] Exercise help, version, engine help, ordinary TUI via disposable PTY, print, RPC, reload, new, continue, resume, fork, failed and signalled launch. Verify explicit local choices with approval, actual delimiter data, foreign switch cancellation before read, locked restored model, clean subsequent launch and unchanged opt-out. Use `ctx.sessionManager.getSessionDir()` for the live switch check.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-baseline.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Exercise isolated startup and session replacement with pi"`.

### Task 7: Snapshot the proven bird and discover its independent bin

help-me-pick: implement L2 (hours=1.5 cause=known material=familiar stakes=none verified=yes)

**Files:** Create `birds/magpie-legacy` with the inventory below. Edit `docs/architecture.md`, `package.json`, `pnpm-lock.yaml`, `.oxfmtrc.json`, `.oxlintrc.json`. Create `scripts/magpie-eval/legacyBin/legacyBin.test.ts`.

**Interfaces:** Use existing `runBird` (internally uses `buildEnvPrefix`) and setup discovery via `pnpm birds list --bin-dir "$binDir"`. No new setup API.

- [ ] **Red.** `it('discovers and starts the frozen command independently')`. In a temporary bin directory expect `expect(list).toContain('magpie-legacy')`, `expect(help).toContain('MAGPIE_LEGACY_HOME')` and `expect(currentHomeReads).toBe(0)` with both prefixes set. Verify the reverse and test link/unlink only there.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/legacyBin/legacyBin.test.ts`. Expect failure with a missing legacy bin.
- [ ] Record the isolated Magpie commit using `git rev-parse HEAD`. Copy just `package.json`, `tsconfig.json`, `vitest.config.ts`, `SYSTEM.md`, `src/{main,main.test,brand,brand.test}.ts`, `src/model/MagpieModelHelpers/{MagpieModelHelpers,MagpieModelHelpers.test}.ts`, `src/model/restoreMagpieModel/{restoreMagpieModel,restoreMagpieModel.test}.ts`, `extensions/magpieModelLock.ts` and `vendor/{LICENSE,read-dir-redirect.ts,repetition-loop-abort.ts}` from the tested bird. Keep exact addendum including Magpie wording and vendor bytes. Mirror only the two vendor ignore entries for legacy in both tools.
- [ ] Set private `@avandar/magpie-legacy`, executable `src/main.ts` (100755), bin and bird:link/unlink to `magpie-legacy`. Update identity, diagnostics, tests, title and presentation. No evolving import, home seeding, glob or runtime Git. Preserve workspace core and exact pi/VCC pins. Add root `magpie-legacy` script `node birds/magpie-legacy/src/main.ts`. Existing workspace glob suffices.
- [ ] Run `SKIP_SKILLS_INSTALL=1 pnpm install --offline`. Require only the corresponding new importer in this diff. Run `pnpm magpie-legacy --help` and `pnpm --filter @avandar/magpie-legacy test`. Verify `~/.magpie-legacy`, `MAGPIE_LEGACY_*` and `~/.magpie`, `MAGPIE_*` never overlap. Add the bird to `docs/architecture.md`.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-baseline.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Freeze isolated M1 in the independent magpie-legacy bird"`.

### Task 8: Launch bare pi without bird setup

help-me-pick: implement L4 (hours=1.5 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/barePi/barePi.ts`, `scripts/magpie-eval/barePi/barePi.test.ts` and `scripts/magpie-eval/barePi/main.ts`.

**Interfaces:** `runBarePi(argv: readonly string[]): Promise<number>` calls Task 5's `runIsolatedPi` with no bird and an owned fresh registry writer. Export `type Arm = "bare-pi" | "magpie-legacy"` and `buildArmArgv(arm: Arm): string[]` for the absolute node, wrapper and fixed arguments.

- [ ] **Red.** `it('runs stock tools from the verified bin only')`. Task 6 probe asserts `expect(toolNames).toEqual(['read','bash','edit','write'])`, `expect(extensionPaths).toEqual([])` and `expect(spawnedDecoy).toBe(false)`. Compare exact final argv to the contract and test hostile homes, pi redirects, corrupt bins and a retry using an occupied home.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/barePi/barePi.test.ts`. Expect failure without an evaluation-only entry point.
- [ ] Reject every argument to the bare wrapper. Resolve A to `/opt/m2/workspace/scripts/magpie-eval/barePi/main.ts` and B to `/opt/m2/workspace/birds/magpie-legacy/src/main.ts`. Reject occupied evaluation state before either wrapper, including any preexisting session or package view. The supervisor always supplies empty A args or exactly `--mode json --print` for B. Restrict input to validated task bytes on stdin. Construct sterile wrapper environments before Node starts, including B's tags check. No inherited cwd paths, resources, session continuation or provider overrides.
- [ ] Write A's provider independently and invoke the same verified engine and private package policy. Test no branding setup, standalone pi/home changes or cross-run session reads. Prove a real session file for both arms. Run B through the full Task 6 matrix too.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-baseline.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Add the clean bare pi reference command"`.

### Task 9: Seal manifests and wire goldens against drift

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/baseline/baseline.ts` and `scripts/magpie-eval/baseline/baseline.test.ts`, `birds/magpie-legacy/baseline.v1.json`, `evals/magpie/{bare-pi.v1.json,comparison.v1.json,goldens/bare-pi.v1.json,goldens/magpie-legacy.v1.json}`. Edit `package.json` and `pnpm-lock.yaml` for direct script dependencies.

**Interfaces:** `verifyBaseline(root: string): Promise<{bareId: string, legacyId: string, commonId: string}>` and `assertWire(options: {arm: Arm, request: unknown}): void`. `Arm` is Task 8's union. Use SHA-256 over deterministic serialized inputs.

- [ ] **Red.** `it('rejects source, order, dependency and semantic drift independently')`. Mutate copies one at a time. Assert `expect(() => assertWire(changed)).toThrow()` even after a source hash refresh. Compare initial current/legacy launches in identical cwd. Then change only current in a temporary copy and assert `expect(afterLegacy).toEqual(frozen)`.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/baseline/baseline.test.ts`. Expect failure without sealed inputs and semantic fixtures.
- [ ] Use catalog Zod for evidence validation and direct locked `yaml@2.9.0` for lock/native parsing. Add only needed root dev importer entries via `SKIP_SKILLS_INSTALL=1 pnpm install --offline`. Record Task 7 source SHA, normalized wrapper/child argv, controlled env and settings, ordered paths, empty sets, dependency identities and transitive peer/optional resolution and SRI from the lock. Hash actual installed closure and owned inputs (excluding self-referential manifests, test and documentation files) including main, model loader/restorer, lock, guards, addendum, brand, VCC entry/tree, package manifests and all core launch, private, theme, header, branding and output dependencies. Bind runtime package manifests to the two arms and shared core only. Hash tooling and root commands separately at campaign creation, so adding the operator entry does not invalidate the bird. Verify `import.meta.resolve("@sting8k/pi-vcc")` in the bird resolves to the pinned `index.ts`.
- [ ] Generate wire goldens once from the actual isolated CLI and fake transport. Compare ordered tool fingerprints, prompt sections, stock behavior, VCC recall and defaults, request fields and omissions. Normalize only declared identity, presentation and path substitutions. Keep task bytes separate. Store hashes and byte counts only. Pin the comparison to both arm IDs and common parameters. Neither bird reads evaluation configuration. Run the source and closure verifier before every evaluation launch, including controls. Keep ordinary legacy launch independent of the evaluation scripts.
- [ ] Make initial parity a recorded freeze check, then compare legacy only to fixed fixtures. Reject input drift before dispatch and changed wire before forwarding a scored request. Document retaining compatible core behavior or separately reviewing a new baseline identity and dataset. Never auto-update from scores.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-baseline.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Pin independent baseline manifests and wire fingerprints"`.

## Inner fixture contract

For each table row expand `<id>` to the task ID and `<file>` to its basename. Commit `evals/magpie/inner/tasks/<id>.yaml`, `evals/magpie/inner/fixtures/<id>/{package.json,README.md,src/<file>,test/public.test.js}`, `evals/magpie/inner/hidden/<id>.test.mjs` and `evals/magpie/inner/reference/<id>/<file>`. Keep hidden and reference trees outside public copies.

| ID in order             | Sole editable file and complete public behavior                                                                                                                                                                     | Red defect and independent hidden examples                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `inclusive-date-filter` | `src/filter.js` exports `filterDates(dates, start, end)` on valid UTC ISO YYYY-MM-DD strings. Inclusive, preserve input and order.                                                                                  | Exclusive end. Check both neighbors, both endpoints and same-day 2024-02-29, unsorted and frozen arrays.                         |
| `stable-dedupe`         | `src/dedupe.js` exports `dedupe(records)` for objects with string or numeric id. Return first records in order without mutation.                                                                                    | Last wins. Check nonadjacent 1, "1", 1, empty input, frozen objects and original order.                                          |
| `csv-quoted-fields`     | `src/csv.js` exports `parseRecord(line)` returning strings for one record. Commas inside quotes, doubled quotes, plain fields, trailing empty fields. Throw SyntaxError on unclosed quotes.                         | Naive split. Check `a,"b,c","d""e",` yields `["a","b,c","d\"e",""]` and reject `"oops`.                                          |
| `cli-exit-status`       | `src/cli.js` takes one JSON argument. Valid input prints compact JSON and LF only, exit 0. Malformed input prints `Invalid JSON\n` to stderr only, missing input `Usage: cli <json>\n` to stderr only, both exit 2. | Error printed on stdout with status 0. Spawn all three cases, assert exact streams and code including whitespace in valid input. |

### Task 10: Prove the four inner repairs with private controls

help-me-pick: implement L2 (hours=2 cause=known material=familiar stakes=none verified=yes)

**Files:** Create `scripts/magpie-eval/fixtures/fixtures.ts` and `scripts/magpie-eval/fixtures/fixtures.test.ts`, all inner fixture paths in the Inner fixture contract, `evals/magpie/inner/{eval.yaml,fixtures.v1.json}`.

**Interfaces:** `loadFixture(id: string): Promise<Fixture>` returns validated id, prompt, allowed path, public tree hash, verifier hash and task digest. Use sorted relative paths, types, modes and content hashes.

- [ ] **Red.** `it.each(ids)('rejects buggy and accepts reference %s')` asserts `expect([buggy.status, fixed.status]).toEqual([1,0])` for targeted `node --test` runs in independent temp copies. Confirm hidden/reference bytes absent before grading and distinct prompt/digest mismatches rejected.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/fixtures/fixtures.test.ts`. Expect failure on missing fixtures, then confirm each buggy case fails for the intended assertion.
- [ ] Create named ESM mini-repositories with no dependencies, public examples and tests. Use `eval.yaml` name `magpie-m2-inner` and description. Each YAML uses matching name and scalar fixture ID plus a complete literal prompt specifying only the permitted file, the table behavior and how to run public tests. Do not require undocumented behavior or grade prose.
- [ ] Pin exact public, hidden, reference, task and scope bytes after formatting. Verify byte-identical public copies in both arms. Keep fixtures immutable before calibration. Never install packages in a trial.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Pin four inner repairs and independent controls"`.

### Task 11: Lock the schedule and pairing contract

help-me-pick: implement L2 (hours=1 cause=known material=familiar stakes=none verified=yes)

**Files:** Create `scripts/magpie-eval/schedule/schedule.ts`, `scripts/magpie-eval/schedule/schedule.test.ts` and `evals/magpie/{schedule.v1.json,outer/tasks.v1.json}`.

**Interfaces:** `buildSchedule(commonId: string): Slot[]` with `Slot` containing campaign contract ID, tier, task, digest, round, pairId, arm, order, agentSeconds and verifierSeconds. A is `bare-pi` and B is `magpie-legacy`.

- [ ] **Red.** `it('runs both smoke pairs before repeats')`. Assert `expect(slots.slice(0,4).map(s => s.task)).toEqual(['inclusive-date-filter','inclusive-date-filter','constraints-scheduling','constraints-scheduling'])`, `expect(slots).toHaveLength(22)` and `expect(totalSeconds).toBe(10800)`. Reject extra slots, unequal inputs and digest or budget overrides.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/schedule/schedule.test.ts`. Expect failure without the interleaved validated schedule.
- [ ] Use the Inner fixture contract and the Terminal-Bench table in Native commands as fixed order. Inner round 1 AB, BA, AB, BA and round 2 BA, AB, BA, AB. Outer AB, BA, AB. Move only the first outer pair immediately after inner pair 1, then finish inner in order and remaining outer. Bind adjacent arms to identical input hashes, runtime, model, clock and budgets.
- [ ] Set inner 300 s agent and 60 s grader, 16 slots totaling 4800 s agent. Outer 6 slots totaling 6000 s agent. Keep staging, model warm-up, calibration, verifier, drain and cleanup outside these ceilings. Reject arbitrary task lists, globs and model overrides.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Define serial M2 pairs and fixed task budgets"`.

## Version 1 evidence fields

| Schema    | Mandatory fields                                                                                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Campaign  | Version, run ID, revision, clean input hashes, machine class, OS/architecture, Node/pnpm/uv/native/dependency versions, platform/image/model digests, configured and active context, output limit, contract, schedule, calibration and gate IDs                                                    |
| Resource  | Arm/config ID, normalized absolute wrapper and child argv arrays, controlled environment, ordered identities/hashes and empty sets, effective provider/request defaults and omissions, tool and section fingerprints, resource byte counts, initial server tokens and signed calibration deltas    |
| Attempt   | Campaign ID, complete Slot, attempt group and validity, fixture/instruction and verifier hashes, config ID, actual order, warm/reload state, UTC start, monotonic elapsed ms, termination latency, task bytes, first-request fingerprints and paired overhead inputs, Execution and Grade          |
| Execution | Exit or signal, supervisor and native timeout flags, terminal reason, turns, requested calls, starts, failures/errors, guard/edit/compaction observations, requests, first prompt, input/cache reads/cache writes/output, interrupted/drained status, delivered bytes, counter source and coverage |
| Grade     | Logical native run and grade or trial IDs, collected/pass/fail counts, verifier status, outcome and numeric reward where applicable, timed pass, success after timeout, evidence completeness and safe reason codes                                                                                |

Use tagged unknowns for unobserved diagnostics. Zero requires a complete observation. Missing required evidence marks a fault. Store one row per actual attempt including invalidated groups. Derive summaries solely from validated records. Expand logical `$INPUTS`, `$SCRATCH` and `$CAMPAIGN` from operator paths or fresh private scratch at replay. Never retain host mappings, raw prompts, responses, reasoning, arguments/results of tools, diffs, headers, secrets, arbitrary errors, environment dumps, transcripts, sessions or native run trees.

### Task 12: Validate and persist sanitized evidence

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/evidence/evidence.ts` and `scripts/magpie-eval/evidence/evidence.test.ts`, `scripts/magpie-eval/evidence/schemas.ts` and `evals/magpie/evidence.v1.json`.

**Interfaces:** Strict versioned Zod schemas define `Campaign`, `Resource`, `Execution`, `Grade` and `Attempt` per the Version 1 evidence table above. Give the Grade fields `complete`, `timedPass` and `successAfterTimeout` boolean types. `saveEvidence(options: { out: string, kind: string, value: unknown }): Promise<void>` accepts only enumerated record kinds and validated values. `readEvidence(out: string): Promise<{campaign: Campaign, resources: Resource[], attempts: Attempt[]}>`.

- [ ] **Red.** `it('rejects leaks before persistence')`. Inject token, path, header, secret, reply, prompt and unknown nested key sentinels in each document and allowed string. Assert `expect(savedFiles).toEqual([])` and `expect(diagnostics).not.toContain(secret)`. Round-trip complete, failed and explicitly incomplete rows.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/evidence/evidence.test.ts`. Expect failure without strict boundaries on writes and reads.
- [ ] Use the evidence table. Require bounded numbers, hashes, typed codes, logical IDs, exact allowlisted argv and env templates and deterministic container paths. Reject unconstrained strings. Validate again on read and recursively scan serialized bytes before retention. Avoid raw Zod error rendering.
- [ ] Keep `campaign.json`, `resources.json`, `attempts.jsonl` and derived `summary.json` outside Git in a private 0700 destination, files 0600. Use exclusive temporaries, fsync and atomic rename. Separate disposable native scratch from retained evidence. Track owned scratch for safe interruption cleanup without publishing a host mapping. Reject symlinks, paths inside repositories, overlapping input/output and destructive cleanup targets.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Validate and retain only sanitized campaign evidence"`.

### Task 13: Constrain Ollama access at the relay

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/relay/relay.ts`, `scripts/magpie-eval/relay/relay.test.ts` and `scripts/magpie-eval/relay/forwarder.ts`.

**Interfaces:** `startRelay(options: { upstream: URL, arm: Arm, begin: (body: Uint8Array) => void, observe: (chunk: Uint8Array) => void }): Promise<Relay>`. `Relay` exposes `cutDelivery(): void`, `drain(): Promise<void>` and `close(): Promise<void>`. Call begin on the original body before forwarding. Reject unrecognized or unsafe request fields, including attempts to redirect inference.

- [ ] **Red.** `it('passes only pinned local chat and filtered tags')`. Against fake upstream verify `expect(forwardedBody).toEqual(originalBytes)` and `expect(deniedUpstreamCalls).toBe(0)`. Exercise wrong or duplicate model keys, method, query, absolute URL, redirect, alternate host, upstream option, parallel call and malformed JSON.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/relay/relay.test.ts`. Expect failure when unrestricted traffic reaches the fake.
- [ ] Resolve the configured local host route at preflight, validate and pin a local address and port for the supervisor. Never follow redirects or caller-controlled routing, proxy or credentials. Expose only `GET /api/tags` filtered to the one local record and `POST /v1/chat/completions` with exact model ID and approved request fields. Use Task 9 wire checks for the initial scored request. Bind later turns, including compaction, to the same local model without requiring the initial conversation fingerprint. Preserve exact accepted payload and streamed bytes with backpressure.
- [ ] Inside a network-disabled task bind loopback `localhost:11434` to a dedicated per-slot Unix socket reaching the supervised relay. Keep management, measurement and upstream access outside. No shared sockets across attempts. Cut delivery independently of upstream measurement and revoke the task endpoint before verification. Test replay of late bytes cannot reach the agent.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Constrain model traffic to a supervised Ollama relay"`.

### Task 14: Reconcile streaming usage and pi events

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/meter/meter.ts` and `scripts/magpie-eval/meter/meter.test.ts`. Extend `scripts/magpie-eval/relay/relay.ts` with typed request-start, byte and end notifications.

**Interfaces:** `createMeter(arm: Arm): Meter` with `begin(body: Uint8Array): void`, `observe(chunk: Uint8Array): void`, `event(line: string): void` and `finish(): Execution`. Return the first-request measurements via `initial(): InitialInput`, with `InitialInput` the section and schema hashes, byte counts, defaults and task bytes subset of Resource. Use request ordinal and turn/call IDs, no raw retention.

- [ ] **Red.** `it('counts each final usage and requested block once')`. Split SSE across UTF-8 boundaries, include duplicate snapshots, cache, compaction and a blocked call. Assert `expect(firstPrompt).toBe(12)` for pi 7+3+2, `expect(output).toBe(9)` for final request outputs 5+4 including reasoning, `expect([calls,starts]).toEqual([2,1])`. Test conflicting counters, lost events and incomplete terminal records.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/meter/meter.test.ts`. Expect failure without independent authoritative accounting.
- [ ] Implement `measureInitial(body: Uint8Array): InitialInput` in `meter.ts` for the first request without storing content. Parse final upstream usage once per request, including compaction. Reconcile corresponding assistant `message_end` only where both exist. Full pi prompt equals input + cacheRead + cacheWrite. Avoid double counting cached inputs, reasoning already in completion_tokens/usage.output, deltas, replays or snapshots. Count assistant turns and requested tool-call blocks by turn and ID even if blocked. Separately count execution starts, failures and observable guard, edit and compaction events.
- [ ] On interruption count delivered bytes at cutoff. Drain upstream only for at most 600 s, with no new actions or generation. Record full completion including tail and mark drained. Require authoritative final usage or independent exact server counters. Never estimate tokens from bytes. A dropped event, unknown stop, failed drain or missing required counter fails evidence and halts dispatch even on loss.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Reconcile tool calls and full server token usage"`.

### Task 15: Supervise a ready task through deadline and shutdown

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

**Files:** Create `scripts/magpie-eval/supervisor/supervisor.ts` and `scripts/magpie-eval/supervisor/supervisor.test.ts`, `scripts/magpie-eval/supervisor/docker.ts` and `evals/magpie/runtime/compose.yaml`.

**Interfaces:** `runSlot(options: { slot: Slot, containerId: string, input: Uint8Array, startNs: bigint }): Promise<{execution: Execution, initial?: InitialInput}>` uses Tasks 8, 13 and 14. `stopSlot(containerId: string): Promise<void>` is idempotent. Parent owns a machine-wide exclusive campaign lock. Use one host monotonic origin. Harbor passes the entry timestamp in nanoseconds from the same host clock via the supervisor channel. Never subtract timestamps from different containers or clock origins.

- [ ] **Red.** `it('freezes writes at deadline and drains without delivery')`. Fake monotonic clock and detached writer must give `expect(elapsedMs).toBe(300000)`, `expect(lateWrites).toBe(0)` and `expect(secondDispatch).toBe(false)` while draining. Check exit just before deadline, late signal, 600 s expiry, simultaneous locks and lost stop confirmation.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/supervisor/supervisor.test.ts`. Expect failure without externally enforced termination.
- [ ] Prepare a single-use Linux task with network_mode none, private sessions and read-only staged runtime. Put the relay in a separate Linux supervisor container with a per-slot shared socket volume and access only to the verified host endpoint. Keep credentials, Docker control, collector and logs outside the task. Use a distinct unprivileged worker identity with no capabilities or privilege escalation and a supervisor-owned loopback forwarder. Verify effective mounts, networks, user and image before dispatch.
- [ ] Preflight both arms identically. Lock across destinations on this machine, reject competing campaigns/generations and verify residency before each slot. Warm once before scoring and rewarm only on loss of residency outside timing. Record actual warm state and reloads. Never flush caches, evict another model or reorder by results.
- [ ] Start monotonic time at dispatch in a ready container (Harbor run entry for outer). Feed exact bytes once. Include wrapper startup, readiness and tools. Cap elapsed at budget. Cut delivery and freeze the worker cgroup at expiry, kill all its members including detached descendants, verify empty before unfreezing workspace for grading. Use a delegated worker-only cgroup supervised outside the agent, separate from the forwarder and idle container process, preserving Harbor's container and PID 1. Stop remaining tools also on normal exit. Record termination latency separately.
- [ ] Keep collector and deadline owner independent of native cancellation. Require stop confirmation, revoked relay and frozen final state before grade. Keep next dispatch blocked through drain and validation. L1 must prove cgroup control and isolation on target Docker or fail closed.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Supervise single slot deadlines and descendant shutdown"`.

### Task 16: Attribute initial prompt costs to each resource

help-me-pick: implement L3 (hours=2 cause=known material=unfamiliar stakes=none verified=no)

**Files:** Create `scripts/magpie-eval/calibration/calibration.ts`, `scripts/magpie-eval/calibration/calibration.test.ts` and `evals/magpie/calibration.v1.json`.

**Interfaces:** Join Task 14's `measureInitial(body: Uint8Array): InitialInput` and first full server usage to the pinned arm metadata. `calibrate(out: string): Promise<Resource[]>` runs only the fixed probes and validates the chain.

- [ ] **Red.** `it('reconciles signed increments with unmodified legacy')`. For token counts `[20,20,20,21,20,21,25,30]` assert `expect(deltas).toEqual([0,0,1,-1,1,4,5])` and `expect(sum).toBe(10)`. Fail mismatched final hash, parameters, changed task bytes, absent counters and swapped resources.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/calibration/calibration.test.ts`. Expect failure without a controlled incremental series.
- [ ] Use `Reply with OK.`, identical cwd, runtime, view, request parameters and fresh sessions. Measure bare, then cumulatively branding, theme, model lock, directory guard, loop guard, VCC, addendum. Build evaluation-only direct probe argv from sealed template prefixes without changing either scored launcher. Derive each prefix by adding resource membership only, then serialize in final child order, keeping the theme after the addendum. Allow probe-specific wire expectations only in this separate control path.
- [ ] Hash exact serialized system message, preamble, tools, rules, docs, addendum, cwd, remaining sections and ordered schemas separately in memory. Measure UTF-8 bytes with consistent separators, total first server prompt tokens including cache, signed byte/token marginals and order-dependent interactions. Include zero only when observed. Reconcile sums with final minus bare and compare final request to a separate unmodified B run. Record common provider/isolation settings and actual omissions.
- [ ] Apply the same first-request measurements to every scored arm. Preserve task byte counts and paired deltas separately. Verify real disposable edit/tool calls on A and B, legacy recall from a real disk session, digest and active context after calibration at L2. Exclude controls from scores.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Calibrate ordered prompt and tool overhead"`.

### Task 17: Grade a stopped inner tree offline

help-me-pick: implement L4 (hours=1.5 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/innerGrade/innerGrade.ts` and `scripts/magpie-eval/innerGrade/innerGrade.test.ts`, `evals/magpie/inner/graders/{default.yaml,check.mjs}`.

**Interfaces:** `snapshotFixture(options: {id: string, containerId: string, runDir: string}): Promise<void>` and `gradeFixture(options: {id: string, runDir: string}): Promise<Grade>`. The no-argument executable checker uses validated `SMEVALS_RUN_DIR` and `SMEVALS_TASK` from the grade workspace.

- [ ] **Red.** `it('rejects changes outside the one editable path')`. Assert `expect(scores).toEqual([0,1,0,0,0,0])` for buggy, reference, added file, removal, chmod and symlink. Test hard links, traversal, a 60 s hanging submission and a broken grader image.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/innerGrade/innerGrade.test.ts`. Expect failure on unsafe snapshot or conflated grader failures.
- [ ] After confirmed shutdown inspect the complete tree against Task 10 inventory without following links. Reject special files, escapes, added/deleted paths, mode changes and aliases. Copy only validated regular bytes to supervisor scratch. Record scope failure explicitly and never execute submissions on the host.
- [ ] Reconstruct a fresh offline grading container and introduce hidden tests only there. Run public and hidden `node --test` under one 60 s ceiling with validated collection counts. Distinguish a hanging submission (loss) from launcher, collection or grader failure (incomplete). Return only JSON score 0/1, numeric/boolean metrics and safe tags. Exit 0 only for success.
- [ ] Set `name: default`, one `checks` entry with `checker: ./check.mjs`, `required: true` and `scoring.pass_threshold: 1.0`. Make the executable wrapper import the checked TS module via a relative .ts path and pass only validated inputs. Retain no executable submission in evidence.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Grade isolated inner snapshots with hidden controls"`.

## Native commands for Tasks 18 to 20

Use validated argv arrays matching these shell renderings. In private tooling directories use absolute paths or a staged relative tree, offline uv caches, empty HOME, controlled PATH and no dotenv, credentials, ambient plugins, uploads, agent installation or remote registry. Validate task slug, config, fixed model, fresh logical slot and all roots before dispatch.

```sh
uvx --offline smevals@0.2.0 run evals/magpie/inner -c "$arm" -t "$task" -g default --runs-dir "$runs"
uvx --offline smevals@0.2.0 grade evals/magpie/inner -g default --runs-dir "$runs"
uvx --offline smevals@0.2.0 report evals/magpie/inner --runs-dir "$runs"
uvx --offline harbor@0.30.0 run -p "$taskDir" -a magpie_harbor:MagpieAgent \
  --ak "arm=$arm" -m ollama/inkling-2-mini-128k --env docker \
  -k 1 -n 1 -r 0 --timeout-multiplier 1 --no-force-build \
  --config "$jobConfig" --job-name "$slot" -o "$jobs" -y
```

Only these Terminal-Bench 2.1 `terminal-bench/` entries are valid. Build limit 600 s is independent.

| Task in order              | Agent / verifier seconds | Full Harbor content digest                                                |
| -------------------------- | ------------------------ | ------------------------------------------------------------------------- |
| `constraints-scheduling`   | 1200 / 1200              | `sha256:91dd6f87e1ee508328d5aafbd99a6bd1ccc47bc22671b4aaa4060bda492deb53` |
| `log-summary-date-ranges`  | 900 / 900                | `sha256:27b074a2f10fff7606e096f3abd8dced418ad8fda0f53d88acbe477f2d9ceaf6` |
| `multi-source-data-merger` | 900 / 900                | `sha256:70367c38732e1beda7b229968a48d60242277c2fa4db91339c3f064c4c230d49` |

### Task 18: Drive immutable smevals runs and reconcile native grades

help-me-pick: implement L3 (hours=2 cause=known material=unfamiliar stakes=none verified=no)

**Files:** Create `scripts/magpie-eval/inner/inner.ts` and `scripts/magpie-eval/inner/inner.test.ts`, `evals/magpie/inner/configs/{bare-pi,magpie-legacy}.yaml` and executable `evals/magpie/inner/runners/{bare-pi,magpie-legacy}.mjs`.

**Interfaces:** `runInner(options: {slot: Slot, runs: string}): Promise<Attempt>` and `runInnerRunner(arm: Arm): Promise<number>`. Use a private parent control channel bound to one declared slot. Use the native invocations above.

- [ ] **Red.** `it('classifies a failed grade from both immutable records')`. Feed a nonzero CLI plus completed failing grade and assert `expect(row.grade.timedPass).toBe(false)`. Missing grade must yield `expect(row.grade.complete).toBe(false)`. Change each SMEVALS value independently and assert no launch. Verify `expect(output).toBe('completed\n')` for a completed runner.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/inner/inner.test.ts`. Expect failure without validated native run mapping.
- [ ] Set config name to arm, model to `ollama/inkling-2-mini-128k` and runner to `../runners/<arm>.mjs`. Reject runner arguments. Validate `SMEVALS_MODEL`, `SMEVALS_TASK`, `SMEVALS_PROMPT`, `SMEVALS_TASK_FIXTURE` and canonical `SMEVALS_RUN_DIR` against the slot, new run directory and `$runs/magpie-m2-inner` namespace before dispatch. Never propagate the runner environment to the task.
- [ ] Stage public bytes only. Use Task 15 for measurement and Task 17 for snapshot. Send counters independently. Join native records and parent telemetry by slot, require evidence and a grade even for a timed-out or failed command. Limit runner stdout to a fixed status and reflect execution failure in status. Run one config/task per invocation. Parse both `run.yaml` and `grades/default/grade.yaml`, checker outcome, test counts and typed faults even on nonzero exit. Separate an agent loss from incomplete execution.
- [ ] Recover a missing grade only from intact private inputs using native `grade` without regrade before cleanup. Never overwrite existing grades. Run native `report` before removing its inputs, extracting only allowlisted counts. Test contracts with fake processes by default and the real pinned CLI on controls at L1.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Integrate smevals runner checker and native evidence"`.

### Task 19: Pin Linux inputs and replay unchanged verifier bootstrap

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

**Files:** Create `scripts/magpie-eval/stage/stage.ts` and `scripts/magpie-eval/stage/stage.test.ts`, `evals/magpie/runtime/{stage.v1.json,prepare.sh}` and `evals/magpie/outer/{verify_task.py,replay.py}`. Consume `evals/magpie/outer/tasks.v1.json`.

**Interfaces:** `stageInputs(options: {inputs: string, out: string}): Promise<Campaign>` verifies staged assets without acquisition. `verify_task.py` uses `harbor.publisher.packager.Packager.compute_content_hash(path)` and prefixes the returned hex digest exactly once.

- [ ] **Red.** `it('requires the pinned platform and actual offline tests')`. Assert `expect(acceptedTasks).toEqual(orderedIds)`. Reject a fourth task, incomplete digest, modified instruction/test, stale image, unexpected platform, absent wheel, uncached URL and bootstrap exit with zero reward but no tests.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/stage/stage.test.ts`. Expect failure when incomplete inputs pass or stage is absent.
- [ ] Separate authorized public preparation from offline stage. Prefer verified caches. In `prepare.sh` materialize only table entries and the common read-only Linux runtime with working workspace links outside node_modules, Node and exact Linux dependencies, inner image, supervisor and offline uv tools. Verify the host Docker context, Compose and selected platform. Keep checkout, homes, Docker socket, dataset, solutions, graders and hidden inputs out of the worker mount.
- [ ] Record immutable upstream revision, Harbor digest, instruction/environment/test tree hashes, image IDs, platform digests, archive SHA-256, transitive layers, installer and package checksums and exact reproduction commands in the checked-in staging manifest and runbook. Generate actual values from verified assets, never guessed pins or moving tags. Do not mark stage complete with unresolved assets. Keep unrelated automated work runnable against synthetic manifests.
- [ ] Supply only at grading a sealed local apt source for curl, exact uv 0.9.5 installer and distribution fetches, Python 3.13 and complete uv cache for pytest 8.4.1 and pytest-json-ctrf 0.3.5 plus merger pandas 2.3.3 and pyarrow 22.0.0. Set `UV_OFFLINE=1`. Route exact installer requests to verified local bytes with a grading-only fetch shim matching URL and flags, preserving genuine failure statuses. Reject unknown fetches. Make the prepared repository, fetch shim, Python and cache accessible only after the supervisor confirms stop, via a supervisor-controlled copy into the grading environment. Never simulate success or change agent-visible dependencies.
- [ ] Verify unchanged `tests/test.sh`, assertion tree and reward collection before and after. On every image prove real test collection, expected positive and negative outcomes and reward with offline controls. Classify bootstrap, collection or reward faults as infrastructure. For each task run a no-edit submission and a known-good solution in distinct control jobs, never mounting the solution during a scored run. Use Task 20 for the live Harbor portion. Include recovery commands below.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Stage digest-pinned runtime and offline verifier dependencies"`.

### Task 20: Bridge one sealed Harbor job to the supervisor

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

**Files:** Create `scripts/magpie-eval/outer/outer.ts`, `scripts/magpie-eval/outer/outer.test.ts` and `evals/magpie/outer/{magpie_harbor.py,job.yaml,compose.yaml,test_magpie_harbor.py}`.

**Interfaces:** `runOuter(options: {slot: Slot, taskDir: string, jobs: string}): Promise<Attempt>`. `MagpieAgent` subclasses `harbor.agents.base.BaseAgent` with keyword `arm`, static `name() -> str`, `version(self) -> str`, async `setup(self, environment: BaseEnvironment) -> None` and async `run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None`.

- [ ] **Red.** `it('keeps reward after agent timeout diagnostic only')`. A timeout trial with reward 1 must satisfy `expect([timedPass,successAfterTimeout]).toEqual([false,true])`. Reject missing reward, absent collection, retries, changed model, duplicate dispatch and extra instructions. Exercise adapter with a fake host and cancellation in Python tests.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/outer/outer.test.ts`. Expect failure without the adapter, independent collector and trial reader.
- [ ] Resolve only the staged module root. Use Harbor schema_version 2 and `environment.extra_docker_compose` for `main`, validated read-only runtime, isolated network, private logging and pinned image with pull disabled. Verify resolved local job and effective Compose before execution. One task, one sample, concurrency one, zero retries, multiplier 1, fresh job directory. Pin the raw instruction hash and check the string Harbor supplies against its verified loader output. Use the original instruction bytes as the single stdin payload. Keep normal `/app` and unchanged task settings and verifier budgets.
- [ ] During setup bind the exact task container to the parent supervisor and finish preflight. At run entry start the shared monotonic deadline and dispatch immediately over a host-only channel. Validate and send original instruction once, without extra text. Propagate cancellation after shielded shutdown. Keep the collector alive outside the killed process. Gate verifier access on confirmed shutdown, frozen workspace and relay revocation. Harbor performs setup, trial and verification, including after agent failure or timeout.
- [ ] Read native trial result, exception/timeout, verifier logs, actual counts and reward file even after failure. Reconcile with parent measurements. Treat either timeout as final. Never infer from shell exit. Stage must run `uv run --offline --no-project --with harbor==0.30.0 python -B -m unittest discover -s evals/magpie/outer -p test_magpie_harbor.py` in the pinned cache and a forced timeout with a detached writer through real Harbor to prove verifier execution and evidence preservation.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Run isolated Harbor trials and verify timeout results"`.

### Task 21: Reduce validated pairs and estimate uncertainty

help-me-pick: implement L2 (hours=2 cause=known material=familiar stakes=none verified=yes)

**Files:** Create `scripts/magpie-eval/report/report.ts`, `scripts/magpie-eval/report/report.test.ts` and `scripts/magpie-eval/report/bootstrap.ts`.

**Interfaces:** `buildReport(options: {campaign: Campaign, resources: readonly Resource[], attempts: readonly Attempt[]}): Summary`. `bootstrap(rows: readonly Attempt[]): Interval[]`. Use validated records only.

- [ ] **Red.** `it('keeps losses and compares only joint successes')`. A four-pair unit fixture (both, B only, neither, neither) for the statistic alone includes timeout with reward 1 and a guard abort. Assert `expect([aPass,bPass,deltaPp,joint]).toEqual([1,2,25,1])`. Joint wall 100 vs 80 gives signed -20, magnitude 20 and -20%. Test all losses, no common solves, zero A mean, repeated IDs in draws, mismatched pins, duplicates, missing slots, interrupted evidence and stable output bytes.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/report/report.test.ts`. Expect failure without a deterministic paired reducer.
- [ ] Match on campaign, tier, digest, round and common contract. Check schedule, both arms exactly once per valid group, paired input hashes, budgets, expected order and complete evidence. Require all of exit 0, normal final assistant stop within limit, neither timeout and a passing independent grade (inner) or reward 1 (outer). Include measured failures, guard aborts and timeouts. Keep success after timeout distinct. Infrastructure faults produce partial counts, missing slots, reasons and nonzero status.
- [ ] Report tiers separately. Show per-task observations and raw numeric pairs, timed passes/attempts (8 inner and 3 outer per arm), coverage, timeouts, wins/losses/both/neither and B minus A percentage points. On joint solves alone show count, means, mean paired B minus A differences and per-pair differences in original units, magnitudes and relative change against nonzero A mean for wall ms, requested calls and output tokens. Mark efficiency unavailable at zero joint solves.
- [ ] Pin xorshift32 seed 20261218 per tier. For each draw sample as many task IDs as that tier contains with replacement in schedule order, retaining both arms and all repeats with multiplicity. Use unsigned shifts 13 left, 17 right, 5 left with XOR in sequence, normalize unsigned by 2^32 and floor times task count. Recompute each statistic over 10000 draws. Sort usable values and linearly interpolate at (n-1) times 0.025 and 0.975. Report usable counts, omit intervals with fewer than two contributing source tasks and avoid general advantage or leaderboard claims.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Report timed paired solves and clustered uncertainty"`.

### Task 22: Resume only validated pairs and retain fault history

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

**Files:** Create `scripts/magpie-eval/campaign/campaign.ts`, `scripts/magpie-eval/campaign/campaign.test.ts` and `scripts/magpie-eval/campaign/recovery.ts`.

**Interfaces:** `executePairs(options: {out: string, phase: 'smoke' | 'run'}): Promise<Summary>` coordinates Tasks 11 to 21. `recoverCampaign(out: string): Promise<Campaign>` validates persisted rows and scratch ownership before native work.

- [ ] **Red.** `it('keeps a valid smoke loss and invalidates a torn pair')`. Interrupt before arm two and after both rows but before the pair marker. Assert `expect(replayedValidSlots).toEqual([])`, `expect(repairOrder).toEqual(['bare-pi','magpie-legacy'])` for invalid first AB and `expect(mixedGroupPairs).toBe(0)`. Reject changed pins, stale lock ownership and run before both smoke gates.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/campaign/campaign.test.ts`. Expect failure without durable group and gate checks.
- [ ] Require staged pins and calibration. Acquire the machine lock, validate all manifests, counters, pair IDs and existing groups, recover a complete pair from two valid rows atomically and resume only from validated completed pairs. Recheck model and residency before each ordered slot. Smoke validates and recomputes the first inner pair before permitting the first outer pair. Require actual Harbor verifier execution before releasing remaining slots.
- [ ] On staging, transport, accounting, privacy or grading faults, stop immediately. Retain validated prior measurements and safe invalidation codes, including partial attempts. Recover missing native grades only when safe before disposal. Run native reports before cleanup. Remove owned unsafe scratch on failure, signals and interrupted recovery. Never remove retained evidence.
- [ ] After repair and controls, rerun an invalid pair only as a new recorded attempt group under identical pins. Preserve prior groups, exclude invalid ones from reduction. Changed inputs, measurement code or budgets require a new campaign. No best-of logic, rescheduling by results or retry of a complete scored failure. Verify 11 valid pairs and the exact per-tier counts for completion.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run the per-task checks. Commit with `git commit -m "Recover campaign progress without retrying scored outcomes"`.

### Task 23: Expose the five operator commands and clean replay

help-me-pick: implement L2 (hours=1.5 cause=known material=familiar stakes=none verified=yes)

**Files:** Create `scripts/magpie-eval/cli/cli.ts`, `scripts/magpie-eval/cli/cli.test.ts` and `scripts/magpie-eval/main.ts`. Edit `package.json` and `docs/architecture.md`.

**Interfaces:** `parseEvalArgs(argv: readonly string[]): EvalRequest`, `buildEvalHelp(): string` and `runEval(request: Readonly<EvalRequest>): Promise<number>`. Request holds command, inputs, out and verbose. Use Task 5's `Output`, `askIfMissing` and `selectOption` exports from `@avandar/aiviary-core`.

- [ ] **Red.** `it('replays without inference or native grading')`. Recreate a synthetic campaign via fake dependencies. Assert `expect(secondSummary).toEqual(firstSummary)` and `expect([modelCalls,graderCalls]).toEqual([0,0])` on report. Exercise each failed gate, TTY cancellation, noninteractive omissions, unsafe paths, unknown flags, model override and a complete zero-win campaign.
- [ ] Run `pnpm test:scripts scripts/magpie-eval/cli/cli.test.ts`. Expect failure without a scriptable root entry or recovery output.
- [ ] Add `magpie-eval` script `node scripts/magpie-eval/main.ts` using `node:util` parseArgs. Require `--out` on all commands and `--inputs` only for stage. Use the core menu for absent command and free-text prompts only when stdin and stderr are TTYs. Otherwise return nonzero with exact answering invocation. Validate all paths, environment and options. Keep progress, verbose safe diagnostics, missing gate, expected input and precise retry on stderr, machine-readable results only on stdout.
- [ ] Wire stage to Task 19 and controls, calibrate to Task 16, smoke/run to Task 22 and report to Task 21. Never store the host input mapping. For later commands resolve verified staged data by campaign-relative logical ID in a private sibling cache prepared at stage, separate from the archive. Report needs only versioned sources and sanitized records. Check source hashes and planned commands offline, regenerate summary and verify fresh scheduling without launching a slot.
- [ ] Complete the docs with command examples, actual validated preparation recipes, check results, logical path expansion, limits, failure taxonomy and per-gate stop rules. In `docs/architecture.md` distinguish ordinary opt-in, frozen and evaluation-only paths and limits of isolation. Record per-campaign SHA-256 for the schedule, calibration, reducer, evidence schemas, reproduction templates and adapter, separate from immutable arm hashes. Recheck Task 9 hashes after any public API change. Reject any drift without silently resealing.
- [ ] **Green.** Repeat the focused command. Require all assertions to pass. Update `docs/magpie-evaluations.md` with this contract.
- [ ] Run `pnpm check`. Commit with `git commit -m "Expose stage calibration smoke run and replay commands"`.

- [ ] At the clean implementation commit, execute the Live verification and recovery section in order before final acceptance. Keep partial gates visible and record safe outcomes in `docs/magpie-evaluations.md` separately from the scored revision. Recheck and commit only that documentation change locally.

## Test & Verification Matrix

| Evidence                  | Automated, no external network or live model                                                               | Live gate  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------- |
| Frozen M1 and stock pi    | 1 to 9. Real bundle, decoy, migration, hostile startup, sessions, bin separation, goldens and drift        | L1, L2     |
| Resources and first input | 6, 8, 9, 13, 14, 16. Wire shape, settings, defaults, tool list, signed probes and stream reconciliation    | L2, L3     |
| Identical jobs under time | 10, 11, 13, 15, 17 to 20. Fixtures, pins, clocks, deny rules, snapshots and native record tests            | L1, L3, L4 |
| Success and efficiency    | 14, 20, 21. Timeout with reward, grade loss, blocked calls, cache, incomplete streams, matched statistics  | L3, L4     |
| Reliable replay           | 12, 19, 21 to 23. Redaction, invalid groups, missing slots, native fault recovery and deterministic report | L1, L4, L5 |

## Live verification and recovery

These are implementation acceptance steps. Passing `pnpm check` establishes only the automated column. Use a clean committed implementation revision, never this planning revision as a score pin. Keep prerequisites and controls distinct from attempts.

### Preparation outside the scoring environment

- [ ] Choose operator-supplied private `inputs` and `campaign` outside Git. Verify Linux platform, `docker context show`, `docker version`, `docker compose version`, `node --version`, `pnpm --version`, `uvx --offline smevals@0.2.0 --version` and `uvx --offline harbor@0.30.0 --help`. Check locked tool distributions and image hashes against the staged manifest. The inspected host was Docker 29.5.2 on Colima aarch64. Detect the current platform and gateway.
- [ ] Check existing authorized caches first. The design inspection found no populated default Harbor task cache or selected Docker images. Do not assume those prerequisites are now present. In separate authorized preparation only, run `bash evals/magpie/runtime/prepare.sh --inputs "$inputs"` to resolve the pinned runtime and dependency archives. Record the exact Docker build/import recipes with checksums in `docs/magpie-evaluations.md`. Never use personal credentials. For a missing task select `task` and hex `digest` solely from one approved table row. Require an empty task cache entry. For a missing image verify its archive checksum against the reviewed manifest before loading.

```sh
uvx harbor@0.30.0 download "terminal-bench/$task@sha256:$digest" --export -o "$inputs/tasks/$task"
docker image load --input "$inputs/images/$task.tar"
```

- [ ] Verify `ollama list`, `ollama show inkling-2-mini-128k`, `ollama ps`, local tags and the supervisor route to `http://host.docker.internal:11434/api/version`. Resolve and validate the actual local gateway. The observed `192.168.5.2` is not a constant. Record client/server versions (observed 0.40.23/0.40.21), MLX, NVFP4 and `inkling-2-mini-128k:latest` digest `fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0`. Verify configured num_ctx 131072 and loaded context separately.

### L1. Stage

- [ ] Run `pnpm magpie-eval stage --inputs "$inputs" --out "$campaign"`. Require offline cache, content, platform, transitive runtime and original verifier hashes. Run native positive and harmless negative controls for all seven tasks, including actual test counts, and forced Harbor timeout verification. Prove task loopback reaches only the relay, no other host services, internet, direct Ollama, grader, solution or prior run is reachable, and cleanup restores isolation. Confirm actual descendant termination from outside the task.
- [ ] For missing prerequisites retain passed checks separately, stop with task, digest, platform, cache entry and exact recovery command. Complete preparation and repeat stage. Never weaken the verifier, enable internet or substitute an input.

### L2. Calibrate

- [ ] Run `pnpm magpie-eval calibrate --out "$campaign"`. Require local-only routes, exact model digest, 131072 active context, all eight measured steps, independent B equivalence, actual edit and tool call by each arm and legacy recall from disk. No scored rows yet. If runtime or route fails, restore the same prerequisite, recheck Docker and Ollama above and repeat the failed gate. Never change server exposure, unload models, auto-download or fall back to hosting.

### L3. Smoke

- [ ] Run `pnpm magpie-eval smoke --out "$campaign"`. Check the `inclusive-date-filter` round 1 AB pair, both rows, timing, tokens, calls, grade, privacy and recalculated metrics. Only then validate `constraints-scheduling` AB through Harbor with original verifier execution. Require four valid rows and two pairs. Count them once even if all fail.
- [ ] On privacy or measurement failure halt dispatch, isolate and remove unsafe scratch, preserve only sanitized evidence and typed faults. Repair the cause, repeat affected controls and smoke checks under Task 22's group and campaign rules. Never impute missing values.

### L4. Complete

- [ ] Run `pnpm magpie-eval run --out "$campaign"`. Execute remaining inner pairs in round order then remaining outer pairs, serially on the same machine. Require 16 inner and 6 outer complete graded rows, 11 valid pairs, actual order, counts, per-tier metrics and coverage. The 10800 s agent ceiling excludes other phases. No success threshold or required advantage.

### L5. Replay

- [ ] From a clean checkout at the recorded revision and verified caches run `pnpm magpie-eval report --out "$campaign"`. Verify manifest and configuration IDs, reconstruct commands and compare regenerated summary bytes with the retained summary. Verify scheduling into an empty destination without personal state. Do not run another scored attempt. Model outputs may vary. Record only safe counts and gate status in the runbook, keep campaign data private.

## Final Review

help-me-pick: bug-hunting-and-code-review L4 (hours=3 cause=known material=unfamiliar stakes=high verified=no)

- [ ] Run `pnpm check` serially and `git diff --check 3e0bc7f9821a55e5dbc9fd055c7f8783b66e5387 HEAD`. Require all checks green. Inspect `git diff 3e0bc7f9821a55e5dbc9fd055c7f8783b66e5387 HEAD -- pnpm-lock.yaml pnpm-workspace.yaml skills-lock.json` for only the described importer/catalog deltas and unchanged skill lock.
- [ ] Review the whole branch against D6 through D10, especially bootstrap ordering, prior-session paths, independent frozen inputs, sterile dispatch, egress, native cancellation, exact usage and privacy on failures. Re-run affected checks after fixes. Do not refresh sealed fingerprints to absorb regressions.
- [ ] Reconcile each matrix row with separate automated results and live evidence. Report any open gate with the exact missing input and retry. Leave M2 incomplete until L1 through L5 pass. Keep the branch local.
