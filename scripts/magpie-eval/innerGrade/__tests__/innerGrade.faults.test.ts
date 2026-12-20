import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GRADE_SCHEMA } from "../../evidence/schemas.ts";
import {
  DEFAULT_GRADING_CEILING_MS,
  formatCheckerResult,
  gradeFixture,
  snapshotFixture,
} from "../innerGrade.ts";
import type { GradeContainerRunner } from "../innerGrade.ts";
import {
  createDirSnapshotDriver,
  createTestContainerRunner,
  REPO_ROOT,
  stageMutableTree,
} from "./testHelpers.ts";

async function _prepareHangingSnapshot(tempRoot: string): Promise<string> {
  const id = "csv-quoted-fields" as const;
  const hangContainer = join(tempRoot, "ctr-hang");
  const hangRun = join(tempRoot, "run-hang");
  await mkdir(hangRun, { mode: 0o700 });
  await stageMutableTree(id, hangContainer);
  await writeFile(
    join(hangContainer, "src", "csv.js"),
    "export function parseRecord() { while (true) {} }\n",
    { mode: 0o644 },
  );
  await chmod(join(hangContainer, "src", "csv.js"), 0o644);
  const map = new Map([["ctr-hang", hangContainer]]);
  await snapshotFixture({
    id,
    containerId: "ctr-hang",
    runDir: hangRun,
    driver: createDirSnapshotDriver(map),
    repoRoot: REPO_ROOT,
  });
  return hangRun;
}

describe("innerGrade fault classification", () => {
  it("treats hanging submission timeout as a measured task loss", async () => {
    expect(DEFAULT_GRADING_CEILING_MS).toBe(60_000);
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-hang-")),
    );
    try {
      const hangRun = await _prepareHangingSnapshot(tempRoot);
      const submissionStat = await lstat(
        join(hangRun, ".magpie-snapshot", "submission.bin"),
      );
      expect(submissionStat.isFile()).toBe(true);
      expect(submissionStat.mode & 0o777).toBe(0o600);

      const hangGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: createTestContainerRunner(),
        timeoutMs: 1_000,
        repoRoot: REPO_ROOT,
      });
      expect(GRADE_SCHEMA.safeParse(hangGrade).success).toBe(true);
      expect(hangGrade.complete).toBe(true);
      expect(hangGrade.timedPass).toBe(false);
      expect(hangGrade.verifierStatus).toBe("timeout");
      expect(hangGrade.outcome).toBe("fail");
      expect(hangGrade.reward).toBe(0);
      expect(hangGrade.reasonCodes).toContain("task_failed");
      const hangChecker = formatCheckerResult(hangGrade);
      expect(hangChecker.exitCode).toBe(1);
      expect(hangChecker.payload.score).toBe(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("classifies broken grader image, zero collection, and partial spoof as incomplete", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-faults-")),
    );
    try {
      const hangRun = await _prepareHangingSnapshot(tempRoot);
      const brokenImageRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: false,
          timedOut: false,
          exitCode: 125,
          tapOutput: "",
        };
      };
      const brokenGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: brokenImageRunner,
        repoRoot: REPO_ROOT,
      });
      expect(GRADE_SCHEMA.safeParse(brokenGrade).success).toBe(true);
      expect(brokenGrade.complete).toBe(false);
      expect(brokenGrade.timedPass).toBe(false);
      expect(brokenGrade.verifierStatus).toBe("error");
      expect(brokenGrade.outcome).toBe("incomplete");
      expect(brokenGrade.reward).toBeNull();
      expect(brokenGrade.reasonCodes).toContain("grader_failed");
      const brokenChecker = formatCheckerResult(brokenGrade);
      expect(brokenChecker.exitCode).toBe(2);
      expect(brokenChecker.payload.score).toBeUndefined();

      const zeroCollectRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: true,
          timedOut: false,
          exitCode: 0,
          tapOutput: "TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n",
        };
      };
      const zeroGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: zeroCollectRunner,
        repoRoot: REPO_ROOT,
      });
      expect(zeroGrade.complete).toBe(false);
      expect(zeroGrade.timedPass).toBe(false);
      expect(zeroGrade.outcome).toBe("incomplete");
      expect(zeroGrade.reasonCodes).toContain("no_tests_collected");

      const partialRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: true,
          timedOut: false,
          exitCode: 0,
          tapOutput:
            "TAP version 13\nok 1 - fake\n1..1\n# tests 1\n# suites 1\n# pass 1\n# fail 0\n",
        };
      };
      const partialGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: partialRunner,
        repoRoot: REPO_ROOT,
      });
      expect(partialGrade.timedPass).toBe(false);
      expect(partialGrade.complete).toBe(false);
      expect(partialGrade.reasonCodes).toContain("no_tests_collected");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
