# Magpie M5 Evidence Gate and Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Certify completion only when every caller-declared check passed on the same current working files and Magpie saved the evidence.

**Architecture:** M4's run owns one awaited baseline, serial completion attempts and a private ledger beside its checkpoint. Pi can continue the same conversation twice for failed checks. Only final settlement can turn a candidate into a verdict.

**Tech Stack:** Node 22.19+ erasable TypeScript, pnpm 10.30.3, Vitest, Zod, Git, pi 1.8.0, VCC 0.13.1 and local Ollama.

**Spec:** [Approved M5 design](../specs/2026-12-21-magpie-m5-evidence-gate-and-ledger-design.md) (D29/D30), [roadmap M5](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m5-evidence-gate-and-ledger). Plan against `21a3929d6c4f86529a44b3e8dcdd5d1a0aa485a1` on `feat/magpie-m5`.

## Global Constraints

- Change only `birds/magpie` and the docs named below. Leave core, legacy, M2 fixtures, manifests, goldens, generated skills, `skills-lock.json` and dependencies untouched. Local commits only.
- Preserve M3 admission and lock, `ollama/inkling-2-mini-128k` at 131072 context, isolated launch, extension order in `src/main.ts`, discovery, stock prompt and addendum, tools and assistant messages. No plan discovery, review workflow, rollback, publishing, benchmark campaign or model changes.
- Read `AGENTS.md`, the spec, [architecture](../../architecture.md), [runtime](../../magpie-runtime.md) and `docs/rules/{typescript,node,cli-ux,cli-typescript}.md`. Use documented named exports, `node:`, relative `.ts` imports, private `_` helpers, readonly inputs, no `any` or barrels and functions of at most 45 lines.
- **Execution recommendation.** Use subagent-driven development, serial fresh verified Orca workers, no relay. Persistence, shell consent and cancellation need independent review. Direct Grok 4.7 xhigh is for genuinely small plans. Route each assignment under super-wrapper, verify live model and effort and exclude Anthropic models throughout, including retries and reviews. Run spec then quality review per unit and after fixes, plus whole-task review for high-risk changes.

## Review Focus

- A later ignore rule must not conceal a path seen only on a tool turn (1).
- Replacing a ledger with an identical copy must invalidate it (2).
- A zero exit with a lost spill must remain unverified (3).
- Queued work during a failed attempt must not spend a repair (4).
- An abort or deadline during final verification must defeat a provisional pass (5, 6).

## File map and test rhythm

Paths use `M = birds/magpie`, `G = M/src/guards`, `E = G/evidence`, `B = G/bindGuards`, `F = M/src/runtime/__tests__/cliFixture`. Create evidence modules and new tests below. Edit existing owners in place. Extend `docs/magpie-runtime.md` with each change, identifying internal helpers until the public flag lands.

| Task | Files and responsibility                                                                                                                                                                                                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | `E/declarations.ts`, `G/checkpoint/{capture,checkpoint.types,treeIdentity}.ts`, `B/__tests__/bindGuardsTestHelpers.ts`. Define check and workspace identity.                                                                                                                                           |
| 2    | `E/{ledger,records}.ts`, `G/checkpoint/storageHelpers.ts`. Own private I/O and validation.                                                                                                                                                                                                             |
| 3    | `E/{runChecks,checkOutput}.ts`. Adapt pi bash and M4 shell tracking.                                                                                                                                                                                                                                   |
| 4    | `E/{completion,feedback}.ts`. Decide when to recheck and continue.                                                                                                                                                                                                                                     |
| 5    | `B/{bindGuards,bindGuards.types,guardContextHelpers,settlementHelpers,evidenceHooks,reportChecks}.ts`, `B/createRun/createRun.ts`, `B/__tests__/bindGuardsTestHelpers.ts`. Bind the gate and settle once.                                                                                              |
| 6    | `M/extensions/magpieModelLock.ts`, `M/src/__tests__/main.lock.test.ts`, `M/src/runtime/__tests__/cliLockReload.integration.test.ts`, `F/cliFixtureSessionHelpers.ts`, `G/__tests__/cliGuards{Safety,RpcRecovery}.integration.test.ts`, `docs/architecture.md`. Activate and prove the caller contract. |

Run from the repository root. Use the M4 verification toolchain and keep Homebrew Python first among Python installations.

```sh
export SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1
export PATH="$(fnm exec --using=24.19.0 node -p 'require("node:path").dirname(process.execPath)'):$PATH"
git status --short --branch
pnpm skills
magpie_focus() { pnpm --filter @avandar/magpie test --no-file-parallelism "$@"; }
magpie_focus src/runtime/__tests__/cliIntegrityTurns
```

Require the existing suite green. For each case group, write the named test with the indicated assertions, run the task command and confirm the stated red before coding. Rerun to green, refactor, rerun. Use existing disposable fixtures and controlled clocks. Format only changed paths with `pnpm exec oxfmt --write`, stage only the task files, tests and runtime doc with `git add --`, inspect `git diff --cached`, then require the following serial checks before each local commit. Task 6's `pnpm check` covers the full checks.

```sh
git diff --cached --check && pnpm --filter @avandar/magpie type-check &&
  pnpm test && pnpm test:scripts --no-file-parallelism && pnpm lint
```

### Task 1: Identify the exact suite and working files

help-me-pick: implement L4 (hours=1.5 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `declarations.ts`, `parseChecks(raw: unknown): Selection` returns `{kind:"omitted"} | {kind:"invalid"} | {kind:"declared", checks: readonly Check[], declarationDigest:string}`. Each `Check` has string `id` and `command`. In `treeIdentity.ts`, `createTreeIdentity(options: Readonly<TreeOptions>): TreeIdentity` closes over the captured workspace, storage, scope, omissions and baseline paths. Expose it as `Checkpoint.tree` with run ID, captured directory identity, scope, omissions and `scan(declarationDigest: string): Promise<string>`. Reject uncertain scans.

- [ ] **Red.** In `E/__tests__/declarations.test.ts` test “only absence opts out”. Assert `expect(parseChecks(undefined).kind).toBe("omitted")` and `expect(parseChecks("[]").kind).toBe("invalid")`. Cover malformed JSON, extra keys, duplicate IDs or commands, 8 vs 9 entries, 48 vs 49 ID characters, invalid punctuation, controls, placeholders and 2,048 vs 2,049 bytes using multibyte input. Assert exact order and spaces survive, and reversing two entries changes the digest.
- [ ] Run `magpie_focus declarations.test` for missing parser. Validate the entire array with strict Zod objects before exposing any entry. Match `^[A-Za-z0-9_-]{1,48}$`, reject blank, ill-formed Unicode, control characters and line separators, and test trimmed command forms for `true`, `:`, `exit 0`, standalone `echo` or `printf` including arguments. Preserve compound assertions. Hash UTF-8 JSON of ordered `[id,command]` pairs with SHA-256. Enforce 1 to 8 objects, exact uniqueness of each ID and each command, a 2,048 UTF-8 byte limit per command and an immutable selection.
- [ ] **Red.** In `G/checkpoint/__tests__/capture.tree.test.ts` reuse `createCheckpointTempFixture` and `initCheckpointGitRepo`. For “scan cannot spend progress”, take a digest, rewrite dirty bytes at equal length and restore timestamps. Assert `expect(await tree.scan(digest)).not.toBe(before)` followed by `expect(await checkpoint.observe()).toBe("changed")`. Cover plain cwd, mode-only edit, rename, tracked absence and restoration, untracked creation then observation, ignore change, modification and deletion. Compare HEAD, refs and index bytes before/after scans.
- [ ] Run `magpie_focus capture.tree` for missing tree. In `capture.ts` pass the original `PrivateRunStorage.runDirectoryIdentity` and derive the run ID from its validated basename. Maintain a separate bounded union of captured, successfully observed and evidence-scanned present and absent names, including case-aware aliases. Feed successful observation snapshots into this set without changing M4 even if evidence retention overflows. A scan must never change the previous progress snapshot, queue, delta or counters.
- [ ] Call `rescanWorkspace({workspace,retainedPaths})` for fresh bytes each time. Verify cwd identity and fresh Git roots against the captured scope. Hash UTF-8 JSON of `[1,runId,cwd,dev,ino,sourceMode,declarationDigest,rows]` using decimal device/inode strings and sorted relative names in deterministic code-unit order. Rows are `[path,"absent"]` or `[path,"present",mode,size,sha256]`. Reuse M4 exclusions, streaming reads and race checks. Reject incomparable paths, Git errors, partial reads, races or overflow (10,000 files, 100 MiB), including retained union overflow. Test a retained hard link, root swap and over-limit scan with `await expect(tree.scan(digest)).rejects.toThrow()`. Extend the existing checkpoint stub.
- [ ] **Green.** Run `magpie_focus declarations.test src/guards/checkpoint`. Document scope and commit `git commit -m "Bind Magpie check declarations to read-only checkpoint scans"`.

### Task 2: Persist and validate one run's evidence

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `ledger.ts`, `openLedger(options: Readonly<EvidenceRun>): Promise<Ledger>` takes the declared selection, workspace, checkpoint and run start time. Return `append(result: CheckResult): Promise<void>`, `finish(end: End): Promise<void>` and idempotent `close(): Promise<void>`. Expose `readEvidence(expected: Readonly<EvidenceRef>): Promise<Evidence>` and `isFresh(expected: Readonly<EvidenceRef>): Promise<boolean>` for M6/M7. Return `ledger.ref` with the expected run plus original ledger device/inode. Require the original run's retained path coverage for a fresh comparison. A detached history alone cannot authorize reuse.

- [ ] **Red.** In `E/__tests__/ledger.test.ts` use real temporary capture. For “only an intact final attempt can certify”, assert `expect(await isFresh(expected)).toBe(false)` before End, true after a stable red baseline and complete all-zero completion with matching End, then false on same-size drift or changed declarations. Assert `expect(evidence.baseline.map(row => row.exitCode)).toEqual([1, 0])`. Reject mixed attempts, missing rows, duplicate or trailing End, malformed or torn lines and another run's file.
- [ ] Run `magpie_focus ledger.test` for missing reader. In `records.ts` use strict discriminated Zod records with `version:1`, typed baseline/results and the following fields. Validate shape on both write and read. Bound encoded lines (128 KiB suffices for these fields), decode UTF-8 strictly and require newline termination.

| Record | Fields and validation                                                                                                                                                                                                                                                             |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run    | One first row with run ID, canonical cwd, decimal device/inode, Git/plain scope, omissions, relative `manifest.json`, ordered IDs and exact commands, recomputed declaration digest and start time.                                                                               |
| Result | Phase, attempt (baseline 0, completion from 1), ID, time, duration, before and after digests or explicit unknown, ordinary exit code or distinct failure kind, escaped tail up to 4,096 UTF-8 bytes, truncation and spill status with validated relative reference when retained. |
| End    | Exactly one terminal verified, failed or unverified verdict with reason, final attempt, repairs (0 to 2), final digest or unknown and time.                                                                                                                                       |

- [ ] **Red.** For “same bytes at a different inode are foreign”, replace the open file with a copy. Assert `await expect(ledger.finish(end)).rejects.toThrow()`. Also exercise exclusive collision, symlink or parent swap, write/sync errors, missing retained spill and closed-handle cleanup. Run the same test command before adding storage.
- [ ] Reuse private directory checks in `storageHelpers.ts`. Check canonical owned home, guards and captured `0700` run directory identities before and after I/O. Exclusively open `ledger.jsonl` with `O_CREAT | O_EXCL | O_APPEND | O_NOFOLLOW | O_RDWR` at `0600`. Compare path and handle identity, owner, mode, single link, regular file and expected byte count. Append and sync Run before returning, then each Result and End in order, poison the writer on error and close on all paths. Never truncate, replace or delete history.
- [ ] Read back through bounded no-follow handles and compare to the original identities and bytes written (running SHA-256). Check ordered complete suites, consecutive attempts, constant known before/after digest within each pass, matching run/manifest and intact private spill references. Accept nonzero baseline exits. Require a complete baseline and at least one completion. Only the last complete all-zero completion matching a verified End can pass. An incomplete attempt can explain an unverified End only. Reuse this validation at publication. `isFresh` additionally requires a new matching `tree.scan` and returns false on any error.
- [ ] **Green.** Run `magpie_focus ledger.test src/guards/checkpoint`. Document retention, manual inspection and cleanup alongside M4 recovery, including sensitive argv, logs and disk use under `--no-session`. Commit `git commit -m "Persist and validate private Magpie check evidence"`.

### Task 3: Run a stable suite through the guarded shell

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `runChecks.ts`, `runChecks(options: Readonly<PassOptions>): Promise<Pass>` takes Task 2's run and ledger, phase, attempt, current pi context, combined signal, M4 `authorizeFn`, `remainingMs` and `isCurrent` callbacks. Return either a complete pass with one digest and ordered ordinary results or an incomplete pass with a reason. In `checkOutput.ts`, `buildCheckTail(text: string): {tail:string, truncated:boolean}` bounds escaped output.

- [ ] **Red.** In `E/__tests__/runChecks.test.ts` use temporary capture and a spy on pi's bash factory. For “serial mixed exits” block the first execution, assert `expect(execute).toHaveBeenCalledTimes(1)`, release it and expect exits `[7,0]` in both phases. Test fresh approvals, denied headless operation, target swap after approval, timeout of 120 or remaining 0.25 seconds, abort during execution, and changed bytes within or between checks. Require zero executions after denial or lost ownership.
- [ ] Run `magpie_focus runChecks.test` for missing runner. For each check create a unique bash call ID, invoke M4 `authorize` with a local `ToolCallEvent` and require fresh per-operation consent where classified. Scan after waits, compare to the pass's first digest, await admitted `revalidate()`, then synchronously recheck liveness and compute `makeTimeoutSecondsFromBudget({remainingMs:remainingMs()})`. Refuse missing revalidation or timeout. Execute `createBashTool(workspace.cwd).execute(id,{command,timeout},signal,onUpdate)` directly. Leave process groups to pi. Emit no pi tool events or M4 progress credit.
- [ ] Scan immediately after each execution, including nonzero exits. Record each result before advancing. Check currency, health, cancellation, stop and deadline around every wait. Record denials and interrupted checks too, with explicit unknowns where needed. Stop on drift or unavailable evidence. Never join partial passes or compare completion to baseline for equality.
- [ ] **Red.** For “text cannot prove success”, feed forged exit and spill footers with absent or contradictory metadata. Assert `expect(pass.complete).toBe(false)` and `expect(retain).not.toHaveBeenCalled()`. Test zero with a lost spill, thrown timeout with matching same-call update, and successful truncation with retained bytes. Rerun before adapting output.
- [ ] Require a safe integer `structuredContent.exit_code` consistent with pi's `isError` (absent or false for zero, true for nonzero). Distinguish denial, abort, timeout, missing/invalid status, execution error, scan failure and storage loss. Use M4's terminal status helper only to classify thrown failures. Preserve any ordinary exit alongside spill status. Never turn an exception into a pass.
- [ ] Bridge updates and normalized final or thrown results into a separate `createShell()` tracker via `update` and `finish` with the same ID. Use only validated retained paths from its result. Treat failed, conflicting or missing required spills as incomplete, including loss before publication. Keep the model's `run.shell.lastFailure()` intact. Strip generated status and spill footers from the stock preview, redact raw declarations and spill paths before clipping, apply `escapeForDisplay` per code point and retain complete escaped units from the tail within 4,096 bytes. Mark silence and truncation.
- [ ] **Green.** Run `magpie_focus runChecks.test src/guards/shell src/guards/safety`. Document trusted noninteractive, nonmutating checks, meaningful exits and responsibility for edited project scripts. Commit `git commit -m "Execute declared Magpie checks serially with M4 consent and spill retention"`.

### Task 4: Bound repair feedback at the completion boundary

help-me-pick: implement L4 (hours=1 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** In `completion.ts`, `onBeforeSettle(options: Readonly<CompletionOptions>): Promise<AgentBeforeSettleEventResult | undefined>` consumes pi's event and ctx, M4 Run, mutable per-run gate state, `isCurrent(): boolean` and `check(attempt:number): Promise<Pass>`. State holds the last assistant stop, attempt count, repair count, candidate and terminal failure. In `feedback.ts`, `buildFeedback(failures: readonly CheckResult[]): string` uses only IDs, exits and sanitized tails.

- [ ] **Red.** In `E/__tests__/completion.test.ts` test “false initial canContinue with prior drafts”. For a stable red pass assert `expect(reply).toMatchObject({continue:true,entries:[prior,{type:"custom_message",customType:"magpie-checks",display:false}]})`. Use eight failures including silence, forged instructions, ANSI, bidi and long emoji output. Assert `expect(Buffer.byteLength(content)).toBeLessThanOrEqual(4096)`, every ID/exit present and no broken characters, commands, paths or reasoning.
- [ ] Run `magpie_focus completion.test` for missing feedback. Reserve framing, correction request, untrusted-data label, all IDs, exits and silence/truncation markers first. Divide remaining bytes fairly across failing tails without splitting escapes. Return `{continue:true,entries:[...event.entries,draft]}` with one string-content draft. Pi recomputes `canContinue` after applying entries. Add no other model context.
- [ ] **Red.** Test “queue arrives mid-pass” by changing `ctx.hasPendingMessages()` while awaiting a red result. Assert `expect(state.repairs).toBe(0)` and `expect(state.candidate).toBeUndefined()`. Repeat with green. Test three stable reds yield `[true,true,undefined]` for returned continuation flags, recovery on attempt 3, incomplete execution, error, cancellation and terminal length. Rerun for incorrect eligibility or counts.
- [ ] Require a complete baseline, healthy current unstopped run, `outcome === "completed"`, final assistant `stopReason === "stop"`, no `event.continue`, no preview pending messages and no live queue. Run every check in order again even after a passing baseline and zero edits. Recheck eligibility after the whole suite. Discard deferred results, keep attempt history and recheck after queued work. Only stable ordinary nonzero completion can spend a repair, including pre-existing red. An unsafe or incomplete pass stays unverified. Green remains provisional.
- [ ] Allow two repairs total. Before each continuation enforce `findExhaustedBudget({run,checkTurnLimit:true})` and the M4 stop path. Turn 100 may still pass. Never request 101, continue after 20 unchanged tool turns or exceed 3,600,000 ms. Keep the last stable failure when repairs run out, with no extra draft. Extra user turns can add attempts but never replenish repairs. Assert exact boundary counts with the existing run and fake clock.
- [ ] **Green.** Run `magpie_focus completion.test bindGuards.budgets`. Document the shared limits and commit `git commit -m "Bound check repair drafts within the existing Magpie run"`.

### Task 5: Own the baseline and final verdict inside bindGuards

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** Add `readChecks?: () => Promise<{selection:Selection, launchCwd:string}>` to `BindGuardsOptions`. Bind M5 only when supplied, always in production from Task 6. A supplied reader returning omission still enables the warning. In `evidenceHooks.ts` provide `startChecks(controller: GuardController): Promise<void>` and `settleChecks(options: Readonly<{controller:GuardController,run:Run,event:AgentSettledEvent}>): Promise<Verdict>`. Use Task 4's state beside the baseline promise, ledger and cancellation controller on the Run. `reportChecks({ctx,mode,verdict,controller}): void` in `reportChecks.ts` owns check diagnostics.

- [ ] **Red.** Use `createGuardTestHarness` in `B/__tests__/bindGuards.evidence.test.ts`. For “one baseline before work” emit session start, hold capture, emit two agent starts and assert `expect(captureFn).toHaveBeenCalledTimes(1)` and neither start resolved. Release into a nonzero baseline. Assert no repair or abort, the same checkpoint for a mutation, and no recapture across retry, compaction, steering or follow-up. Invalid input, alien cwd or unavailable baseline aborts before work. Omission and invalid input never force capture.
- [ ] Run `magpie_focus bindGuards.evidence` for early return. Keep `before_agent_start` timer and first-`agent_start` fallback. On tracked `session_start` await the dependency once per binding and retain invalid state on failure. For declared checks compare real current cwd with launch cwd at each start and before execution. Memoize and await one baseline at first `agent_start` through `ensureWorkspace`, `ensureCheckpoint`, `openLedger` and `runChecks`. Call `ctx.abort()` on invalid or incomplete starts with a stored reason, leaving ordinary nonzero exits silent. Never throw through pi or reset M3.
- [ ] Track pass promises with `run.trackInFlight`. Combine available context and session signals with a run-owned abort signal fired on stop or disposal. Pre-settlement can lack `ctx.signal`. Invalidate the candidate and last assistant stop on every `turn_start`, remember the assistant stop at `turn_end`, and register Task 4 on `agent_before_settle`. Preserve counters across every continuation. Catch hook errors as unverified.
- [ ] **Red.** Test “settlement owns the last scan” with a held scan and fake clock. Expire the hour, swap session, change bytes, fail End sync or deliver `aborted:true` after a provisional pass. Assert `expect(reportSuccess).not.toHaveBeenCalled()`. Exercise skipped boundary, duplicate settlement and shutdown during execution. Require one close, no late notifications, no leaked timer, no second stop diagnostic and a fresh RPC run. Rerun for premature freeze or reporting.
- [ ] Forward the actual settlement event. Replace early detach/timer clearing in `settlementHelpers.ts` with an idempotent settling guard. Drain in-flight work, require final `aborted === false`, current ownership, health and an eligible candidate. Scan afresh and recheck deadline, stop, ownership and digest before freezing M4. Choose verified for a stable pass, failed for exhausted stable red, otherwise unverified. Persist and sync one End where writable, validate saved evidence and recheck ownership and M3 before reporting, and downgrade any mismatch or I/O failure. Never append a second End. On replacement or shutdown cancel immediately, drain and close safely, leave interrupted evidence unusable and ignore stale callbacks. Release hooks at session disposal and run references at settlement.
- [ ] Preserve M3's first refusal and terminal truncation diagnostics and M4's single “checks unverified” stop. Suppress competing reports. Otherwise use core `Output.success` for count and tree reference, `Output.warning` for omitted checks, `Output.error` for failed or requested unverified checks. Give safe IDs, exits, reason, attempts, escaped evidence location when available and manual next step. On bad input show `--magpie-checks='[{"id":"unit","command":"pnpm test"}]'` without echoing the supplied value. Notify available TUI/RPC UI and keep fresh prompts usable. Call `onOneShotFailure` only for failed or requested invalid, incomplete or stale print/JSON gates. Preserve existing status for omission and success. Never write verdicts to stdout.
- [ ] **Green.** Run `magpie_focus src/guards/bindGuards src/runtime/bindSession`. Document ordering and the possibility that Escape waits for bounded checks and pi commits drafts despite abort. Commit `git commit -m "Keep the evidence gate under Magpie run ownership through settlement"`.

### Task 6: Activate the caller flag and prove the contract end to end

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

High-risk: yes

**Interfaces.** In `magpieModelLock.ts` supply Task 5's `readChecks` after `bindSession`. In `F/cliFixtureSessionHelpers.ts` add only `readLedgerRows(runDirectory:string): Promise<Record<string,unknown>[]>` using `parseJsonLines` for independent assertions. Reuse `cliGuardsHelpers.ts` scripted SSE steps, capped handlers, `listGuardRunDirectories`, `withRpcDriver` and existing teardown.

- [ ] **Red.** Add `G/__tests__/cliEvidence.integration.test.ts`. For “red before first chat, green after repair”, seed `status.txt` with `BEFORE\n`, declare `grep -qx AFTER status.txt` and a second passing check. At the first chat capture flushed baseline rows. Use `test -s status.txt` for the green check. Script a false success claim, a real edit after feedback, then a stop. With `--no-session` assert `expect(result.chatRequests).toHaveLength(3)`, `expect(exits).toEqual([1,0,1,0,0,0])`, one verified End, exit 0, exact edited bytes and retained private modes after exit. Assert no baseline or commands on the first wire.
- [ ] Run `magpie_focus cliEvidence` for unknown flag (use inline JSONL assertions for this red, then extract the fixture reader). Register `pi.registerFlag("magpie-checks",{type:"string",description:"JSON array of local checks"})` between M3 binding and `bindGuards`. Read `pi.getFlag("magpie-checks")` at session start, with no default. Pin the first selection and canonical launch `process.cwd()` across replacements in this child, keyed to the process owner. Never rebase on a resumed session's cwd. Update only the two lock test doubles in the file map for flag methods. Test pi's last-value and `--` behavior and unchanged help/model precedence. No argv parser, file discovery or model/session overrides.
- [ ] Test “persistent red” with one large noisy failure and one green. Verify retained byte-equal spills, exactly one baseline, three completion attempts, two bounded feedback messages, no fourth chat and exit 1. Inspect the next requests for escaped output and unchanged prior entries. Test empty, malformed and placeholder inputs with zero chat, missing flag with explicit unverified warning and ordinary exit, lost ledger during chat, mutating check, unrecovered length and M3/M4 precedence. Parse every JSON stdout line, preserve print answer and check stderr separately.
- [ ] Test RPC cancellation during a controlled check followed by a fresh prompt and distinct ledger. Exercise cwd refusal across replacement and check consent without live destructive commands. Use a bounded marker outside the measured cwd to coordinate the abort, asserting pi kills the command group and no delayed write occurs. In `cliGuardsRpcRecovery` replace obsolete silence assertions only where omitted checks now warn, retaining no-stop and recovery assertions.
- [ ] Parameterize the existing `cliGuardsSafety` parity test with and without a passing check. Keep `Reply with OK.\n`, normalized messages and exact tools hashes unchanged, ordered `read, bash, edit, write, vcc_recall`. Require zero initial byte/token delta. Measure added UTF-8 message bytes, serialized payload delta and `estimateChatPayloadTokens` difference against the same captured request with only the repair message removed. Record observed values, including a clipped case.
- [ ] **Green.** Run `magpie_focus src/guards src/runtime/__tests__ src/__tests__`, then `pnpm check` serially. Require green format, lint, types, workspace and script tests. Keep dangerous actions, exhaustion and faults controlled. Record revision, dirty paths, Node, pnpm, pi and Ollama versions before live verification.

**Supervised D27 canary.** Proceed only after other tests and generation finish. Inspect process load, `memory_pressure`, `node -p 'process.availableMemory()'`, `ollama ps` and loopback `/api/tags`, `/api/show`, `/api/ps`. Confirm actual headroom, no competing jobs, no foreign residents and installed `inkling-2-mini-128k` matching the prescription digest, MLX build and 131072 context. If unsafe, skip the live work and record the gap. Never change admission, download, unload or evict.

- [ ] Run this unmodified one-shot in a disposable plain cwd. Capture its status and stderr separately from the model response. If already warm, record that fact. If cold admission refuses, record memory, threshold, exit, unchanged bytes, absence of evidence and residency separately. A cold refusal supplies no successful gate evidence.

```sh
entry="$PWD/birds/magpie/src/main.ts"
scratch="$(mktemp -d)"
mkdir "$scratch/project" "$scratch/home"
printf 'BEFORE\n' > "$scratch/project/status.txt"
printf 'M5-CANARY\n' > "$scratch/project/canary.txt"
checks='[{"id":"status","command":"grep -qx AFTER status.txt"}]'
run_magpie_canary() (
  cd "$scratch/project" || exit 1
  MAGPIE_HOME="$scratch/home" node "$entry" --no-session --magpie-checks="$checks" \
    -p 'Read canary.txt and status.txt. Edit only BEFORE to AFTER in status.txt. Return the canary.'
)
run_magpie_canary > "$scratch/answer" 2> "$scratch/verdict"
printf 'Exit %s\n' "$?"
```

- [ ] Only after a cold memory refusal and a fresh safe D27 inspection with empty residency, supervise one finite pre-warm. Require successful load and correct sole residency before repeating the same command with separate output files. Let leases expire naturally.

```sh
curl --noproxy '*' --fail --silent --show-error --max-time 180 http://127.0.0.1:11434/api/generate \
  -H 'Content-Type: application/json' \
  -d '{"model":"inkling-2-mini-128k","stream":false,"keep_alive":"10m"}'
```

- [ ] Independently compare both files using `cmp` against `AFTER\n` and `M5-CANARY\n`. Inspect original checkpoint bytes and private ledger after exit. Require baseline 1, completion 0, stable within-pass digests, changed tree between passes, matching verified End and stderr tree, returned canary, exit 0 and correct final residency. Record actual results and limitations, then clean only this scratch root after children exit.
- [ ] Update the architecture binding description and runtime contract, sample invocation, warning and exit semantics, private evidence, measured costs and revision. Clarify that ignored untracked paths outside retention, protected paths, dependencies, links, special files, nested repositories, index and refs are excluded. There is no filesystem lock or guarantee against transient change and revert. Explain that no heuristic proves relevance, never put secrets in argv or output, and cover trusted scripts, sensitive output, provisional streamed claims and manual cleanup. Preserve historical M4 evidence and clarify that M5 excludes benchmark campaigns. Rerun `pnpm check` and commit `git commit -m "Expose Magpie checks and verify the M5 evidence gate through the pinned CLI"`.

## Test and verification matrix

Every row requires serial `pnpm check`. The supervised canary proves the ordinary edit path only.

| M5 criterion                | Focused tests                                                                   | Real CLI and wire                                                            | D27 live evidence                                       |
| --------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------- |
| 1. Baseline and completion  | 1 to 3, 5. Ordered exits, stable scans, synced ledger                           | Before first chat, after edit, private post-exit files, first-request parity | Red baseline, green completion, exit and verdict        |
| 2. Bounded feedback         | 3 to 5. Consent, timeout, queues, cancellation, limits                          | Inspect recovery, exact exhaustion, spill, UTF-8 and token deltas            | Record actual repairs. Force limits only in fixtures.   |
| 3. Explicit unverified      | 1, 2, 5. Invalid or missing input, failed persistence, precedence               | Misleading claim, length, print/JSON exit, fresh RPC                         | Record any cold refusal separately                      |
| 4. Earlier evidence expires | 1 to 5. Path retention, metadata, mutation, drift, run and declaration mismatch | Mutating check, lost ledger, distinct runs and digests                       | Compare before and after bytes to ledger and final tree |

## Final review

help-me-pick: bug-hunting-and-code-review L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

- [ ] Recheck the entire branch from `1f48173e527fd9c54a2bd879ef56161a902c41dd` against the approved spec. Verify the four rows, no scope leakage, no stale pass after any await, no leak of commands or spill paths into feedback and no lost failure or duplicate verdict. Repeat focused suites and `pnpm check` serially on the final tree. Route findings through the owning task and its reviews. Leave roadmap status and branch actions to the coordinator.
