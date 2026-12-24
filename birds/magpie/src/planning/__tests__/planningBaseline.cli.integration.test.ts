import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { cleanupCheckpointTestFixtures } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { parseChecks } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { loadBaseline } from "../baseline/loadBaseline.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  baselineCliFixtures,
  expectIdenticalDirectoryBytes,
  extractRunId,
  makeLoggedCheckCommand,
  readHitCount,
  snapshotDirectoryBytes,
  writeDatesFile,
} from "./planningBaselineTestHelpers.ts";

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(baselineCliFixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

describe("Magpie planning historical baseline loader (real CLI)", () => {
  it("reads green-only and mixed green/red M5 runs as history without mutating source bytes or running checks", async () => {
    const fixture = await createTrackedFixture({
      tracked: baselineCliFixtures,
    });
    await writeDatesFile(fixture.project);
    const hitLog = join(fixture.root, "check-hits.log");
    const greenCommand = makeLoggedCheckCommand({
      hitLog,
      file: "src/date.ts",
      expectedLine: "return null",
      tag: "dates",
    });
    const failingCommand = makeLoggedCheckCommand({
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
    const firstRunId = extractRunId(firstRunDir);
    const firstBytesBefore = await snapshotDirectoryBytes({
      directory: firstRunDir,
    });
    const hitsAfterFirstRun = await readHitCount(hitLog);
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
    expect(await readHitCount(hitLog)).toBe(hitsAfterFirstRun);
    expectIdenticalDirectoryBytes({
      before: firstBytesBefore,
      after: await snapshotDirectoryBytes({ directory: firstRunDir }),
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
      runDirsAfterSecond.find((guardsDirectory) => {
        return guardsDirectory !== firstRunDir;
      }) ?? "";
    const secondRunId = extractRunId(secondRunDir);
    const secondBytesBefore = await snapshotDirectoryBytes({
      directory: secondRunDir,
    });
    const hitsAfterSecondRun = await readHitCount(hitLog);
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
    expect(await readHitCount(hitLog)).toBe(hitsAfterSecondRun);
    expect(await listGuardRunDirectories(fixture.birdHome)).toEqual(
      runDirsAfterSecond,
    );
    expectIdenticalDirectoryBytes({
      before: secondBytesBefore,
      after: await snapshotDirectoryBytes({ directory: secondRunDir }),
    });
  }, 90_000);

  it("rejects a later verified green completion on a different tree even when current bytes match completion", async () => {
    const fixture = await createTrackedFixture({
      tracked: baselineCliFixtures,
    });
    const statusPath = join(fixture.project, "status.txt");
    await writeFile(statusPath, "BEFORE\n", "utf8");
    const hitLog = join(fixture.root, "edit-check-hits.log");
    const checksRaw = JSON.stringify([
      {
        id: "status",
        command: makeLoggedCheckCommand({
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
    const sourceId = extractRunId(runDir);
    const bytesBefore = await snapshotDirectoryBytes({ directory: runDir });
    const hitsAfterRun = await readHitCount(hitLog);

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
    expect(await readHitCount(hitLog)).toBe(hitsAfterRun);
    expectIdenticalDirectoryBytes({
      before: bytesBefore,
      after: await snapshotDirectoryBytes({ directory: runDir }),
    });

    // Restoring attempt 0's exact tree yields attempt 0's exits, never [0, 0].
    await writeFile(statusPath, "BEFORE\n", "utf8");
    const baselineHistory = await loadBaseline({ scope, selection, sourceId });
    expect(
      baselineHistory?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([1, 0]);
    expect(await readHitCount(hitLog)).toBe(hitsAfterRun);
  }, 60_000);
});
