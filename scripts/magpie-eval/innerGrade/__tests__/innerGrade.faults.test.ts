import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GRADE_SCHEMA } from "../../evidence/schemas.ts";
import { loadFixture } from "../../fixtures/fixtures.ts";
import { getErrorCode } from "../../shared/fsNoFollow.ts";
import {
  appendBoundedStreamChunk,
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

/** Returns true iff `pid` still exists according to POSIX signal 0. */
function _isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return getErrorCode(error) !== "ESRCH";
  }
}

/** Reads unique valid worker PIDs logged by a hanging test submission. */
async function _readRecordedWorkerPids(pidFile: string): Promise<number[]> {
  const raw = await readFile(pidFile, "utf8").catch(() => {
    return "";
  });
  return [
    ...new Set(
      raw
        .split("\n")
        .map((line) => {
          return Number.parseInt(line.trim(), 10);
        })
        .filter((parsed) => {
          return Number.isInteger(parsed) && parsed > 1;
        }),
    ),
  ];
}

async function _prepareHangingSnapshot(
  tempRoot: string,
  pidLogFile?: string,
): Promise<string> {
  const id = "csv-quoted-fields" as const;
  const hangContainer = join(tempRoot, "ctr-hang");
  const hangRun = join(tempRoot, "run-hang");
  await mkdir(hangRun, { mode: 0o700 });
  await stageMutableTree(id, hangContainer);
  const submissionSource =
    pidLogFile === undefined
      ? "export function parseRecord() { while (true) {} }\n"
      : [
          'import { appendFileSync } from "node:fs";',
          "export function parseRecord() {",
          `  appendFileSync(${JSON.stringify(pidLogFile)}, \`\${process.pid}\\n\`);`,
          "  while (true) {}",
          "}",
          "",
        ].join("\n");
  await writeFile(join(hangContainer, "src", "csv.js"), submissionSource, {
    mode: 0o644,
  });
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
  it("treats hanging submission timeout as a measured task loss without leaking child workers", async () => {
    expect(DEFAULT_GRADING_CEILING_MS).toBe(60_000);
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-hang-")),
    );
    const pidLogFile = join(tempRoot, "worker-pids.txt");
    const killSpy = vi.spyOn(process, "kill");
    try {
      const hangRun = await _prepareHangingSnapshot(tempRoot, pidLogFile);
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
      const recordedPids = await _readRecordedWorkerPids(pidLogFile);
      const leakedPids = recordedPids.filter((pid) => {
        return _isPidAlive(pid);
      });
      expect(recordedPids.length).toBeGreaterThanOrEqual(1);
      expect(leakedPids).toEqual([]);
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
      // I9: historical worker PIDs are read-only observations, never SIGKILL
      // targets.
      const killedHistoricalPids = killSpy.mock.calls.filter(
        ([pid, signal]) => {
          return (
            typeof pid === "number" &&
            recordedPids.includes(pid) &&
            signal !== 0
          );
        },
      );
      expect(killedHistoricalPids).toEqual([]);
    } finally {
      killSpy.mockRestore();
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

  it("caps TAP helper stdout/stderr bytes and reports overflow cleanly (M3)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-cap-")),
    );
    try {
      const id = "csv-quoted-fields" as const;
      const fixture = await loadFixture(id, REPO_ROOT);
      const noisySubmission = Buffer.from(
        [
          "export function parseRecord(line) {",
          '  process.stdout.write("A".repeat(4096));',
          '  process.stderr.write("B".repeat(4096));',
          '  return line.split(",");',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const runner = createTestContainerRunner({ maxOutputBytes: 256 });
      const result = await runner({
        fixture,
        runDir: tempRoot,
        submissionBytes: noisySubmission,
        submissionMode: 0o644,
        timeoutMs: 10_000,
        nodePathInContainer: process.execPath,
      });
      expect(result.outputTruncated).toBe(true);
      expect(Buffer.byteLength(result.tapOutput, "utf8")).toBeLessThanOrEqual(
        256,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves UTF-8 character boundaries without exceeding the byte cap (R4)", async () => {
    const single = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(single, Buffer.from("A€", "utf8"), 3);
    expect(single.text).toBe("A");
    expect(single.bytes).toBe(1);
    expect(Buffer.byteLength(single.text, "utf8")).toBeLessThanOrEqual(3);
    expect(single.truncated).toBe(true);
    // Subsequent chunks after truncation must not append past the dropped
    // character.
    appendBoundedStreamChunk(single, Buffer.from("B", "utf8"), 3);
    expect(single.text).toBe("A");
    expect(single.bytes).toBe(1);

    const splitFits = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(splitFits, Buffer.from([0x41, 0xe2]), 4);
    appendBoundedStreamChunk(splitFits, Buffer.from([0x82, 0xac]), 4);
    expect(splitFits.text).toBe("A€");
    expect(splitFits.bytes).toBe(4);
    expect(splitFits.truncated).toBe(false);

    const splitOver = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(splitOver, Buffer.from([0x41, 0xe2]), 3);
    appendBoundedStreamChunk(splitOver, Buffer.from([0x82, 0xac]), 3);
    expect(splitOver.text).toBe("A");
    expect(Buffer.byteLength(splitOver.text, "utf8")).toBeLessThanOrEqual(3);
    expect(splitOver.truncated).toBe(true);

    const emojiOver = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(emojiOver, Buffer.from("A😀", "utf8"), 4);
    expect(emojiOver.text).toBe("A");
    expect(Buffer.byteLength(emojiOver.text, "utf8")).toBeLessThanOrEqual(4);
    expect(emojiOver.truncated).toBe(true);

    const invalidUtf8 = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(invalidUtf8, Buffer.from([0xff, 0xff]), 3);
    expect(Buffer.byteLength(invalidUtf8.text, "utf8")).toBeLessThanOrEqual(3);
    expect(invalidUtf8.truncated).toBe(true);

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-utf8-cap-")),
    );
    try {
      const id = "csv-quoted-fields" as const;
      const fixture = await loadFixture(id, REPO_ROOT);
      const utf8Submission = Buffer.from(
        [
          "export function parseRecord(line) {",
          '  process.stdout.write("A\\u20AC");',
          '  return line.split(",");',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const runner = createTestContainerRunner({ maxOutputBytes: 3 });
      const result = await runner({
        fixture,
        runDir: tempRoot,
        submissionBytes: utf8Submission,
        submissionMode: 0o644,
        timeoutMs: 10_000,
        nodePathInContainer: process.execPath,
      });
      expect(result.outputTruncated).toBe(true);
      expect(Buffer.byteLength(result.tapOutput, "utf8")).toBeLessThanOrEqual(
        3,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("propagates surviving process-group cleanup failure from TAP helper (I7)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-pgfail-")),
    );
    const id = "csv-quoted-fields" as const;
    const containerDir = join(tempRoot, "ctr");
    const runDir = join(tempRoot, "run");
    await mkdir(runDir, { mode: 0o700 });
    await stageMutableTree(id, containerDir);
    await snapshotFixture({
      id,
      containerId: "ctr",
      runDir,
      driver: createDirSnapshotDriver(new Map([["ctr", containerDir]])),
      repoRoot: REPO_ROOT,
    });
    const realKill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid < 0) {
          return true;
        }
        return realKill(pid, signal);
      });
    try {
      const grade = await gradeFixture({
        id,
        runDir,
        runner: createTestContainerRunner({ cleanupTimeoutMs: 100 }),
        repoRoot: REPO_ROOT,
      });
      expect(grade.complete).toBe(false);
      expect(grade.outcome).toBe("incomplete");
      expect(grade.reasonCodes).toContain("grader_failed");
    } finally {
      killSpy.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
