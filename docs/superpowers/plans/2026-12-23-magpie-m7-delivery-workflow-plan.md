# Magpie M7 Delivery Workflow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn one approved Magpie plan into checked code, a bounded review and at most one pull request that a person confirms.

**Architecture:** A parent controller, `magpie --magpie-build`, owns the terminal, private records and every decision. It drives one guarded child at a time: a build child for tasks, fixes and measurements, and M6's read-only child for review. The parent believes only M5 ledgers, its own file scans and its own Git reads. Git writes and `gh` run in the parent, after confirmation.

**Tech Stack:** Node 22.19+ erasable TypeScript, pnpm 10.30.3, Zod, Vitest, Git, `gh`, pi 1.8.0, VCC 0.13.1, Ollama and Python 3 standard-library PTY tests.

**Spec:** [Approved M7 design](../specs/2026-12-23-magpie-m7-delivery-workflow-design.md) and [roadmap M7](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m7-delivery-workflow). The spec wins if this plan and the spec disagree. Work on `feat/magpie-m7`.

## Global Constraints

- Read `CLAUDE.md`, both links above, [architecture](../../architecture.md), [runtime](../../magpie-runtime.md) and `docs/rules/{typescript,typescript-backend,cli-ux,cli-typescript,node,monorepo}.md` first. Use named documented exports, readonly inputs, relative `.ts` imports and functions of at most 45 lines. No barrels, no new dependencies, no em dashes.
- Change only `birds/magpie` and the named docs. Leave shared core, `magpie-legacy`, the M2 goldens, skills, `skills-lock.json` and lockfiles alone. Install with `SKIP_SKILLS_INSTALL=1`.
- Keep `ollama/inkling-2-mini-128k`, 131072 context, the system prompt, tool names, tool schemas, result formats and extension order. Only user messages may differ. Ordinary and planning launches must not change.
- Limits: first task message 96 KiB, review diff 64 KiB in whole files, 0 to 4 findings per round, at most 2 rounds, 8 declared checks, 16 ledger checks, M5's 2 repairs, M4's 60 minutes, 100 turns and 20 unchanged tool turns per step, 60 seconds per consent.
- No test, script or live run may push to GitHub or open a real pull request. Publishing is tested only against a local bare repository and a stub `gh` on a private `PATH`.
- Local commits on `feat/magpie-m7` only. No push, no change to `main` or the roadmap branch, no M8 work. Never stop a process or model you did not start.

## Rulings this plan adds

The spec leaves these details open. Each follows an existing M4 to M6 rule.

| Topic                   | Ruling                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Incomplete starting run | A timeout, refusal or changed file in the starting run stops the build before any model request, as M5 does for its baseline.                             |
| Plan without checks     | The starting step runs no command. It only takes the M4 snapshot that the review diff needs.                                                              |
| Final run               | It covers the declared checks plus the commands of kept fixes. Only declared checks decide criterion status.                                              |
| Fix must start red      | `step.json` names the check that must fail first. The child stops before the model if it does not, and the parent confirms this from ledger attempt zero. |
| Interrupted undo        | Undo is repeatable. On resume every affected path must hold either its before or its after version, and undo then finishes.                               |
| Leftover lock           | If the recorded process ID exists again, even for an unrelated program, refuse and print the lock path. Never guess.                                      |
| Git moved while stopped | A commit, branch switch or newly staged file between runs refuses the resume until it is put back. File edits stay acceptable (B3).                       |
| GitHub remote           | Only `github.com` remotes get an offer, and the pull request targets the same repository. Forks and other hosts get the "no GitHub remote" reason.        |
| Different push address  | If Git would push somewhere other than the remote's own address, show that address in the confirmation, without any embedded credentials.                 |

## Review Focus

- A test-first plan must pass, while a check that broke in an earlier task must still stop the build (3, 9).
- A status line, a notice or model text must never finish a step without a matching ledger and file scan (6, 7, 8).
- An undo must never overwrite an edit it did not make, even when interrupted (11, 13).
- No Git write and no `gh` call may happen before the exact digest is confirmed (14, 15).
- Files that were already uncommitted must be reported, never silently included or dropped (4, 14, 15).

## File map

Shorthand: `M = birds/magpie`, `S = M/src`, `D = S/delivery`, `P = S/planning`, `G = S/guards`, `B = G/bindGuards`, `C = G/checkpoint`, `E = G/evidence`, `V = S/privateRecords`, `R = S/rpcChild`, `F = S/runtime/__tests__/cliFixture`. A module's unit tests live in its own `__tests__/`. Command-line tests live in `D/__tests__/`. Every task also updates `docs/magpie-runtime.md`.

| Task | Main files                                                                                                                                         | Responsibility                               |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 1    | `V/{privateRecords.types,recordDirectoryHelpers,recordTempFileHelpers,recordPublishHelpers,recordLockHelpers,recordReadHelpers}.ts`, `P/store/*`   | One private-file code path for plans, builds |
| 2    | `R/{rpcChild.types,rpcChild.constants,rpcFramingHelpers,rpcProcessHelpers,rpcStderrHelpers,spawnMagpieRpcChild}.ts`, `P/conversation/*`            | One child-process code path                  |
| 3    | `D/records/{deliverySchemas,delivery.types}.ts`, `D/schedule/{scheduleHelpers,findNextStage}.ts`                                                   | Record shapes and pure rules                 |
| 4    | `D/store/{storeHelpers,workspaceLockHelpers,planPinHelpers}.ts`, `D/gitState/gitStateHelpers.ts`, `D/treeState/treeStateHelpers.ts`                | Saved builds, lock, plan, Git and file state |
| 5    | `G/safety/buildCommandPolicy/buildCommandPolicy.ts`, `G/safety/{safety.types,parseShellActions,shellCommandRuleHelpers,extractGitActions}`         | Refuse Git writes, `gh` and publishing       |
| 6    | `D/buildChild/{buildChildArgvHelpers,buildStatusHelpers,stepFileHelpers,createBuildGuardRuntime}.ts`, `B/*`, `M/extensions/magpieModelLock.ts`     | Build mode with checks chosen per step       |
| 7    | `B/measurementHelpers.ts`, `D/evidence/readStepEvidence.ts`                                                                                        | Checks without a model, independent reading  |
| 8    | `D/conversation/{openBuildConversation,dispatchBuildEvent,consentHelpers}.ts`, `D/runStep/runStep.ts`                                              | One verified step from the parent's side     |
| 9    | `S/main.ts`, `D/invocationHelpers.ts`, `D/args/argsHelpers.ts`, `D/messages/taskMessageHelpers.ts`, `D/report/reportHelpers.ts`, `D/runDelivery/*` | New build, tasks, stop, status, close        |
| 10   | `D/runDelivery/{resumeBuild,acceptChanges}.ts`                                                                                                     | Resume and hand edits                        |
| 11   | `D/undo/undoFix.ts`                                                                                                                                | Checked restore from a snapshot              |
| 12   | `D/review/{buildReviewDiff,reviewMessageHelpers,reviewSchemas,runReview,reproduceFindings}.ts`                                                     | Findings with evidence                       |
| 13   | `D/runDelivery/runReviewRounds.ts`, `D/messages/fixMessageHelpers.ts`                                                                              | Bounded fixes and the final run              |
| 14   | `D/handoff/{createHandoff,handoffTextHelpers,offerHelpers,githubRemoteHelpers}.ts`, `D/runDelivery/confirmHandoff.ts`                              | Offer, text, digest, confirmation            |
| 15   | `D/publish/{publishBuild,publishGitHelpers,publishGhHelpers}.ts`                                                                                   | Branch, commit, push, pull request           |
| 16   | `D/__tests__/delivery{Pty,Safety,Wire}.*`, `docs/{architecture,magpie-runtime}.md`                                                                 | Whole-flow proof, live run, documents        |

## Execution and verification rhythm

**Execution.** Use subagent-driven development with relay: 16 dependent tasks cross the 12-task gate, and safety, persistence and publishing need independent reviews. Give relay the focus command with `--passWithNoTests` added, because its first check runs before the new tests exist. Everyone else omits that flag, so a mistyped pattern fails. Do the tasks in order. Route every worker live through `super-wrapper`. The reviewer and model pins in D50 were for M6 only.

**Start.** `feat/magpie-m7` was cut before the I14 test fix. Bring it in, then confirm a green control before Task 1:

```sh
export SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1
export PATH="$(fnm exec --using=24.19.0 node -p 'require("node:path").dirname(process.execPath)'):$PATH"
git status --short --branch
git merge --no-edit feat/feat/magpie-roadmap   # local merge, brings baedf99
pnpm skills
magpie_focus() { pnpm --filter @avandar/magpie test --no-file-parallelism "$@"; }
magpie_focus cliRpcStderrOrder cliPlanning.grammar cliEvidence
```

If the roadmap branch holds more than `baedf99`, read the new commits before merging.

**Each task.** Run the named focus command, see the stated failure, implement, rerun to green, refactor. Run one test process at a time. Before each commit run:

```sh
pnpm exec oxfmt --write <task paths>
git add -- <task paths> && git diff --cached --check && git diff --cached
pnpm --filter @avandar/magpie type-check && pnpm lint && pnpm format:check
pnpm --filter @avandar/magpie test
```

After Tasks 8, 13 and 16 also run `pnpm check`, then `pnpm test:scripts` on its own, because `pnpm check` stops at the first failure. Two isolation tests there (`barePi.runtime`, `launchProbe`) already fail on this laptop (I12). A Magpie time-limit failure counts as load (I11) only if the test passes alone and the task did not touch its subject. Report both kinds, never hide them.

**Shared example.** Use one disposable project everywhere: `src/date.ts` line 1 contains `return null`. Its plan has tasks `T1` (write the failing test) and `T2` (make it pass), criterion `C1` linked to check `dates` by both, and criterion `C2` checked by hand. Add `D/__tests__/deliveryTestHelpers.ts` in Task 4 with `seedApprovedPlan({fixture, checks, tasks})`, which drives M6's real store and `decidePlan` so every test starts from a genuine approval.

## Record shapes

Task 3 creates these as strict version-1 Zod schemas in `deliverySchemas.ts` and infers the types in `delivery.types.ts`. Later tasks use these names exactly. `Check`, `PlanTask`, `TaskId`, `CriterionId`, `ManualVerification`, `PinnedFileRef`, `DecimalFileIdentity` and `CheckFailureKind` already exist.

```ts
type CheckRow = {
  id: string;
  exitCode?: number;
  failureKind?: CheckFailureKind;
};
type TreeFile = { path: string; mode: string; size: number; sha256: string };
type TreeState = { files: TreeFile[]; absent: string[] };
type TreeChange = { path: string; change: "added" | "changed" | "deleted" };
type GitPins = {
  branch?: string;
  head?: string;
  indexSha256: string;
  dirtyPaths: string[];
};
type StepKind = "model" | "measurement";
type StepOutcome =
  | "verified"
  | "failed"
  | "unverified" // M5 verdicts
  | "omitted" // clean finish with nothing due
  | "measured" // checks or snapshot without a model
  | "not-reproduced" // a fix step whose command already passed
  | "stopped"; // guard stop, abort or lost evidence
type StepRecord = {
  stepNumber: number;
  kind: StepKind;
  label: string;
  outcome: StepOutcome;
  guardRunId?: string;
  startRows: CheckRow[];
  rows: CheckRow[];
  repairs: number;
  changes: TreeChange[];
  startedAt: string;
  endedAt: string;
};
type TaskRecord = {
  taskId: TaskId;
  status: "pending" | "built" | "done";
  isVerified: boolean;
  measuredRows: CheckRow[];
  changedPaths: string[];
  outsidePlan: string[];
};
type FindingStatus =
  | "proposed"
  | "unverified"
  | "reproduced"
  | "fixed"
  | "open";
type FindingRecord = {
  id: string;
  checkId: string;
  title: string;
  criterionId?: CriterionId;
  path: string;
  line: number;
  excerpt: string;
  expected: string;
  observed: string;
  command: string;
  status: FindingStatus;
  reason?: string;
};
type RoundRecord = {
  round: 1 | 2;
  status: "open" | "incomplete" | "ended";
  findings: FindingRecord[];
  leftOutOfDiff: string[];
  endReason?: string;
};
type HandEdit = {
  acceptedAt: string;
  source: "hand" | "unknown";
  changes: TreeChange[];
};
type StopRecord = {
  stage: string;
  reason: string;
  fix: string;
  failingIds: string[];
};
type PendingUndo = {
  findingId: string;
  guardRunId: string;
  before: TreeState;
  after: TreeState;
};
type BuildState = "running" | "stopped" | "ready" | "published" | "closed";
type BuildRecord = {
  version: 1;
  buildId: string;
  planId: string;
  state: BuildState;
  createdAt: string;
  updatedAt: string;
  workspace: { cwd: string; cwdIdentity: DecimalFileIdentity };
  planPins: {
    draft: PinnedFileRef;
    decision: PinnedFileRef;
    draftSha256: string;
  };
  checks: Check[];
  startGit?: GitPins;
  base?: string;
  remote?: string;
  steps: StepRecord[];
  tasks: TaskRecord[];
  rounds: RoundRecord[];
  handEdits: HandEdit[];
  startRows?: CheckRow[];
  postTaskRows?: CheckRow[];
  finalRows?: CheckRow[];
  startTree?: TreeState;
  savedTree?: TreeState;
  isTreeSaved: boolean;
  pendingUndo?: PendingUndo;
  stop?: StopRecord;
  handoffSha256?: string;
  pullRequestUrl?: string;
};
```

A task is `built` when its model step finished and `done` when its measured checks are recorded too. `isVerified` is true only when at least one check was due and all due checks passed.

`isTreeSaved` is set to `false` in the same write that starts a step and to `true` once the state after it is saved. A crash therefore leaves `false`, which marks later differences as coming from an unknown source.

### Task 1: Share the private-file code between plans and builds

help-me-pick: implement L4 (hours=2 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** New `V` functions take a record reference instead of a plan run ID. M6's functions in `P/store` keep their names, signatures and messages and become thin callers.

```ts
type RecordRef = Readonly<{ scope: WorkspaceScope; collection: "plans" | "builds"; id: string; remedy: string }>;
createRecordDirectory(o: Readonly<{ ref: RecordRef; io: EffectiveRecordIo }>): Promise<VerifiedRecordDirectories>;
assertRecordDirectoryChain(o: Readonly<{ ref: RecordRef; io: EffectiveRecordIo }>): Promise<VerifiedRecordDirectories>;
replaceRecordFile(o: Readonly<{ ref: RecordRef; lock: HeldRecordLock; fileName: string; payload: Buffer; io: EffectiveRecordIo }>): Promise<{ identity: FileIdentity; sha256: string }>;
publishExclusiveRecordFile(/* same options */): Promise<{ identity: FileIdentity; sha256: string }>;
readRecordFile(o: Readonly<{ ref: RecordRef; fileName: string; maxBytes: number; io: EffectiveRecordIo }>): Promise<{ bytes: Buffer; identity: FileIdentity; sha256: string }>;
withRecordLock<TResult>(o: Readonly<{ ref: RecordRef; io: EffectiveRecordIo; run: (lock: HeldRecordLock) => Promise<TResult> }>): Promise<TResult>;
```

- [ ] **Red.** In `V/__tests__/privateRecords.collections.test.ts`, use `storeFixtureHelpers.ts` for a scope. Create a `builds` record, publish `handoff.json`, replace `build.json` twice and reopen both. Assert `expect((await readRecordFile({ ref, fileName: "build.json", maxBytes: 1024, io })).bytes.toString()).toBe('{"n":2}')`, that the directory is `<birdHome>/builds/<id>` with mode `0700`, that files are `0600` with one link, and that a second exclusive publish rejects. Run `magpie_focus privateRecords` and see the missing module.
- [ ] Move the directory chain, temporary file, atomic replace, exclusive link, directory sync, lock, blocking marker and bounded no-follow read code from `P/store/{storeDirectoryHelpers,storeTempFileHelpers,storePublishHelpers,storeLockHelpers,storeReadRecordHelpers,recordBlockingMarker,storePrimitivesHelpers}.ts` into `V`. Replace the fixed `plans` segment with `ref.collection` and `NEW_RUN_REMEDY` with `ref.remedy`. Move code, do not rewrite it.
- [ ] Repeat M6's fault cases for `builds` only where the collection name matters: a symlinked `builds`, a wrong directory mode, a leftover lock, a failed sync that leaves the blocking marker, and an ID that is not 32 lowercase hex digits.
- [ ] **Green.** Run `magpie_focus privateRecords src/planning/store src/planning/decision`. Every existing M6 store and decision test must pass without edits. Document the shared layout. Commit `git commit -m "refactor(magpie): share private record files between plans and builds"`.

### Task 2: Share the RPC child-process code

help-me-pick: implement L4 (hours=2 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `ConversationState` becomes `RpcChildState` plus planning fields. `R` knows nothing about planning or builds: it receives a label and two callbacks.

```ts
type RpcChildHooks = Readonly<{
  label: "planning" | "build";
  onEvent: (event: Readonly<Record<string, unknown>>) => void;
  onFailure: (error: Error) => void;
}>;
spawnMagpieRpcChild(o: Readonly<{ entry: string; cwd: string; birdHome: string; argvSuffix: readonly string[]; env: Readonly<Record<string, string | undefined>>; isDetached: boolean; spawnProcess?: ConversationSpawnFn }>): ConversationChildProcess;
consumeStdoutChunk(o: Readonly<{ state: RpcChildState; chunk: Buffer }>): void;
failRpcChild(o: Readonly<{ state: RpcChildState; error: Error; sendAbort?: boolean }>): void;
teardownAndReap(o: Readonly<{ state: RpcChildState; sendAbort: boolean }>): Promise<ProcessExitOutcome>;
```

- [ ] **Red.** In `R/__tests__/rpcChild.lifecycle.test.ts`, use the fake child in `conversationTestHelpers.ts`. Feed one JSON event split across three chunks and assert `expect(events).toEqual([{ type: "agent_settled", aborted: false }])`. Then feed a frame one byte over 4 MiB, an early exit, and a child that ignores `abort`, and assert the signal order `["SIGTERM", "SIGKILL"]` at 5 and 10 seconds with fake timers. Run `magpie_focus rpcChild` and see the missing module.
- [ ] Move framing, stderr capture, process listeners, abort numbering, safe line writing, teardown, the process-group kill, the environment allowlist and the timeout constants out of `P/conversation`. Keep `openConversation`, `dispatchRpcEvent` and `spawnPlanningChildProcess` as planning's own thin layer with their current messages.
- [ ] Assert that the environment still holds only the M6 allowlist plus `MAGPIE_HOME`, and that `shell` stays `false`.
- [ ] **Green.** Run `magpie_focus rpcChild src/planning/conversation planningConversation`. All M6 conversation tests must pass without edits. Commit `git commit -m "refactor(magpie): share guarded RPC child process handling"`.

### Task 3: Define build records and the pure schedule

help-me-pick: implement L3 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** Create the schemas above and these pure functions. None of them reads a file or a clock.

```ts
planChecksForTask(o: Readonly<{ tasks: readonly PlanTask[]; taskIndex: number; checks: readonly Check[]; startRows: readonly CheckRow[] }>): { gating: Check[]; measured: Check[] };
planChecksForFix(o: Readonly<{ finding: FindingRecord; build: BuildRecord }>): { checks: Check[]; requiresFailing: string };
planFinalChecks(build: Readonly<BuildRecord>): { checks: Check[]; mustPassIds: string[] };
deriveCriterionStatuses(o: Readonly<{ draft: Draft; finalRows: readonly CheckRow[] }>): CriterionStatus[];
isRepeatedFinding(o: Readonly<{ finding: FindingRecord; tried: readonly FindingRecord[] }>): boolean;
decideAfterRound(build: Readonly<BuildRecord>): { kind: "review"; round: 2 } | { kind: "final"; reason: string };
findNextStage(build: Readonly<BuildRecord>): Stage;

type CriterionStatus = {
  criterionId: CriterionId; statement: string; isVerified: boolean;
  links: ({ taskId: TaskId; checkId: string; exitCode?: number } | { taskId: TaskId; manual: ManualVerification })[];
};
type Stage =
  | { kind: "start" | "post-task-run" | "final-run" | "handoff" | "done" }
  | { kind: "undo"; findingId: string }
  | { kind: "task" | "measure-task"; taskIndex: number }
  | { kind: "review"; round: 1 | 2 }
  | { kind: "reproduce" | "fix"; round: 1 | 2; findingId: string };
```

- [ ] **Red.** In `D/schedule/__tests__/scheduleHelpers.due.test.ts`, use tasks `T1` and `T2` that both link `dates`, a `T1`-only check `types`, an unlinked passing `lint` and an unlinked failing `slow`. Run `magpie_focus src/delivery/schedule` and see the missing module.

```ts
const first = planChecksForTask({ tasks, taskIndex: 0, checks, startRows });
expect(first.gating.map((check) => check.id)).toEqual(["types", "lint"]);
expect(first.measured.map((check) => check.id)).toEqual(["dates"]);
const last = planChecksForTask({ tasks, taskIndex: 1, checks, startRows });
expect(last.gating.map((check) => check.id)).toEqual([
  "dates",
  "types",
  "lint",
]);
expect(last.measured).toEqual([]);
```

- [ ] Implement the due rule. Declared order is kept, and `slow` never appears for a task.

```ts
export function planChecksForTask(
  options: Readonly<PlanTaskChecksOptions>,
): TaskCheckPlan {
  const { tasks, taskIndex, checks, startRows } = options;
  const linkedIds = tasks.map((task) => {
    return new Set(
      task.links.flatMap((link) => {
        return "checkId" in link ? [link.checkId] : [];
      }),
    );
  });
  const passedAtStart = new Set(
    startRows.flatMap((row) => {
      return row.exitCode === 0 ? [row.id] : [];
    }),
  );
  const isGating = (check: Check): boolean => {
    const lastIndex = linkedIds.findLastIndex((ids) => {
      return ids.has(check.id);
    });
    return lastIndex === -1
      ? passedAtStart.has(check.id)
      : lastIndex <= taskIndex;
  };
  return {
    gating: checks.filter(isGating),
    measured: checks.filter((check) => {
      return !isGating(check) && linkedIds[taskIndex]?.has(check.id) === true;
    }),
  };
}
```

- [ ] `planChecksForFix` returns the finding's command first, then every declared check that passes in the latest full run, then the commands of `fixed` findings, without duplicates by command. Its ID is `fix-R1F2`, or `fix-R1F2-x` if the caller already declared that ID. If the command equals a declared check, use that check. Test the maximum: 1 finding, 8 checks and 7 kept fixes give 16.
- [ ] `planFinalChecks` returns the declared checks plus kept fix commands. `mustPassIds` excludes only an unlinked check that failed at the start. `deriveCriterionStatuses` marks a criterion verified only when it has links and all are check links with exit 0. Test a manual link, a mixed criterion, a missing row and no rows.
- [ ] Table-test `isRepeatedFinding` (same command, or same path, excerpt and criterion) and `decideAfterRound`: round 1 with a kept fix gives review 2. Round 1 without one, round 2, an incomplete review, a budget stop, a repeated finding and nothing reproduced all give `final` with a distinct reason.
- [ ] Table-test `findNextStage` with one record per stage, in this order: `pendingUndo` first, then start, each task and its measurement, post-task run, review, each reproduction, each reproduced finding, final run, hand-off, done. A `running` record left by a crash must give the unfinished stage, not the next one.
- [ ] Schemas reject unknown keys, duplicate step numbers, finding IDs that do not match `R[12]F[1-4]`, non-canonical relative paths, a row with both or neither of `exitCode` and `failureKind`, and `published` without a URL.
- [ ] **Green.** Rerun `magpie_focus src/delivery/schedule src/delivery/records`. Document the due rule. Commit `git commit -m "feat(magpie): define build records and check scheduling"`.

### Task 4: Save builds and pin the plan, Git and files

help-me-pick: implement L4 (hours=2 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.**

```ts
allocateBuildId(): string;
createBuild(o: Readonly<{ scope: WorkspaceScope; build: BuildRecord }>): Promise<SavedBuild>;
readBuild(o: Readonly<{ scope: WorkspaceScope; buildId: string }>): Promise<SavedBuild>;
updateBuild(o: Readonly<{ scope: WorkspaceScope; expected: SavedBuild; next: BuildRecord }>): Promise<SavedBuild>;
withWorkspaceBuildLock<TResult>(o: Readonly<{ scope: WorkspaceScope; buildId: string; processId: number; isProcessAlive?: (processId: number) => boolean; run: () => Promise<TResult> }>): Promise<TResult>;
openApprovedPlan(o: Readonly<{ scope: WorkspaceScope; planId: string }>): Promise<ApprovedPlan>; // start: revalidates the tree
assertPlanPins(o: Readonly<{ scope: WorkspaceScope; build: BuildRecord }>): Promise<ApprovedPlan>; // resume: files only
readGitPins(o: Readonly<{ scope: WorkspaceScope; gitEnv?: Record<string, string> }>): Promise<GitPins | undefined>;
findGitDrift(o: Readonly<{ before: GitPins; after: GitPins }>): "branch" | "HEAD" | "index" | undefined;
captureTreeState(o: Readonly<{ scope: WorkspaceScope; retained?: TreeState; gitEnv?: Record<string, string> }>): Promise<TreeState>;
diffTreeStates(o: Readonly<{ before: TreeState; after: TreeState }>): TreeChange[];

type SavedBuild = { record: BuildRecord; pin: PinnedFileRef };
type ApprovedPlan = { plan: SavedPlan; draft: Draft; receipt: ApprovalReceipt };
```

- [ ] **Red.** Create `D/__tests__/deliveryTestHelpers.ts` with `seedApprovedPlan`. In `D/store/__tests__/storeHelpers.roundTrip.test.ts`, save, reread and update a build. Race two updates from the same expected pin and assert `expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)`. Run `magpie_focus src/delivery/store src/delivery/gitState src/delivery/treeState` and see the missing modules.
- [ ] Store `build.json` (16 MiB cap) through Task 1 with `collection: "builds"` and the remedy `Start a new build with --magpie-build <plan-id>.` Validate on every read and write. Refuse a wrong workspace path or inode, a replaced file and a blocking marker.
- [ ] Keep the workspace lock at `builds/.workspace-<sha256 of dev:ino>.lock` with `{version, buildId, processId}`. Create it exclusively. If it exists and `process.kill(processId, 0)` reports `ESRCH`, rename it to a unique name, confirm the renamed inode is the one that was read, remove it and create a new one. Signal 0 only tests existence. Any other answer refuses and names the other build and the lock path. Test two processes taking over one dead lock: exactly one wins and neither deletes the other's new lock.
- [ ] `openApprovedPlan` calls `readPlan`, requires state `approved` with a receipt, then calls `revalidatePlan`. `assertPlanPins` rereads the plan and compares draft and decision identity and hash only. Test missing, pending, declined, altered, replaced with equal bytes, and drifted trees.
- [ ] `readGitPins` uses `makeSanitizedGitEnvironment` throughout. Read `ls-files --stage -z` (hash the ordered entries) and `status --porcelain=v2 -z --untracked-files=all` with `runBoundedGitNulCommand`, which accepts only NUL-separated output. Read `symbolic-ref --quiet --short HEAD` and `rev-parse --verify HEAD` with a bounded `execFile`, as `pathsGitHelpers.ts` does. Return `undefined` for a plain folder, no `branch` when detached, and no `head` before the first commit. Prove that running `git status` between two reads is not drift, that a staged file is, and that a moved remote-tracking ref is not.
- [ ] `captureTreeState` maps `rescanWorkspace` to sorted `TreeState`, passing every earlier path as retained, and rejects incomparable paths. `diffTreeStates` reports added, changed (bytes or mode) and deleted. Test a chmod, a same-size edit, an ignored-after-start file and a file named `__proto__`.
- [ ] **Green.** Rerun the focus command plus `src/planning/store`. Document records, lock and retention. Commit `git commit -m "feat(magpie): save resumable builds with plan, Git and file pins"`.

### Task 5: Refuse Git writes and publishing in build mode

help-me-pick: implement L4 (hours=2 cause=known material=familiar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `parseShellActions(command: string, options?: Readonly<{ policy?: "build" }>): Action[]`. Add `"build-refused"` to `ShellActionKind`, emitted only under the build policy. In `buildCommandPolicy.ts`: `findBuildRefusal(command: string): string | undefined` and `authorizeBuildCommand: typeof authorize`, which checks the refusal first and then delegates to `authorize`.

- [ ] **Red.** In `G/safety/buildCommandPolicy/__tests__/buildCommandPolicy.test.ts`, table-test the commands below. For every refused one assert `expect(findBuildRefusal(command)).toMatch(/Magpie handles Git and publishing/)` and, through `authorizeBuildCommand` with a confirm spy, `expect(confirm).not.toHaveBeenCalled()`. Run `magpie_focus buildCommandPolicy` and see the missing module.

| Refused                                                                                             | Allowed                                                                     |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `git commit -m x`, `git -C . push`, `git add .`, `git stash`, `git switch x`, `git config a.b c`    | `git status --short`, `git diff HEAD~1`, `git log -3`, `git show HEAD:a.ts` |
| `env A=1 git push`, `sudo git tag v1`, `bash -c 'git add .'`, `eval "git commit"`, `echo $(git gc)` | `git blame a.ts`, `git grep x`, `git ls-files`, `git rev-parse HEAD`        |
| `echo a \| xargs git rm`, `find . -exec git add {} \;`, `git $SUB`, `git -c alias.s=commit s`       | `echo 'git push'`, `grep gh notes.txt`, `npm test`, `docker build .`        |
| `gh pr view`, `glab mr list`, `npm publish`, `pnpm -r publish`, `yarn npm publish`, `bun publish`   | `pnpm install`, `cargo test`, `uv run pytest`                               |
| `cargo publish`, `uv publish`, `poetry publish`, `twine upload dist/*`, `gem push a.gem`            |                                                                             |
| `docker push a/b`, `podman push a/b`, `docker buildx build --push .`                                |                                                                             |

- [ ] Carry the policy in `CommandContext`, so wrappers, nested shells, `xargs`, `find -exec`, command substitutions and heredocs inherit it. In `_dispatchCommand`, resolve the Git subcommand with the existing `parseGitGlobalOptions`. Allow only `status`, `diff`, `log`, `show`, `blame`, `grep`, `ls-files`, `ls-tree`, `rev-parse`, `rev-list`, `merge-base`, `cat-file`, `describe` and `shortlog`. A dynamic or missing subcommand is refused. Refuse every `gh`, `glab` and `hub` call.
- [ ] The policy covers declared checks and review commands too, because both go through the same `authorizeFn`. Prove that without the option every existing safety result is unchanged by running the whole existing safety suite unmodified.
- [ ] **Green.** Run `magpie_focus buildCommandPolicy src/guards/safety cliGuardsSafety`. Document the lists and that arbitrary scripts can still move Git. Commit `git commit -m "feat(magpie): refuse Git writes and publishing during builds"`.

### Task 6: Add a build mode that takes its checks from each step

help-me-pick: implement L5 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** The child accepts exactly `--mode rpc --no-session --magpie-build-rpc <32-hex buildId>.<nonce>`. `BindGuardsOptions` gains `build?: BuildGuardBinding`, exclusive with `planning` and `readChecks`.

```ts
const MAGPIE_BUILD_RPC_FLAG = "magpie-build-rpc";
const MAGPIE_BUILD_STATUS_KEY = "magpie-build";
const MAX_LEDGER_CHECKS = 16; // MAX_DECLARED_CHECKS stays 8
type BuildStep = {
  version: 1;
  buildId: string;
  nonce: string;
  stepNumber: number;
  kind: StepKind;
  checks: Check[];
  declarationDigest: string;
  requiresFailing?: string;
};
type BuildStatus =
  | { phase: "ready"; buildId: string; nonce: string; cwd: string }
  | {
      phase: "settled";
      buildId: string;
      nonce: string;
      cwd: string;
      stepNumber: number;
      outcome: StepOutcome;
      guardRunId?: string;
      reason?: string;
    };
type BuildGuardBinding = Readonly<{
  buildId: string;
  nonce: string;
  launchCwd: string;
  verifyLaunchFlags: () => { ok: true } | { ok: false; reason: string };
  readStep: (o: Readonly<{ birdHome: string }>) => Promise<BuildStep>;
}>;
```

- [ ] **Red.** In `B/__tests__/bindGuards.buildSteps.test.ts`, use `createGuardTestHarness` with a `readStep` that returns step 1 with `types` and step 2 with `dates`. Settle two runs and assert `expect(ledgerCheckIds).toEqual([["types"], ["dates"]])`. For a wrong nonce, a repeated step number and a skipped one, assert `expect(modelRequests).toBe(0)` and `expect(checkRuns).toBe(0)`. Run `magpie_focus bindGuards.buildSteps` and see the unknown option.
- [ ] Extend `_bindModeGuards` in `magpieModelLock.ts` with a third pinned mode, following the planning pattern: parse the fixed argument vector, pin once per `SessionOwner`, confirm the parsed flag at `session_start`, and latch a failure instead of falling back to coding. Refuse mixing with `--magpie-checks`, planning, session replacement and reload. Test in `S/__tests__/main.lock.build.test.ts`. The child keeps the ordinary extension list, including the read redirect.
- [ ] `stepFileHelpers.ts` reads `builds/<id>/step.json` with Task 1's bounded reader (64 KiB) and a strict schema. It requires the launch nonce, the build ID and a matching digest. The first step fixes the number. Each later one must be exactly one higher.
- [ ] In `checksLoadingHelpers.ts`, let build mode begin a step when a new `Run` is created: read the step once, reset `checksLoadPromise` and `checksBinding`, then load that step's checks with a limit of `MAX_LEDGER_CHECKS`. Keep the step for all repair turns of that run. An empty list becomes an `omitted` selection. Skip `onSessionStartChecks` in build mode. A failed read aborts through `abortRunForStartupFailure`.
- [ ] After attempt zero, if `requiresFailing` names a check whose exit is not 1 to 125, abort before the model and report `not-reproduced`.
- [ ] Raise only the ledger limits to 16: `recordSchemaHelpers.ts` and `baselineSchemaHelpers.ts` accept a `maxChecks`, default 8 for M6 history. `parseChecks` and `storeSchemaHelpers.ts` stay at 8. Test 8, 9, 16 and 17 on each path.
- [ ] Emit `ready` once the workspace is validated, and exactly one `settled` per step after the ledger is closed, with the checkpoint's run ID. Map verdicts to `StepOutcome`, with a guard stop, abort, suppression or lost ledger as `stopped`. Bind `authorizeFn: authorizeBuildCommand`.
- [ ] **Green.** Run `magpie_focus src/guards/bindGuards main.lock src/guards/evidence cliEvidence planningBaseline`. Ordinary and planning tests must pass without edits. Document the mode. Commit `git commit -m "feat(magpie): bind a guarded build mode with checks per step"`.

### Task 7: Measure checks without a model and read them independently

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** The child registers the command `magpie-build-measure` in build mode only. The parent reads results with:

```ts
readStepEvidence(o: Readonly<{ scope: WorkspaceScope; checks: readonly Check[]; guardRunId: string; gitEnv?: Record<string, string> }>): Promise<StepEvidence>;
type StepEvidence = {
  verdict: "verified" | "failed" | "unverified"; startRows: CheckRow[]; rows: CheckRow[];
  results: CheckResult[]; // the same pass as rows, with bounded output tails
  repairs: number; isComplete: boolean; isTreeStable: boolean; isCurrent: boolean;
};
```

pi 1.8.0 answers a prompt that names an extension command with `disposition: "handled"` only after the handler returns, and starts no agent run. A handler error arrives as `extension_error`.

- [ ] **Red.** In `D/__tests__/buildMeasurement.integration.test.ts`, start the build child with `startRpcDriver`, write `step.json` for `dates` (exit 1) and `types` (exit 0), and send `/magpie-build-measure`. Assert the response disposition is `handled`, `expect(result.chatRequests).toHaveLength(0)`, and `expect(evidence.rows).toEqual([{ id: "dates", exitCode: 1 }, { id: "types", exitCode: 0 }])`. Run `magpie_focus buildMeasurement` and see an unknown command.
- [ ] In `measurementHelpers.ts`, the handler refuses arguments, a busy session and a step whose kind is not `measurement`. It then reuses the run path: `onRunStartHook`, `startChecks`, and `onAgentSettledHook` with `{ type: "agent_settled", aborted: false }`. That writes attempt zero and an `unverified` End, which M5 already allows. A model prompt for a measurement step, or the reverse, fails without a request or command.
- [ ] With no checks, call `ensureWorkspace` and `ensureCheckpoint` only, and report the checkpoint's run ID.
- [ ] `readStepEvidence` reuses `readVerifiedBaselineFiles`, `validateLedgerRecordSequence` and `verifyBaselineSpills`. It rebuilds the expected Run row from the parent's own scope and checks. `rows` is the last completion pass, or attempt zero without one. `isCurrent` compares the last known digest with `scanPlanTree` using the ledger's run ID. Never read the verdict from the status line. Unlike `loadBaseline`, it returns incomplete passes instead of throwing, but a missing, altered or foreign ledger throws.
- [ ] Test exit 127, a timeout, a refusal, lost output, a command that changes a file (`isTreeStable: false`), a reordered ledger, an edited row, a deleted End, and an abort during a check with no process left behind.
- [ ] **Green.** Run `magpie_focus buildMeasurement readStepEvidence planningBaseline`. Document both kinds of step. Commit `git commit -m "feat(magpie): measure declared checks without a model request"`.

### Task 8: Run one verified step from the parent

help-me-pick: implement L5 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.**

```ts
openBuildConversation(o: Readonly<{ entry: string; scope: WorkspaceScope; buildId: string; askConsent: AskConsent; onProgress: (line: BuildProgress) => void; signal?: AbortSignal; env?: Readonly<Record<string, string | undefined>>; timeouts?: Partial<ConversationTimeouts> }>): Promise<BuildConversation>;
type AskConsent = (o: Readonly<{ title: string; message: string; signal: AbortSignal }>) => Promise<boolean>;
type BuildProgress = { kind: "tool"; name: string; target?: string } | { kind: "check"; id: string } | { kind: "compaction" };
type BuildConversation = {
  nonce: string;
  sendStep: (o: Readonly<{ stepNumber: number; message?: string }>) => Promise<Extract<BuildStatus, { phase: "settled" }>>;
  close: () => Promise<void>;
};
runStep(o: Readonly<{ context: DeliveryContext; conversation: BuildConversation; label: string; kind: StepKind; checks: readonly Check[]; requiresFailing?: string; message?: string }>): Promise<{ step: StepRecord; evidence?: StepEvidence }>;
type DeliveryContext = {
  scope: WorkspaceScope; entry: string; env: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal; plan: ApprovedPlan; getBuild: () => SavedBuild;
  save: (update: (record: BuildRecord) => BuildRecord) => Promise<void>;
  askConsent: AskConsent; report: (line: string) => void;
};
class BuildStopError extends Error { readonly stop: StopRecord }
```

- [ ] **Red.** In `D/conversation/__tests__/openBuildConversation.test.ts`, use the fake child. Assert that a `confirm` request gets `{ type: "extension_ui_response", id, confirmed: false }` when `askConsent` resolves `false`, rejects, or is still waiting after 60 seconds. Assert that a step with streamed text "all checks pass" but no `settled` status rejects. Run `magpie_focus src/delivery/conversation src/delivery/runStep` and see the missing modules.
- [ ] Open the child with Task 2's code and a fresh 32-hex nonce. Accept only a status whose build ID, nonce, working directory and step number match. A model step needs disposition `started`, `agent_settled` without abort, and one status. A measurement needs disposition `handled` and one status. `select`, `input` and `editor` requests, duplicates, a protocol fault, an extension error or an early exit fail the step and close the child.
- [ ] Turn `tool_execution_start` into progress with the tool name and the path or command, escaped with `escapeForDisplay` and cut to one line. Never forward reasoning or message text.
- [ ] `runStep` does this in order: save the step start with `isTreeSaved: false`; write `step.json`; capture the files; run; reread the files; read the evidence; compare Git pins; save the `StepRecord` with the new tree and `isTreeSaved: true`. Throw `BuildStopError` for a lost child, evidence that disagrees with the status, `isCurrent: false`, or Git drift (`Git HEAD changed during T2`). An aborted run waits for the child to exit before the files are saved.
- [ ] In `D/runStep/__tests__/runStep.integration.test.ts`, use the scripted model. Prove: a false "done" claim over a red check gives `failed` after two repairs; a ledger altered after settlement stops; a check script that runs `git commit` stops with `HEAD`; consent approve, refuse and no answer; and no live process with the nonce afterwards (`findLiveProcessesByArgMarker`).
- [ ] **Green.** Rerun the focus command plus `rpcChild planningConversation`, then the full checks named above. Commit `git commit -m "feat(magpie): run build steps that only verified records can finish"`.

### Task 9: Start a build, run its tasks, stop, report and close

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `isBuildInvocation(argv: readonly string[]): boolean` in `D/invocationHelpers.ts`, `parseDeliveryArgs(argv: readonly string[]): DeliveryRequest`, `buildDeliveryHelp(): string`, and `runDelivery({ argv, entry, cwd, home, env, version, signal }): Promise<number>` with the same options as `runPlanning`.

```ts
type DeliveryRequest =
  | { kind: "help" | "version" }
  | {
      kind: "new";
      planId: string;
      base?: string;
      remote?: string;
      isNonInteractive: boolean;
    }
  | {
      kind: "resume";
      buildId: string;
      base?: string;
      remote?: string;
      isAcceptingChanges: boolean;
      isNonInteractive: boolean;
    }
  | { kind: "status" | "close"; buildId: string }
  | { kind: "open-pr"; buildId: string; handoffSha256: string };
type DeliveryResult = {
  version: 1;
  buildId: string;
  planId: string;
  state: BuildState;
  report: DeliveryReport;
  nextCommand?: string;
};
type DeliveryReport = {
  goal: string;
  tasks: TaskRecord[];
  criteria: CriterionStatus[];
  checks: { id: string; command: string; start?: CheckRow; final?: CheckRow }[];
  findings: FindingRecord[];
  handEdits: HandEdit[];
  stop?: StopRecord;
  directories: string[];
  pullRequestUrl?: string;
}; // Task 14 adds offer?: Offer and handoff?: Handoff & { sha256: string }
```

- [ ] **Red.** Add `D/args/__tests__/argsHelpers.test.ts` for the grammar and `D/__tests__/cliDelivery.tasks.integration.test.ts`. Through `fixture.runCli({ args: ["--magpie-build", planId, "--non-interactive"] })` with a scripted model that writes the test in `T1` and the fix in `T2`, assert exit 0, one JSON object, `expect(result.report.tasks.map((task) => task.status)).toEqual(["done", "done"])`, and that `T1` recorded `dates` with exit 1. Run `magpie_focus argsHelpers cliDelivery` and see the flag passed to pi.
- [ ] In `main.ts`, reserve a leading `--magpie-build` beside planning, share the signal wrapper, and import `runDelivery` only in that branch. Parse strictly with `node:util`. Refuse duplicates, unknown flags, a bad ID or digest, more than one of `--accept-changes`, `--status`, `--open-pr` and `--close`, and `--base` or `--remote` with `--open-pr`. Help, version and grammar errors make zero requests.
- [ ] Start in the spec's order: scope, `openApprovedPlan`, lock, `createBuild` with Git pins, a warning for uncommitted files, a warning for a plan without checks, then the starting measurement. Prove zero model requests for each refusal and for an incomplete starting run.
- [ ] Build the first message in `taskMessageHelpers.ts`: a fixed prefix plus one JSON block with goal, chosen approach, assumptions, criteria, exclusions, cited findings, all tasks and the current task. Cap it at 96 KiB by dropping findings from the end, with `omittedFindings` counted. Later messages carry one task, its files and criteria. The prefix says that criteria win over unclear task wording, that Magpie runs the checks, and that Magpie handles Git. Test the exact limit with multibyte text.
- [ ] Run tasks in one conversation. After each, run `measured` checks as a separate measurement. A measured check that cannot finish is recorded and does not stop the task, but one that changes files stops the build. Record changed paths, paths outside the task's `files`, and a task that changed nothing. `failed`, `unverified` with checks due, or `stopped` ends the build.
- [ ] Close the child, save the files, then print the stop: task, failing checks, changed files, snapshot directory and the resume command. Exit 1 with empty stdout. After the last task run every declared check, and stop if a must-pass one fails. For now a finished build goes straight to `ready`. Task 13 inserts review here.
- [ ] `reportHelpers.ts` builds one report for the terminal, JSON and `--status`. `--status` and `--close` work with Ollama unavailable and zero requests. `--close` accepts `stopped` and `ready`. `status` shows a `running` record with a dead process as `stopped`. Escape all saved text.
- [ ] Cover: a check that failed before the build, a regression caught in `T2`, two failed repairs, no declared checks, a file outside the plan, SIGINT during a model turn and during a check, a plain folder without Git, and a second build in the same folder. Print one line per task, tool call and check result.
- [ ] **Green.** Run `magpie_focus argsHelpers cliDelivery src/__tests__ cliPlanning`. Add the command to `docs/architecture.md`. Commit `git commit -m "feat(magpie): build approved plans task by task"`.

### Task 10: Resume builds and accept hand edits

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `terminal` is absent off a terminal and with `--non-interactive`.

```ts
type DeliveryTerminal = { select: (o: Readonly<{ question: string; options: readonly string[]; signal: AbortSignal }>) => Promise<number | undefined> }; // wraps M6's selectOptionWithAbort
resumeBuild(o: Readonly<{ context: DeliveryContext; request: Extract<DeliveryRequest, { kind: "resume" }>; terminal?: DeliveryTerminal }>): Promise<number>;
acceptChanges(o: Readonly<{ context: DeliveryContext; isAcceptingChanges: boolean; terminal?: DeliveryTerminal }>): Promise<"unchanged" | "accepted" | "refused">;
```

- [ ] **Red.** In `D/__tests__/cliDelivery.resume.integration.test.ts`, stop a build with a failing check in `T2`, edit `src/date.ts` and resume without a flag. Assert a nonzero exit, `src/date.ts` listed on stderr, `expect(result.chatRequests).toHaveLength(0)` and `expect(checkRuns).toBe(0)`. Resume again with `--accept-changes` and assert the build finishes, `T1` is not rebuilt, and `expect(report.handEdits[0].source).toBe("hand")`. Run `magpie_focus cliDelivery.resume` and see the refused resume.
- [ ] On resume take the lock, `assertPlanPins`, check the workspace identity, then compare the Git state with `startGit`. If the branch, `HEAD` or index entries changed, refuse, name what changed and print how to put it back. Then compare the files with `savedTree`.
- [ ] If files differ, list added, changed and deleted paths. On a terminal offer "Stop here" first and "Accept these changes". Off a terminal require `--accept-changes`. Refusal, Escape and Ctrl-C change nothing. Record `source: "unknown"` when `isTreeSaved` is `false`, otherwise `"hand"`.
- [ ] After acceptance, rerun every declared check as a measurement before any model request, save the new tree, then continue at `findNextStage` in a fresh child. Its first message lists finished tasks and accepted paths and says to keep those edits.
- [ ] Test: `SIGKILL` of the parent during a tool call, then resume with partial work listed as unknown; a leftover lock from that process; a live lock; a changed plan file; a commit and a staged file made by hand between runs, each refused and then accepted once put back; resume of `published` and `closed`; and unchanged files resuming without a question.
- [ ] A `ready` build with changed files reruns only the final run and gets a new hand-off (Task 14 adds the digest check). A `ready` build without changes repeats its offer and accepts a new `--base` or `--remote`.
- [ ] **Green.** Run `magpie_focus cliDelivery`. Document resume and crash behavior. Commit `git commit -m "feat(magpie): resume builds and accept hand edits explicitly"`.

### Task 11: Undo a rejected fix without losing work

help-me-pick: implement L5 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `undoFix({ scope, buildId, pending, io }): Promise<UndoResult>` where `pending: PendingUndo` and

```ts
type UndoResult =
  | { ok: true; copiesDirectory: string }
  | { ok: false; reason: string; manualSteps: string[] };
```

- [ ] **Red.** In `D/undo/__tests__/undoFix.restore.test.ts`, capture a real M4 snapshot, then change one file, chmod one, delete one and add two, one of them in a new folder. Assert `expect(await captureTreeState({ scope, retained: pending.before })).toEqual(pending.before)` and that all changed versions exist under `builds/<id>/undone/<findingId>/`. Run `magpie_focus src/delivery/undo` and see the missing module.
- [ ] Follow the spec's order. First require each affected path to match `after`, or `before` when an earlier undo was interrupted, and every other path to match `after`. Read the manifest with `readCheckpointManifest` and verify each needed blob's identity, size and hash. Do all of this before the first write.
- [ ] Copy the current version of each affected file into private storage through Task 1 and sync it. Then restore each file by writing a same-folder temporary file, setting its mode, syncing and renaming. Remove added files with `unlink`, and folders the fix created only when empty. Recheck the parent chain and the target's identity directly before each rename or unlink. Never follow a link.
- [ ] Rescan and require exactly `before`. On any failed check stop at once and return manual steps that name the snapshot, the private copies and each path not yet restored.
- [ ] Test with injected `io`: an outside edit before the undo, one between two files, a damaged blob, a changed manifest, a parent folder swapped for a link, a full disk on the third file, and an interruption after each file followed by a second call that finishes. In every case compare bytes and assert that no version of any file is lost.
- [ ] **Green.** Rerun the focus command plus `src/guards/checkpoint`. Document what undo does not cover. Commit `git commit -m "feat(magpie): undo a rejected fix from its snapshot"`.

### Task 12: Review with evidence and reproduce findings

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.**

```ts
type ReviewDiff = { text: string; includedPaths: string[]; leftOut: { path: string; reason: string }[] };
buildReviewDiff(o: Readonly<{ scope: WorkspaceScope; buildId: string; startGuardRunId: string; changes: readonly TreeChange[]; maxBytes?: number }>): Promise<ReviewDiff>;
buildReviewMessage(o: Readonly<{ build: BuildRecord; draft: Draft; round: 1 | 2; diff: ReviewDiff }>): string;
parseReviewResponse(text: string): { findings: RawFinding[] };
runReview(o: Readonly<{ context: DeliveryContext; round: 1 | 2 }>): Promise<RoundRecord>;
reproduceFindings(o: Readonly<{ context: DeliveryContext; round: RoundRecord }>): Promise<RoundRecord>;
type RawFinding = Omit<FindingRecord, "id" | "checkId" | "status" | "reason">;
```

- [ ] **Red.** In `D/review/__tests__/reviewSchemas.test.ts`, accept zero and four findings and reject five, extra keys, an unknown criterion, a two-line command and trailing prose. In `D/__tests__/cliReview.integration.test.ts`, script a reviewer that reads `src/date.ts` and reports one real failure, one command that succeeds and one exit 127. Assert `expect(round.findings.map((finding) => finding.status)).toEqual(["reproduced", "unverified", "unverified"])`. Run `magpie_focus src/delivery/review cliReview` and see the missing modules.
- [ ] Build the diff from the starting snapshot's verified blobs and safe reads of the current files. Write both sides to a private folder under the build and run `git diff --no-index --no-ext-diff --no-textconv --no-color -U3` on them, treating exit 1 as "differs". Replace the private header with `a/<path>` and `b/<path>`, then delete the folder. Add whole files in path order until the next would pass 64 KiB. List the rest with a reason: too large, binary, or Git unavailable.
- [ ] Order the message: criteria without passing evidence, other criteria, check results, changed paths, diff, left-out paths, then for round 2 the earlier findings and outcomes. Ask for one JSON object `{ "version": 1, "findings": [...] }` and explain that each command must fail now and pass once fixed.
- [ ] Open M6's `openConversation` unchanged with a fresh random run ID, prompt once and close it before any command runs. Assign `R<round>F<n>`. Call `verifyFindings` once per finding, so one bad citation does not reject the others. Check each command with `parseChecks`. A bad citation, a bad command or a command repeated within the round becomes `unverified` with its reason.
- [ ] Print each finding with its final status, and each unverified one with its reason. An invalid response, a lost child or a timeout gives `status: "incomplete"` and no retry. It never counts as "no findings".
- [ ] Reproduce in one build child, one measurement per finding. Count only an exit from 1 to 125 on a stable tree. A command equal to a declared check reuses that check's ID. A command that changes files throws `BuildStopError` with the changed paths. Mark a finding that repeats an earlier one through `isRepeatedFinding` without running it.
- [ ] Test a refusal, a timeout, an unread line, a changed line, a hostile title with ANSI and Markdown, and an ignored `.env` that must never appear in the diff. Assert zero write, bash or check activity in the review child.
- [ ] **Green.** Rerun the focus command plus `planningConversation planningCitations`. Document limits. Commit `git commit -m "feat(magpie): review builds with reproducible findings"`.

### Task 13: Fix reproduced findings within bounded rounds

help-me-pick: implement L5 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `runReviewRounds(context: DeliveryContext): Promise<void>`, `runFinalChecks(context: DeliveryContext): Promise<void>` and `buildFixMessage({ finding, criterion, output }): string`. `output` is at most 4 KiB of the reproduction's result tail. Read it again from the ledger of the step labelled `reproduce R1F2`, so it also works after a resume.

- [ ] **Red.** In `D/__tests__/cliRounds.integration.test.ts`, script a reviewer with two real findings, a good fix for the first and a fix for the second that breaks `types`. Assert statuses `["fixed", "open"]`, that the second fix's files are byte-identical to before it, that `types` passes in the final run, and `expect(reviewRequests).toBe(2)`. Run `magpie_focus cliRounds` and see that review never runs.
- [ ] Between the post-task run and the final run, loop: review, reproduce, fix in order, `decideAfterRound`. Each fix opens a fresh build child, runs one model step with `planChecksForFix` and closes the child.
- [ ] Decide by `StepOutcome`. `verified` keeps the fix. `not-reproduced` marks the finding unverified and changes nothing. `failed`, `unverified` and a guard stop save `pendingUndo`, call `undoFix`, clear it and mark the finding `open`. A guard budget stop also ends the loop. A lost child, a signal or Git drift stops the build without undo. A failed undo stops the build with its manual steps. When the loop ends, every finding still `reproduced` becomes `open`. Print one line per fix kept or undone.
- [ ] On resume, finish a `pendingUndo` first. An interrupted fix is retried with its partial files after acceptance. If those files already make the command pass, record the finding as unverified with that reason and keep the files. The final run then checks for damage.
- [ ] `runFinalChecks` measures `planFinalChecks`. A failure in `mustPassIds` stops the build. Otherwise save `finalRows` and set `ready`. Skip it only when there are no checks at all.
- [ ] Test each end: two rounds used, repeated finding, nothing reproduced, incomplete review, budget stop, no kept fix, and zero findings. Check the exit code and report of each. Count zero fix requests for every unverified finding. Send SIGINT during review, reproduction, a fix, an undo and the final run, then resume each to `ready`.
- [ ] **Green.** Run `magpie_focus cliRounds cliReview cliDelivery src/delivery`, then the full checks named above. Document stop rules. Commit `git commit -m "feat(magpie): fix reproduced findings within two rounds"`.

### Task 14: Prepare the hand-off and ask for confirmation

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.**

```ts
type Offer = { kind: "none"; reasons: { reason: string; fix: string }[] } | { kind: "draft"; reasons: string[] } | { kind: "ready" };
type Handoff = {
  version: 1; buildId: string; title: string; body: string; isDraft: boolean; draftReasons: string[];
  remote: string; repository: string; pushAddress?: string; base: string; branch: string; head: string;
  aheadSubjects: string[]; files: ({ path: string; change: TreeChange["change"]; sha256?: string })[];
  leftOutPaths: string[]; mixedPaths: string[]; startBranch: string; indexSha256: string; treeSha256: string;
};
deriveOffer(o: Readonly<{ build: BuildRecord; draft: Draft; git: GitHubContext }>): Offer;
type GitHubContext = { hasRepository: boolean; branch?: string; head?: string; remote?: string; repository?: string; base?: string; hasGh: boolean };
createHandoff(context: DeliveryContext): Promise<{ handoff: Handoff; sha256: string } | undefined>;
confirmHandoff(o: Readonly<{ context: DeliveryContext; terminal: DeliveryTerminal }>): Promise<"leave" | "open" | "close">;
```

- [ ] **Red.** In `D/handoff/__tests__/offerHelpers.test.ts`, table-test every row of the spec's offer table, including a check that failed before the build. In `handoffTextHelpers.test.ts`, use a finding titled `@everyone <b>x</b> | [a](http://b)` and assert `expect(body).not.toMatch(/(^|[^\\`])@everyone/)`, that open problems come before criteria, and that the body contains no home path, build ID, guard run ID or declared check command. Run `magpie_focus src/delivery/handoff` and see the missing modules.
- [ ] Read Git facts without the network: `config --get remote.<name>.url`, `remote get-url --push <name>`, `symbolic-ref refs/remotes/<name>/HEAD`, `rev-parse --verify refs/remotes/<name>/<base>` and `log --format=%s <remote>/<base>..HEAD`. Parse `https://`, `ssh://git@` and `git@` forms of `github.com`. Strip user information. Choose `--remote`, else the branch's upstream remote, else a single remote, else `origin`. Look for `gh` on `PATH` without running it.
- [ ] List only files the build changed, comparing `startTree` with the current files. A path in `startGit.dirtyPaths` that the build also changed is mixed. One it did not change is left out. Either makes a draft.
- [ ] Write the title from the goal: one line, at most 72 characters, cut at a word. Write the body from records only, in the spec's order: open problems with their commands, draft reasons, a criteria table with "Verified" or "Not verified" per check or manual step, assumptions, unverified findings, files edited by hand, files outside the plan. Quote model text in escaped inline form and escape Markdown, HTML and `@`. Use no model request.
- [ ] Name the branch `magpie/<goal-slug>-<first 8 of buildId>`, with a slug of at most 40 characters from `[a-z0-9-]`. Test a goal with only emoji.
- [ ] Write `handoff.json` with Task 1's atomic replace, because a rerun may produce a new one. Reread it, hash its exact bytes and save the digest in `build.json`. Print the same data on the terminal and in JSON.
- [ ] On a terminal offer "Leave as is" first, then "Open pull request" or "Open draft pull request", then "Close without a pull request". An undefined selection, Escape and Ctrl-C leave the build `ready`. Off a terminal print JSON whose `nextCommand` holds the exact `--open-pr <digest>`. With offer `none` show reasons and fixes, and only offer to leave or close.
- [ ] `--open-pr` checks the state, the exact digest, the reread file, the files, branch, `HEAD` and index before anything else. A wrong digest, an old one after `--accept-changes`, or any drift refuses.
- [ ] In `D/__tests__/cliHandoff.integration.test.ts`, put a stub `gh` that logs its arguments on a private `PATH`. Assert `expect(await readGhLog()).toEqual([])` and unchanged refs, index and branch for every path up to confirmation.
- [ ] **Green.** Run `magpie_focus src/delivery/handoff cliHandoff cliDelivery`. Document the offer rules. Commit `git commit -m "feat(magpie): prepare an exact pull request for confirmation"`.

### Task 15: Publish the confirmed change

help-me-pick: implement L5 (hours=2 cause=known material=unfamiliar stakes=high verified=yes)

High-risk: yes

**Interfaces.** `publishBuild({ context, handoff, sha256 }): Promise<{ pullRequestUrl: string }>`. Progress lives in `publication.json`:

```ts
type Publication = {
  version: 1;
  handoffSha256: string;
  branch?: "started" | "done";
  commit?: { status: "started" } | { status: "done"; sha: string };
  push?: "started" | "done";
  pullRequest?: { status: "started" } | { status: "done"; url: string };
};
```

- [ ] **Red.** In `D/__tests__/cliPublish.integration.test.ts`, give the fixture repository the remote `https://github.com/acme/demo.git` and a local Git setting `url.<bare path>.pushInsteadOf` that sends pushes to a local bare repository. Run `--open-pr` with the digest and assert that the bare repository has the new branch, that its commit lists exactly `handoff.files`, that the stub `gh` got one `pr create`, and that state is `published`. Run `magpie_focus cliPublish` and see the refused flag.
- [ ] Run commands with argument arrays, no shell, the person's environment and `GIT_LITERAL_PATHSPECS=1`. Send their output to stderr. Keep the path lists, commit message and description in private files under the build. Off a terminal close stdin and set `GIT_TERMINAL_PROMPT=0` and `GH_PROMPT_DISABLED=1`. Save each action as `started` before it and `done` after it.

```sh
git switch --no-track -c "$branch"            # refuse first if the name exists locally
git add --intent-to-add --pathspec-from-file="$paths" --pathspec-file-nul   # new files only
git commit --only -F "$message" --pathspec-from-file="$paths" --pathspec-file-nul
git push --set-upstream "$remote" "refs/heads/$branch:refs/heads/$branch"
gh pr list --repo "$repository" --head "$branch" --state open --json url,baseRefName,headRefOid
gh pr create --repo "$repository" --head "$branch" --base "$base" --title "$title" --body-file "$body" [--draft]
```

- [ ] After the commit, compare `git diff-tree --no-commit-id --name-only -r -z HEAD` with the listed paths, require one parent equal to the pinned `HEAD`, and rescan the files. If a hook changed anything, stop before the push and say which files. Other staged changes must still be staged with the same content.
- [ ] Continue safely from `started`. The index must equal the pinned one before the branch action starts. Afterwards compare only entries outside the listed paths, because a rejected hook leaves `--intent-to-add` entries behind. An existing branch at the pinned `HEAD` with no commit is ours. A commit is ours only if its parent and paths match. Pushing again is harmless. Before creating a pull request, use an open one from that branch only if its head commit is ours. Any other state stops with a list of what exists and the same command to continue.
- [ ] Never pass `--force`, `--amend`, `--no-verify`, `--delete` or a merge command, and never switch back. Add a test that greps the recorded arguments for them.
- [ ] Test: draft and normal; a hook that edits a file; a hook that rejects; failed signing; other staged changes; deleted, renamed and executable files; names with spaces, a leading `-`, `*` and a newline; an existing local branch; an existing remote branch; a rejected push; a stub `gh` that creates the pull request and then fails; SIGINT between each pair of actions. After each, rerun the same command and assert one commit, one branch and one pull request.
- [ ] **Green.** Run `magpie_focus cliPublish cliHandoff`. Document recovery. Commit `git commit -m "feat(magpie): publish a confirmed build as one pull request"`.

### Task 16: Prove the whole flow and write it down

help-me-pick: implement L4 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

High-risk: yes

**Interfaces.** Reuse M6's PTY option and driver: `RunCliOptions.pty`, `cliPlanningPtyFixtureHelpers.ts`, `drivePlanningPty.py`. Add no production test switches.

- [ ] **Red.** In `D/__tests__/deliveryPty.integration.test.ts`, drive a build to `ready` and press Enter at the offer. Assert `expect(result.stderr).toContain("Leave as is")`, `expect(result.pty?.termiosRestored).toBe(true)`, state `ready` and an empty `gh` log. If this passes at once, show it can fail by temporarily putting "Open pull request" first, then restore the order.
- [ ] Cover on a real terminal: consent refused by Enter, approved, and timed out; hand edits accepted and refused; Escape and Ctrl-C at each prompt; "Open draft pull request"; and close. Compare the JSON with the same flow driven by flags, ignoring IDs and times.
- [ ] In `deliverySafety.integration.test.ts`, script a model that tries every refused command from Task 5 and two wrapped ones. Assert refs, index and the `gh` log are unchanged and no consent was shown. Snapshot protected and ignored files before and after a whole build. Assert that no process with the build ID is alive after success, stop, SIGINT and SIGTERM.
- [ ] In `deliveryWire.integration.test.ts`, compare the first ordinary, planning and build requests from one folder: same system message and same ordered tool schemas. Run the M2 wire test unchanged:

```sh
magpie_focus delivery src/planning src/guards/bindGuards cliGuardsSafety cliEvidence
pnpm test:scripts --no-file-parallelism scripts/magpie-eval/baseline/__tests__/baseline.wire.test.ts
pnpm check
pnpm test:scripts --no-file-parallelism
UV_EXCLUDE_NEWER=2026-12-20T00:00:00Z uv run --offline --no-project --with harbor==0.30.0 \
  python -B -m unittest discover -s evals/magpie/outer -p test_magpie_harbor.py
```

- [ ] Record per stage: added message bytes, estimated tokens from `estimateChatPayloadTokens`, turns, tool calls and elapsed time.
- [ ] **Supervised live run.** Finish tests and other inference first. Record revision, Node, pnpm and Ollama versions, `ollama ps`, `memory_pressure` and `node -p 'process.availableMemory()'`. Follow M3's admission limits and D27's finite pre-warm conditions from the M6 plan. Stop and record an unsafe condition instead of working around it. Never download, unload or evict a model.

```sh
entry="$PWD/birds/magpie/src/main.ts"
scratch="$(mktemp -d)"
mkdir -m 700 "$scratch/project" "$scratch/home" "$scratch/bin"
git init --quiet --bare "$scratch/remote.git"
cd "$scratch/project" && git init --quiet -b main
git config user.name "Magpie canary" && git config user.email canary@example.invalid
git config commit.gpgsign false
git remote add origin https://github.com/acme/demo.git
git config "url.$scratch/remote.git.pushInsteadOf" https://github.com/acme/demo.git
run_magpie_canary() { MAGPIE_HOME="$scratch/home" PATH="$scratch/bin:$PATH" node "$entry" "$@"; }
```

- [ ] Before the run, seed `src/date.ts` and a failing-by-design test command, commit, set `refs/remotes/origin/main` and `refs/remotes/origin/HEAD` locally, and write the logging stub to `$scratch/bin/gh`. Confirm with `git remote get-url --push origin` that pushes go to `$scratch/remote.git`, and with `command -v gh` that the stub is first. Do not start otherwise.
- [ ] Plan at standard depth with two tasks, approve by digest, build, and stop at `ready`. Read the files, every ledger, the findings and the description yourself. Then publish with the exact digest and check the bare repository and the stub's log. Record weak findings, a low reproduction rate or a stopped build as they are. A stopped build with correct records is a valid result, but say that the live path to `published` was not reached. Remove only this scratch folder after all processes exit.
- [ ] Update `docs/magpie-runtime.md` with commands, states, limits, records, retention, recovery, evidence and known gaps, and `docs/architecture.md` with the parent and child layout. Leave roadmap status to integration.
- [ ] **Green.** Rerun `pnpm check` and `pnpm test:scripts`. Commit `git commit -m "test(magpie): verify the delivery workflow end to end"`.

## Test Matrix

| Roadmap criterion or spec rule                  | Unit and boundary tests                                          | Command line, terminal and live evidence                                |
| ----------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1. Tasks follow the plan and the gate (B1)      | 3, 4, 6, 7, 8. Due rule, approval refusals, step order, evidence | 9, 10. Test-first plan, regression, repairs, no checks. 16. Live        |
| 2. Findings need evidence (B4)                  | 12. Schema, citations, exits, timeouts, changed files            | 12, 13. Zero fix requests for unverified findings. 16. Live             |
| 3. Fixes stop or roll back (A4)                 | 11. Bytes, modes, links, interruption                            | 13. A fix that breaks another check is undone                           |
| 4. Rounds stop with a hand-back                 | 3. Stop rules and next stage                                     | 9, 10, 13. Every end, SIGINT at every stage. 16. Terminal               |
| 5. Pull request needs confirmation (B2, C2, C3) | 14. Offer table, text, digest                                    | 14, 15. No Git or `gh` before it, recovery after it. 16. Terminal, live |
| Hand edits and uncommitted files (B3, C1)       | 3, 4, 14. Differences, mixed and left-out paths                  | 10, 15, 16. Accept, refuse, other staged files                          |
| Safety and existing behavior                    | 1, 2, 5, 6. M4 to M6 suites unchanged, refusals                  | 16. Wire parity, protected files, no leftover processes                 |

## Final review

help-me-pick: bug-hunting-and-code-review L5 (hours=2 cause=known material=unfamiliar stakes=high verified=no)

- [ ] Review the whole implementation diff, from the merge that starts Task 1 to the final commit, against the spec and every row above. Look first for a way to publish without the digest, lose a person's file, finish a task without a matching ledger, or change ordinary and planning launches. Return findings to the owning task and review again after fixes. Run the focused, full and parity checks once more on the final tree.
- [ ] Then follow `super-wrapper`'s finishing steps for `/avandar-code-review` and `/review-prep`. Do not push, open a pull request or merge into the roadmap branch without Pablo's request.
