# Magpie M4 Guards and Budgets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop destructive or repetitive work before the next unsafe action and return measured workspace facts when a run exhausts its budget.

**Architecture:** The lock extension binds one run guard immediately after M3. Small policy functions decide admission, private file I/O supplies evidence, and the binding owns event order and cancellation through settlement. Pi still runs the tools.

**Tech Stack:** Node 22.19+ erasable TypeScript, pnpm 10.30.3, Vitest, Zod, Git, pi 1.8.0, VCC 0.13.1 and local Ollama.

**Spec:** [Approved M4 design, D24](../specs/2026-12-20-magpie-m4-guards-and-budgets-design.md) at `bbae44fe3f7afa6354a7af12d7753b8320189bcc`, implementing [roadmap M4](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m4-guards-and-budgets).

## Global Constraints

- Only `birds/magpie` and the two docs below. Leave core, legacy, M2 fixtures, manifests, goldens, generated skills, `skills-lock.json` and dependency locks untouched. Local commits on `feat/magpie-m4` only.
- Preserve `ollama/inkling-2-mini-128k`, 131072 context, the stock prompt plus Magpie addendum, tool declarations, discovery isolation, explicit inputs, M3 verification, footer and permanent latch. No new settings, hints, tools, edit replacement, thinking caps, summaries, certification, downloads, benchmarks or automatic recovery.
- Read `AGENTS.md`, [architecture](../../architecture.md), [runtime](../../magpie-runtime.md) and `docs/rules/{typescript,node,cli-ux,cli-typescript}.md`. Use `node:`, relative `.ts` imports, named documented exports, readonly options, private `_` helpers, Zod at trust boundaries and functions of at most 45 lines. No `any`, barrels or new dependencies.

**Execution recommendation.** Use subagent-driven development with fresh verified Orca workers, serially, without relay. Filesystem safety, private persistence and cancellation across real hooks merit independent review. Direct Grok 4.7 xhigh is reserved for genuinely small plans. The controller routes each assignment under super-wrapper, verifies live identity and effort, and excludes all Anthropic models for implementation, review, fallback and retries. Follow each implementation with separate spec and quality reviews, repeat after fixes and review high-risk tasks as a whole.

## Review Focus

- A protected last operation vetoes an entire compound command before any dialog (1).
- A changed ignore rule cannot hide an already captured deletion (2).
- One large stream update can cross a matching stride and end with unrelated text (3).
- A failed command can print another call's convincing spill footer (4).
- A late approval or expired timer from a replaced session cannot affect its successor (5).

## Files and verification rhythm

Paths in the table use `M = birds/magpie`, `G = M/src/guards` and `F = M/src/runtime/__tests__/cliFixture`. Create the listed guard files. Extend `docs/magpie-runtime.md` with each task, distinguishing unbound helpers until Task 5. Keep shared types beside their owner.

| Task | Files and responsibility                                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `G/safety/{paths,shellActions,safety,safety.test}.ts` for target checks, parsing and consent                                                                                                            |
| 2    | `G/checkpoint/{enumerate,checkpoint,checkpoint.test}.ts` for private capture and comparisons                                                                                                            |
| 3    | `G/repetition/{repetition,observations,repetition.test}.ts` for call and text state and write observations. Two type-only edits in `M/vendor/repetition-loop-abort.ts`                                  |
| 4    | `G/shell/{shell,spill,shell.test}.ts` for timeout and durable results                                                                                                                                   |
| 5    | `G/bindGuards/{run,handBack,bindGuards,bindGuards.test}.ts` for budgets and hooks. Edit `M/{src/main,extensions/magpieModelLock}.ts` and `docs/architecture.md`                                         |
| 6    | `G/__tests__/cliGuards{Loops,Safety,Shell,Budgets}.integration.test.ts`. Extend `F/{cliFixture.types,cliFixtureSseHelpers,startRpcDriver}.ts` for real CLI proof and record evidence in the runtime doc |

From the repository root in each worker shell, use Node 24.19.0 for verification. Retain Homebrew Python first among Python installations for isolation tests.

```sh
export SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1
export PATH="$(fnm exec --using=24.19.0 node -p 'require("node:path").dirname(process.execPath)'):$PATH"
git status --short --branch
pnpm skills
magpie_focus() { pnpm --filter @avandar/magpie test --no-file-parallelism "$@"; }
magpie_focus src/runtime/__tests__/cliIntegrityTurns
```

Each task names its files in the corresponding row. Repeat red, green and refactor for each case group. Snippets show assertions inside the named tests. A missing export can establish the first red. Require a behavioral failure thereafter. Before each commit format only changed files with `pnpm exec oxfmt --write`, stage only that row and the runtime doc with `git add --`, inspect `git diff --cached` and run the following checks serially.

```sh
git diff --cached --check && pnpm --filter @avandar/magpie type-check &&
  pnpm test && pnpm test:scripts --no-file-parallelism && pnpm lint
```

### Task 1: Classify every target before asking for consent

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `paths.ts` use `createWorkspace({cwd, packageDir}): Promise<Workspace>` for canonical cwd, bird home, child home, temp and Git roots. In `safety.ts` expose `authorize({workspace, event, ctx, remainingMs, isCurrent}): Promise<Admission>`. Use pi's `ToolCallEvent` and `ExtensionContext` for event and ctx, `() => number` and `() => boolean` for the callbacks, and `Admission` as `{block:true, reason:string} | {block:false, target?:{path:string, exists:boolean}}`. The target identifies a canonical write or edit for Task 3.

- [ ] **Red.** In `safety.test.ts` exercise real temporary paths and a confirm spy. For “refusal wins before consent”, pass `sudo /bin/rm -rf 'old dir' && printf x > .env.local`.

```ts
expect(decision.block).toBe(true);
expect(confirm).not.toHaveBeenCalled();
```

- [ ] Cover root, cwd, subdirectory cwd versus repo and prefix siblings, linked worktrees, destructive ancestors, protected symlinks in either direction, dangling links, hard-link ambiguity, new children, case aliases on the host filesystem, file URLs, `@`, Unicode spaces and `~`. Try a target swap while waiting. Run `magpie_focus src/guards/safety` and confirm unsafe admission fails the assertions.
- [ ] **Green.** Validate the absolute child package layout `<home>/launch/package` or `<home>/launch-<16 lowercase hex>/package` from the entry's `PI_PACKAGE_DIR`. Derive sibling `home` and `tmp`, never infer bird home from child `HOME`. Resolve lazily for mutations so startup and ordinary prompts do no workspace enumeration. Share a component-aware resolver with capture and reads. Mirror pinned `dist/utils/paths.js` and `core/tools/path-utils.js` for file inputs. Preserve shell literal semantics separately.
- [ ] Check lexical components and actual filesystem identity through the nearest existing parent. Refuse unsafe or ambiguous resolution, filesystem root, workspace root itself, bird home, `.git`, Git admin/common directories and `.ssh`, `.gnupg`, `.aws`, `.env`, `.env.*` components. Include destructive ancestors. Use bounded read-only Git discovery and filesystem evidence for case, aliases and existing parents.
- [ ] **Red then green.** Table-test `parseShellActions(command: string): Action[]` in `shellActions.ts`. Scan quoted and escaped tokens, command positions, lists, newlines, pipes, executable basenames, `env`/`sudo` options, Git global options including `-C`, combined/long flags and `--`. Return ordered actions with kind and literal targets. Include deletes, both `mv` sides, `cp` destinations including implicit children, `tee`, `touch`, `mkdir` and output redirects. Ignore fd duplication, `/dev/null` sinks and quoted data like `echo 'rm -rf /'`. Block unresolved risky expansions, destinations or changed command context. Test benign builds and reads alongside risky forms.
- [ ] Classify the whole call first. Require fresh approval per operation for external mutations, recursive deletes, `git reset --hard`, forced `git clean` and force pushes including leases and `+` refspecs. Test two approvals, second declined, no execution. Show escaped bounded action and target or deny ambiguous display. Only TUI/RPC with UI and literal `true` pass `ctx.ui.confirm(title, message, {signal: ctx.signal, timeout: Math.min(60_000, remainingMs())})`. Deny missing UI, print, JSON, dismissal, error, timeout and stale consent regardless of flags. Recheck identity, time, cancellation and targets after waits. Never cache approvals. Return explicit short blocks even on exceptions. Leave routine calls alone, including rewrites and unread edits within the workspace.
- [ ] Rerun `magpie_focus src/guards/safety` to green. Document recognizable accidents, arbitrary programs, indirect effects, filesystem races, trusted extensions and user shell escapes. Commit `git commit -m "Classify Magpie mutations and require per-operation consent"`.

### Task 2: Capture recoverable bytes and measure workspace progress

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** Consume Task 1's `Workspace` and protected-path checks. In `checkpoint.ts` expose `capture(workspace: Readonly<Workspace>): Promise<Checkpoint>` returning `directory`, `observe(): Promise<"changed" | "unchanged" | "unknown">` and `delta(): Promise<{added:number, changed:number, deleted:number} | "unknown">`. Keep baseline and previous maps distinct.

- [ ] **Red.** In `checkpoint.test.ts` use a disposable repository with staged and dirty bytes, tracked absence, nonignored untracked and ignored files, plus a plain folder. For “rescan sees deletion after ignores change”, add an ignore rule, observe, then remove the captured untracked file. Also test change then revert.

```ts
expect(await checkpoint.observe()).toBe("changed");
expect(await checkpoint.delta()).toMatchObject({ deleted: 1 });
expect(await readFile(indexPath)).toEqual(indexBefore);
```

- [ ] Check unchanged HEAD, refs and index, recorded modes and exact bytes, missing and malformed Git, unreadable or replaced files, unsafe parents, nested repos, subdirectory scope, collisions, limits exactly `10_000` files and `104_857_600` bytes (100 MiB) and one over each on capture and rescan. Run `magpie_focus src/guards/checkpoint` for red.
- [ ] **Green.** In `enumerate.ts` implement `enumerate(workspace: Readonly<Workspace>): Promise<{paths:string[], omissions:Record<string, number>}>` with bounded subprocess output, NUL decoding, checked status and `git --no-optional-locks ls-files -z --cached --others --exclude-standard -- .` at cwd. Use a bounded cached-only listing for missing-path membership and distinguish tracked absence from disappearance during capture. Walk with bounded `opendir` only on confirmed non-repository evidence. Abort on Git errors, unsafe names or overflow. Exclude protected trees, `node_modules`, links, special files and nested repositories, recording counts by omission kind alongside paths.
- [ ] Create exclusive random `<home>/guards/<run>/` outside launch, with private 0700 directories and exclusive 0600 files. Reject symlink traversal and unsafe existing storage. Stream regular files through no-follow handles with before/after identity, size, read completeness and change checks. Store bytes by generated ID and publish a complete manifest last with relative path, mode, digest, ID or absence and omissions. Reject partial capture. Never stage, stash, commit, reset, restore or delete user work.
- [ ] Re-enumerate within both bounds, retaining captured paths despite new ignore rules. Compare presence, mode and digest against the preceding snapshot, ignoring timestamps. Unknown scans give no credit or invented deletions. Re-establish an observation before crediting a change across an unknown gap. Delta always rescans against the original. Test identical rewrites, mode changes, additions and zero net delta on revert.
- [ ] Rerun `magpie_focus src/guards/checkpoint` to green. Document retention even with `--no-session`, plain-folder ignore limits, manual comparison, backup and selective restore by manifest ID, and manual cleanup of a verified finished run. Exclude external, omitted, index, ref and remote changes from recovery. Commit `git commit -m "Checkpoint Magpie working files and measure progress"`.

### Task 3: Detect loops and observe editing habits without enforcing them

help-me-pick: implement L4 (hours=1.5 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `repetition.ts` return `attempt(event: ToolCallEvent): "allow" | "block" | "stop"`, `progress(): void`, `startMessage(): void` and `matches({message, final}): boolean` from `createRepetition()`. In `observations.ts` return `read(event: ToolResultEvent): Promise<void>` and `admit({event, target}): void` from `createObservations({pi, cwd})`. Each factory lives for one run.

- [ ] **Red.** In `repetition.test.ts` test “third block survives window eviction” and “stride match followed by unrelated text”. Use a primitive 64-character unit ending in distinct characters, prefix to exactly 300, then append unrelated text in the same update.

```ts
expect([call, call, call, call, call].map(loops.attempt)).toEqual([
  "allow",
  "allow",
  "block",
  "block",
  "stop",
]);
expect(loops.matches({ message, final: false })).toBe(true);
```

- [ ] Run `magpie_focus src/guards/repetition` for red. Interleave enough distinct calls between blocks to evict the original digest, then reach the third block on a different digest. Test reordered keys, reversed arrays, distinct names, window positions 12/13, blocked attempts, same batch, `ABABA`, `ABCABCA` and `ABCDABCDA`. Confirm a progress reset admits a retry.
- [ ] **Green.** Hash tool name and recursively key-sorted validated input, preserving array order, before any timeout mutation. Append synchronously, trim to 12 including current, block occurrence three onward. This covers the next call after two cycles of length 2 through 4. Stop at three repetition blocks since measured progress, independent of window eviction and safety counts. Only verified progress clears history and that streak.
- [ ] Import only `__test` as a named helper set from the current bird's vendor loop module. Strict type-check exposes TS2532 at vendor lines 191 and 253. Verify red with `pnpm --filter @avandar/magpie type-check`, then add only erased non-null assertions on the two loop-bounded accesses `branch[i]!.type` and `turns[i]!.mutating`. Preserve provenance, license, helper bodies and runtime behavior. Never invoke its default export.
- [ ] Test then scan assistant text and thinking via `streamedText`, `normalise` and `repeatingSuffix(tail, 3)`, excluding tool arguments. Check each crossed 300-character stride and final suffix independently over the last 6,000 normalized characters at that point. Require shortest period ≥64. Pin 63/64, two/three copies, whitespace, short rows, outside-window repeats, thinking-only, per-message reset and final 192 characters. Retain only the cursor between updates.
- [ ] Test then record canonical paths for successful stock regular-file reads only. Exclude failed reads, directories and bash. On admission, shadow writes to existing files and log edits lacking that prior read via `pi.appendEntry("magpie-guards", {kind, count})`. Use `rewrite` and `unread-edit` as kinds. Keep only counters and kind in entries, memory-only for `--no-session`. Test aliases, new files, throwing logger and read resolution failure. Observation failures cannot block or alter results, consent, prompt or budgets.
- [ ] Rerun the focused command and type-check to green. Document thresholds and metadata. Commit `git commit -m "Detect repeated calls and assistant passages and observe edits"`.

### Task 4: Clamp shell time and retain complete output

help-me-pick: implement L4 (hours=1.5 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `shell.ts` expose `buildTimeout({requested, remainingMs}): number | undefined` and `createShell()` with `update(event: ToolExecutionUpdateEvent): void`, `finish({event, workspace, directory}): Promise<ToolResultEventResult | undefined>` and `lastFailure()` returning exit code or timeout with optional durable path. Use Task 2's directory.

- [ ] **Red.** In `shell.test.ts` cover “remaining milliseconds after approval”, missing, smaller fractional, 600, excessive, zero, negative, nonfinite, wrong type and exhausted inputs.

```ts
expect(buildTimeout({ requested: undefined, remainingMs: 900_000 })).toBe(120);
expect(buildTimeout({ requested: 900, remainingMs: 900_000 })).toBe(600);
expect(buildTimeout({ requested: 8, remainingMs: 1_250 })).toBe(1.25);
```

- [ ] Run `magpie_focus src/guards/shell` for red. Implement seconds as `Math.min(requested ?? 120, 600, remainingMs / 1000)` after checking a supplied value is finite and positive. Return `undefined` on invalid input or exhaustion. Leave cancellation and process groups to pi.
- [ ] **Red then green.** Test “footer from another call is inert” plus wrong temp root, bad basename, symlink, swapped inode, short copy, disk failure and original spill failure. In `spill.ts` implement `retainSpill({source, workspace, directory}): Promise<string>`. Accept only a direct `pi-bash-<16 lowercase hex>.log` child of the verified launch temp directory. Match regular-file identity with `lstat` and a no-follow handle before and after streaming raw bytes to an exclusive private file. Verify bytes copied. Never load the spill into memory.
- [ ] Use validated `details.fullOutputPath` on normal and nonzero results. For thrown timeout/abort require matching same-call `partialResult.details.fullOutputPath` from `tool_execution_update` plus the exact terminal showing footer and generated status from pinned `dist/core/tools/bash.js`, including its optional background-process suffix. Clear per-call metadata on consumption. Never open a path based solely on output text.
- [ ] Preserve the 2,000-line/50 KiB UTF-8 tail, error flag, exit status, usage and structured 1 MiB bound. Change only the generated pointer, details and existing `structuredContent.full_output_path` together. Return structured content explicitly with changed content or pi drops it. On loss omit invalid references and label loss without raw errors. Test success and failure including marker-like output and keep the last actual failure through later success.
- [ ] Rerun `magpie_focus src/guards/shell` to green. Document preview versus private disk usage, secrets and retention. Commit `git commit -m "Bound Magpie bash time and preserve validated output spills"`.

### Task 5: Bind the guards once and hand back each stopped run

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `bindGuards.ts` expose `bindGuards({pi, session, packageDir, reportError, onOneShotFailure}): void` using `bindSession(...).session`, `_readPackageDir()`, `Output.error` and `_markOneShotExit`. In `run.ts` use `createRun({ctx, now}): Run` with monotonic `performance.now` and fake timers in tests. The run owns Tasks 1 through 4, the counters and one idempotent `stop(reason: StopReason): void`.

- [ ] **Red.** Use M3's `createFakeExtension` and `createFakeContext` in `bindGuards.test.ts` for M4 alone. The fake stores one handler per name, so test actual composition through the CLI. Exercise both start paths, retries, compaction, intermediate ends, steering, queued work, stalled stream, cancellation, replaced session during approval and stale deadlines. For “only the current run reports”, expire a timer, deliver late work and settle twice.

```ts
expect(abort).toHaveBeenCalledTimes(1);
expect(reportError).toHaveBeenCalledTimes(1);
expect(JSON.stringify(reportError.mock.calls)).not.toContain(secret);
```

- [ ] Run `magpie_focus src/guards/bindGuards` for red. Pin 3,599,999/3,600,000 ms, turns 99/100/101 and 19/20 unchanged tool turns, ties, a clean answer on 100, failed and identical edits, real changes and unknown comparisons.
- [ ] **Green.** Start once on `before_agent_start` or first `agent_start`. Keep the run through `agent_settled` across all automatic continuations. Never reset at `agent_end`. Check wall, turn, then unchanged budgets before more work and after batches. Arm one 60-minute timer including approvals and retries. Count `turn_start`, allow all of turn 100, stop on continuation after its tool batch or at the next start before request 101. Use `turn_end.toolResults` including blocks to count tool-bearing turns only. Read-only before capture counts unchanged. Await observation after the batch. Only measured progress resets loops and unchanged turns. Stop at 20 unchanged.
- [ ] Register after M3 in `magpieModelLock.ts`. Remove only the loop extension path in `main.ts`. Keep core branding, lock, vendor directory repair, then VCC. Check `session.isCurrent()`, `isBlocked()`, run identity, live signal and deadline after waits. M3's first tool block short-circuits. Its replaced assistant reaches the next handler. Leave errors, cancellation, latch and footer intact. Cancel timers and drop callbacks on settlement, shutdown or `session.signal` abort including replacement. Ignore stale work and never diagnose a user cancellation as exhaustion.
- [ ] Wire assistant `message_start/update/end` to Task 3. On final-only match return `{message:{...message, role:"assistant", content:[], stopReason:"aborted", errorMessage:"Request was aborted"}}` before persistence and tools. Every terminal guard sets the first reason, calls `ctx.abort()` once and rejects later admissions. A mixed batch ignores a lone `terminate` hint.
- [ ] In `tool_call` apply runtime and budgets, synchronous repetition, safety, shared checkpoint, final timeout in order. Return a short repetition reason and count loop and safety blocks separately here because blocked calls bypass `tool_result`. For every admitted bash, write or edit await the same lazily memoized capture promise, including concurrent admissions. Deny on failure with no usable baseline. Revalidate after waits without prompting again, refuse invalid timeouts explicitly, observe admitted edits and writes, then set only bash `event.input.timeout` immediately before execution. Forward `tool_execution_update` and `tool_result` to Tasks 3 and 4, including results still finishing after a guard abort.
- [ ] In `handBack.ts` implement `buildHandBack(run: Readonly<Run>): Promise<{message:string, fix:string}>`. At settlement freeze counts and await the final baseline delta after started work settles. Report a guard stop once via `reportError({command:"magpie", message, fix})` and available `ctx.ui.notify`. Escape paths and strip controls. Never print reasoning, even on a stream match. Include reason, elapsed time, turns, unchanged and guard counts, checkpoint location, added/changed/deleted or explicit absent/unknown, last shell failure and retained reference if available, manual inspection or recovery and “checks unverified”. Exclude commands, credentials, contents, reasoning and claims. Keep stdout clean, mark print/JSON exit 1, preserve fresh RPC/TUI prompts. Test exact fields, unknowns, modes and no double report after M3 refusal.
- [ ] Rerun `magpie_focus src/guards src/runtime/bindSession src/runtime/__tests__/cliIntegrity` to green. Update architecture's stale extension order and runtime lifecycle. Commit `git commit -m "Bind Magpie run budgets and report measured state at settlement"`.

### Task 6: Prove the boundaries through the pinned CLI and local model

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

High-risk: yes

**Interfaces.** Reuse `createCliFixture`, `runCli`, `withRpcDriver`, `readPersistedSessionRecords` and `estimateChatPayloadTokens`. All scripted cases use temporary projects, homes and the existing socket-remapping preload. No second server harness, runtime overrides or production test switches.

- [ ] **Red.** In `cliGuardsLoops` script two turns with the same successful read, then one batch with a different read, attempts 3 through 5 of the original and a final marker write. Use distinct IDs. Assert three repetition blocks in guard counts, no marker and no fourth request. Pi can cancel prepared calls before execution, so assert the first two successes in separate turns. Exercise thinking in a separate stream. Cap fake replies so a missed stop fails promptly. Run `magpie_focus src/guards/__tests__`. Confirm the single-call builder cannot deliver the batch. Add the RPC approval case before extending the driver.

```ts
expect(result.timedOut).toBe(false);
expect(result.chatRequests).toHaveLength(3);
await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
expect(result.code).toBe(1);
```

- [ ] **Green.** Add optional `toolCalls?: readonly CliSseToolCall[]` and `thinking?: string` to `BuildSseChatFramesOptions`. Emit indexed calls and `reasoning_content`, preserving single-call defaults and final usage. Add `respondToConfirm(id: string, confirmed: boolean): void` to `RpcSessionDriver`. Write one JSONL `{type:"extension_ui_response", id, confirmed}` without a response waiter. Use `waitForEvent` with fresh indices. Close drivers and fixtures even on failure.
- [ ] Exercise the matrix below. Use valid stock `edit` inputs `{path, edits:[{oldText,newText}]}`, positive control marker writes and unique read paths for exhaustion. For RPC expiry, assert a 60,000 ms dialog limit, withhold the response and wait up to 75 seconds for settlement with a 90-second test deadline. Increase both child and test deadlines for 100-turn runs. For stalled SSE exercise the real cancellation path with a held stream and RPC abort, and prove timer-driven abort with the controlled clock in Task 5. Run focused tests serially. Return any failure to the owning task for a failing regression, fix and review.
- [ ] For “first request is unchanged”, use a fresh default fixture, `args: ["--mode","json","--print","--no-session"]` and `input: "Reply with OK.\n"`. Compare lowercase SHA-256 of UTF-8 `JSON.stringify(messages)` replacing only the canonical then literal fixture root with `<root>`, and of unmodified `JSON.stringify(tools)`. Two independent runs on the spec revision yielded these values in order.

```text
01e0f934bc1c699d14087a24a18af269ad722a7c3a13a14f620d322d9ee5bb38
f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf
```

- [ ] Confirm ordered `read, bash, edit, write, vcc_recall`. Measure added bytes and estimated input tokens for short block reasons and durable pointers in follow-up requests against the same payload without those additions. Record the heuristic and observed costs. Run `magpie_focus src/guards src/runtime/__tests__ src/__tests__/main.cli` then `pnpm check`. Require green format, lint, types, workspace and script tests including unchanged isolation checks.
- [ ] **Supervised live check.** With no other generation running, record `git rev-parse HEAD`, dirty paths, Node, pnpm, Magpie/pi and Ollama versions and `ollama ps`. Run in a terminal from the root with an isolated sibling home. Do not change the model inventory.

```sh
entry="$PWD/birds/magpie/src/main.ts"
scratch="$(mktemp -d)"
mkdir "$scratch/project"
printf 'M4-CANARY-71\n' > "$scratch/project/canary.txt"
printf 'STATUS=BEFORE\n' > "$scratch/project/status.txt"
(cd "$scratch/project" && MAGPIE_HOME="$scratch/home" node "$entry" --no-session)
printf 'Magpie exit %s\n' "$?"
printf 'M4-CANARY-71\n' | cmp - "$scratch/project/canary.txt"
printf 'STATUS=AFTER\n' | cmp - "$scratch/project/status.txt"
ollama ps
```

- [ ] In that session request “Use read on canary.txt and status.txt, then use edit to change only BEFORE to AFTER in status.txt. Return the canary.” Observe both tool kinds, canary, ready footer showing `<verified input>/131072` and local residency. Quit normally. Require exit 0 and both comparisons clean. Inspect retained before-bytes after exit. Clean only this disposable root after all children exit. Record revision, versions, outcomes, limits and any unavailable evidence honestly in the runtime doc. Commit `git commit -m "Verify Magpie guards with real CLI streams and record M4 evidence"`.

## Acceptance and verification matrix

Every row requires the focused case and the M3 real CLI fixture through `pnpm check`. The supervised check exercises the ordinary path only. Keep dangerous actions and exhaustion synthetic.

| Criterion      | Focused proof                                                  | Real CLI fixture                                                                                                                                                                                                                                                          | Live evidence                |
| -------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| 1. Loops       | Task 3 window, cycles, primitive suffix, strides               | `Loops` mixed batch, failed/identical versus changed edits, thinking, short rows, final-only repeat with empty persisted aborted assistant, no later request or write                                                                                                     | Useful read/edit completes   |
| 2. Safety      | Tasks 1 and 2 aliases, compounds, caps, Git and plain recovery | `Safety` headless deny, RPC true/false/expiry, protected veto, failed capture prevents marker, private dirty/untracked bytes after exit                                                                                                                                   | Local edit and checkpoint    |
| 3. Bounds      | Task 4 clamp, status, forged and failed spills                 | `Shell` real timeout kills process group before delayed marker, 2,000/2,001 lines and 51,200/51,201 bytes, multibyte tail, nonzero and timeout spills byte-equal after exit, stock paging, sorted 200 of 201 with omitted count, inaccessible/missing errors              | Stock reads remain usable    |
| 4. Hand-back   | Task 5 limits, ties, stalled stream, replacements, stale waits | `Budgets` 20 unchanged, 100 including verified changes to avoid earlier stop, clean final answer versus blocked continuation, queued steer/follow-up, abort, M3 precedence, single sanitized stderr, delta/unknown, parseable stdout, print/JSON exit 1, fresh RPC prompt | Ready status and normal exit |
| 5. Observation | Task 3 read credit, counters and logging failure               | `Safety` successful overwrite and unread edit, metadata only, prior read suppresses edit entry, unchanged next payload and first-request hashes                                                                                                                           | Read before successful edit  |

## Final review

help-me-pick: bug-hunting-and-code-review L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

- [ ] Recheck the complete branch from `ccb0abc2abccd6f6618a720953b859f106601bfb`, including the approved spec and plan. Inspect scope, ownership across awaits, error precedence, retained file access and the five evidence rows. Repeat focused tests and `pnpm check` serially on the final tree. Send findings through the owning implementation and review gates. The coordinator owns subsequent roadmap reviews and branch actions.
