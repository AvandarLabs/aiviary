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
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertRedToGreenLedgerAndFiles,
  makeRedToGreenChatSteps,
} from "../../guards/__tests__/cliEvidenceHelpers.ts";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createTrackedFixture,
  listGuardRunDirectories,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
  trackChmodRestore,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../guards/checkpoint/capture.ts";
import { parseChecks } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { openLedger } from "../../guards/evidence/ledger/ledgerHelpers.ts";
import { makeExpectedRunRecordFromRun } from "../../guards/evidence/ledger/ledgerReadHelpers.ts";
import {
  LEDGER_RECORD_VERSION,
  encodeLedgerRecordLine,
  type CheckResult,
  type EndRecord,
  type LedgerRecord,
  type ResultRecord,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import { createWorkspace } from "../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { loadBaseline } from "../baseline/loadBaseline.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";

const cliFixtures: CliFixture[] = [];

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(cliFixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

/** Extracts the hex run ID from a `.../guards/run-<id>` path. */
function _extractRunId(runDir: string): string {
  const dirName = basename(runDir);
  if (!dirName.startsWith("run-")) {
    throw new Error(`Unexpected guard run directory name: ${dirName}`);
  }
  return dirName.slice("run-".length);
}

/** Captures every file path and raw byte contents inside `directory` recursively. */
async function _snapshotDirectoryBytes(
  directory: string,
  prefix = "",
): Promise<Map<string, Buffer>> {
  const entries = (await readdir(directory, { withFileTypes: true })).sort(
    (left, right) => {
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    },
  );
  const snapshot = new Map<string, Buffer>();
  await entries.reduce<Promise<void>>((previous, entry) => {
    return previous.then(async () => {
      const fullPath = join(directory, entry.name);
      const relativePath =
        prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        const nested = await _snapshotDirectoryBytes(fullPath, relativePath);
        nested.forEach((bytes, nestedKey) => {
          snapshot.set(nestedKey, bytes);
        });
        return;
      }
      if (entry.isFile()) {
        snapshot.set(relativePath, await readFile(fullPath));
      }
    });
  }, Promise.resolve());
  return snapshot;
}

/** Asserts two directory byte snapshots are identical in keys and content. */
function _expectIdenticalDirectoryBytes(
  options: Readonly<{
    before: ReadonlyMap<string, Buffer>;
    after: ReadonlyMap<string, Buffer>;
  }>,
): void {
  expect(Array.from(options.after.keys())).toEqual(
    Array.from(options.before.keys()),
  );
  options.before.forEach((expectedBytes, relativePath) => {
    const actualBytes = options.after.get(relativePath);
    expect(actualBytes?.equals(expectedBytes), relativePath).toBe(true);
  });
}

/** Counts newline-delimited check invocation hits recorded outside the project. */
async function _readHitCount(logPath: string): Promise<number> {
  const content = await readFile(logPath, "utf8").catch(() => {
    return "";
  });
  return content.split("\n").filter((line) => {
    return line.length > 0;
  }).length;
}

/** Writes the shared dates fixture file (`src/date.ts` line 1 `return null`). */
async function _writeDatesFile(projectDir: string): Promise<string> {
  const srcDir = join(projectDir, "src");
  await mkdir(srcDir, { recursive: true });
  const datePath = join(srcDir, "date.ts");
  await writeFile(datePath, "return null\n", "utf8");
  return datePath;
}

/** Encodes a list of ledger records into raw JSONL bytes. */
function _encodeRecords(records: readonly LedgerRecord[]): Buffer {
  return Buffer.concat(
    records.map((record) => {
      return encodeLedgerRecordLine(record);
    }),
  );
}

/** Converts a `CheckResult` into a version-1 `ResultRecord`. */
function _toResultRecord(result: Readonly<CheckResult>): ResultRecord {
  return {
    version: LEDGER_RECORD_VERSION,
    type: "result",
    ...result,
  };
}

/** Builds a valid `unverified` terminal End record for attempt 0. */
function _makeUnverifiedBaselineEnd(
  reason = "Stopped after baseline before completion.",
): EndRecord {
  return {
    version: LEDGER_RECORD_VERSION,
    type: "end",
    verdict: "unverified",
    reason,
    finalAttempt: 0,
    repairs: 0,
    finalDigest: "unknown",
    endedAt: RUN_ENDED_AT,
  };
}

/** Creates a disposable plain checkpoint fixture with `src/date.ts` and scope. */
async function _createBaselineHarness() {
  const fixture = await createCheckpointTempFixture();
  const datePath = await _writeDatesFile(fixture.cwd);
  const workspace = await createWorkspace({
    cwd: fixture.cwd,
    packageDir: fixture.packageDir,
  });
  const checkpoint = await capture(workspace);
  const scope = await createPlanningScope({
    cwd: fixture.cwd,
    home: fixture.birdHome,
    create: false,
  });
  return { fixture, datePath, workspace, checkpoint, scope };
}

/** Writes a private 0600 retained spill file and returns its `CheckResult` ref. */
async function _createRetainedSpillFile(
  options: Readonly<{
    runDirectory: string;
    name?: string;
    content: string;
  }>,
): Promise<{
  spillPath: string;
  spillsDir: string;
  spill: Extract<CheckResult["spill"], { status: "retained" }>;
}> {
  const spillsDir = join(options.runDirectory, "spills");
  await mkdir(spillsDir, { mode: 0o700, recursive: true });
  await chmod(spillsDir, 0o700);
  const filename = options.name ?? "bash-0123456789abcdef0123456789abcdef.log";
  const relativePath = `spills/${filename}`;
  const spillPath = join(options.runDirectory, relativePath);
  const rawBytes = Buffer.from(options.content, "utf8");
  await writeFile(spillPath, rawBytes, { mode: 0o600 });
  await chmod(spillPath, 0o600);
  const stats = await lstat(spillPath, { bigint: true });
  return {
    spillPath,
    spillsDir,
    spill: {
      status: "retained",
      path: relativePath,
      identity: {
        dev: stats.dev.toString(10),
        ino: stats.ino.toString(10),
      },
      byteLength: rawBytes.byteLength,
      sha256: createHash("sha256").update(rawBytes).digest("hex"),
    },
  };
}

/** Replaces `filePath` atomically with identical bytes at a fresh inode. */
async function _replaceWithSameBytesNewInode(filePath: string): Promise<void> {
  const copyPath = `${filePath}.copy`;
  await copyFile(filePath, copyPath);
  await chmod(copyPath, 0o600);
  await rename(copyPath, filePath);
}

/** Builds an M4-safe node check command that logs hits outside the project. */
function _makeLoggedCheckCommand(
  options: Readonly<{
    hitLog: string;
    file: string;
    expectedLine: string;
    tag: string;
  }>,
): string {
  const script = [
    'const fs=require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(options.hitLog)}, ${JSON.stringify(`${options.tag}\n`)});`,
    `const text=fs.readFileSync(${JSON.stringify(options.file)}, "utf8").trim();`,
    `process.exit(text === ${JSON.stringify(options.expectedLine)} ? 0 : 1);`,
  ].join(" ");
  return `node -e '${script}'`;
}

describe("Magpie planning historical baseline loader (real CLI)", () => {
  it("reads green-only and mixed green/red M5 runs as history without mutating source bytes or running checks", async () => {
    const fixture = await createTrackedFixture({ tracked: cliFixtures });
    await _writeDatesFile(fixture.project);
    const hitLog = join(fixture.root, "check-hits.log");
    const greenCommand = _makeLoggedCheckCommand({
      hitLog,
      file: "src/date.ts",
      expectedLine: "return null",
      tag: "dates",
    });
    const failingCommand = _makeLoggedCheckCommand({
      hitLog,
      file: "src/date.ts",
      expectedLine: "return undefined",
      tag: "strict",
    });

    const greenOnlyRaw = JSON.stringify([
      { id: "dates", command: greenCommand },
    ]);
    const greenRun = await fixture.runCli({
      args: ["--no-session", "-p", "OK", `--magpie-checks=${greenOnlyRaw}`],
      timeoutMs: 30_000,
      handlers: {
        chat: createScriptedChatHandler([createTextReplyStep("OK")]),
      },
    });
    expect(greenRun.timedOut).toBe(false);
    expect(greenRun.code, greenRun.stderr).toBe(0);

    const runDirsAfterFirst = await listGuardRunDirectories(fixture.birdHome);
    expect(runDirsAfterFirst).toHaveLength(1);
    const firstRunDir = runDirsAfterFirst[0] ?? "";
    const firstRunId = _extractRunId(firstRunDir);
    const firstBytesBefore = await _snapshotDirectoryBytes(firstRunDir);
    const hitsAfterFirstRun = await _readHitCount(hitLog);
    expect(hitsAfterFirstRun).toBeGreaterThanOrEqual(2);

    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: false,
    });
    const greenSelection = parseChecks(greenOnlyRaw);
    const greenHistory = await loadBaseline({
      scope,
      selection: greenSelection,
      sourceId: firstRunId,
    });
    expect(greenHistory).toBeDefined();
    expect(greenHistory?.sourceId).toBe(firstRunId);
    expect(
      greenHistory?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0]);
    expect(
      greenHistory?.rows.map((row) => {
        return row.id;
      }),
    ).toEqual(["dates"]);
    expect(Object.keys(greenHistory ?? {}).sort()).toEqual([
      "artifacts",
      "endedAt",
      "rows",
      "sourceId",
      "startedAt",
      "treeDigest",
    ]);
    expect(Object.keys(greenHistory?.rows[0] ?? {}).sort()).toEqual([
      "exitCode",
      "id",
      "recordedAt",
    ]);

    const greenRevalidated = await loadBaseline({
      scope,
      selection: greenSelection,
      sourceId: firstRunId,
      expected: greenHistory,
    });
    expect(greenRevalidated).toEqual(greenHistory);
    expect(await _readHitCount(hitLog)).toBe(hitsAfterFirstRun);
    _expectIdenticalDirectoryBytes({
      before: firstBytesBefore,
      after: await _snapshotDirectoryBytes(firstRunDir),
    });

    const mixedRaw = JSON.stringify([
      { id: "dates", command: greenCommand },
      { id: "strict", command: failingCommand },
    ]);
    const mixedRun = await fixture.runCli({
      args: ["--no-session", "-p", "OK", `--magpie-checks=${mixedRaw}`],
      timeoutMs: 45_000,
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("OK_1"),
          createTextReplyStep("OK_2"),
          createTextReplyStep("OK_3"),
        ]),
      },
    });
    expect(mixedRun.timedOut).toBe(false);
    expect(mixedRun.code, mixedRun.stderr).toBe(1);
    expect(mixedRun.chatRequests).toHaveLength(3);

    const runDirsAfterSecond = await listGuardRunDirectories(fixture.birdHome);
    expect(runDirsAfterSecond).toHaveLength(2);
    const secondRunDir =
      runDirsAfterSecond.find((dir) => {
        return dir !== firstRunDir;
      }) ?? "";
    const secondRunId = _extractRunId(secondRunDir);
    const secondBytesBefore = await _snapshotDirectoryBytes(secondRunDir);
    const hitsAfterSecondRun = await _readHitCount(hitLog);
    expect(hitsAfterSecondRun).toBeGreaterThan(hitsAfterFirstRun);

    const mixedSelection = parseChecks(mixedRaw);
    const history = await loadBaseline({
      scope,
      selection: mixedSelection,
      sourceId: secondRunId,
    });
    expect(history).toBeDefined();
    expect(history?.sourceId).toBe(secondRunId);
    expect(
      history?.rows.map((row) => {
        return row.id;
      }),
    ).toEqual(["dates", "strict"]);
    expect(
      history?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0, 1]);

    const mixedRevalidated = await loadBaseline({
      scope,
      selection: mixedSelection,
      sourceId: secondRunId,
      expected: history,
    });
    expect(mixedRevalidated).toEqual(history);
    expect(await _readHitCount(hitLog)).toBe(hitsAfterSecondRun);
    expect(await listGuardRunDirectories(fixture.birdHome)).toEqual(
      runDirsAfterSecond,
    );
    _expectIdenticalDirectoryBytes({
      before: secondBytesBefore,
      after: await _snapshotDirectoryBytes(secondRunDir),
    });
  }, 90_000);

  it("rejects a later verified green completion on a different tree even when current bytes match completion", async () => {
    const fixture = await createTrackedFixture({ tracked: cliFixtures });
    const statusPath = join(fixture.project, "status.txt");
    await writeFile(statusPath, "BEFORE\n", "utf8");
    const hitLog = join(fixture.root, "edit-check-hits.log");
    const checksRaw = JSON.stringify([
      {
        id: "status",
        command: _makeLoggedCheckCommand({
          hitLog,
          file: "status.txt",
          expectedLine: "AFTER",
          tag: "status",
        }),
      },
      {
        id: "nonempty",
        command: `node -e 'const fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(hitLog)}, "nonempty\\n"); process.exit(fs.statSync("status.txt").size > 0 ? 0 : 1);'`,
      },
    ]);
    const result = await fixture.runCli({
      args: [
        "--mode",
        "json",
        "--print",
        "--no-session",
        `--magpie-checks=${checksRaw}`,
      ],
      input: "Update status.txt from BEFORE to AFTER.\n",
      timeoutMs: 30_000,
      handlers: {
        chat: makeRedToGreenChatSteps({
          birdHome: fixture.birdHome,
          onBaselineRows: () => {
            return undefined;
          },
        }),
      },
    });
    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    await assertRedToGreenLedgerAndFiles({ fixture, result });

    const runDirs = await listGuardRunDirectories(fixture.birdHome);
    expect(runDirs).toHaveLength(1);
    const runDir = runDirs[0] ?? "";
    const sourceId = _extractRunId(runDir);
    const bytesBefore = await _snapshotDirectoryBytes(runDir);
    const hitsAfterRun = await _readHitCount(hitLog);

    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: false,
    });
    const selection = parseChecks(checksRaw);

    // Current bytes match the verified completion ("AFTER\n"), not attempt 0.
    expect(await readFile(statusPath, "utf8")).toBe("AFTER\n");
    await expect(loadBaseline({ scope, selection, sourceId })).rejects.toThrow(
      /attempt 0|baseline|tree|digest/i,
    );
    expect(await _readHitCount(hitLog)).toBe(hitsAfterRun);
    _expectIdenticalDirectoryBytes({
      before: bytesBefore,
      after: await _snapshotDirectoryBytes(runDir),
    });

    // Restoring attempt 0's exact tree yields attempt 0's exits, never [0, 0].
    await writeFile(statusPath, "BEFORE\n", "utf8");
    const baselineHistory = await loadBaseline({ scope, selection, sourceId });
    expect(
      baselineHistory?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([1, 0]);
    expect(await _readHitCount(hitLog)).toBe(hitsAfterRun);
  }, 60_000);
});

describe("Magpie planning historical baseline validation and tampering", () => {
  it("returns undefined with no sourceId without selecting latest, and rejects expected without sourceId", async () => {
    const { workspace, checkpoint, scope } = await _createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    expect(
      await loadBaseline({ scope, selection: { kind: "omitted" } }),
    ).toBeUndefined();
    expect(await loadBaseline({ scope, selection })).toBeUndefined();

    const loaded = await loadBaseline({
      scope,
      selection,
      sourceId: checkpoint.tree.runId,
    });
    expect(
      loaded?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0]);

    await expect(
      loadBaseline({ scope, selection, expected: loaded }),
    ).rejects.toThrow(/sourceId/i);
  });

  it("rejects omitted or partial baseline rows and missing End records", async () => {
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
      { id: "lint", command: "pnpm lint" },
    ]);

    const omittedHarness = await _createBaselineHarness();
    const omittedRun = makeExpectedRunRecordFromRun({
      selection,
      workspace: omittedHarness.workspace,
      checkpoint: omittedHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await writeCraftedLedger({
      selection,
      workspace: omittedHarness.workspace,
      checkpoint: omittedHarness.checkpoint,
      content: _encodeRecords([omittedRun, _makeUnverifiedBaselineEnd()]),
    });
    await expect(
      loadBaseline({
        scope: omittedHarness.scope,
        selection,
        sourceId: omittedHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/missing|baseline/i);

    const partialHarness = await _createBaselineHarness();
    const partialDigest = await partialHarness.checkpoint.tree.scan(
      selection.declarationDigest,
    );
    const partialRun = makeExpectedRunRecordFromRun({
      selection,
      workspace: partialHarness.workspace,
      checkpoint: partialHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await writeCraftedLedger({
      selection,
      workspace: partialHarness.workspace,
      checkpoint: partialHarness.checkpoint,
      content: _encodeRecords([
        partialRun,
        _toResultRecord(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest: partialDigest,
            exitCode: 0,
          }),
        ),
        _makeUnverifiedBaselineEnd(),
      ]),
    });
    await expect(
      loadBaseline({
        scope: partialHarness.scope,
        selection,
        sourceId: partialHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/missing|baseline/i);

    const noEndHarness = await _createBaselineHarness();
    const noEndDigest = await noEndHarness.checkpoint.tree.scan(
      selection.declarationDigest,
    );
    const noEndRun = makeExpectedRunRecordFromRun({
      selection,
      workspace: noEndHarness.workspace,
      checkpoint: noEndHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await writeCraftedLedger({
      selection,
      workspace: noEndHarness.workspace,
      checkpoint: noEndHarness.checkpoint,
      content: _encodeRecords([
        noEndRun,
        _toResultRecord(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest: noEndDigest,
            exitCode: 0,
          }),
        ),
        _toResultRecord(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest: noEndDigest,
            exitCode: 0,
          }),
        ),
      ]),
    });
    await expect(
      loadBaseline({
        scope: noEndHarness.scope,
        selection,
        sourceId: noEndHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/End/i);
  });

  it("rejects unstable, unknown, non-ordinary, or lost-spill baseline rows even with unverified End", async () => {
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
      { id: "lint", command: "pnpm lint" },
    ]);
    const otherDigest = "a".repeat(64);

    const buildAndLoad = async (
      makeRows: (digest: string) => CheckResult[],
    ) => {
      const harness = await _createBaselineHarness();
      const digest = await harness.checkpoint.tree.scan(
        selection.declarationDigest,
      );
      const runRecord = makeExpectedRunRecordFromRun({
        selection,
        workspace: harness.workspace,
        checkpoint: harness.checkpoint,
        startedAt: RUN_STARTED_AT,
      });
      await writeCraftedLedger({
        selection,
        workspace: harness.workspace,
        checkpoint: harness.checkpoint,
        content: _encodeRecords([
          runRecord,
          ...makeRows(digest).map(_toResultRecord),
          _makeUnverifiedBaselineEnd(),
        ]),
      });
      return loadBaseline({
        scope: harness.scope,
        selection,
        sourceId: harness.checkpoint.tree.runId,
      });
    };

    // Within-check drift on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            afterDigest: otherDigest,
            exitCode: 0,
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest,
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/unstable|incomplete/i);

    // Between-check drift on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            exitCode: 0,
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest: otherDigest,
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/unstable|incomplete/i);

    // Unknown digest on attempt 0.
    await expect(
      buildAndLoad(() => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest: "unknown",
            exitCode: 0,
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest: "unknown",
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/known tree digest/i);

    // Non-ordinary failureKind on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            exitCode: 0,
          }),
          {
            phase: "baseline",
            attempt: 0,
            id: "lint",
            recordedAt: RUN_STARTED_AT,
            durationMs: 100,
            beforeDigest: digest,
            afterDigest: digest,
            failureKind: "timeout",
            tail: "",
            truncated: false,
            spill: { status: "none" },
          },
        ];
      }),
    ).rejects.toThrow(/unstable|incomplete/i);

    // Lost spill on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            exitCode: 0,
            spill: { status: "lost" },
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest,
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/spill|unstable|incomplete/i);
  });

  it("verifies retained spills and rejects damaged, replaced, loose-mode, or deleted spills", async () => {
    const { workspace, checkpoint, scope } = await _createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const { spillPath, spillsDir, spill } = await _createRetainedSpillFile({
      runDirectory: checkpoint.directory,
      content: "original check failure log\n",
    });
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest,
        exitCode: 1,
        tail: "original check failure log",
        truncated: true,
        spill,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline finished.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const baseline = await loadBaseline({
      scope,
      selection,
      sourceId: checkpoint.tree.runId,
    });
    expect(
      baseline?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([1]);

    // Loose permissions on spill file and spills directory.
    await chmod(spillPath, 0o644);
    trackChmodRestore({ targetPath: spillPath, mode: 0o600 });
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/0600|permissions/i);
    await chmod(spillPath, 0o600);

    await chmod(spillsDir, 0o755);
    trackChmodRestore({ targetPath: spillsDir, mode: 0o700 });
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/0700|permissions/i);
    await chmod(spillsDir, 0o700);

    // Same-length in-place mutation of spill content.
    const handle = await open(spillPath, "r+");
    try {
      const tampered = Buffer.from("TAMPERED check failure log\n", "utf8");
      await handle.write(tampered, 0, tampered.byteLength, 0);
    } finally {
      await handle.close();
    }
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/SHA-256|digest/i);

    // Restore original bytes at a new inode -> inode mismatch fails.
    await writeFile(spillPath, "original check failure log\n", { mode: 0o600 });
    await _replaceWithSameBytesNewInode(spillPath);
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/identity/i);

    // Missing spill file fails.
    await unlink(spillPath);
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
      }),
    ).rejects.toThrow();
  });

  it("rejects reordered declarations, changed commands, omitted checks, invalid IDs, and wrong cwd", async () => {
    const { fixture, workspace, checkpoint, scope } =
      await _createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
      { id: "lint", command: "pnpm lint" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "lint",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline recorded.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const sourceId = checkpoint.tree.runId;
    const valid = await loadBaseline({ scope, selection, sourceId });
    expect(
      valid?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0, 0]);

    // Reordered declarations.
    const reordered = declareChecks([
      { id: "lint", command: "pnpm lint" },
      { id: "dates", command: "pnpm test dates" },
    ]);
    await expect(
      loadBaseline({ scope, selection: reordered, sourceId }),
    ).rejects.toThrow();

    // Changed command bytes (trailing space).
    const changedCommand = declareChecks([
      { id: "dates", command: "pnpm test dates " },
      { id: "lint", command: "pnpm lint" },
    ]);
    await expect(
      loadBaseline({ scope, selection: changedCommand, sourceId }),
    ).rejects.toThrow();

    // Omitted and invalid selections with explicit sourceId.
    await expect(
      loadBaseline({ scope, selection: { kind: "omitted" }, sourceId }),
    ).rejects.toThrow(/declared/i);
    await expect(
      loadBaseline({
        scope,
        selection: { kind: "invalid", reason: "bad", fix: "fix" },
        sourceId,
      }),
    ).rejects.toThrow(/declared/i);

    // Invalid sourceId syntax (short, long, uppercase, traversal, prefix, empty).
    const invalidIds = [
      "",
      "0123456789abcde",
      "a".repeat(65),
      "0123456789ABCDEF",
      `../run-${sourceId}`,
      `run-${sourceId}`,
      "0".repeat(32),
    ];
    await invalidIds.reduce<Promise<void>>((previous, badId) => {
      return previous.then(async () => {
        await expect(
          loadBaseline({ scope, selection, sourceId: badId }),
        ).rejects.toThrow();
      });
    }, Promise.resolve());

    // Copying a valid run directory under another run-<id> fails runId checks.
    const forgedId = "f".repeat(32);
    const forgedRunDir = join(fixture.birdHome, "guards", `run-${forgedId}`);
    await mkdir(forgedRunDir, { mode: 0o700 });
    await chmod(forgedRunDir, 0o700);
    await copyFile(
      join(checkpoint.directory, "manifest.json"),
      join(forgedRunDir, "manifest.json"),
    );
    await chmod(join(forgedRunDir, "manifest.json"), 0o600);
    await copyFile(
      join(checkpoint.directory, "ledger.jsonl"),
      join(forgedRunDir, "ledger.jsonl"),
    );
    await chmod(join(forgedRunDir, "ledger.jsonl"), 0o600);
    await expect(
      loadBaseline({ scope, selection, sourceId: forgedId }),
    ).rejects.toThrow();

    // Wrong cwd with identical working files and same birdHome.
    const otherCwd = join(fixture.root, "other-workspace");
    await mkdir(otherCwd, { recursive: true });
    await _writeDatesFile(otherCwd);
    const otherScope = await createPlanningScope({
      cwd: otherCwd,
      home: fixture.birdHome,
      create: false,
    });
    await expect(
      loadBaseline({ scope: otherScope, selection, sourceId }),
    ).rejects.toThrow(/cwd|scope/i);
  });

  it("rejects same-byte replacement, in-place ledger edits, directory swaps, links, and tampered pins after pinning", async () => {
    const { workspace, checkpoint, scope } = await _createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest,
        exitCode: 1,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const sourceId = checkpoint.tree.runId;
    const pinned = await loadBaseline({ scope, selection, sourceId });
    expect(pinned).toBeDefined();
    if (pinned === undefined) {
      throw new Error("Expected pinned baseline.");
    }

    const firstRow = pinned.rows[0];
    if (firstRow === undefined) {
      throw new Error("Expected pinned baseline row.");
    }

    // Tampered expected pin fields fail even when files on disk are intact.
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId,
        expected: {
          ...pinned,
          rows: [{ ...firstRow, exitCode: 0 }],
        },
      }),
    ).rejects.toThrow(/pin|row|exit/i);
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId,
        expected: { ...pinned, treeDigest: "b".repeat(64) },
      }),
    ).rejects.toThrow(/pin|tree|digest/i);

    // Extra hard link on ledger.jsonl fails single-link check.
    const hardLinkPath = join(checkpoint.directory, "ledger-hardlink.jsonl");
    await link(ledger.path, hardLinkPath);
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/hard link/i);
    await unlink(hardLinkPath);

    // Same-inode in-place edit changing end reason fails pinned SHA-256.
    const originalLedgerBytes = await readFile(ledger.path);
    const mutatedLedgerBytes = Buffer.from(
      originalLedgerBytes
        .toString("utf8")
        .replace("Baseline complete.", "Baseline altered.."),
      "utf8",
    );
    const writeHandle = await open(ledger.path, "r+");
    try {
      await writeHandle.write(
        mutatedLedgerBytes,
        0,
        mutatedLedgerBytes.byteLength,
        0,
      );
    } finally {
      await writeHandle.close();
    }
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/SHA-256|hash|digest/i);
    const restoreHandle = await open(ledger.path, "r+");
    try {
      await restoreHandle.write(
        originalLedgerBytes,
        0,
        originalLedgerBytes.byteLength,
        0,
      );
    } finally {
      await restoreHandle.close();
    }
    expect(
      await loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).toEqual(pinned);

    // Same-byte replacement of ledger.jsonl at a new inode fails revalidation.
    await _replaceWithSameBytesNewInode(ledger.path);
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/identity/i);

    // Fresh pin on the new ledger inode, then test run directory swap.
    const repinned = await loadBaseline({ scope, selection, sourceId });
    expect(repinned).toBeDefined();
    const backupRunDir = `${checkpoint.directory}.old`;
    await rename(checkpoint.directory, backupRunDir);
    await mkdir(checkpoint.directory, { mode: 0o700 });
    await chmod(checkpoint.directory, 0o700);
    await rename(
      join(backupRunDir, "manifest.json"),
      join(checkpoint.directory, "manifest.json"),
    );
    await rename(
      join(backupRunDir, "ledger.jsonl"),
      join(checkpoint.directory, "ledger.jsonl"),
    );
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: repinned }),
    ).rejects.toThrow(/identity|directory/i);

    // Same-byte replacement of manifest.json fails both pinned and fresh loads.
    const manifestPath = join(checkpoint.directory, "manifest.json");
    await _replaceWithSameBytesNewInode(manifestPath);
    await expect(
      loadBaseline({ scope, selection, sourceId }),
    ).rejects.toThrow();

    // Symlinked run directory fails private real directory validation.
    await rm(checkpoint.directory, { recursive: true, force: true });
    await symlink(backupRunDir, checkpoint.directory);
    await expect(loadBaseline({ scope, selection, sourceId })).rejects.toThrow(
      /real directory|symlink/i,
    );
  });

  it("detects same-size edit, chmod drift, and ignored-after-pin changes in a Git repo", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const datePath = await _writeDatesFile(fixture.cwd);
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add date file"],
    });
    const untrackedPath = join(fixture.cwd, "untracked.txt");
    await writeFile(untrackedPath, "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Git baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: fixture.birdHome,
      create: false,
    });
    const sourceId = checkpoint.tree.runId;
    const pinned = await loadBaseline({ scope, selection, sourceId });
    expect(
      pinned?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0]);

    // Same-size edit ("return null\n" -> "return zero\n").
    await writeFile(datePath, "return zero\n", "utf8");
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/tree|attempt 0|baseline/i);
    await writeFile(datePath, "return null\n", "utf8");

    // Mode change (chmod 0755).
    await chmod(datePath, 0o755);
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/tree|attempt 0|baseline/i);
    await chmod(datePath, 0o644);
    expect(
      await loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).toEqual(pinned);

    // Newly ignored baseline untracked file still fails via manifest retention.
    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "untracked.txt\n",
      "utf8",
    );
    await writeFile(untrackedPath, "v2\n", "utf8");
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/tree|attempt 0|baseline/i);

    // Git/plain sourceMode mismatch rejects a plain baseline under a Git scope.
    const plainHarness = await _createBaselineHarness();
    const plainDigest = await plainHarness.checkpoint.tree.scan(
      selection.declarationDigest,
    );
    const plainLedger = await openLedger({
      selection,
      workspace: plainHarness.workspace,
      checkpoint: plainHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await plainLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest: plainDigest,
        exitCode: 0,
      }),
    );
    await plainLedger.finish({
      verdict: "unverified",
      reason: "Plain baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });
    await initCheckpointGitRepo(plainHarness.fixture.cwd);
    const gitScopeForPlain = await createPlanningScope({
      cwd: plainHarness.fixture.cwd,
      home: plainHarness.fixture.birdHome,
      create: false,
    });
    await expect(
      loadBaseline({
        scope: gitScopeForPlain,
        selection,
        sourceId: plainHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/scope|mode/i);
  });
});
