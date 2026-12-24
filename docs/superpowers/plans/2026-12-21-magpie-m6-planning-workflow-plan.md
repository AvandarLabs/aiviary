# Magpie M6 Planning Workflow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a person review cited findings, settle up to three choices and approve exactly one spec and plan together, with zero workspace writes or build starts.

**Architecture:** A Magpie-only parent owns the terminal, review data and private JSON. One isolated RPC child per connected generation session runs the existing M3 runtime and M4 guards with a read-only policy. The parent checks historical M5 evidence and current working files independently, saves a decision and exits.

**Tech Stack:** Node 22.19+ erasable TypeScript, pnpm 10.30.3, Zod, Vitest, Git, pi 1.8.0, VCC 0.13.1, Ollama and Python 3 standard-library PTY tests.

**Spec:** [D34-approved M6 design](../specs/2026-12-21-magpie-m6-planning-workflow-design.md) and [roadmap M6](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m6-planning-workflow). Start at `9f1c338f09c37827ead675205c51040f2ac5ea4a` on `feat/magpie-m6`.

## Global Constraints

- Read `AGENTS.md`, both links above, [architecture](../../architecture.md), [runtime](../../magpie-runtime.md) and `docs/rules/{typescript,cli-ux,cli-typescript,node,monorepo}.md`. Use named documented exports, readonly inputs, relative `.ts` imports and functions of at most 45 lines. No barrels, new dependencies or installer runs.
- Change only Magpie and the named docs. Preserve the legacy bird, locked manifests, M2 wire goldens, skills, lockfiles, shared core, ordinary launches and per-bird isolation. Local commits only.
- Keep `ollama/inkling-2-mini-128k`, 131072 context, M3 admission, accounting, transport and lease, extension order, system prompt, addendum, tool declarations and result formats. No planning tools, shell, fresh checks, build, review automation, fixes, rollback, PRs, scouts or model management in M6.
- **Execution recommendation.** Use subagent-driven development in order, with fresh verified Orca workers on Avandar and no relay. Eight tasks fall below the 12-task relay threshold. Tool admission, cross-process persistence and real terminal cancellation warrant independent reviews. Honor roadmap pins and exclude Claude throughout, route and verify each worker live, run spec then quality reviews per unit and after fixes, and whole-task review for high-risk work.

## Review Focus

- A recommended B shown first must retain ID B through dismissal and resume (1, 7, 8).
- A new ignore rule must not hide an initially visible file from the approval scan (2, 4).
- A later green completion cannot substitute for the original baseline tree (3).
- A stale writer or an identical replacement draft must lose to the reviewed identity (4).
- A prior clean settlement or a read footer cannot authenticate the next model answer (5, 6).

## File map and verification rhythm

Paths below use `M = birds/magpie`, `P = M/src/planning`, `G = M/src/guards`, `B = G/bindGuards`, `C = G/checkpoint`, `E = G/evidence`, `F = M/src/runtime/__tests__/cliFixture`. New tests live in `P/__tests__/` unless specified. Create the planning files and tests below, edit existing owners in place and update `docs/magpie-runtime.md` with each task.

| Task | Production and fixture files                                                                                                                 | Responsibility                                       |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 1    | `P/{records,answers}.ts`                                                                                                                     | Validate model data, decisions and coverage          |
| 2    | `P/workspace.ts` and the M4/M5 scanner files below                                                                                           | Share scanner inputs, Git safeguards and digest      |
| 3    | `P/baseline.ts`, `E/recordValidationHelpers.ts`                                                                                              | Validate detached attempt zero                       |
| 4    | `P/{store,decision}.ts`                                                                                                                      | Save progress, freeze draft, serialize decisions     |
| 5    | `M/extensions/magpieModelLock.ts`, `B/{bindGuards,bindGuards.types,settlementHelpers,toolCallHelpers/toolCallHelpers}.ts`, `P/readPolicy.ts` | Pin child policy and signal readiness and settlement |
| 6    | `P/{conversation,citations}.ts`, `F/{cliFixtureProcessHelpers,cliFixture.types}.ts`                                                          | Bound RPC and authenticate visible text              |
| 7    | `M/src/main.ts`, `P/{args,runPlanning,review}.ts`, `docs/architecture.md`                                                                    | One CLI and review for terminal and pipe             |
| 8    | `F/{cliFixtureProcessHelpers,cliFixture.types}.ts`, `P/__tests__/drivePlanningPty.py`, `docs/magpie-runtime.md`                              | Prove terminal behavior and record verification      |

Task 2 edits `G/safety/{safety.types,workspacePathHelpers/launchLayoutHelpers,pathsGitHelpers/pathsGitHelpers}.ts`, `C/{checkpoint.types,rescanHelpers,fileCaptureHelpers,treeIdentity/createTreeIdentity}.ts` and only the affected signatures and Git environment under `C/enumerateWorkspaceHelpers/`.

Run from the repo root, one command at a time. Start with the existing green CLI control.

```sh
export SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1
export PATH="$(fnm exec --using=24.19.0 node -p 'require("node:path").dirname(process.execPath)'):$PATH"
git status --short --branch
pnpm skills
magpie_focus() { pnpm --filter @avandar/magpie test --no-file-parallelism "$@"; }
magpie_focus src/runtime/__tests__/cliIntegrityTurns
```

For each test group run the indicated focus command before implementation, confirm the specified failure, implement, rerun to green and refactor. Use one dates example across suites (`src/date.ts` line 1 contains `return null`, check `dates`). Reuse existing disposable fixtures. Format only task paths with `pnpm exec oxfmt --write`, stage those paths with `git add --`, inspect `git diff --cached` and run `git diff --cached --check && pnpm --filter @avandar/magpie type-check && pnpm test && pnpm test:scripts --no-file-parallelism && pnpm lint` before each local commit. Task 8 uses `pnpm check` for the full suite.

### Task 1: Validate the two responses and resolve choices

help-me-pick: implement L3 (hours=1.5 cause=known material=unfamiliar stakes=none verified=no)

**Interfaces.** `parseExploration({text,depth}): Exploration`, `parseDraft({text,checkIds}): Draft` and `deriveCoverage(draft: Readonly<Draft>): CoverageRow[]` in `records.ts`. `resolveAnswers({questions,resolutions,answers,assumeDefaults}): Resolution[]` takes optional raw JSON and returns the complete ordered set without mutating inputs. Infer record types from strict schemas. Use `{version:1,findings,questions}` and `{version:1,spec:{goal,criteria,exclusions},plan:{tasks}}` for model responses. Each task has `{id,action,files,links}`. Each link has `criterionId` and either `checkId` or `manual:{steps,expected}`.

- [ ] **Red.** In `planningRecords.test.ts` check “full needs an approach”, “B stays B” and “many-to-many”. Assert `expect(resolved[0]).toMatchObject({questionId:"Q1",optionId:"B",source:"dismissed"})` and `expect(rows.map(r => [r.criterionId,r.taskId])).toEqual([["C1","T1"],["C1","T2"],["C2","T2"]])`. Run `magpie_focus planningRecords` for missing parsers.
- [ ] Accept one version-1 JSON object per stage, at most 64 KiB UTF-8, well-formed Unicode, nonblank prose up to 2 KiB each, option labels up to 120 characters. Reject trailing prose, extra fields including approval or commands, duplicates and gaps in ordered IDs. Test exact limits and one over, including multibyte text.
- [ ] Require 1 to 16 findings with observation, relative path, positive line and short exact excerpt. Standard allows 0 to 3 clarifications. Full starts with one approach comparison and allows 0 to 2 further clarifications. Each Q1 onward has kind, prompt, 2 or 3 distinct A/B[/C] labels with consequences, valid recommended ID, reason and what would change it.
- [ ] Test missing recommendations, fourth question, partial and invalid answer maps. Validate the entire flat map before applying, detecting duplicate decoded keys before JSON collapses them (including escaped Q1). Reject mixed modes, unknown, resolved or invalid choices. Preserve questions and distinguish `explicit`, `dismissed` and `defaulted`. Only `dismiss` or explicit defaults assume the recommended ID, retaining reason and change condition.
- [ ] Require spec goal, 1 to 32 unique C statements and nonempty exclusions. Require 1 to 32 ordered T actions with nonempty relative targets and links. Each link pairs one known criterion with exactly one declared check ID or nonempty manual steps and expected observation. Test duplicate links within a task, orphan tasks, omitted criteria, copied commands, empty methods and unsafe lexical paths. Derive coverage from validated links, leaving manual methods unverified. Task 2 checks live targets.
- [ ] **Green.** Rerun `magpie_focus planningRecords`. Document depth and linkage. Commit `git commit -m "Validate Magpie planning records and explicit assumptions"`.

### Task 2: Pin an eligible workspace without a launch or checkpoint

help-me-pick: implement L4 (hours=2 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `createPlanningScope({cwd,home,create}): Promise<WorkspaceScope>`, `scanPlanTree({scope,runId,declarationDigest,retainedPaths}): Promise<TreeBinding>` and `assertPlanTargets({scope,files}): Promise<void>` in `workspace.ts`. `TreeBinding` holds canonical identity, scope, Git roots and identities, digest, initial paths and omission counts. Encode inode fields as decimal strings.

- [ ] **Red.** In `planningWorkspace.test.ts` use `checkpointTestHelpers.ts` for Git and plain folders. Assert `expect(plan.digest).toBe(await checkpoint.tree.scan(declarationDigest))` with the same run ID and retained paths, then change IDs and require different hashes. Reject nested home, inverse overlap, aliases, linked-worktree administration roots and unsafe ancestors before mkdir. Run `magpie_focus planningWorkspace` for missing scope.
- [ ] Factor the cwd, case and Git portion of `createWorkspace` into the shared scope. Narrow only read-only scanner parameters to `WorkspaceScope` (omit launchRoot, packageDir, childHome and tmpDir). Keep child layout validation intact. Validate canonical existing prefixes and missing suffixes of core `resolveBirdHome` against cwd, repository and admin roots in both directions as applicable. Create private directories only after validation for a new run, recheck identities and never create on lookup.
- [ ] Test a real `core.fsmonitor` sentinel, failed Git probe and unchanged index. In both bounded Git environments keep `--no-optional-locks`, disable `core.fsmonitor` via command config and set `GIT_NO_LAZY_FETCH=1`. Keep sanitized configuration, M4 exclusions, 10,000 files and 100 MiB limits. Fail on ambiguity, overflow and scope changes.
- [ ] Expose the existing pure sorted-row and hash operation in `createTreeIdentity.ts`. Use `rescanWorkspace` with scope assertions around it and surface enumeration omissions from that scan. Retain present and tracked-absent paths across ignore changes. Test same-size edit, chmod, deletion and ignored-after-pin drift. List sorted whole eligible names within 16 KiB UTF-8 with omission count. Validate existing targets against eligibility and new paths through safe real ancestors, rejecting links, protected components, nested repos and non-directory parents.
- [ ] **Green.** Run `magpie_focus planningWorkspace src/guards/checkpoint src/guards/safety`. Document limits and absence of progress or checkpoint writes. Commit `git commit -m "Share read-only workspace scope and stable tree encoding"`.

### Task 3: Read a named M5 baseline as history

help-me-pick: implement L4 (hours=1.5 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `loadBaseline({scope,selection,sourceId,expected}): Promise<Baseline | undefined>` in `baseline.ts` accepts Task 2's scope, M5 `Selection`, optional source ID and optional saved pin. Return only source identity, artifact pins, tree, timestamps, IDs and exits.

- [ ] **Red.** In `planningBaseline.integration.test.ts` reuse `createTrackedFixture`, `createScriptedChatHandler` and `listGuardRunDirectories`. Run ordinary `--no-session -p OK` with `--magpie-checks` in a disposable project, first with only a passing check, then with a green check and a stable ordinary failure. Script through bounded settlement. After exit require `expect(history.rows.map(row => row.exitCode)).toEqual([0,1])` and identical private source bytes. Run `magpie_focus planningBaseline` for missing loader.
- [ ] With no ID return no history. Otherwise require declared checks and 16 to 64 lowercase hex digits under the same home's `guards/run-<id>`. Use `assertPrivateRealDirectory` before and after, `readBoundedPrivateFile` for ledger and manifest, `decodeLedgerLines`, `CHECKPOINT_MANIFEST_SCHEMA` and `validateLedgerRecordSequence`. Build expected run fields independently from requested ID, cwd and inode, Git/plain mode, manifest identity, hash, omissions and ordered checks with exact commands and digest. Require the final End.
- [ ] Expose M5's existing `_assertCompleteStablePass` as a named helper and apply it explicitly to baseline attempt 0 even for unverified End. Require all ordinary exits on one known before/after digest. Verify `extractRetainedSpills` via `verifyRetainedSpills`. Rescan with **source** ID, declaration digest and validated manifest paths, compare only with attempt zero. Pin ledger and manifest identities and hashes and repeat on revalidation. Never call `isFresh`, reconstruct a writer or select latest.
- [ ] Use `ledgerTestHelpers.ts` for omitted/partial rows, missing End, unstable or unknown digest, damaged spill, reordered declarations, wrong cwd and same-byte replacement after pinning. Use the real M5 edit sequence from `cliEvidence.integration.test.ts` for later green on a different tree. Assert rejection even when current bytes match completion. No planning run may execute checks.
- [ ] **Green.** Run `magpie_focus planningBaseline src/guards/evidence/ledger cliEvidence`. Document historical limits. Commit `git commit -m "Read and revalidate explicit Magpie baseline history"`.

### Task 4: Save resumable progress and one exact decision

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `readPlan({scope,id}): Promise<SavedPlan>`, `saveProgress({scope,expected,progress}): Promise<SavedPlan>` and `publishDraft({scope,expected,draft}): Promise<SavedPlan>` in `store.ts`. `revalidatePlan({scope,plan}): Promise<void>` and `decidePlan({scope,expected,decision,digest,source,signal}): Promise<SavedPlan>` in `decision.ts` use Tasks 1 to 3. Expected is the prior read with record identity and hash, absent only at creation.

- [ ] **Red.** In `planningStore.test.ts` round-trip partial answers and a frozen draft. Hash raw bytes independently. Race approval against decline and assert `expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1)`. Run `magpie_focus planningStore` for missing persistence.
- [ ] Allocate the planning ID with `generateStorageHexId()` before the first tree scan. Use strict 32-hex lookups under `<MAGPIE_HOME>/plans/<id>/`. Reuse M4 private directory/file checks and M5 bounded no-follow reads. Require owned 0700 directories and 0600 single-link regular files. Validate parent, handle and path identities around I/O. Use strict version-1 records with explicit caps (16 MiB per progress or draft, 16 KiB decision). No raw RPC, reasoning or check output.
- [ ] Serialize updates with an exclusive per-run lock and reread expected state inside it. Refuse contention and stale writers, never steal a lock. Sync exclusive same-directory temporary files before atomic publication and sync the directory. Replace only `progress.json`. Publish `draft.json` and `decision.json` exclusively under that lock, never overwriting either. Fail closed on interrupted publication or uncertain sync, retaining a blocking marker for ambiguous outcomes. Test short write, failed sync, stale lock, symlink, hard link, parent swap, wrong modes, traversal and stale answer update.
- [ ] Save inputs, tree, declarations, optional baseline pin, context, questions and resolutions after exploration and each accepted update. Freeze them with the controller's selected approach, assumptions, spec and plan once resolved. Pin draft identity and SHA-256 of exact UTF-8 file bytes in progress. Reopen, verify and derive review from disk. Reject unreferenced drafts, altered bytes or identical replacement inodes.
- [ ] Revalidate cwd, retained tree, targets and selected evidence after exploration, on resume, before draft publication and under lock after the choice. Reopen the exact displayed or supplied full digest, check cancellation and rescan immediately before publishing. Require pending draft, then write one versioned decision with ID, approved/declined, digest, workspace identity, tree digest, timestamp and terminal/flag source. Test crossed cwd, drift, lost history, early approval, replay, abort, malformed receipt and restart. Fail stale operations with new-run remedy. Keep prior decisions as history on later drift, with no current authorization. Only an intact matching approved record plus draft can yield a receipt.
- [ ] **Green.** Run `magpie_focus planningStore planningBaseline planningWorkspace`. Document retention, manual cleanup and M7 revalidation. Commit `git commit -m "Bind one private Magpie decision to the reviewed draft and tree"`.

### Task 5: Enforce read-only policy through settlement

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** Add an optional planning binding to `BindGuardsOptions` and `GuardToolContext`, exclusive with `readChecks`. In `readPolicy.ts` implement `admitPlanningRead(options: Readonly<EvaluateToolCallOptions>): Promise<GuardToolCallOutcome>`. Use dedicated `magpie-plan` RPC status text carrying phase, fresh correlation, canonical cwd, run ID and prompt ordinal (0 at ready).

- [ ] **Red.** In `B/__tests__/bindGuards.planning.test.ts` use `createGuardTestHarness` for mixed calls, a second prompt and a continuation. Assert `expect(blocked.map(result => result?.block)).toEqual([true,true,true,true])` for write/edit/bash/unknown, allowed read unchanged and zero authorize, capture, ledger, check or consent calls. Run `magpie_focus bindGuards.planning` for admitted mutations.
- [ ] After `bindSession` register internal string `magpie-plan-rpc`. Pi 1.8.0 applies flag values after loading extensions. Recognize the fixed child argv suffix `--mode rpc --no-session --magpie-plan-rpc <runId>.<nonce>` at the lock entry, pin per process owner, then confirm parsed `pi.getFlag` at `session_start`. Ignore lookalike literal data after a real `--`. Bind M4 once with no `readChecks` for that child. Keep ordinary M5 binding unchanged. Refuse replacement, missing/malformed values, mixed check mode or wrong cwd/mode without a ready signal. Never fall back to coding on a failed planning pin. Test in `M/src/__tests__/main.lock.test.ts`.
- [ ] Emit `ctx.ui.setStatus` ready only after current, ready, unblocked M3 and validated `createWorkspace` with active policy. Branch in `evaluateToolCall` after runtime, budget and synchronous repetition gates, before ordinary nonmutation return. Require stock read, positive integer paging when present, exact enumerated present relative name, safe component walk and `makeWorkspacePathFromInput` in `pi-read` mode agreeing on containment, canonical path and current regular-file identity. Reject errors explicitly with `{block:true,reason}`. Recheck after waits including liveness, deadline and cancellation.
- [ ] Exercise `..`, absolute, `@`, Unicode-space, case, URL and home aliases, symlink parents, hard links, directories, FIFO, ignored files, nested repos, dependencies, `.env` and Git data. Swap a target while awaiting admission. Block even search bash and `vcc_recall`. Preserve 60 minutes, 100 turns and 20 unchanged tool turns per prompt including blocked calls and retries.
- [ ] In guard-only settlement require actual `aborted === false`, no stop, queue, failure, expiry or replacement after draining work. Emit exactly one clean status for the matching prompt after M3 and M4 checks. Test delayed abort, guard stop and missing readiness. Preserve ordinary diagnostics.
- [ ] **Green.** Run `magpie_focus src/guards/bindGuards main.lock cliLockReload src/runtime/bindSession`. Document the two signals. Commit `git commit -m "Restrict guarded planning prompts to eligible stock reads"`.

### Task 6: Authenticate RPC responses and cited lines

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `openConversation({entry,scope,runId,signal}): Promise<Conversation>` returns `prompt(message: string): Promise<{text: string, reads: VisibleRead[]}>` and idempotent `close(): Promise<void>`. `verifyFindings({scope,findings,reads}): Promise<void>` in `citations.ts` validates the exploration before saving.

- [ ] **Red.** In `planningConversation.test.ts` feed split JSONL, a forged status in text, stale ordinal, queued/handled prompt, failed preflight, aborted settlement, guard stop, lost child and timeout. Assert `expect(sentPrompts).toHaveLength(0)` without authentic readiness and no result on incomplete settlement. Run `magpie_focus planningConversation` for missing protocol.
- [ ] Spawn `process.execPath` with known Magpie entry and Task 5's fixed suffix, fresh random nonce, canonical cwd and Magpie home, private pipes, no shell or user argv. Use a dedicated POSIX process group. Only send `prompt` and cancellation `abort`. Consume bounded UTF-8 JSONL (4 MiB per frame, cap before parsing), drain stderr safely, bound startup to 5 minutes and each prompt to M4's hour. Handle process errors, EOF, protocol faults and signals in every phase. On failure abort, then end stdin, drain and await exit. Escalate after 5 seconds to TERM then KILL after 5 more for the owned process group. Reap and reject abnormal exit before publishing.
- [ ] Accept only `extension_ui_request` with `method:"setStatus"`, matching key, ID, cwd and phase. Require matching successful prompt response with `data.disposition === "started"`, last assistant `message_end` text with `stopReason:"stop"`, clean ordinal status and unaborted `agent_settled`. Reset candidates between prompts and on later turns. Ignore reasoning, deltas and tool-turn claims. Reject malformed, oversized or incomplete output without stage retry.
- [ ] In `planningCitations.test.ts` test `offset:11,limit:2` accepts line 12 but rejects 10 and 13. Correlate unique successful stock read execution starts and final text results by call ID, exact path and offset. Bound retained data, exclude images, errors, truncation notices and paging footers. Compare the cited excerpt at that exact visible line with a fresh safe file read, including CRLF and repeated lines. Reject invented, unread, changed and truncated-away excerpts. Fail with remedy when no finding survives.
- [ ] **Green.** Exercise the actual status sequence via `withRpcDriver` and controlled read steps in `planningConversation.integration.test.ts`. For missing readiness use `startRpcDriver` directly with `failMagpieReloadMarkerPath` pre-created, requiring zero chat. Thread that existing marker through `RunCliOptions` and the wrapper preload config for Task 8. Run `magpie_focus planningConversation planningCitations cliGuardsRead`. Document failure and cleanup semantics. Commit `git commit -m "Require clean planning RPC settlement and grounded citations"`.

### Task 7: Connect leading CLI grammar to one review and decision

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `parsePlanningArgs(argv: readonly string[]): PlanningRequest` and `buildPlanningHelp(): string` in `args.ts`. `runPlanning({argv,entry,cwd,home,version,signal}): Promise<number>` uses Tasks 1 to 6 and `createReviewFromSavedPlan(plan: Readonly<SavedPlan>): Review` in `review.ts`. Use `{version:1,runId,state,review}` for `questions`, `pending`, `approved` or `declined`, with outstanding questions and next command when needed, `draftSha256` when drafted and `receipt` only for approved.

- [ ] **Red.** Add `planningArgs.test.ts` and `cliPlanning.integration.test.ts`. Through `fixture.runCli` require `expect(JSON.parse(result.stdout).state).toBe("questions")` for piped full, no stdin wait, and zero requests for bad grammar, help and version. Run `magpie_focus planningArgs cliPlanning` for unknown selector.
- [ ] In `main.ts` reserve only leading `--magpie-plan`. Preserve ordinary `runBird`, brand and extension order. Use strict `node:util` `parseArgs` tokens, standalone help/version and one help builder. New runs take `--goal` or one literal after real `--`, optional `--depth standard|full`, unchanged `parseChecks` on `--magpie-checks` and optional `--baseline-run` with declarations. Resume takes `--resume <id>` and at most one of `--answers`, `--assume-defaults`, `--status`, `--approve <64-hex>` or `--decline`. Support `--non-interactive`. Reject duplicate, unknown, conflicting and malformed options before work, including approval during creation or answering. Never forward planning args to the engine. Test literal flag-like goals, overrides, generic approval and no fallback.
- [ ] Use core `askIfMissing` for goal and `selectOption` for missing depth (full first) only with stdin and stderr terminals unless forced off. Otherwise default full and fail missing goal with a `--goal` example. Pin Task 2 tree with declaration digest (`makeDeclarationDigestFromChecks([])` on omission), load history, then send a fixed user prefix plus data containing goal, depth, safe check IDs, listing, omissions and response shape. Never send command bytes, RPC commands from users or resource overrides.
- [ ] Verify, revalidate, save and show findings before questions. Present consequences, recommendation first by stable ID, reason and change condition, plus separate Dismiss. Cancellation is nonzero with saved progress. Persist each choice before advancing. Partial scripted answers return remaining questions. Once resolved (including zero questions), request the joint draft with validated context, decisions and assumptions in the same conversation. Resume opens a fresh guarded child only for needed generation. After a failed draft retry only that stage. Close on pause, failure and before publication. Bind requested goal, depth and selected approach in the controller.
- [ ] Render from read-back data, assumptions first, then facts and citations, answers, historical results or “No baseline supplied. Checks unverified.”, criteria, exclusions, actions, targets, exact checks, coverage, scope limits and digest. Use `escapeForDisplay` for untrusted terminal data including ANSI and bidi, core `Output` for progress, warnings and safe remedies with resumable ID. Print exactly one JSON result on successful stage/status, exit 0. Keep review and prompts on stderr. Failures and interruptions return nonzero without success JSON.
- [ ] Default to “Leave pending”, then “Approve this spec and plan” and “Decline”. Never interpret an undefined selection as dismissal or approval. Off-terminal stop pending until a later explicit decision. Permit only status after decision. Exercise both depths, partial answers, defaults, failed drafting and restart, forged model approval, bad digest, drift before flag approval and double decision. Test ANSI and bidi in option text and filenames. Require status, decline and approval with Ollama unavailable and zero requests. Independently inspect exact draft and decision bytes.
- [ ] **Green.** Run `magpie_focus planningArgs cliPlanning src/__tests__ cliGuardsSafety`. Document commands, states, isolation and the M7 boundary in runtime and architecture. Commit `git commit -m "Expose one opt-in Magpie planning and review workflow"`.

### Task 8: Prove terminal, pipe, wire and live behavior

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

High-risk: yes

**Interfaces.** Add only a test-side optional PTY script to `RunCliOptions` in `F`. Reuse `executeCliRun`, preload, disposable paths, spawn logs, capped SSE responses and teardown for both transports. Add `cliPlanning.pty.integration.test.ts` and `cliPlanningSafety.integration.test.ts`. Keep production free of test switches.

- [ ] **Red.** Drive actual `node birds/magpie/src/main.ts --magpie-plan` under controlled loopback. Assert `expect(result.stderr).toContain("Approve this spec and plan")`, `expect(result.timedOut).toBe(false)` and exactly one parseable stdout result on success. Run `magpie_focus cliPlanningPty cliPlanningSafety` to demonstrate that pipes cannot navigate the menu.
- [ ] Use `python3 -B`, `pty.openpty()` and `subprocess.Popen` with the same Node argv including fixture preload, slave on stdin/stderr and stdout piped separately. Wait for visible prompts with bounded reads, send keys, drain both streams, compare terminal flags before and after, and reap on timeout. Verify loopback reached the nested launcher and pinned engine with no unexpected network.
- [ ] Run separate PTYs. Enter an omitted goal, choose full, dismiss recommended B and explicitly approve. Choose standard and decline. Test Enter leaving pending, cancellation at a question and gate (Escape, q, Ctrl-C), and a deliberate external edit while approval waits. Check saved provenance, status, receipt hash, source and absence of approval on refusal, cancellation or drift. Compare semantic reviews with equivalent pipe/flag runs excluding run-specific metadata. Force noninteractive behavior on a PTY. Test interruption during generation, no leaked child and no coding session.
- [ ] In Git and plain fixtures script real paged reads, mixed denied tools in both stages, alias and secret attempts, invalid citations and a mutating declared check sentinel. Apply the same zero-write assertions to PTY and pipe runs. Use independent pre/post snapshots of dirty, untracked, ignored and protected bytes, modes, directory entries, index and refs. Use `fs.watch` on fixture directories including Git metadata through exit for transient writes with a positive control before measurement. Allow only the harness edit in drift tests. Require zero check, monitor, shell or build executions, new guard runs or leaked secrets. Through the parent verify no chat on extension failure or unsafe home. Consume the real M5 ledger from Task 3 with `--baseline-run`, verify historical exits in JSON/stderr and no new evidence. Mutate the ledger between stages and require refusal.
- [ ] **Green.** Compare ordinary and planning system messages and ordered `tools` schemas directly in the same cwd, excluding the changed user message. Keep legacy parity unchanged. Record added UTF-8 user-message bytes, estimated input delta via `estimateChatPayloadTokens`, observed input tokens, turns, reads and elapsed time by stage. Run these serial checks, requiring exit 0 throughout.

```sh
magpie_focus src/planning bindGuards.planning cliGuardsSafety cliEvidence
pnpm test:scripts --no-file-parallelism scripts/magpie-eval/baseline/__tests__/baseline.wire.test.ts
pnpm check
UV_EXCLUDE_NEWER=2026-12-20T00:00:00Z uv run --offline --no-project --with harbor==0.30.0 \
  python -B -m unittest discover -s evals/magpie/outer -p test_magpie_harbor.py
git rev-parse HEAD
git status --short
```

Use D32's cutoff for affected checks if host cache drift recurs, including `pnpm check`. Record the initial error, recovery, Harbor and FastAPI versions, retaining locked inputs and shared cache. No benchmark campaign.

**Supervised D27 canary.** Finish tests and other inference first. Record revision and dirty paths, Node, pnpm and Ollama versions. Inspect `ps -Ao pid,rss,comm`, `memory_pressure`, `node -p 'process.availableMemory()'`, `ollama ps`, local `/api/tags`, `/api/show` and `/api/ps`. Require the prescribed digest and build from `M/src/model/prescription/prescription.ts`, 131072 context, no competing jobs, pressure or foreign residents. Stop and record any unsafe condition.

- [ ] Run the unmodified CLI in a disposable private home and plain folder. Capture stderr and exit separately for each invocation. Inspect results before proceeding.

```sh
entry="$PWD/birds/magpie/src/main.ts"
scratch="$(mktemp -d)"
mkdir -m 700 "$scratch/project" "$scratch/home"
printf 'export function parseDate() { return null } // %s\n' "$(uuidgen)" > "$scratch/original"
cp "$scratch/original" "$scratch/project/date.ts"
run_magpie_plan_canary() (
  cd "$scratch/project" || exit 1
  MAGPIE_HOME="$scratch/home" node "$entry" --magpie-plan --non-interactive "$@"
)
run_magpie_plan_canary --depth full --goal 'Plan an impossible-date error. Read date.ts and cite the unique comment on line 1.' \
  > "$scratch/questions" 2> "$scratch/explore.log"
printf 'Explore exit %s\n' "$?"
```

- [ ] If cold admission refuses below `max(24 GiB, installedBytes) + 8 GiB`, record available bytes, threshold, exit, residency, no draft and unchanged workspace separately. Wait briefly or release only verified idle resources from this run. Retry unchanged if recovered. Only if still short, fresh inspection shows empty residency and measured actual footprint plus 8 GiB safely fits without pressure, allow one supervised finite pre-warm. Confirm sole correct warm lease before repeating with separate logs. Never weaken admission, download, unload or evict. Let leases expire naturally.

```sh
curl --noproxy '*' --fail --silent --show-error --max-time 180 http://127.0.0.1:11434/api/generate \
  -H 'Content-Type: application/json' -d '{"model":"inkling-2-mini-128k","stream":false,"keep_alive":"10m"}'
```

- [ ] Match the unpredictable comment in the citation to `original`, compare approaches and take the returned `runId` as `id`. Run `run_magpie_plan_canary --resume "$id" --assume-defaults`, inspect assumptions, exclusions and coverage, then `shasum -a 256 "$scratch/home/plans/$id/draft.json"`. After deliberate review use its exact matching `digest` with `run_magpie_plan_canary --resume "$id" --approve "$digest"`. Compare `run_magpie_plan_canary --resume "$id" --status` with the private receipt, verify `cmp "$scratch/original" "$scratch/project/date.ts"`, sole directory entry and unchanged mode. Check final residency. Record model-output or admission gaps honestly without substituting canned output. Remove only this scratch tree after all processes exit.
- [ ] Document measured evidence, revision, gaps, privacy and manual retention, excluded paths, inability to freeze writers or detect every change and revert, and M7's required fresh checks. Rerun `pnpm check`. Commit `git commit -m "Verify Magpie planning on terminals, pipes and the prescribed model"`.

## Test Matrix

| Roadmap and D33                            | Automated boundary tests                                        | Real CLI, PTY and supervised evidence                                      |
| ------------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1. Read-only exploration, A1/A3            | 2, 5, 6. Scope, mixed calls, settlement, visible lines          | 7, 8. Both stages, sentinels, watchers, real read and live byte comparison |
| 2. Bounded choices and assumptions, A2/A4  | 1, 4. Bounds, atomic maps and saved provenance                  | 7, 8. Dismiss, cancel, resume, explicit defaults and live assumptions      |
| 3. Criteria, exclusions and methods, A3/A4 | 1, 2. Many-to-many links, valid targets and declared IDs        | 7, 8. Rendered coverage parity and independent live draft inspection       |
| 4. Single approval before build, A4        | 4, 6. Drift, race, replay, sync failure and child exit          | 7, 8. Flag and PTY decisions, drift at prompt, zero builds and live digest |
| 5. Documented depth, A1/A2                 | 1, 7. Full comparison first, standard skips it                  | 8. Both depths on PTY and pipes, common gate, full live                    |
| M5 and interactive readiness, A1/A3        | 2, 3. Real historical rows, altered artifacts and tree mismatch | 7, 8. Offline status, no checks, terminal restoration, M2 wire and Harbor  |

## Final review

help-me-pick: bug-hunting-and-code-review L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

- [ ] Review the full implementation diff from `9f1c338f09c37827ead675205c51040f2ac5ea4a` against D34 and all six rows. Confirm no ordinary launch regressions, workspace write path, inferred approval, false freshness or frozen-file edits. Return findings to the owning task and both reviews. Repeat focused, full and parity checks serially on the final tree. Leave roadmap status and integration to the coordinator.
