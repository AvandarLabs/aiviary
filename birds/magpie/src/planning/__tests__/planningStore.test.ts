import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../guards/checkpoint/capture.ts";
import {
  makeDeclarationDigestFromChecks,
  parseChecks,
  type Check,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { makeExpectedRunRecordFromRun } from "../../guards/evidence/ledger/ledgerReadHelpers.ts";
import {
  LEDGER_RECORD_VERSION,
  encodeLedgerRecordLine,
  type EndRecord,
  type LedgerRecord,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { createWorkspace } from "../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { resolveAnswers, type Resolution } from "../answers.ts";
import { loadBaseline, type Baseline } from "../baseline.ts";
import { decidePlan, revalidatePlan } from "../decision.ts";
import {
  parseDraft,
  parseExploration,
  type Draft,
  type Finding,
  type PlanningDepth,
  type Question,
} from "../records.ts";
import {
  BLOCKING_MARKER_FILENAME,
  DECISION_FILENAME,
  DRAFT_FILENAME,
  LOCK_FILENAME,
  MAX_DECISION_BYTES,
  PROGRESS_FILENAME,
  allocatePlanRunId,
  publishDraft,
  readPlan,
  saveProgress,
  type PlanDeclarations,
  type PlanProgressInput,
  type PlanStoreIo,
  type SavedPlan,
} from "../store.ts";
import { createPlanningScope, scanPlanTree } from "../workspace.ts";

afterEach(cleanupCheckpointTestFixtures);

const _DATES_CHECK: readonly Check[] = [
  { id: "dates", command: "pnpm test dates" },
];
const _DATES_DECLARATIONS: PlanDeclarations = {
  checks: [{ id: "dates", command: "pnpm test dates" }],
  declarationDigest: makeDeclarationDigestFromChecks(_DATES_CHECK),
};
const _EMPTY_DECLARATIONS: PlanDeclarations = {
  checks: [],
  declarationDigest: makeDeclarationDigestFromChecks([]),
};
const _PLAN_GOAL = "Reject impossible calendar dates such as February 30.";
const _FIXED_NOW = "2026-12-22T01:00:00.000Z";

/** Writes the shared dates fixture file (`src/date.ts` line 1 `return null`). */
async function _writeDatesFile(cwd: string): Promise<string> {
  const srcDir = join(cwd, "src");
  await mkdir(srcDir, { recursive: true });
  const datePath = join(srcDir, "date.ts");
  await writeFile(datePath, "return null\n", "utf8");
  return datePath;
}

/** Returns `true` when `targetPath` exists on disk without following links. */
async function _pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Computes lowercase hex SHA-256 over raw file bytes on disk. */
async function _hashFileBytes(filePath: string): Promise<string> {
  const rawBytes = await readFile(filePath);
  return createHash("sha256").update(rawBytes).digest("hex");
}

/** Builds a validated exploration payload for `full` or `standard` depth. */
function _makeExplorationFixture(depth: PlanningDepth): {
  findings: Finding[];
  questions: Question[];
} {
  const questions =
    depth === "full"
      ? [
          {
            id: "Q1",
            kind: "approach",
            prompt: "How should invalid calendar dates be reported?",
            options: [
              {
                id: "A",
                label: "Throw RangeError",
                consequences: "Callers must catch exceptions.",
              },
              {
                id: "B",
                label: "Return typed invalid-date result",
                consequences: "Callers inspect explicit result variants.",
              },
            ],
            recommendedOptionId: "B",
            recommendationReason: "Typed results stay explicit across callers.",
            changeCondition: "Switch to throwing if callers require throws.",
          },
          {
            id: "Q2",
            kind: "clarification",
            prompt:
              "Should leap-year checks support four-digit Gregorian rules?",
            options: [
              {
                id: "A",
                label: "Apply full Gregorian leap-year rules",
                consequences: "Handles century years accurately.",
              },
              {
                id: "B",
                label: "Only check divisibility by four",
                consequences: "Misses century exceptions like 1900.",
              },
            ],
            recommendedOptionId: "A",
            recommendationReason: "Standard Gregorian rules avoid 1900 bugs.",
            changeCondition: "Simplify only for non-Gregorian calendars.",
          },
        ]
      : [];
  const parsed = parseExploration({
    depth,
    text: JSON.stringify({
      version: 1,
      findings: [
        {
          observation: "parseDate returns null without checking day bounds.",
          path: "src/date.ts",
          line: 1,
          excerpt: "return null",
        },
      ],
      questions,
    }),
  });
  return { findings: parsed.findings, questions: parsed.questions };
}

/** Builds a validated draft fixture referencing `src/date.ts` and `dates`. */
function _makeDraftFixture(
  options: Readonly<{
    goal?: string;
    useDeclaredCheck?: boolean;
    extraFile?: string;
  }> = {},
): Draft {
  const useDeclaredCheck = options.useDeclaredCheck ?? true;
  const firstFiles =
    options.extraFile === undefined
      ? ["src/date.ts", "test/date.test.ts"]
      : ["src/date.ts", options.extraFile];
  const firstLink = useDeclaredCheck
    ? { criterionId: "C1", checkId: "dates" }
    : {
        criterionId: "C1",
        manual: {
          steps: "Call parseDate with 2026-02-30.",
          expected: "Returns invalid-date result.",
        },
      };
  return parseDraft({
    checkIds: useDeclaredCheck ? ["dates"] : [],
    text: JSON.stringify({
      version: 1,
      spec: {
        goal: options.goal ?? _PLAN_GOAL,
        criteria: [
          {
            id: "C1",
            statement: "February 30 returns an invalid-date result.",
          },
          {
            id: "C2",
            statement: "Valid calendar dates parse cleanly.",
          },
        ],
        exclusions: ["Do not add timezone conversion or locale formatting."],
      },
      plan: {
        tasks: [
          {
            id: "T1",
            action: "Validate calendar day ranges in parseDate.",
            files: firstFiles,
            links: [firstLink],
          },
          {
            id: "T2",
            action: "Verify valid and invalid date cases in unit tests.",
            files: ["test/date.test.ts"],
            links: [
              {
                criterionId: "C2",
                manual: {
                  steps: "Run date parser against 2026-02-28.",
                  expected: "Returns valid parsed date.",
                },
              },
            ],
          },
        ],
      },
    }),
  });
}

/** Creates a disposable project and validated planning scope. */
async function _createPlanHarness(
  options: Readonly<{ git?: boolean }> = {},
): Promise<{
  root: string;
  cwd: string;
  home: string;
  datePath: string;
  scope: WorkspaceScope;
}> {
  const fixture = await createCheckpointTempFixture();
  if (options.git === true) {
    await initCheckpointGitRepo(fixture.cwd);
  }
  const datePath = await _writeDatesFile(fixture.cwd);
  if (options.git === true) {
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add dates file"],
    });
  }
  const home = join(fixture.root, "magpie-home");
  const scope = await createPlanningScope({
    cwd: fixture.cwd,
    home,
    create: true,
  });
  return { root: fixture.root, cwd: fixture.cwd, home, datePath, scope };
}

/** Builds a valid initial `PlanProgressInput` pinned to `scope`. */
async function _createInitialProgress(
  options: Readonly<{
    scope: WorkspaceScope;
    depth?: PlanningDepth;
    declarations?: PlanDeclarations;
    baseline?: Baseline;
    resolutions?: Resolution[];
  }>,
): Promise<PlanProgressInput> {
  const depth = options.depth ?? "full";
  const declarations = options.declarations ?? _DATES_DECLARATIONS;
  const runId = allocatePlanRunId();
  const tree = await scanPlanTree({
    scope: options.scope,
    runId,
    declarationDigest: declarations.declarationDigest,
  });
  const exploration = _makeExplorationFixture(depth);
  return {
    runId,
    inputs: { goal: _PLAN_GOAL, depth },
    tree,
    declarations,
    ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
    findings: exploration.findings,
    questions: exploration.questions,
    resolutions: options.resolutions ?? [],
  };
}

/** Advances a fresh `full` run all the way to a pending frozen draft. */
async function _createPendingPlan(
  options: Readonly<{
    scope: WorkspaceScope;
    declarations?: PlanDeclarations;
    baseline?: Baseline;
    draft?: Draft;
  }>,
): Promise<SavedPlan> {
  const initial = await _createInitialProgress({
    scope: options.scope,
    depth: "full",
    declarations: options.declarations,
    baseline: options.baseline,
  });
  const created = await saveProgress({
    scope: options.scope,
    progress: initial,
    now: () => {
      return _FIXED_NOW;
    },
  });
  const resolved = resolveAnswers({
    questions: created.progress.questions,
    resolutions: created.progress.resolutions,
    answers: JSON.stringify({ Q1: "dismiss", Q2: "A" }),
  });
  const answered = await saveProgress({
    scope: options.scope,
    expected: created,
    progress: { ...created.progress, resolutions: resolved },
    now: () => {
      return _FIXED_NOW;
    },
  });
  return publishDraft({
    scope: options.scope,
    expected: answered,
    draft: options.draft ?? _makeDraftFixture(),
    now: () => {
      return _FIXED_NOW;
    },
  });
}

/** Creates a valid private M5 baseline run under `fixture.birdHome`. */
async function _createRealBaselineRun(
  options: Readonly<{
    cwd: string;
    packageDir: string;
    scope: WorkspaceScope;
  }>,
): Promise<{ baseline: Baseline; runDirectory: string }> {
  const workspace = await createWorkspace({
    cwd: options.cwd,
    packageDir: options.packageDir,
  });
  const checkpoint = await capture(workspace);
  const selection = declareChecks(_DATES_CHECK);
  const baselineDigest = await checkpoint.tree.scan(
    selection.declarationDigest,
  );
  const runRecord = makeExpectedRunRecordFromRun({
    selection,
    workspace,
    checkpoint,
    startedAt: RUN_STARTED_AT,
  });
  const resultRecord = {
    version: LEDGER_RECORD_VERSION,
    type: "result" as const,
    ...makeOrdinaryResult({
      phase: "baseline",
      attempt: 0,
      id: "dates",
      digest: baselineDigest,
      exitCode: 1,
    }),
  };
  const endRecord: EndRecord = {
    version: LEDGER_RECORD_VERSION,
    type: "end",
    verdict: "unverified",
    reason: "Baseline captured before planning.",
    finalAttempt: 0,
    repairs: 0,
    finalDigest: "unknown",
    endedAt: RUN_ENDED_AT,
  };
  const records: LedgerRecord[] = [runRecord, resultRecord, endRecord];
  await writeCraftedLedger({
    selection,
    workspace,
    checkpoint,
    content: Buffer.concat(records.map(encodeLedgerRecordLine)),
  });
  const parsedSelection = parseChecks(JSON.stringify(_DATES_CHECK));
  const sourceId = basename(checkpoint.directory).slice("run-".length);
  const baseline = await loadBaseline({
    scope: options.scope,
    selection: parsedSelection,
    sourceId,
  });
  if (baseline === undefined) {
    throw new Error("Expected loaded historical baseline.");
  }
  return { baseline, runDirectory: checkpoint.directory };
}

/** Wraps a `FileHandle` with custom `write` and/or `sync` hooks for fault tests. */
function _wrapFileHandle(
  options: Readonly<{
    handle: FileHandle;
    onWrite?: FileHandle["write"];
    onSync?: () => Promise<void>;
  }>,
): FileHandle {
  const { handle, onWrite, onSync } = options;
  return new Proxy(handle, {
    get(target, property, receiver) {
      if (property === "write" && onWrite !== undefined) {
        return onWrite;
      }
      if (property === "sync" && onSync !== undefined) {
        return onSync;
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("planning store round-trip, hashing, and decision race", () => {
  it("round-trips partial answers and a frozen draft with independent raw-byte SHA-256 and private modes", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({ scope: harness.scope });
    expect(initial.runId).toMatch(/^[0-9a-f]{32}$/);

    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
      now: () => {
        return _FIXED_NOW;
      },
    });
    expect(created.state).toBe("questions");
    expect(created.draft).toBeUndefined();
    expect(created.draftSha256).toBeUndefined();
    expect(created.decision).toBeUndefined();
    expect(created.receipt).toBeUndefined();

    const plansDir = join(harness.home, "plans");
    const runDir = join(plansDir, initial.runId);
    const plansStats = await lstat(plansDir, { bigint: true });
    const runStats = await lstat(runDir, { bigint: true });
    const progressStats = await lstat(join(runDir, PROGRESS_FILENAME), {
      bigint: true,
    });
    expect(Number(plansStats.mode & 0o7777n)).toBe(0o700);
    expect(Number(runStats.mode & 0o7777n)).toBe(0o700);
    expect(Number(progressStats.mode & 0o7777n)).toBe(0o600);
    expect(progressStats.nlink).toBe(1n);

    // Partial answer Q1 via dismissal keeps recommended option B.
    const partialResolutions = resolveAnswers({
      questions: created.progress.questions,
      resolutions: created.progress.resolutions,
      answers: JSON.stringify({ Q1: "dismiss" }),
    });
    const afterPartial = await saveProgress({
      scope: harness.scope,
      expected: created,
      progress: { ...created.progress, resolutions: partialResolutions },
    });
    expect(afterPartial.state).toBe("questions");
    expect(afterPartial.progress.resolutions).toEqual([
      {
        questionId: "Q1",
        optionId: "B",
        source: "dismissed",
        reason: "Typed results stay explicit across callers.",
        changeCondition: "Switch to throwing if callers require throws.",
      },
    ]);

    // Cannot publish a draft while Q2 is still unanswered.
    await expect(
      publishDraft({
        scope: harness.scope,
        expected: afterPartial,
        draft: _makeDraftFixture(),
      }),
    ).rejects.toThrow(/question|resolved/i);

    // Finish answering Q2 and publish draft with paraphrased model goal.
    const finalResolutions = resolveAnswers({
      questions: afterPartial.progress.questions,
      resolutions: afterPartial.progress.resolutions,
      answers: JSON.stringify({ Q2: "A" }),
    });
    const answered = await saveProgress({
      scope: harness.scope,
      expected: afterPartial,
      progress: { ...afterPartial.progress, resolutions: finalResolutions },
    });
    const pending = await publishDraft({
      scope: harness.scope,
      expected: answered,
      draft: _makeDraftFixture({ goal: "Model paraphrased date goal." }),
      now: () => {
        return _FIXED_NOW;
      },
    });

    const draftPath = join(runDir, DRAFT_FILENAME);
    const independentSha = await _hashFileBytes(draftPath);
    const draftStats = await lstat(draftPath, { bigint: true });
    expect(Number(draftStats.mode & 0o7777n)).toBe(0o600);
    expect(draftStats.nlink).toBe(1n);
    expect(pending.state).toBe("pending");
    expect(pending.draftSha256).toBe(independentSha);
    expect(pending.files.draft?.sha256).toBe(independentSha);
    expect(pending.progress.draftPin?.sha256).toBe(independentSha);
    expect(pending.progress.draftPin?.identity).toEqual({
      dev: draftStats.dev.toString(10),
      ino: draftStats.ino.toString(10),
    });
    expect(pending.draft?.spec.goal).toBe(_PLAN_GOAL);
    expect(pending.draft?.selectedApproach).toEqual({
      questionId: "Q1",
      optionId: "B",
      label: "Return typed invalid-date result",
      consequences: "Callers inspect explicit result variants.",
      source: "dismissed",
    });
    expect(pending.draft?.assumptions).toHaveLength(1);
    expect(pending.draft?.assumptions[0]?.optionId).toBe("B");
    expect(
      pending.coverage?.map((row) => {
        return [row.criterionId, row.taskId, row.method, row.verified];
      }),
    ).toEqual([
      ["C1", "T1", "check", false],
      ["C2", "T2", "manual", false],
    ]);
    expect(pending.receipt).toBeUndefined();

    // Fresh read from disk matches frozen pending state exactly.
    const reread = await readPlan({
      scope: harness.scope,
      id: initial.runId,
    });
    expect(reread).toEqual(pending);
  });

  it("supports standard depth with zero questions and no selectedApproach", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: _EMPTY_DECLARATIONS,
    });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const pending = await publishDraft({
      scope: harness.scope,
      expected: created,
      draft: _makeDraftFixture({ useDeclaredCheck: false }),
    });
    expect(pending.state).toBe("pending");
    expect(pending.draft?.selectedApproach).toBeUndefined();
    expect(pending.draft?.assumptions).toEqual([]);
    expect(pending.draft?.inputs.depth).toBe("standard");
  });

  it("serializes racing approval against decline so exactly one decision wins", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    const results = await Promise.allSettled([
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "declined",
        digest,
        source: "terminal",
      }),
    ]);

    expect(
      results.filter((result) => {
        return result.status === "fulfilled";
      }),
    ).toHaveLength(1);
    expect(
      results.filter((result) => {
        return result.status === "rejected";
      }),
    ).toHaveLength(1);

    const winner = results.find((result) => {
      return result.status === "fulfilled";
    });
    expect(winner?.status).toBe("fulfilled");
    if (winner?.status !== "fulfilled") {
      return;
    }
    const reread = await readPlan({
      scope: harness.scope,
      id: pending.runId,
    });
    expect(reread.state).toBe(winner.value.state);
    expect(reread.decision).toEqual(winner.value.decision);
    if (reread.state === "approved") {
      expect(reread.receipt).toEqual(reread.decision);
    } else {
      expect(reread.state).toBe("declined");
      expect(reread.receipt).toBeUndefined();
    }
    const decisionPath = join(
      harness.home,
      "plans",
      pending.runId,
      DECISION_FILENAME,
    );
    const decisionStats = await lstat(decisionPath, { bigint: true });
    expect(Number(decisionStats.mode & 0o7777n)).toBe(0o600);
    expect(decisionStats.nlink).toBe(1n);
  });
});

describe("atomic publication faults, locks, modes, links, swaps, and traversal", () => {
  it("completes partial short writes and fails closed on zero-byte short writes without publishing", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({ scope: harness.scope });

    const chunkedIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).endsWith(".tmp")) {
          return handle;
        }
        return _wrapFileHandle({
          handle,
          onWrite: (async (
            buffer: Uint8Array,
            offset?: number,
            length?: number,
          ) => {
            const safeOffset = offset ?? 0;
            const remaining = length ?? buffer.byteLength - safeOffset;
            const step = Math.min(remaining, 23);
            return handle.write(buffer, safeOffset, step);
          }) as FileHandle["write"],
        });
      },
    };

    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
      io: chunkedIo,
    });
    const reread = await readPlan({ scope: harness.scope, id: created.runId });
    expect(reread.files.progress.sha256).toBe(created.files.progress.sha256);

    const zeroWriteIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).endsWith(".tmp")) {
          return handle;
        }
        return _wrapFileHandle({
          handle,
          onWrite: (async (buffer: Uint8Array) => {
            return { bytesWritten: 0, buffer };
          }) as FileHandle["write"],
        });
      },
    };
    const nextResolutions = resolveAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B" }),
    });
    await expect(
      saveProgress({
        scope: harness.scope,
        expected: created,
        progress: { ...created.progress, resolutions: nextResolutions },
        io: zeroWriteIo,
      }),
    ).rejects.toThrow(/short/i);

    // Prior state on disk stayed intact and temp file was cleaned up.
    const afterZeroWrite = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    expect(afterZeroWrite.files.progress).toEqual(created.files.progress);
    const entries = await readdir(join(harness.home, "plans", created.runId));
    expect(entries).toEqual([PROGRESS_FILENAME]);
  });

  it("handles failed temp sync cleanly and retains a blocking marker on uncertain directory sync or interrupted publication", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";
    const runDir = join(harness.home, "plans", pending.runId);

    // 1. Pre-publish temp file sync failure must never publish decision.json.
    const failedTempSyncIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).endsWith(".tmp")) {
          return handle;
        }
        return _wrapFileHandle({
          handle,
          onSync: async () => {
            throw new Error("Simulated temp fsync EIO");
          },
        });
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
        io: failedTempSyncIo,
      }),
    ).rejects.toThrow(/fsync|sync/i);
    expect(await _pathExists(join(runDir, DECISION_FILENAME))).toBe(false);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    expect(
      (await readPlan({ scope: harness.scope, id: pending.runId })).state,
    ).toBe("pending");

    // 2. Post-publish directory sync failure leaves an ambiguous outcome and
    // must retain a blocking marker so subsequent reads/writes fail closed.
    const failedDirSyncIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (String(filePath) !== runDir) {
          return handle;
        }
        return _wrapFileHandle({
          handle,
          onSync: async () => {
            throw new Error("Simulated dir fsync EIO");
          },
        });
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
        io: failedDirSyncIo,
      }),
    ).rejects.toThrow(/sync|blocked/i);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      true,
    );
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);

    // 3. Interrupted publishDraft (fails when updating progress.json after
    // draft.json was linked) must also retain a blocking marker and fail closed.
    const secondInitial = await _createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: _EMPTY_DECLARATIONS,
    });
    const secondCreated = await saveProgress({
      scope: harness.scope,
      progress: secondInitial,
    });
    const secondRunDir = join(harness.home, "plans", secondCreated.runId);
    const interruptedPublishIo: PlanStoreIo = {
      rename: async () => {
        throw new Error("Simulated rename interruption");
      },
    };
    await expect(
      publishDraft({
        scope: harness.scope,
        expected: secondCreated,
        draft: _makeDraftFixture({ useDeclaredCheck: false }),
        io: interruptedPublishIo,
      }),
    ).rejects.toThrow(/publish|rename|interrupt/i);
    expect(
      await _pathExists(join(secondRunDir, BLOCKING_MARKER_FILENAME)),
    ).toBe(true);
    await expect(
      readPlan({ scope: harness.scope, id: secondCreated.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });

  it("refuses stale locks without stealing them and rejects stale answer updates", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({ scope: harness.scope });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const runDir = join(harness.home, "plans", created.runId);
    const lockPath = join(runDir, LOCK_FILENAME);

    await writeFile(lockPath, "", { mode: 0o600 });
    await chmod(lockPath, 0o600);
    const lockStatsBefore = await lstat(lockPath, { bigint: true });

    const q1Resolved = resolveAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B" }),
    });
    await expect(
      saveProgress({
        scope: harness.scope,
        expected: created,
        progress: { ...created.progress, resolutions: q1Resolved },
      }),
    ).rejects.toThrow(/lock/i);

    // Stale lock must remain untouched (never stolen or unlinked).
    const lockStatsAfter = await lstat(lockPath, { bigint: true });
    expect(lockStatsAfter.ino).toBe(lockStatsBefore.ino);
    await unlink(lockPath);

    // Concurrent/stale writer loses to newer saved progress.
    const writerAExpected = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    const writerBExpected = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    await saveProgress({
      scope: harness.scope,
      expected: writerAExpected,
      progress: { ...writerAExpected.progress, resolutions: q1Resolved },
    });
    const writerBAnswers = resolveAnswers({
      questions: writerBExpected.progress.questions,
      answers: JSON.stringify({ Q1: "A" }),
    });
    await expect(
      saveProgress({
        scope: harness.scope,
        expected: writerBExpected,
        progress: { ...writerBExpected.progress, resolutions: writerBAnswers },
      }),
    ).rejects.toThrow(/stale|changed|mismatch/i);
  });

  it("rejects symlinks, hard links, parent swaps, wrong modes, and path traversal", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const plansDir = join(harness.home, "plans");
    const runDir = join(plansDir, pending.runId);
    const progressPath = join(runDir, PROGRESS_FILENAME);
    const draftPath = join(runDir, DRAFT_FILENAME);

    // Strict 32-hex lookup rejects traversal, prefixes, uppercase, and wrong lengths.
    const badIds = [
      "../escape",
      "../../etc",
      `run-${pending.runId}`,
      pending.runId.toUpperCase(),
      pending.runId.slice(0, 16),
      `${pending.runId}${pending.runId}`,
      "",
      `${pending.runId.slice(0, 31)}\0`,
    ];
    for (const badId of badIds) {
      await expect(
        readPlan({ scope: harness.scope, id: badId }),
      ).rejects.toThrow(/invalid|identifier/i);
    }

    // Wrong file mode (0644 on progress.json).
    await chmod(progressPath, 0o644);
    trackChmodRestore({ targetPath: progressPath, mode: 0o600 });
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/0600|permissions/i);
    await chmod(progressPath, 0o600);

    // Wrong directory mode (0755 on run directory).
    await chmod(runDir, 0o755);
    trackChmodRestore({ targetPath: runDir, mode: 0o700 });
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/0700|permissions/i);
    await chmod(runDir, 0o700);

    // Wrong directory mode (0755 on plans directory).
    await chmod(plansDir, 0o755);
    trackChmodRestore({ targetPath: plansDir, mode: 0o700 });
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/0700|permissions/i);
    await chmod(plansDir, 0o700);

    // Hard link on draft.json (nlink === 2).
    const hardlinkPath = join(harness.root, "draft-hardlink.json");
    await link(draftPath, hardlinkPath);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/hard link/i);
    await unlink(hardlinkPath);

    // Symlink replacing progress.json.
    const externalProgress = join(harness.root, "real-progress.json");
    await rename(progressPath, externalProgress);
    await symlink(externalProgress, progressPath);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/regular file|symlink/i);
    await unlink(progressPath);
    await rename(externalProgress, progressPath);

    // Parent swap: replace runDir with a new directory inode containing copies.
    const originalRunDir = join(harness.root, "swapped-run-dir");
    await rename(runDir, originalRunDir);
    await mkdir(runDir, { mode: 0o700 });
    await copyFile(join(originalRunDir, PROGRESS_FILENAME), progressPath);
    await copyFile(join(originalRunDir, DRAFT_FILENAME), draftPath);
    await chmod(progressPath, 0o600);
    await chmod(draftPath, 0o600);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/identity|drifted|mismatch/i);
    await rm(runDir, { recursive: true, force: true });
    await rename(originalRunDir, runDir);

    // Symlinked run directory.
    const symlinkTarget = join(harness.root, "symlinked-run-target");
    await rename(runDir, symlinkTarget);
    await symlink(symlinkTarget, runDir);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/real directory|symlink/i);
  });
});

describe("draft integrity: unreferenced drafts, altered bytes, and identical replacement inodes", () => {
  it("rejects unreferenced drafts, altered draft bytes, and identical-byte replacement inodes", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: _EMPTY_DECLARATIONS,
    });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const createdRunDir = join(harness.home, "plans", created.runId);
    const unreferencedDraftPath = join(createdRunDir, DRAFT_FILENAME);
    await writeFile(unreferencedDraftPath, '{"rogue":true}\n', { mode: 0o600 });
    await chmod(unreferencedDraftPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/unreferenced/i);
    await unlink(unreferencedDraftPath);

    // Now publish a legitimate draft.
    const pending = await publishDraft({
      scope: harness.scope,
      expected: created,
      draft: _makeDraftFixture({ useDeclaredCheck: false }),
    });
    const draftPath = join(createdRunDir, DRAFT_FILENAME);
    const originalBytes = await readFile(draftPath);

    // Identical replacement inode (exact same UTF-8 bytes & SHA-256, new inode).
    const clonePath = join(harness.root, "identical-draft-clone.json");
    await writeFile(clonePath, originalBytes, { mode: 0o600 });
    await chmod(clonePath, 0o600);
    await rename(clonePath, draftPath);
    expect(await _hashFileBytes(draftPath)).toBe(pending.draftSha256);

    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/identity|mismatch/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/identity|mismatch/i);

    // Even if progress.json were rewritten to point at the replacement inode
    // with identical draft bytes, the reviewed `expected` identity must still win.
    const replacedDraftStats = await lstat(draftPath, { bigint: true });
    const rewrittenProgress = {
      ...pending.progress,
      draftPin: {
        identity: {
          dev: replacedDraftStats.dev.toString(10),
          ino: replacedDraftStats.ino.toString(10),
        },
        sha256: pending.draftSha256,
      },
    };
    const progressPath = join(createdRunDir, PROGRESS_FILENAME);
    await writeFile(progressPath, `${JSON.stringify(rewrittenProgress)}\n`, {
      mode: 0o600,
    });
    await chmod(progressPath, 0o600);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/identity|stale|mismatch/i);

    // Altered draft bytes in place (same inode, different SHA-256).
    const freshPending = await _createPendingPlan({ scope: harness.scope });
    const freshDraftPath = join(
      harness.home,
      "plans",
      freshPending.runId,
      DRAFT_FILENAME,
    );
    const freshText = await readFile(freshDraftPath, "utf8");
    const alteredText = freshText.replace("February 30", "February 31");
    await writeFile(freshDraftPath, alteredText, "utf8");
    await expect(
      readPlan({ scope: harness.scope, id: freshPending.runId }),
    ).rejects.toThrow(/sha-256|digest|mismatch/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: freshPending,
        decision: "approved",
        digest: freshPending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/sha-256|digest|mismatch/i);
  });
});

describe("revalidation, decision gate, drift history, abort, and restart", () => {
  it("rejects crossed cwd, file drift, and new ignore rules hiding initially visible files with new-run remedy", async () => {
    const harness = await _createPlanHarness({ git: true });
    const notesPath = join(harness.cwd, "notes.txt");
    await writeFile(notesPath, "initial-note\n", "utf8");
    await chmod(notesPath, 0o644);
    await chmod(harness.datePath, 0o644);

    const pending = await _createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    // Crossed cwd using the same bird home.
    const otherFixture = await createCheckpointTempFixture();
    await _writeDatesFile(otherFixture.cwd);
    const crossedScope = await createPlanningScope({
      cwd: otherFixture.cwd,
      home: harness.home,
      create: false,
    });
    await expect(
      readPlan({ scope: crossedScope, id: pending.runId }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: crossedScope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);

    // Same-size edit preserving mtime is caught on revalidatePlan & decidePlan.
    const originalStats = await lstat(harness.datePath);
    await writeFile(harness.datePath, "return zero\n", "utf8");
    await utimes(harness.datePath, originalStats.atime, originalStats.mtime);
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    await writeFile(harness.datePath, "return null\n", "utf8");
    await chmod(harness.datePath, 0o644);
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).resolves.toBeUndefined();

    // Approve a Git-backed pending plan and verify workspace.git in receipt.
    const gitPending = await _createPendingPlan({ scope: harness.scope });
    const gitApproved = await decidePlan({
      scope: harness.scope,
      expected: gitPending,
      decision: "approved",
      digest: gitPending.draftSha256 ?? "",
      source: "flag",
      now: () => {
        return _FIXED_NOW;
      },
    });
    expect(gitApproved.state).toBe("approved");
    expect(gitApproved.receipt?.workspace.sourceMode).toBe("git");
    expect(gitApproved.receipt?.workspace.git).toEqual(
      gitPending.progress.tree.git,
    );

    // New ignore rule hiding an initially visible file must NOT hide edits
    // to that file from the approval scan.
    await writeFile(
      join(harness.cwd, ".git", "info", "exclude"),
      "notes.txt\n",
      "utf8",
    );
    await writeFile(notesPath, "edited-after-ignore\n", "utf8");
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    expect(
      await _pathExists(
        join(harness.home, "plans", pending.runId, DECISION_FILENAME),
      ),
    ).toBe(false);
  });

  it("revalidates pinned M5 baseline history and rejects lost history with a new-run remedy", async () => {
    const fixture = await createCheckpointTempFixture();
    await _writeDatesFile(fixture.cwd);
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: fixture.birdHome,
      create: false,
    });
    const { baseline, runDirectory } = await _createRealBaselineRun({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
      scope,
    });

    const pending = await _createPendingPlan({
      scope,
      declarations: _DATES_DECLARATIONS,
      baseline,
    });
    await expect(
      revalidatePlan({ scope, plan: pending }),
    ).resolves.toBeUndefined();

    // Delete historical baseline ledger (lost history).
    await unlink(join(runDirectory, "ledger.jsonl"));
    await expect(revalidatePlan({ scope, plan: pending })).rejects.toThrow(
      /baseline|history|--magpie-plan/i,
    );
    await expect(
      decidePlan({
        scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/baseline|history|--magpie-plan/i);
  });

  it("rejects early approval, bad digests, replay, abort, and malformed receipts", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({ scope: harness.scope });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });

    // Early approval before draft publication.
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: created,
        decision: "approved",
        digest: "a".repeat(64),
        source: "flag",
      }),
    ).rejects.toThrow(/pending|draft/i);

    const pending = await _createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    // Bad or mismatched digest.
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: "b".repeat(64),
        source: "flag",
      }),
    ).rejects.toThrow(/digest/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: `sha256:${digest}`,
        source: "flag",
      }),
    ).rejects.toThrow(/digest/i);

    // Pre-aborted signal writes nothing.
    const preAborted = new AbortController();
    preAborted.abort(new Error("User cancelled"));
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    const runDir = join(harness.home, "plans", pending.runId);
    expect(await _pathExists(join(runDir, DECISION_FILENAME))).toBe(false);
    expect(await _pathExists(join(runDir, LOCK_FILENAME))).toBe(false);

    // Mid-operation abort right before link leaves pending plan intact.
    const midAbort = new AbortController();
    const abortDuringTempIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).includes(".decision-")) {
          return handle;
        }
        return _wrapFileHandle({
          handle,
          onSync: async () => {
            await handle.sync();
            midAbort.abort(new Error("Ctrl-C during decision"));
          },
        });
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: midAbort.signal,
        io: abortDuringTempIo,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    expect(await _pathExists(join(runDir, DECISION_FILENAME))).toBe(false);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );

    // Approve once and verify exact receipt fields.
    const approved = await decidePlan({
      scope: harness.scope,
      expected: pending,
      decision: "approved",
      digest,
      source: "flag",
      now: () => {
        return _FIXED_NOW;
      },
    });
    expect(approved.state).toBe("approved");
    expect(approved.receipt).toEqual({
      version: 1,
      runId: pending.runId,
      decision: "approved",
      draftSha256: digest,
      workspace: {
        cwd: pending.progress.tree.cwd,
        cwdIdentity: pending.progress.tree.cwdIdentity,
        sourceMode: "plain",
      },
      treeDigest: pending.progress.tree.digest,
      decidedAt: _FIXED_NOW,
      source: "flag",
    });

    // Replay attempts fail whether using old pending or approved expected.
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "declined",
        digest,
        source: "terminal",
      }),
    ).rejects.toThrow(/already|stale|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: approved,
        decision: "declined",
        digest,
        source: "terminal",
      }),
    ).rejects.toThrow(/already|pending|--magpie-plan/i);

    // Malformed, oversized, duplicate-key, or mismatched receipt never yields a receipt.
    const decisionPath = join(runDir, DECISION_FILENAME);
    const validReceiptBytes = await readFile(decisionPath);
    const malformedCases = [
      Buffer.from("not-json\n", "utf8"),
      Buffer.from(
        `{"version":1,"version":1,"runId":"${pending.runId}"}\n`,
        "utf8",
      ),
      Buffer.from(
        `${JSON.stringify({ ...approved.decision, draftSha256: "f".repeat(64) })}\n`,
        "utf8",
      ),
      Buffer.from(
        `${JSON.stringify({ ...approved.decision, reasoning: "leaked" })}\n`,
        "utf8",
      ),
      Buffer.alloc(MAX_DECISION_BYTES + 1, 0x20),
    ];
    for (const badBytes of malformedCases) {
      await writeFile(decisionPath, badBytes, { mode: 0o600 });
      await chmod(decisionPath, 0o600);
      await expect(
        readPlan({ scope: harness.scope, id: pending.runId }),
      ).rejects.toThrow();
    }
    await writeFile(decisionPath, validReceiptBytes, { mode: 0o600 });
    await chmod(decisionPath, 0o600);

    // Deleting draft.json while decision.json remains must never yield a receipt.
    await unlink(join(runDir, DRAFT_FILENAME));
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow();
  });

  it("preserves prior decisions as history on later drift with no current authorization and supports clean restart", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    // Approve across a fresh lookup scope (simulating restart).
    const resumedScope = await createPlanningScope({
      cwd: harness.cwd,
      home: harness.home,
      create: false,
    });
    const reopenedPending = await readPlan({
      scope: resumedScope,
      id: pending.runId,
    });
    const approved = await decidePlan({
      scope: resumedScope,
      expected: reopenedPending,
      decision: "approved",
      digest,
      source: "terminal",
      now: () => {
        return _FIXED_NOW;
      },
    });
    expect(approved.state).toBe("approved");
    expect(approved.receipt?.decision).toBe("approved");

    // Later workspace drift leaves the prior receipt readable as history,
    // while revalidation fails so there is no current authorization.
    await writeFile(harness.datePath, "return { ok: false }\n", "utf8");
    const historicalScope = await createPlanningScope({
      cwd: harness.cwd,
      home: harness.home,
      create: false,
    });
    const historical = await readPlan({
      scope: historicalScope,
      id: pending.runId,
    });
    expect(historical.state).toBe("approved");
    expect(historical.receipt).toEqual(approved.receipt);
    await expect(
      revalidatePlan({ scope: historicalScope, plan: historical }),
    ).rejects.toThrow(/drift|--magpie-plan/i);

    // Starting a brand-new run with a fresh ID succeeds on the updated tree
    // without disturbing the historical run.
    const restartScope = await createPlanningScope({
      cwd: harness.cwd,
      home: harness.home,
      create: true,
    });
    const freshPending = await _createPendingPlan({ scope: restartScope });
    expect(freshPending.runId).not.toBe(pending.runId);
    const freshApproved = await decidePlan({
      scope: restartScope,
      expected: freshPending,
      decision: "approved",
      digest: freshPending.draftSha256 ?? "",
      source: "flag",
    });
    expect(freshApproved.state).toBe("approved");
    expect(freshApproved.receipt?.runId).toBe(freshPending.runId);
    await expect(
      revalidatePlan({ scope: restartScope, plan: freshApproved }),
    ).resolves.toBeUndefined();

    // Historical run remains intact under its own ID.
    const stillHistorical = await readPlan({
      scope: restartScope,
      id: pending.runId,
    });
    expect(stillHistorical.receipt).toEqual(approved.receipt);
  });

  it("declines cleanly without yielding a receipt, rejects forbidden fields, mid-read parent swaps, and ineligible targets", async () => {
    const harness = await _createPlanHarness();

    // Lookup never creates plans/ when missing.
    const missingId = allocatePlanRunId();
    await expect(
      readPlan({ scope: harness.scope, id: missingId }),
    ).rejects.toThrow();
    expect(await _pathExists(join(harness.home, "plans"))).toBe(false);

    // Reject extra forbidden fields (rawRpc / reasoning / checkOutput / draftPin).
    const initial = await _createInitialProgress({ scope: harness.scope });
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          rawRpc: "forbidden",
        } as unknown as PlanProgressInput,
      }),
    ).rejects.toThrow();
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          draftPin: {
            identity: { dev: "1", ino: "2" },
            sha256: "a".repeat(64),
          },
        } as unknown as PlanProgressInput,
      }),
    ).rejects.toThrow();

    // Reject early forged decision.json on disk before draft publication.
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const earlyDecisionPath = join(
      harness.home,
      "plans",
      created.runId,
      DECISION_FILENAME,
    );
    await writeFile(earlyDecisionPath, '{"version":1}\n', { mode: 0o600 });
    await chmod(earlyDecisionPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/unexpected|unreferenced/i);
    await unlink(earlyDecisionPath);

    // Reject reusing an existing runId for a new run creation.
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: initial,
      }),
    ).rejects.toThrow(/already exists/i);

    // Clean decline produces no receipt, refuses replay, and stays historical on drift.
    const pending = await _createPendingPlan({ scope: harness.scope });
    const declined = await decidePlan({
      scope: harness.scope,
      expected: pending,
      decision: "declined",
      digest: pending.draftSha256 ?? "",
      source: "terminal",
      now: () => {
        return _FIXED_NOW;
      },
    });
    expect(declined.state).toBe("declined");
    expect(declined.decision?.decision).toBe("declined");
    expect(declined.receipt).toBeUndefined();
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: declined,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/already|--magpie-plan/i);

    // Mid-operation parent directory swap during readPlan fails closed.
    const runDir = join(harness.home, "plans", declined.runId);
    const backupDir = join(harness.root, "mid-swap-backup");
    let didSwap = false;
    const midReadSwapIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!didSwap && String(filePath).endsWith(PROGRESS_FILENAME)) {
          didSwap = true;
          await rename(runDir, backupDir);
          await mkdir(runDir, { mode: 0o700 });
          await copyFile(
            join(backupDir, PROGRESS_FILENAME),
            join(runDir, PROGRESS_FILENAME),
          );
          await chmod(join(runDir, PROGRESS_FILENAME), 0o600);
        }
        return handle;
      },
    };
    await expect(
      readPlan({ scope: harness.scope, id: declined.runId, io: midReadSwapIo }),
    ).rejects.toThrow(/identity|drifted/i);
    await rm(runDir, { recursive: true, force: true });
    await rename(backupDir, runDir);

    // Ineligible live plan target parent (file where directory expected) fails publishDraft.
    const targetHarness = await _createPlanHarness();
    const targetInitial = await _createInitialProgress({
      scope: targetHarness.scope,
      depth: "standard",
      declarations: _EMPTY_DECLARATIONS,
    });
    await writeFile(join(targetHarness.cwd, "test"), "not-a-dir\n", "utf8");
    const targetInitialAfterFile = await _createInitialProgress({
      scope: targetHarness.scope,
      depth: "standard",
      declarations: _EMPTY_DECLARATIONS,
    });
    expect(targetInitial.runId).not.toBe(targetInitialAfterFile.runId);
    const targetCreated = await saveProgress({
      scope: targetHarness.scope,
      progress: targetInitialAfterFile,
    });
    await expect(
      publishDraft({
        scope: targetHarness.scope,
        expected: targetCreated,
        draft: _makeDraftFixture({ useDeclaredCheck: false }),
      }),
    ).rejects.toThrow(/directory|target/i);
  });
});

/** Replaces `draft.json` with identical bytes at a fresh inode and updates `progress.json`. */
async function _swapDraftToIdenticalReplacementInode(
  options: Readonly<{
    root: string;
    runDir: string;
    pending: Readonly<SavedPlan>;
    tag: string;
  }>,
): Promise<void> {
  const draftPath = join(options.runDir, DRAFT_FILENAME);
  const progressPath = join(options.runDir, PROGRESS_FILENAME);
  const originalDraftBytes = await readFile(draftPath);
  const cloneDraftPath = join(options.root, `clone-draft-${options.tag}.json`);
  await writeFile(cloneDraftPath, originalDraftBytes, { mode: 0o600 });
  await chmod(cloneDraftPath, 0o600);
  await rename(cloneDraftPath, draftPath);
  const newDraftStats = await lstat(draftPath, { bigint: true });
  const updatedProgress = {
    ...options.pending.progress,
    draftPin: {
      identity: {
        dev: newDraftStats.dev.toString(10),
        ino: newDraftStats.ino.toString(10),
      },
      sha256: options.pending.draftSha256,
    },
  };
  const cloneProgressPath = join(
    options.root,
    `clone-progress-${options.tag}.json`,
  );
  await writeFile(cloneProgressPath, `${JSON.stringify(updatedProgress)}\n`, {
    mode: 0o600,
  });
  await chmod(cloneProgressPath, 0o600);
  await rename(cloneProgressPath, progressPath);
}

describe("spec review regressions: mid-window swaps, leftover locks, and symlink marker safety", () => {
  it("rejects mid-revalidation and post-link identical replacement draft+progress swaps in decidePlan", async () => {
    const harness = await _createPlanHarness();

    // 1. Pre-link swap during temp decision write (after revalidation, before link).
    const preLinkPending = await _createPendingPlan({ scope: harness.scope });
    const preLinkRunDir = join(harness.home, "plans", preLinkPending.runId);
    let didPreLinkSwap = false;
    const preLinkSwapIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!didPreLinkSwap && String(filePath).includes(".decision-")) {
          didPreLinkSwap = true;
          await _swapDraftToIdenticalReplacementInode({
            root: harness.root,
            runDir: preLinkRunDir,
            pending: preLinkPending,
            tag: "prelink",
          });
        }
        return handle;
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: preLinkPending,
        decision: "approved",
        digest: preLinkPending.draftSha256 ?? "",
        source: "flag",
        io: preLinkSwapIo,
      }),
    ).rejects.toThrow(/identity|mismatch/i);
    expect(await _pathExists(join(preLinkRunDir, DECISION_FILENAME))).toBe(
      false,
    );

    // 2. Post-link swap right before read-back verification fails closed and blocks run.
    const postLinkPending = await _createPendingPlan({ scope: harness.scope });
    const postLinkRunDir = join(harness.home, "plans", postLinkPending.runId);
    let didPostLinkSwap = false;
    const postLinkSwapIo: PlanStoreIo = {
      unlink: async (filePath) => {
        await unlink(filePath);
        if (!didPostLinkSwap && String(filePath).includes(".decision-")) {
          didPostLinkSwap = true;
          await _swapDraftToIdenticalReplacementInode({
            root: harness.root,
            runDir: postLinkRunDir,
            pending: postLinkPending,
            tag: "postlink",
          });
        }
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: postLinkPending,
        decision: "approved",
        digest: postLinkPending.draftSha256 ?? "",
        source: "flag",
        io: postLinkSwapIo,
      }),
    ).rejects.toThrow(/blocked|verification|identity/i);
    expect(
      await _pathExists(join(postLinkRunDir, BLOCKING_MARKER_FILENAME)),
    ).toBe(true);
    await expect(
      readPlan({ scope: harness.scope, id: postLinkPending.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });

  it("rejects an externally planted decision.json during publishDraft read-back", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: _EMPTY_DECLARATIONS,
    });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const runDir = join(harness.home, "plans", created.runId);
    let plantedDecision = false;
    const plantDecisionIo: PlanStoreIo = {
      rename: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (!plantedDecision && String(newPath).endsWith(PROGRESS_FILENAME)) {
          plantedDecision = true;
          const draftSha256 = await _hashFileBytes(
            join(runDir, DRAFT_FILENAME),
          );
          const planted = {
            version: 1,
            runId: created.runId,
            decision: "approved",
            draftSha256,
            workspace: {
              cwd: created.progress.tree.cwd,
              cwdIdentity: created.progress.tree.cwdIdentity,
              sourceMode: "plain",
            },
            treeDigest: created.progress.tree.digest,
            decidedAt: _FIXED_NOW,
            source: "flag",
          };
          const decisionPath = join(runDir, DECISION_FILENAME);
          await writeFile(decisionPath, `${JSON.stringify(planted)}\n`, {
            mode: 0o600,
          });
          await chmod(decisionPath, 0o600);
        }
      },
    };
    await expect(
      publishDraft({
        scope: harness.scope,
        expected: created,
        draft: _makeDraftFixture({ useDeclaredCheck: false }),
        io: plantDecisionIo,
      }),
    ).rejects.toThrow(/blocked|state|mismatch/i);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      true,
    );
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });

  it("fails closed in unlocked readPlan on leftover .lock or .tmp artifacts including failed-marker fallback", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const runDir = join(harness.home, "plans", pending.runId);

    // Post-publish dir sync fails AND blocking marker creation also fails,
    // leaving .lock on disk alongside the unsynced decision.json.
    const failedSyncAndMarkerIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const target = String(filePath);
        if (target.endsWith(BLOCKING_MARKER_FILENAME)) {
          throw new Error("Simulated EIO creating blocking marker");
        }
        const handle = await open(filePath, flags, mode);
        if (target !== runDir) {
          return handle;
        }
        return _wrapFileHandle({
          handle,
          onSync: async () => {
            throw new Error("Simulated dir fsync EIO");
          },
        });
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
        io: failedSyncAndMarkerIo,
      }),
    ).rejects.toThrow(/blocked|sync/i);
    expect(await _pathExists(join(runDir, DECISION_FILENAME))).toBe(true);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    expect(await _pathExists(join(runDir, LOCK_FILENAME))).toBe(true);

    // Unlocked readPlan and revalidatePlan MUST fail closed on leftover .lock.
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/lock|interrupted|--magpie-plan/i);
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).rejects.toThrow(/lock|interrupted|--magpie-plan/i);

    // On a clean approved run, any leftover .tmp or stale .lock fails readPlan closed.
    const cleanPending = await _createPendingPlan({ scope: harness.scope });
    const cleanApproved = await decidePlan({
      scope: harness.scope,
      expected: cleanPending,
      decision: "approved",
      digest: cleanPending.draftSha256 ?? "",
      source: "flag",
    });
    expect(cleanApproved.receipt?.decision).toBe("approved");
    const cleanRunDir = join(harness.home, "plans", cleanApproved.runId);
    const orphanTempPath = join(
      cleanRunDir,
      ".decision-0123456789abcdef0123456789abcdef.tmp",
    );
    await writeFile(orphanTempPath, "{}\n", { mode: 0o600 });
    await chmod(orphanTempPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: cleanApproved.runId }),
    ).rejects.toThrow(/interrupted|artifact|--magpie-plan/i);
    await unlink(orphanTempPath);
    expect(
      (await readPlan({ scope: harness.scope, id: cleanApproved.runId }))
        .receipt,
    ).toEqual(cleanApproved.receipt);
  });

  it("refuses to write .publication-blocked through a symlinked parent swap", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const runDir = join(harness.home, "plans", pending.runId);
    const movedRunDir = join(harness.root, "moved-real-run-dir");
    const externalTargetDir = join(harness.root, "external-symlink-target");
    await mkdir(externalTargetDir, { mode: 0o700 });

    let swappedToSymlink = false;
    const symlinkSwapIo: PlanStoreIo = {
      unlink: async (filePath) => {
        await unlink(filePath);
        if (!swappedToSymlink && String(filePath).includes(".decision-")) {
          swappedToSymlink = true;
          await rename(runDir, movedRunDir);
          await symlink(externalTargetDir, runDir);
        }
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
        io: symlinkSwapIo,
      }),
    ).rejects.toThrow(/blocked|directory|symlink/i);

    // Marker MUST NOT be written into the symlink target directory.
    expect(
      await _pathExists(join(externalTargetDir, BLOCKING_MARKER_FILENAME)),
    ).toBe(false);
    expect(await readdir(externalTargetDir)).toEqual([]);
  });

  it("blocks the run instead of leaving an unblocked receipt when .lock disappears right before lock release", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const runDir = join(harness.home, "plans", pending.runId);
    const lockPath = join(runDir, LOCK_FILENAME);
    let removedLockBeforeRelease = false;
    let sawDecisionReadBack = false;
    const vanishLockIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        if (String(filePath).endsWith(DECISION_FILENAME)) {
          sawDecisionReadBack = true;
        }
        return open(filePath, flags, mode);
      },
      lstat: (async (filePath, options) => {
        if (
          sawDecisionReadBack &&
          !removedLockBeforeRelease &&
          String(filePath) === lockPath
        ) {
          removedLockBeforeRelease = true;
          await unlink(lockPath);
        }
        return lstat(filePath, options);
      }) as typeof lstat,
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
        io: vanishLockIo,
      }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
    expect(removedLockBeforeRelease).toBe(true);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      true,
    );
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });

  it("rejects crossed-cwd saveProgress updates and publishDraft before touching .lock", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({ scope: harness.scope });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const allResolved = resolveAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B", Q2: "A" }),
    });
    const answered = await saveProgress({
      scope: harness.scope,
      expected: created,
      progress: { ...created.progress, resolutions: allResolved },
    });

    const otherFixture = await createCheckpointTempFixture();
    await _writeDatesFile(otherFixture.cwd);
    const crossedScope = await createPlanningScope({
      cwd: otherFixture.cwd,
      home: harness.home,
      create: false,
    });

    const openedPaths: string[] = [];
    const spyIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        openedPaths.push(String(filePath));
        return open(filePath, flags, mode);
      },
    };
    const partialAnswers = resolveAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B" }),
    });
    await expect(
      saveProgress({
        scope: crossedScope,
        expected: created,
        progress: { ...created.progress, resolutions: partialAnswers },
        io: spyIo,
      }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);
    await expect(
      publishDraft({
        scope: crossedScope,
        expected: answered,
        draft: _makeDraftFixture(),
        io: spyIo,
      }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);
    expect(openedPaths).toEqual([]);
  });

  it("rejects forged presentPaths on revalidation, __proto__ in omissions, duplicate keys in progress, and mid-scan blocking in revalidatePlan", async () => {
    const harness = await _createPlanHarness();
    const initial = await _createInitialProgress({ scope: harness.scope });

    // Forged empty presentPaths/pathListing alongside valid initialPaths+digest.
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          tree: {
            ...initial.tree,
            presentPaths: [],
            pathListing: {
              paths: [],
              omittedCount: 0,
              excludedCount: 0,
              totalCount: 0,
              byteLength: 0,
            },
          },
        },
      }),
    ).rejects.toThrow(/drift|--magpie-plan/i);

    // Own "__proto__" key in omissions rejected both in-memory and on disk.
    const protoOmissions = JSON.parse('{"__proto__":1}') as Record<
      string,
      number
    >;
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          tree: { ...initial.tree, omissions: protoOmissions },
        },
      }),
    ).rejects.toThrow(/omissions|forbidden|invalid/i);

    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const runDir = join(harness.home, "plans", created.runId);
    const progressPath = join(runDir, PROGRESS_FILENAME);
    const validProgressText = await readFile(progressPath, "utf8");

    const protoOnDiskText = validProgressText.replace(
      '"omissions":{}',
      '"omissions":{"__proto__":1}',
    );
    expect(protoOnDiskText).not.toBe(validProgressText);
    await writeFile(progressPath, protoOnDiskText, { mode: 0o600 });
    await chmod(progressPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/duplicate|forbidden|omissions/i);

    // Duplicate top-level key in progress.json rejected on readPlan.
    const duplicateKeyText = validProgressText.replace(
      '{"version":1,',
      '{"version":1,"version":1,',
    );
    await writeFile(progressPath, duplicateKeyText, { mode: 0o600 });
    await chmod(progressPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/duplicate|forbidden/i);

    await writeFile(progressPath, validProgressText, { mode: 0o600 });
    await chmod(progressPath, 0o600);

    // Mid-scan blocking marker placed after initial read is caught by revalidatePlan.
    const reloaded = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    let plantedAfterFirstRead = false;
    let progressLstatCount = 0;
    const midScanBlockIo: PlanStoreIo = {
      lstat: (async (filePath, options) => {
        const result = await lstat(filePath, options);
        if (String(filePath) === progressPath) {
          progressLstatCount += 1;
          if (!plantedAfterFirstRead && progressLstatCount === 3) {
            plantedAfterFirstRead = true;
            const markerPath = join(runDir, BLOCKING_MARKER_FILENAME);
            await writeFile(markerPath, '{"version":1}\n', { mode: 0o600 });
            await chmod(markerPath, 0o600);
          }
        }
        return result;
      }) as typeof lstat,
    };
    await expect(
      revalidatePlan({
        scope: harness.scope,
        plan: reloaded,
        io: midScanBlockIo,
      }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
    expect(plantedAfterFirstRead).toBe(true);
  });

  it("cancels cleanly right before the exclusive link commit point and reconciles post-commit interruption with --status guidance", async () => {
    const harness = await _createPlanHarness();
    const pending = await _createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";
    const runDir = join(harness.home, "plans", pending.runId);
    const decisionPath = join(runDir, DECISION_FILENAME);
    const lockPath = join(runDir, LOCK_FILENAME);

    // 1. Cancel during the final beforeLink check (`decision.json` lstat):
    // must abort before link, clean up temp file, and leave draft pending.
    const beforeLinkAbort = new AbortController();
    let beforeLinkCount = 0;
    let linkCallsBeforeCommit = 0;
    const abortAtDecisionAbsentCheckIo: PlanStoreIo = {
      lstat: (async (filePath, options) => {
        if (String(filePath) === decisionPath) {
          beforeLinkCount += 1;
          if (beforeLinkCount === 2) {
            beforeLinkAbort.abort(
              new Error("Ctrl-C during decision absence check"),
            );
          }
        }
        return lstat(filePath, options);
      }) as typeof lstat,
      link: async (existingPath, newPath) => {
        linkCallsBeforeCommit += 1;
        return link(existingPath, newPath);
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: beforeLinkAbort.signal,
        io: abortAtDecisionAbsentCheckIo,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    expect(linkCallsBeforeCommit).toBe(0);
    expect(await _pathExists(decisionPath)).toBe(false);
    expect(await _pathExists(lockPath)).toBe(false);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    expect((await readdir(runDir)).sort()).toEqual([
      DRAFT_FILENAME,
      PROGRESS_FILENAME,
    ]);

    // 2. Cancel during the LAST awaited validation before commit (`_assertHeldLockIntact`
    // lstat of `.lock` after `beforeLink`): must abort synchronously before link.
    const lockCheckAbort = new AbortController();
    let sawTempCreate = false;
    let sawDecisionAbsentAfterTemp = false;
    let abortedAtPreCommitLockCheck = false;
    let lockChecksAfterDecisionAbsent = 0;
    let linkCallsAtLockCheck = 0;
    const abortAtFinalLockValidationIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        if (String(filePath).includes(".decision-")) {
          sawTempCreate = true;
        }
        return open(filePath, flags, mode);
      },
      lstat: (async (filePath, options) => {
        const target = String(filePath);
        if (sawTempCreate && target === decisionPath) {
          sawDecisionAbsentAfterTemp = true;
        }
        if (sawDecisionAbsentAfterTemp && target === lockPath) {
          lockChecksAfterDecisionAbsent += 1;
          if (!abortedAtPreCommitLockCheck) {
            abortedAtPreCommitLockCheck = true;
            lockCheckAbort.abort(new Error("Ctrl-C during final lock check"));
          }
        }
        return lstat(filePath, options);
      }) as typeof lstat,
      link: async (existingPath, newPath) => {
        linkCallsAtLockCheck += 1;
        return link(existingPath, newPath);
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: lockCheckAbort.signal,
        io: abortAtFinalLockValidationIo,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    expect(abortedAtPreCommitLockCheck).toBe(true);
    expect(lockChecksAfterDecisionAbsent).toBe(2);
    expect(linkCallsAtLockCheck).toBe(0);
    expect(await _pathExists(decisionPath)).toBe(false);
    expect(await _pathExists(lockPath)).toBe(false);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    const stillPending = await readPlan({
      scope: harness.scope,
      id: pending.runId,
    });
    expect(stillPending.state).toBe("pending");

    // 3. Interrupt AFTER the exclusive link commit point: decision finishes
    // durably, lock releases cleanly, and decidePlan reconciles + directs to --status.
    const postCommitAbort = new AbortController();
    let linkSubmitted = false;
    const abortAfterCommitIo: PlanStoreIo = {
      link: async (existingPath, newPath) => {
        await link(existingPath, newPath);
        linkSubmitted = true;
        postCommitAbort.abort(new Error("Ctrl-C right after link"));
      },
    };
    let postCommitError: Error | undefined;
    try {
      await decidePlan({
        scope: harness.scope,
        expected: stillPending,
        decision: "approved",
        digest,
        source: "flag",
        signal: postCommitAbort.signal,
        now: () => {
          return _FIXED_NOW;
        },
        io: abortAfterCommitIo,
      });
    } catch (error: unknown) {
      postCommitError =
        error instanceof Error ? error : new Error(String(error));
    }
    expect(linkSubmitted).toBe(true);
    expect(postCommitError).toBeDefined();
    expect(postCommitError?.message).toContain("approval");
    expect(postCommitError?.message).toContain("durable");
    expect(postCommitError?.message).toContain(pending.runId);
    expect(postCommitError?.message).toContain(digest);
    expect(postCommitError?.message).toContain(
      `--resume ${pending.runId} --status`,
    );
    expect(await _pathExists(lockPath)).toBe(false);
    expect(await _pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    const reconciled = await readPlan({
      scope: harness.scope,
      id: pending.runId,
    });
    expect(reconciled.state).toBe("approved");
    expect(reconciled.receipt?.draftSha256).toBe(digest);

    // 4. Post-commit interruption for decline also reconciles and directs to --status.
    const declinePending = await _createPendingPlan({ scope: harness.scope });
    const declineDigest = declinePending.draftSha256 ?? "";
    const declineAbort = new AbortController();
    const abortAfterDeclineLinkIo: PlanStoreIo = {
      unlink: async (filePath) => {
        if (String(filePath).includes(".decision-")) {
          declineAbort.abort(new Error("Ctrl-C during temp unlink"));
        }
        return unlink(filePath);
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: declinePending,
        decision: "declined",
        digest: declineDigest,
        source: "terminal",
        signal: declineAbort.signal,
        io: abortAfterDeclineLinkIo,
      }),
    ).rejects.toThrow(
      new RegExp(
        `decline.*durable.*--resume ${declinePending.runId} --status`,
        "i",
      ),
    );
    const reconciledDecline = await readPlan({
      scope: harness.scope,
      id: declinePending.runId,
    });
    expect(reconciledDecline.state).toBe("declined");
    expect(reconciledDecline.receipt).toBeUndefined();
  });
});
